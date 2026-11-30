"""Backend boundary tests for group sourced MOSS task rooms."""

import hashlib
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.server import DiscussionServer, init_database


class MossWindowDelegationTests(unittest.TestCase):
    """Exercise the HTTP credentials and source-room limits for group delegation."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.service_home = root / "service"
        self.service_home.mkdir()
        self.workspace = root / "workspace"
        self.workspace.mkdir()
        (self.service_home / "local-settings.json").write_text(
            json.dumps({"workspace": str(self.workspace)}), encoding="utf-8")
        self.database = root / "rooms.sqlite3"
        init_database(self.database, seed=False)
        with patch.dict(os.environ, {"DISCUSS_SERVICE_HOME": str(self.service_home)}):
            server = DiscussionServer(("127.0.0.1", 0), self.database)
        server.daemon_threads = False
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"

    def request(self, path, body=None, token="", *, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        request_headers = dict(headers or {})
        if data is not None:
            request_headers.setdefault("Content-Type", "application/json")
        if token:
            request_headers["X-Discussion-Token"] = token
        try:
            response = urlopen(Request(self.base + path, data=data, headers=request_headers), timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def create_group(self, channel="telegram", chat_id="delegation-group"):
        owner_token, member_token = uuid.uuid4().hex, uuid.uuid4().hex
        payload = {
            "title": "群聊窗口", "host": "Codex", "system_kind": "steward_group",
            "window": {"channel": channel, "chat_id": chat_id},
            "members": [{"name": "Codex", "adapter": "codex_cli", "token": member_token,
                         "access": "runner", "session_mode": "new"}],
            "submission_id": uuid.uuid4().hex,
        }
        status, room = self.request("/api/rooms", payload, owner_token)
        self.assertEqual(status, 201, room)
        return room["id"], owner_token, member_token, channel, chat_id

    def group_message(self, group_id, owner_token, *, owner=False):
        status, result = self.request(f"/api/rooms/{group_id}/messages", {
            "author": "用户", "text": "请委托完成一项工作",
            "external": {"sender_id": "sender-1", "sender_name": "访客",
                         "message_id": uuid.uuid4().hex, "mentioned": True, "owner": owner},
            "submission_id": uuid.uuid4().hex,
        }, owner_token)
        self.assertEqual(status, 201, result)
        return result["message"]["id"]

    def wake_group(self, group_id, owner_token, message_id, **options):
        status, result = self.request(f"/api/rooms/{group_id}/window-wake", {"message_id": message_id, **options}, owner_token)
        self.assertEqual(status, 200, result)

    def start_execution(self, room_id, owner_token, **options):
        member = self.request(f"/api/rooms/{room_id}", token=owner_token)[1]["free"]["members"][0]
        status, execution = self.request(f"/api/rooms/{room_id}/executions", {
            "member_id": member["id"], "client_id": uuid.uuid4().hex, **options,
        }, owner_token)
        self.assertEqual(status, 200, execution)
        return execution["id"]

    def start_group_execution(self, group_id, owner_token, *, owner=False):
        message_id = self.group_message(group_id, owner_token, owner=owner)
        self.wake_group(group_id, owner_token, message_id)
        return message_id, self.start_execution(group_id, owner_token)

    def task_payload(self, group_id, channel, chat_id, source_message_id, execution_id, *,
                     submission_id=None, cwd=None, project_access="write", preset="task"):
        submission_id = submission_id or uuid.uuid4().hex
        group_key = hashlib.sha256(f"{channel}:{chat_id}".encode()).hexdigest()
        expected_cwd = self.workspace / "steward-windows" / group_key / "work" / submission_id
        return {
            "title": "群委托任务", "host": "Codex", "preset": preset,
            "source_window_id": group_id, "execution_id": execution_id,
            "source_message_id": source_message_id, "project_access": project_access,
            "cwd": str(cwd if cwd is not None else expected_cwd), "submission_id": submission_id,
            "members": [{"name": "Codex", "adapter": "codex_cli", "token": uuid.uuid4().hex,
                         "access": "runner", "session_mode": "new"}],
        }

    def create_delegated_task(self, group_id, owner_token, member_token, payload, *, task_owner_token=None):
        headers = {"X-Acting-Member-Token": member_token,
                   "X-Discussion-Window-Token": owner_token}
        task_owner_token = task_owner_token or uuid.uuid4().hex
        status, room = self.request("/api/rooms", payload, task_owner_token, headers=headers)
        return status, room, task_owner_token

    def make_child(self, group, source, execution, access):
        room_id, owner, host, channel, chat = group
        payload = self.task_payload(room_id, channel, chat, source, execution, project_access=access)
        status, result, child_owner = self.create_delegated_task(room_id, owner, host, payload)
        self.assertEqual(status, 201, result)
        self.assertEqual(result["project_access"], access)
        return result["id"], child_owner, payload["members"][0]["token"]

    def relay_child(self, group, child, execution, expected):
        room_id, owner, host = group[:3]
        status, result = self.request(f"/api/rooms/{room_id}/host-room-post", {
            "target_room_id": child, "text": "请继续", "execution_id": execution, "submission_id": uuid.uuid4().hex,
        }, owner, headers={"X-Acting-Member-Token": host})
        self.assertEqual(status, expected, result)
        return result

    def finish_execution(self, room_id, host_token, execution):
        status, result = self.request(f"/api/rooms/{room_id}/messages", {
            "author": "Codex", "text": "已完成", "execution_id": execution, "submission_id": uuid.uuid4().hex,
        }, host_token)
        self.assertEqual(status, 201, result)

    def test_only_active_owner_work_can_relay_into_an_existing_full_child(self):
        group = self.create_group()
        room_id, owner_token, host_token = group[:3]
        source, owner_run = self.start_group_execution(room_id, owner_token, owner=True)
        full_child, child_owner, child_host = self.make_child(group, source, owner_run, "full")
        self.relay_child(group, full_child, owner_run, 200)
        self.finish_execution(room_id, host_token, owner_run)
        self.relay_child(group, full_child, owner_run, 403)
        self.relay_child(group, full_child, None, 403)
        guest, guest_run = self.start_group_execution(room_id, owner_token)
        self.relay_child(group, full_child, guest_run, 403)
        child, _, _ = self.make_child(group, guest, guest_run, "write")
        self.relay_child(group, child, guest_run, 200)
        self.finish_execution(room_id, host_token, guest_run)
        self.finish_execution(full_child, child_host, self.start_execution(full_child, child_owner))
        report = self.start_execution(room_id, owner_token)
        requests = self.request(f"/api/rooms/{room_id}", token=owner_token)[1]["free"]["requests"]
        self.assertEqual([(item["purpose"], item["chain_id"]) for item in requests if item["execution_id"] == report],
                         [("notice", source)])
        self.relay_child(group, full_child, report, 403)
        self.finish_execution(room_id, host_token, report)
        _, later_owner_run = self.start_group_execution(room_id, owner_token, owner=True)
        self.relay_child(group, full_child, later_owner_run, 200)

    def test_followup_does_not_inherit_the_full_privilege_of_the_completed_execution(self):
        group = self.create_group()
        room_id, owner_token, host_token = group[:3]
        source, execution = self.start_group_execution(room_id, owner_token, owner=True)
        child, _, _ = self.make_child(group, source, execution, "full")
        self.finish_execution(room_id, host_token, execution)
        followup = self.start_execution(room_id, owner_token, follows=execution, reports=[
            {"id": "background-job", "status": "completed", "summary": "Synthetic result"},
        ])
        self.assert_task_access(group, source, followup, "full", 400)
        self.relay_child(group, child, followup, 403)

    def test_keep_working_does_not_inherit_full_privilege(self):
        group = self.create_group()
        room_id, owner_token = group[:2]
        source, execution = self.start_group_execution(room_id, owner_token, owner=True)
        child, _, _ = self.make_child(group, source, execution, "full")
        # Group windows have one member and cannot dispatch in-room. Model a stored continuation at this boundary.
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_requests SET purpose='keep_working' WHERE execution_id=?", (execution,))
        self.assert_task_access(group, source, execution, "full", 400)
        self.relay_child(group, child, execution, 403)

    def test_project_access_is_part_of_the_creation_submission(self):
        room_id, owner, host, channel, chat = self.create_group()
        source, execution = self.start_group_execution(room_id, owner, owner=True)
        payload = self.task_payload(room_id, channel, chat, source, execution, project_access="full")
        status, full, child_token = self.create_delegated_task(room_id, owner, host, payload)
        self.assertEqual(status, 201, full)
        status, duplicate, _ = self.create_delegated_task(room_id, owner, host, payload, task_owner_token=child_token)
        self.assertEqual((status, duplicate["id"]), (200, full["id"]), duplicate)
        status, conflict, _ = self.create_delegated_task(
            room_id, owner, host, {**payload, "project_access": "write"}, task_owner_token=child_token)
        self.assertEqual(status, 409, conflict)

    def test_migrated_write_room_accepts_its_original_submission(self):
        room_id, owner, host, channel, chat = self.create_group()
        source, execution = self.start_group_execution(room_id, owner, owner=True)
        payload = self.task_payload(room_id, channel, chat, source, execution)
        status, child, child_token = self.create_delegated_task(room_id, owner, host, payload)
        self.assertEqual(status, 201, child)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("ALTER TABLE moss_task_rooms DROP COLUMN project_access")
            row = connection.execute("SELECT request_text FROM room_creations WHERE room_id=?", (child["id"],)).fetchone()
            prefix, serialized = row[0].rsplit(":delegation:", 1)
            delegation = json.loads(serialized)
            del delegation["project_access"]
            legacy = prefix + ":delegation:" + json.dumps(delegation, ensure_ascii=False, sort_keys=True)
            connection.execute("UPDATE room_creations SET request_text=? WHERE room_id=?", (legacy, child["id"]))
        init_database(self.database, seed=False)
        status, duplicate, _ = self.create_delegated_task(room_id, owner, host, payload, task_owner_token=child_token)
        self.assertEqual((status, duplicate["id"], duplicate["project_access"]), (200, child["id"], "write"), duplicate)

    def assert_task_access(self, group, message_id, execution_id, access, expected):
        room_id, owner_token, member_token, channel, chat_id = group
        payload = self.task_payload(room_id, channel, chat_id, message_id, execution_id, project_access=access)
        status, result, _ = self.create_delegated_task(room_id, owner_token, member_token, {**payload, "owner": True})
        self.assertEqual(status, expected, result)

    def ask_question(self, room_id, host_token, execution, *, blocking=True):
        status, question = self.request(f"/api/rooms/{room_id}/questions", {
            "actor": "Codex", "execution_id": execution, "submission_id": uuid.uuid4().hex,
            "contract": "handoff" if blocking else "supplement", "blocking": blocking, "explanation": "请确认",
            "questions": [{"id": "pick", "prompt": "继续吗？", "options": [
                {"id": "yes", "label": "继续"}, {"id": "no", "label": "停"}]}],
        }, host_token)
        self.assertEqual(status, 201, question)
        return question

    def reply_question(self, room_id, owner_token, question, *, action="other"):
        status, reply = self.request(f"/api/rooms/{room_id}/questions/{question['question_id']}/answer", {
            "version": question["version"], "submission_id": uuid.uuid4().hex, "action": action, "text": "可以继续",
        }, owner_token)
        self.assertEqual(status, 201, reply)
        return reply

    def answer_blocking_question(self, room_id, owner_token, host_token, execution):
        question = self.ask_question(room_id, host_token, execution)
        return self.reply_question(room_id, owner_token, question)

    def test_host_decision_inherits_all_sources_from_the_deciding_execution(self):
        for mixed in (False, True):
            with self.subTest(mixed=mixed):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                room_id, owner, host = group[:3]
                source, original = self.start_group_execution(room_id, owner, owner=True)
                if mixed:
                    child, child_owner, child_host = self.make_child(group, source, original, "full")
                    self.relay_child(group, child, original, 200)
                question = self.ask_question(room_id, host, original)
                delegated = self.reply_question(room_id, owner, question, action="delegate")
                expected_requests = {delegated["message_id"]}
                if mixed:
                    self.finish_execution(child, child_host, self.start_execution(child, child_owner))
                    requests = self.request(f"/api/rooms/{room_id}", token=owner)[1]["free"]["requests"]
                    report = next(item for item in requests if item["purpose"] == "notice" and item["chain_id"] == source)
                    expected_requests.add(report["message_id"])
                deciding = self.start_execution(room_id, owner)
                status, run = self.request(f"/api/rooms/{room_id}/executions/{deciding}", token=owner)
                self.assertEqual(status, 200, run)
                self.assertEqual({item["message_id"] for item in run["requests"]}, expected_requests)
                status, decision = self.request(f"/api/rooms/{room_id}/questions/{question['question_id']}/decide", {
                    "actor": "Codex", "execution_id": deciding, "version": delegated["question"]["version"],
                    "submission_id": uuid.uuid4().hex, "text": "选择继续", "choices": {"pick": ["yes"]},
                }, host)
                self.assertEqual(status, 201, decision)
                continued = self.start_execution(room_id, owner)
                self.assert_task_access(group, decision["message_id"], continued, "full", 400 if mixed else 201)
                self.assert_task_access(group, decision["message_id"], continued, "write", 201)

    def mark_withdrawn(self, message_id):
        """Set up an already-withdrawn historical message independently of how the room got there."""
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("INSERT INTO message_withdrawals VALUES (?,'rewound',0)", (message_id,))

    def test_group_task_access_uses_owner_identity_from_the_stored_message(self):
        for owner in (True, False):
            with self.subTest(owner=owner):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                source, execution = self.start_group_execution(*group[:2], owner=owner)
                self.assert_task_access(group, source, execution, "full", 201 if owner else 400)
                self.assert_task_access(group, source, execution, "write", 201)
                self.assert_task_access(group, source, execution, "auto", 400)

    def test_group_task_access_survives_a_blocking_question_without_elevating_a_guest(self):
        for owner in (False, True, None):
            with self.subTest(owner=owner):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                room_id, owner_token, host_token = group[:3]
                direct = self.group_message(room_id, owner_token, owner=owner is not False)
                self.wake_group(room_id, owner_token, direct)
                if owner is None:
                    guest = self.group_message(room_id, owner_token)
                    self.wake_group(room_id, owner_token, guest)
                execution = self.start_execution(room_id, owner_token)
                reply = self.answer_blocking_question(room_id, owner_token, host_token, execution)
                self.assertIs(reply["owner_origin"], owner is True)
                continued = self.start_execution(room_id, owner_token)
                self.assert_task_access(group, reply["message_id"], continued, "full", 201 if owner is True else 400)
                self.assert_task_access(group, reply["message_id"], continued, "write", 201)

    def test_nested_question_cannot_elevate_if_an_intermediate_answer_was_withdrawn(self):
        group = self.create_group()
        room_id, owner_token, host_token = group[:3]
        _, execution = self.start_group_execution(room_id, owner_token, owner=True)
        first = self.answer_blocking_question(room_id, owner_token, host_token, execution)
        continued = self.start_execution(room_id, owner_token)
        second = self.answer_blocking_question(room_id, owner_token, host_token, continued)
        self.assertTrue(second["owner_origin"])
        resumed = self.start_execution(room_id, owner_token)
        self.assert_task_access(group, second["message_id"], resumed, "full", 201)
        self.mark_withdrawn(first["message_id"])
        self.assert_task_access(group, second["message_id"], resumed, "full", 400)
        self.assert_task_access(group, second["message_id"], resumed, "write", 201)

    def test_group_supplement_reply_reports_its_verified_owner_origin(self):
        group = self.create_group()
        room_id, owner_token, host_token = group[:3]
        _, execution = self.start_group_execution(room_id, owner_token, owner=True)
        question = self.ask_question(room_id, host_token, execution, blocking=False)
        self.finish_execution(room_id, host_token, execution)
        reply = self.reply_question(room_id, owner_token, question)
        self.assertTrue(reply["owner_origin"])
        self.assert_task_access(group, reply["message_id"], self.start_execution(room_id, owner_token), "full", 201)

    def test_withdrawn_group_message_cannot_be_confirmed(self):
        room_id, owner_token = self.create_group()[:2]
        guest = self.group_message(room_id, owner_token)
        reply = self.group_message(room_id, owner_token, owner=True)
        self.mark_withdrawn(guest)
        status, result = self.request(f"/api/rooms/{room_id}/window-wake", {
            "message_id": reply, "owner_answer_to": guest,
        }, owner_token)
        self.assertEqual(status, 400, result)
        self.assertIn("已撤回", result["error"])
        self.assertEqual(self.request(f"/api/rooms/{room_id}", token=owner_token)[1]["free"]["requests"], [])

    def test_group_owner_confirmation_keeps_the_guest_chain_root(self):
        group = self.create_group()
        room_id, owner_token = group[:2]
        guest = self.group_message(room_id, owner_token)
        reply = self.group_message(room_id, owner_token, owner=True)
        other_room, other_owner = self.create_group(chat_id=uuid.uuid4().hex)[:2]
        foreign = self.group_message(other_room, other_owner)
        status, result = self.request(f"/api/rooms/{room_id}/window-wake", {
            "message_id": reply, "owner_answer_to": foreign,
        }, owner_token)
        self.assertEqual(status, 400, result)
        self.wake_group(room_id, owner_token, reply, owner_answer_to=guest)
        second_reply = self.group_message(room_id, owner_token, owner=True)
        self.wake_group(room_id, owner_token, second_reply, owner_answer_to=reply)
        requests = self.request(f"/api/rooms/{room_id}", token=owner_token)[1]["free"]["requests"]
        self.assertEqual({item["chain_id"] for item in requests}, {guest})
        execution = self.start_execution(room_id, owner_token)
        self.assert_task_access(group, reply, execution, "full", 400)
        self.assert_task_access(group, guest, execution, "full", 400)
        self.assert_task_access(group, second_reply, execution, "full", 400)
        self.assert_task_access(group, reply, execution, "write", 201)

    def test_group_mixed_execution_cannot_elevate_even_when_selecting_an_owner_message(self):
        group = self.create_group()
        room_id, owner_token = group[:2]
        direct = self.group_message(room_id, owner_token, owner=True)
        guest = self.group_message(room_id, owner_token)
        for message in (direct, guest):
            self.wake_group(room_id, owner_token, message)
        execution = self.start_execution(room_id, owner_token)
        self.assert_task_access(group, guest, execution, "write", 201)
        self.assert_task_access(group, direct, execution, "full", 400)

    def resume_upstream_question(self, room, execution, flow):
        room_id, owner, host = room
        question = self.ask_question(room_id, host, execution, blocking=flow != "supplement")
        if flow == "supplement":
            self.finish_execution(room_id, host, execution)
        if flow not in ("recommend", "delegate"):
            self.reply_question(room_id, owner, question)
            return self.start_execution(room_id, owner)
        first = self.reply_question(room_id, owner, question, action=flow)
        resumed = self.start_execution(room_id, owner)
        second = self.reply_question(room_id, owner, question)
        self.assertNotEqual(first["message_id"], second["message_id"])
        with closing(sqlite3.connect(self.database)) as connection:
            stored = connection.execute("SELECT request_message_id FROM room_questions WHERE id=?",
                                        (question["question_id"],)).fetchone()
        self.assertEqual(stored[0], second["message_id"])
        view = self.request(f"/api/rooms/{room_id}/executions/{resumed}", token=owner)[1]
        self.assertEqual([item["message_id"] for item in view["requests"]], [first["message_id"]])
        return resumed

    def relay_to_group(self, group, kind, origin, *, question_flow=None):
        """Send an internal relay through the HTTP route, optionally after a question."""
        group_id, _, _, channel, chat_id = group
        registry = self.service_home / "notify" / "moss-windows.json"
        registry.parent.mkdir(exist_ok=True)
        registry.write_text(json.dumps({f"{channel}:{chat_id}": {"enabled": True}}), encoding="utf-8")
        token, host_token = uuid.uuid4().hex, uuid.uuid4().hex
        status, room = self.request("/api/rooms", {
            "title": kind, "host": "Codex", "system_kind": kind, "submission_id": uuid.uuid4().hex,
            "members": [{"name": "Codex", "adapter": "codex_cli", "token": host_token, "access": "runner"}],
        }, token)
        self.assertEqual(status, 201, room)
        trigger = {}
        if origin == "scheduled":
            trigger = {"steward_scheduled": True, "duty_id": "test-duty", "deliver": "window"}
        elif origin == "proactive":
            trigger = {"steward_proactive": True}
        status, message = self.request(f"/api/rooms/{room['id']}/messages", {
            "author": "用户", "text": "请交给群窗口", "submission_id": uuid.uuid4().hex, **trigger,
        }, token)
        self.assertEqual(status, 201, message)
        seeded_origin = origin in ("report", "external")
        if seeded_origin:
            with closing(sqlite3.connect(self.database)) as connection, connection:
                root_id = message["message"]["id"]
                if origin == "report":
                    connection.execute("UPDATE messages SET source='system' WHERE id=?", (root_id,))
                else:
                    connection.execute("""INSERT INTO external_message_sources
                        VALUES (?,?,'guest','Guest',?,0,0)""", (root_id, room["id"], uuid.uuid4().hex))
        execution = self.start_execution(room["id"], token)
        if question_flow:
            execution = self.resume_upstream_question((room["id"], token, host_token), execution, question_flow)
        status, result = self.request(f"/api/rooms/{room['id']}/host-room-post", {
            "target_room_id": group_id, "text": "群窗口内部传话", "execution_id": execution,
            "submission_id": uuid.uuid4().hex,
        }, token, headers={"X-Acting-Member-Token": host_token})
        self.assertEqual(status, 200, result)
        status, relay = self.request(f"/api/rooms/{group_id}/messages/{result['message']['id']}", token=group[1])
        self.assertEqual(status, 200, relay)
        self.assertEqual(relay["relay"]["origin"], origin)
        return relay["id"]

    def test_group_internal_relay_requires_verified_owner_provenance_for_full(self):
        for kind in ("steward", "steward_private"):
            with self.subTest(kind=kind):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                source = self.relay_to_group(group, kind, "owner")
                execution = self.start_execution(*group[:2])
                self.assert_task_access(group, source, execution, "full", 201)

    def test_group_scheduled_and_report_relays_do_not_grant_full(self):
        for kind, origin in (("steward", "scheduled"), ("steward_private", "report")):
            with self.subTest(kind=kind, origin=origin):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                source = self.relay_to_group(group, kind, origin, question_flow="handoff")
                execution = self.start_execution(*group[:2])
                self.assert_task_access(group, source, execution, "full", 400)
                self.assert_task_access(group, source, execution, "write", 201)

    def test_group_proactive_and_external_relay_cannot_elevate(self):
        for kind, origin in (("steward", "proactive"), ("steward_private", "external")):
            with self.subTest(kind=kind, origin=origin):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                source = self.relay_to_group(group, kind, origin, question_flow="handoff")
                execution = self.start_execution(*group[:2])
                self.assert_task_access(group, source, execution, "full", 400)
                self.assert_task_access(group, source, execution, "write", 201)

    def test_scheduled_supplement_reply_retains_the_original_origin(self):
        group = self.create_group()
        source = self.relay_to_group(group, "steward", "scheduled", question_flow="supplement")
        execution = self.start_execution(*group[:2])
        self.assert_task_access(group, source, execution, "full", 400)
        self.assert_task_access(group, source, execution, "write", 201)

    def test_overwritten_recommendation_and_decision_requests_retain_their_origin(self):
        for flow, kind, origin in (("recommend", "steward", "scheduled"), ("delegate", "steward_private", "report")):
            with self.subTest(flow=flow):
                group = self.create_group(chat_id=uuid.uuid4().hex)
                source = self.relay_to_group(group, kind, origin, question_flow=flow)
                execution = self.start_execution(*group[:2])
                self.assert_task_access(group, source, execution, "full", 400)
                self.assert_task_access(group, source, execution, "write", 201)

    def test_private_and_main_steward_rooms_keep_messages_and_credentials_separate(self):
        rooms = {}
        for kind in ("steward", "steward_private"):
            owner_token, member_token = uuid.uuid4().hex, uuid.uuid4().hex
            status, room = self.request("/api/rooms", {
                "title": kind, "host": "Codex", "system_kind": kind,
                "members": [{"name": "Codex", "adapter": "codex_cli", "token": member_token,
                             "access": "runner", "session_mode": "new"}],
                "submission_id": uuid.uuid4().hex,
            }, owner_token)
            self.assertEqual(status, 201, room)
            rooms[kind] = (room["id"], owner_token)
        messages = {}
        for kind, (room_id, token) in rooms.items():
            status, result = self.request(f"/api/rooms/{room_id}/messages", {
                "author": "用户", "text": f"{kind} 的独立请求", "submission_id": uuid.uuid4().hex,
            }, token)
            self.assertEqual(status, 201, result)
            messages[kind] = result["message"]["id"]
        for kind, (room_id, token) in rooms.items():
            other_kind = "steward_private" if kind == "steward" else "steward"
            remote_headers = {"Sec-Fetch-Site": "cross-site"}
            view = self.request(f"/api/rooms/{room_id}/messages", token=token, headers=remote_headers)[1]
            stored_ids = {message["id"] for message in view["messages"]}
            self.assertIn(messages[kind], stored_ids)
            self.assertNotIn(messages[other_kind], stored_ids)
            other_room = rooms[other_kind][0]
            self.assertEqual(self.request(f"/api/rooms/{other_room}/messages", token=token)[0], 403)
        executions = {}
        for kind, (room_id, token) in rooms.items():
            member = self.request(f"/api/rooms/{room_id}", token=token)[1]["free"]["members"][0]
            status, run = self.request(f"/api/rooms/{room_id}/executions", {
                "member_id": member["id"], "client_id": uuid.uuid4().hex,
            }, token)
            self.assertEqual(status, 200, run)
            executions[kind] = run["id"]
        self.assertNotEqual(executions["steward"], executions["steward_private"])
        site = "https://paired.example"
        bridge = uuid.uuid4().hex + uuid.uuid4().hex
        (self.service_home / "site-connections.json").write_text(json.dumps({
            "sites": {site: {"bridge_hash": hashlib.sha256(bridge.encode()).hexdigest()}},
        }), encoding="utf-8")
        private_id = rooms["steward_private"][0]
        self.assertEqual(self.request(f"/api/rooms/{private_id}", headers={
            "Origin": site, "X-CoDiscuss-Bridge": bridge, "X-CoDiscuss-Bridge-Site": site,
        })[0], 200)

    def test_group_can_create_only_task_rooms_inside_its_workspace(self):
        group_id, owner_token, member_token, channel, chat_id = self.create_group()
        source_message_id, execution_id = self.start_group_execution(group_id, owner_token)
        bad_cwds = (self.workspace / "outside", self.workspace / "steward-windows" / "other" / "work" / "x")
        for cwd in bad_cwds:
            with self.subTest(cwd=cwd):
                payload = self.task_payload(group_id, channel, chat_id, source_message_id, execution_id, cwd=cwd)
                self.assertEqual(self.create_delegated_task(group_id, owner_token, member_token, payload)[0], 403)
        for field, value in (("preset", ""), ("project_access", "read")):
            with self.subTest(field=field):
                payload = self.task_payload(group_id, channel, chat_id, source_message_id, execution_id)
                payload[field] = value
                self.assertEqual(self.create_delegated_task(group_id, owner_token, member_token, payload)[0], 400)

        payload = self.task_payload(group_id, channel, chat_id, source_message_id, execution_id)
        status, task, _ = self.create_delegated_task(group_id, owner_token, member_token, payload)
        self.assertEqual(status, 201, task)
        self.assertEqual((task["preset"], task["source_window_id"], task["source_message_id"]),
                         ("task", group_id, source_message_id))
        self.assertEqual(self.request(f"/api/rooms/{task['id']}")[1]["source_window_id"], group_id)

    def test_group_creation_requires_both_source_credentials_and_active_host_execution(self):
        group_id, owner_token, member_token, channel, chat_id = self.create_group()
        source_message_id, execution_id = self.start_group_execution(group_id, owner_token)
        payload = self.task_payload(group_id, channel, chat_id, source_message_id, execution_id)
        headers = {"X-Acting-Member-Token": member_token,
                   "X-Discussion-Window-Token": uuid.uuid4().hex}
        self.assertEqual(self.request("/api/rooms", payload, uuid.uuid4().hex, headers=headers)[0], 403)
        headers["X-Discussion-Window-Token"] = owner_token
        headers["X-Acting-Member-Token"] = uuid.uuid4().hex
        self.assertEqual(self.request("/api/rooms", payload, uuid.uuid4().hex, headers=headers)[0], 403)
        payload["execution_id"] = uuid.uuid4().hex
        headers["X-Acting-Member-Token"] = member_token
        self.assertEqual(self.request("/api/rooms", payload, uuid.uuid4().hex, headers=headers)[0], 400)
        payload["execution_id"] = execution_id + 1
        self.assertEqual(self.request("/api/rooms", payload, uuid.uuid4().hex, headers=headers)[0], 403)

    def test_legacy_task_marker_survives_source_window_migration(self):
        status, task = self.request("/api/rooms", {
            "title": "原有任务房间", "host": "Codex", "preset": "task", "submission_id": uuid.uuid4().hex,
            "members": [{"name": "Codex", "token": uuid.uuid4().hex}],
        }, uuid.uuid4().hex)
        self.assertEqual(status, 201, task)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("DROP TABLE moss_task_rooms")
            connection.execute("CREATE TABLE moss_task_rooms(room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE)")
            connection.execute("INSERT INTO moss_task_rooms VALUES(?)", (task["id"],))
        init_database(self.database, seed=False)
        view = self.request(f"/api/rooms/{task['id']}")[1]
        self.assertEqual(view["preset"], "task")
        self.assertNotIn("source_window_id", view)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT project_access FROM moss_task_rooms").fetchone(), ("write",))

    def test_group_host_can_post_only_to_its_own_delegated_task(self):
        group_id, owner_token, member_token, channel, chat_id = self.create_group()
        source_message_id, execution_id = self.start_group_execution(group_id, owner_token)
        payload = self.task_payload(group_id, channel, chat_id, source_message_id, execution_id)
        status, task, task_owner_token = self.create_delegated_task(group_id, owner_token, member_token, payload)
        self.assertEqual(status, 201, task)
        task_id = task["id"]
        host_headers = {"X-Acting-Member-Token": member_token}
        relay = {"target_room_id": task_id, "text": "开始处理", "execution_id": execution_id,
                 "submission_id": uuid.uuid4().hex}
        status, sent = self.request(f"/api/rooms/{group_id}/host-room-post", relay, owner_token,
                                    headers=host_headers)
        self.assertEqual(status, 200, sent)
        self.assertTrue(sent.get("message") or sent.get("queued"))

        task_view = self.request(f"/api/rooms/{task_id}", token=task_owner_token)[1]
        task_member = task_view["free"]["members"][0]
        status, run = self.request(f"/api/rooms/{task_id}/executions", {
            "member_id": task_member["id"], "client_id": uuid.uuid4().hex,
        }, task_owner_token)
        self.assertEqual(status, 200, run)
        status, answer = self.request(f"/api/rooms/{task_id}/messages", {
            "author": task_member["name"], "text": "委托结果已完成", "execution_id": run["id"],
            "submission_id": uuid.uuid4().hex,
        }, payload["members"][0]["token"])
        self.assertEqual(status, 201, answer)
        group_requests = self.request(f"/api/rooms/{group_id}", token=owner_token)[1]["free"]["requests"]
        review = [item for item in group_requests if item["purpose"] == "notice"
                  and item["chain_id"] == source_message_id]
        self.assertEqual(len(review), 1)

        ordinary_owner = uuid.uuid4().hex
        status, ordinary = self.request("/api/rooms", {
            "title": "普通房间", "host": "Codex", "submission_id": uuid.uuid4().hex,
            "members": [{"name": "Codex", "adapter": "codex_cli", "token": uuid.uuid4().hex,
                         "access": "runner", "session_mode": "new"}],
        }, ordinary_owner)
        self.assertEqual(status, 201, ordinary)
        relay["target_room_id"] = ordinary["id"]
        relay["submission_id"] = uuid.uuid4().hex
        self.assertEqual(self.request(f"/api/rooms/{group_id}/host-room-post", relay, owner_token,
                                      headers=host_headers)[0], 403)


if __name__ == "__main__":
    unittest.main()
