"""Free collaboration rooms: owner credential, member credentials, requests and executions."""

import hashlib
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from backend import free_room
from backend.object_storage import StorageUnavailable
from backend.server import DiscussionServer, archive_expired_rooms, init_database


# shutdown() waits for the server loop to notice; the default 0.5 s poll made every test end half a second late.
SERVER_POLL_SECONDS = 0.02

class FreeRoomTests(unittest.TestCase):
    """Exercise the Python backend only; the Worker rejects free rooms in P1."""

    def setUp(self):
        """Start an isolated server and create one free room with a single Claude member."""
        self.directory = tempfile.TemporaryDirectory()
        self.database = Path(self.directory.name) / "free.db"
        init_database(self.database, seed=False)
        self.server = DiscussionServer(("127.0.0.1", 0), self.database)
        self.server.daemon_threads = False
        self.server.local_site = False  # these tests exercise room credential rules, not the account-free local site
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": SERVER_POLL_SECONDS}, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.owner = uuid.uuid4().hex
        self.member = uuid.uuid4().hex
        status, room = self.request("/api/rooms", {"title": "自由单聊", "goal": "遥控一个本地 CLI", "mode": "free",
                                                   "members": [{"name": "Claude", "adapter": "claude", "token": self.member}],
                                                   "submission_id": "free-room-1"}, self.owner)
        self.assertEqual(status, 201, room)
        self.room = room
        self.path = f"/api/rooms/{room['id']}"

    def review_member_id(self):
        """Invite one test reviewer using the adapter with enforced filesystem permissions."""
        self.review_token = uuid.uuid4().hex
        status, view = self.request(f"{self.path}/members", {"name": "Codex-review", "adapter": "codex_cli",
                                                            "token": self.review_token}, self.owner)
        self.assertEqual(status, 200, view)
        return next(member["id"] for member in view["members"] if member["name"] == "Codex-review")

    def completed_review_batch(self):
        """Create a real implementation handoff for review endpoint integration tests."""
        reviewer = self.review_member_id()
        host_id = next(member["id"] for member in self.request(self.path)[1]["free"]["members"] if member["name"] == "Claude")
        self.request(f"{self.path}/members/{host_id}", {"action": "role", "role": "host"}, self.owner)
        path = f"{self.path}/members/{reviewer}/review-capability"
        state = self.request(path, token=self.owner)[1]
        self.request(path, {"revision": state["revision"], "read_only": True, "config_version": "a" * 64}, self.owner)
        implementer_token = uuid.uuid4().hex
        status, members = self.request(f"{self.path}/members", {"name": "Codex-impl", "adapter": "codex_cli", "token": implementer_token}, self.owner)
        implementer = next(item["id"] for item in members["members"] if item["name"] == "Codex-impl")
        self.say("实现", to=["Claude"])
        execution = self.reserve()[1]
        roster = self.request(f"{self.path}/reviews/roster", token=self.member)[1]
        status, result = self.answer(execution["id"], to=["Codex-impl"], next_review="Codex-review", review_scope="验证实现",
                                    review_roster=roster["revision"])
        self.assertEqual(status, 201, result)
        work = self.request(f"{self.path}/executions", {"member_id": implementer, "client_id": uuid.uuid4().hex}, self.owner)[1]
        self.assertEqual(self.answer(work["id"], token=implementer_token, author="Codex-impl", text="已完成实现与验证")[0], 201)
        return result["message"]["id"], reviewer

    def tearDown(self):
        """Release the server and temporary files."""
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.directory.cleanup()

    def request(self, path, payload=None, token=None):
        """Return status and JSON for successes and rejected writes alike."""
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Discussion-Token"] = token
        request = Request(self.base + path, headers=headers,
                          data=json.dumps(payload).encode() if payload is not None else None)
        try:
            response = urlopen(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read())

    def read_text(self, path):
        """Read one plain-text room view from the public reader endpoint."""
        with urlopen(Request(self.base + path), timeout=10) as response:
            return response.read().decode("utf-8")

    def say(self, text, token=None, **extra):
        """Post one owner message with a fresh submission id."""
        return self.request(f"{self.path}/messages", {"author": "用户", "text": text,
                                                       "submission_id": uuid.uuid4().hex, **extra}, token or self.owner)

    def answer(self, execution_id, text="已处理", token=None, **extra):
        """Post one member answer bound to an execution."""
        payload = {"author": "Claude", "text": text, "source": "cli", "submission_id": uuid.uuid4().hex, **extra}
        if execution_id is not None:
            payload["execution_id"] = execution_id
        return self.request(f"{self.path}/messages", payload, token or self.member)

    def reserve(self, client_id=None):
        """Bundle the member's open requests as one execution."""
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        return self.request(f"{self.path}/executions", {"member_id": member_id, "client_id": client_id or uuid.uuid4().hex}, self.owner)

    def messages(self, include=False):
        """Ids and texts of the room's messages as AI readers see them, or as the page sees them with withdrawn ones."""
        query = "?after=0" + ("&withdrawn=include" if include else "")
        return [(item["id"], item["text"], item["withdrawn"]) for item in self.request(f"{self.path}/messages{query}")[1]["messages"]]


class SingleMemberTests(FreeRoomTests):
    """Single-member rooms; subclasses of FreeRoomTests reuse its fixture without re-running these."""

    def test_room_revision_tracks_runner_state_not_progress_renewals(self):
        """Capabilities, queued work and execution lifecycle invalidate; heartbeat notes do not."""
        def revision():
            status, view = self.request(self.path + "/inbox", token=self.owner)
            self.assertEqual(status, 200, view)
            return view["room_revision"]

        original = revision()
        member = self.request(self.path)[1]["members"][0]["id"]
        status, body = self.request(f"{self.path}/members/{member}/capabilities", {"rewind": "cut"}, self.owner)
        self.assertEqual(status, 200, body)
        capable = revision()
        self.assertNotEqual(capable, original)
        self.assertEqual(self.say("Check a pending request", to=["Claude"])[0], 201)
        pending = revision()
        self.assertNotEqual(pending, capable)
        execution = self.reserve()[1]
        started = revision()
        self.assertNotEqual(started, pending)
        path = f"{self.path}/executions/{execution['id']}"
        status, body = self.request(path, {"action": "renew", "notes": [{"seq": 1, "text": "Progress"}]}, self.owner)
        self.assertEqual(status, 200, body)
        # Renewal can start a dispatched execution. Once running, later renewals are only progress.
        running = revision()
        status, body = self.request(path, {"action": "renew", "notes": [{"seq": 2, "text": "More progress"}]}, self.owner)
        self.assertEqual(status, 200, body)
        self.assertEqual(revision(), running)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        self.assertNotEqual(revision(), running)

    def test_idle_inbox_reads_while_another_connection_holds_the_writer_lock(self):
        """An idle poll does not compete with room writes in WAL mode."""
        room_id = self.path.rsplit("/", 1)[-1]
        with closing(sqlite3.connect(self.database, timeout=0)) as writer, \
                closing(sqlite3.connect(self.database, timeout=0)) as reader:
            reader.row_factory = sqlite3.Row
            writer.execute("BEGIN IMMEDIATE")
            view = free_room.inbox(reader, room_id, self.owner)
            self.assertEqual(view["room_id"], room_id)
            self.assertFalse(reader.in_transaction)
            with self.assertRaises(PermissionError):
                free_room.inbox(reader, room_id, self.member)

    def test_moss_inbox_releases_queue_once_blocking_question_expires(self):
        """Only runner polls are needed to deliver the owner's queued message."""
        room_id = self.room["id"]
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        self.assertEqual(self.request(f"{self.path}/members/{member_id}",
                                      {"action": "role", "role": "host"}, self.owner)[0], 200)
        self.assertEqual(self.say("请处理", to=["Claude"])[0], 201)
        status, execution = self.reserve()
        self.assertEqual(status, 200, execution)
        status, question = self.request(f"{self.path}/questions", {
            "actor": "Claude", "execution_id": execution["id"], "submission_id": uuid.uuid4().hex,
            "contract": "handoff", "blocking": True, "explanation": "等待决定",
            "questions": [{"id": "pick", "prompt": "下一步做什么？"}],
        }, self.member)
        self.assertEqual((status, question["status"]), (201, "waiting_user"), question)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE room_directory SET system_kind='steward' WHERE room_id=?", (room_id,))
            connection.execute("UPDATE room_questions SET expires_at=unixepoch()+3600 WHERE room_id=?", (room_id,))

        text = "等问题到期后再发送"
        status, queued = self.say(text, queue=True)
        self.assertEqual(status, 201, queued)
        self.assertTrue(queued.get("queued"), queued)
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[0], 200)
        self.assertNotIn(text, [item[1] for item in self.messages()])
        with closing(sqlite3.connect(self.database)) as connection, connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM queued_messages WHERE room_id=?", (room_id,)).fetchone()[0], 1)
            connection.execute("UPDATE room_questions SET expires_at=unixepoch()-1 WHERE room_id=?", (room_id,))

        for _ in range(2):
            status, view = self.request(f"{self.path}/inbox", token=self.owner)
            self.assertEqual(status, 200, view)
            posted = [item[0] for item in self.messages() if item[1] == text]
            self.assertEqual(len(posted), 1)
            self.assertEqual([item["message_id"] for item in view["members"][0]["pending"]], posted)
        self.assertFalse(self.request(self.path)[1]["free"]["queued_messages"]["items"])

    def test_answer_closing_later_requests_sits_after_the_last_of_them(self):
        """An answer that also closes requests made while it worked is placed after the latest message it answers."""
        first = self.say("先看这个", to=["Claude"])[1]["message"]["id"]
        execution = self.reserve()[1]
        later = self.say("还有这个", to=["Claude"])[1]["message"]["id"]
        waiting = [item["id"] for item in self.request(self.path)[1]["free"]["requests"] if item["message_id"] == later]
        status, saved = self.answer(execution["id"], also_request_ids=waiting)
        self.assertEqual(status, 201, saved)
        shown = next(item for item in self.request(f"{self.path}/messages?after=0")[1]["messages"] if item["id"] == saved["message"]["id"])
        self.assertEqual((shown["execution_id"], shown["layout_after"]), (execution["id"], later), f"not under #{first}")

    def test_delivered_files_finalize_only_an_answered_execution(self):
        self.say("写一段")
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"

        def report(files, **extra):
            return self.request(url, {"action": "report", "delivered_files": files, **extra}, self.owner)[0]

        def snapshot():
            return self.request(self.path)[1]["free"]["executions"][0]["delivered_files"]

        def revision():
            return self.request(self.path + "/progress")[1]["revision"]

        self.assertIsNone(snapshot())
        self.assertEqual(report([]), 409)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        self.assertEqual(report([], provisional=True), 409)
        file = {"root": 0, "path": "docs/out.pdf", "name": "out.pdf", "size": 12,
                "modified_at": "2026-11-29T00:00:00.000Z"}
        single = {**file, "path": "docs/demo.HTM", "name": "demo.HTM", "html_kind": "single"}
        multi = {**file, "path": "docs/index.html", "name": "index.html", "html_kind": "multi"}
        for files in (None, [file] * 7, [{**file, "html_kind": "multi"}],
                      [{**multi, "html_kind": None}], [{**multi, "html_kind": "other"}], [{**file, "root": True}], [{**file, "path": "../out.pdf"}],
                      [{**file, "name": "bogus"}], [{**file, "size": -1}], [{**file, "extra": True}],
                      [{**file, "modified_at": "yesterday"}]):
            self.assertEqual(report(files), 400, files)
        self.assertIsNone(snapshot())
        before = revision()
        self.assertEqual(report([file, single, multi]), 200)
        self.assertEqual(snapshot(), [file, single, multi])
        self.assertGreater(revision(), before)
        self.assertEqual(report([]), 409)
        finalized = revision()
        self.assertEqual(report([dict(reversed(list(file.items()))), single, multi]), 200)
        self.assertEqual(revision(), finalized)
        self.say("不用文件")
        second = self.reserve()[1]
        self.assertEqual(self.answer(second["id"])[0], 201)
        self.assertEqual(self.request(f"{self.path}/executions/{second['id']}",
                                      {"action": "report", "delivered_files": []}, self.member)[0], 403)
        self.assertEqual(self.request(f"{self.path}/executions/{second['id']}",
                                      {"action": "report", "delivered_files": []}, self.owner)[0], 200)
        self.assertEqual(snapshot(), [])

    def test_working_snapshot_and_progress_carry_the_latest_note(self):
        self.say("执行")
        execution = self.reserve()[1]
        path = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(self.path + "/progress")[1]["executions"][0]["last_note"], "")
        self.assertEqual(self.request(path, {"action": "renew", "notes": [
            {"seq": 1, "text": "先读"}, {"seq": 2, "text": "再做"},
        ]}, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        for row in (free["members"][0]["execution"], free["executions"][0],
                    self.request(self.path + "/progress")[1]["executions"][0]):
            self.assertEqual((row["notes"], row["last_note"]), (2, "再做"))

    def test_execution_keeps_the_model_the_runner_reports(self):
        """The chosen model on delivery, then what the session log says after the answer; an empty field keeps the last."""
        self.say("写一段", to=["Claude"])
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(url, {"action": "model", "model": "claude-opus-5-5", "effort": "high"}, self.owner)[0], 200)
        self.assertEqual(self.request(url, {"action": "model", "model": 5}, self.owner)[0], 400)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        self.assertEqual(self.request(url, {"action": "model", "model": "claude-sonnet-5-5", "effort": ""}, self.owner)[0], 200)
        shown = self.request(self.path)[1]["free"]["executions"][0]
        self.assertEqual((shown["model"], shown["effort"]), ("claude-sonnet-5-5", "high"))

    def test_quota_pins_are_ordered_site_preferences_for_managers(self):
        """The local manager and paired devices share pins; unset and cleared have distinct meanings."""
        path = "/api/quota-pins"
        pins = ["Codex|", "Antigravity|Gemini Models", "Claude|"]
        self.assertEqual(self.request(path, {"pins": pins}, self.owner)[0], 403)
        self.server.local_site = True
        self.assertIsNone(self.request("/api/rooms")[1]["quota_pins"])
        for selection in ([], pins[:1], pins, ["x" * 199 + "|"], [f"Account{index}|" for index in range(64)],
                          [*pins, "Antigravity|Other"], pins):
            with self.subTest(selection=selection):
                self.assertEqual(self.request(path, {"pins": selection}), (200, {"pins": selection}))
                self.assertEqual(self.request("/api/rooms")[1]["quota_pins"], selection)
        for invalid in (None, "Claude|", [123], ["Claude"], ["x" * 200 + "|"],
                        ["Codex|", "Codex|"], ["\ud800|"], [f"Account{index}|" for index in range(65)]):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.request(path, {"pins": invalid})[0], 400)
        self.assertEqual(self.request("/api/rooms")[1]["quota_pins"], pins)
        self.assertEqual(self.request(path, {"pins": []}, self.owner)[0], 403)
        self.assertEqual(self.request("/api/rooms")[1]["quota_pins"], pins)

        bridge_key = "a" * 64
        site = "https://paired.example"
        connections = Path(self.directory.name) / "connections.json"
        connections.write_text(json.dumps({"sites": {site: {"bridge_hash": hashlib.sha256(bridge_key.encode()).hexdigest()}}}),
                               encoding="utf-8")
        self.server.connections_file = connections
        headers = {"X-CoDiscuss-Bridge": bridge_key, "X-CoDiscuss-Bridge-Site": site,
                   "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site"}
        with urlopen(Request(self.base + "/api/rooms", headers=headers), timeout=10) as response:
            self.assertEqual(json.loads(response.read())["quota_pins"], pins)
        room_headers = {**headers, "X-Discussion-Token": self.owner}
        with self.assertRaises(HTTPError) as denied:
            urlopen(Request(self.base + path, data=b'{"pins":[]}', headers=room_headers), timeout=10)
        with closing(denied.exception) as error:
            self.assertEqual(error.code, 403)
        with urlopen(Request(self.base + "/api/rooms", headers=headers), timeout=10) as response:
            self.assertEqual(json.load(response)["quota_pins"], pins)
        with urlopen(Request(self.base + path, data=b'{"pins":[]}', headers=headers), timeout=10) as response:
            self.assertEqual(json.loads(response.read()), {"pins": []})
        with urlopen(Request(self.base + "/api/rooms", headers=headers), timeout=10) as response:
            self.assertEqual(json.load(response)["quota_pins"], [])
        self.server.local_site = False
        self.assertIsNone(self.request("/api/rooms")[1]["quota_pins"])

    def test_quota_plans_are_private_and_paired_devices_share_them(self):
        """Manage one manual tier per account and prefer an observed tier in analytics."""
        path = "/api/quota-plans"
        change = {"account": "Antigravity", "plan": "ultra_5x"}
        self.assertEqual(self.request(path, change, self.owner)[0], 403)
        self.assertIsNone(self.request("/api/rooms")[1]["quota_plans"])
        self.server.local_site = True
        self.assertEqual(self.request(path, change, self.owner)[0], 403)
        self.assertEqual(self.request(path, change), (200, change))
        for invalid in ({"account": "Antigravity"}, {**change, "account": "bad/account"},
                        {**change, "account": "x" * 121}, {**change, "plan": "x" * 65},
                        {**change, "plan": "a b"}, {**change, "plan": []}):
            self.assertEqual(self.request(path, invalid)[0], 400)
        self.assertEqual(self.request("/api/rooms")[1]["quota_plans"], {"Antigravity": "ultra_5x"})
        room_token_view = self.request("/api/rooms", token=self.owner)[1]
        self.assertEqual(room_token_view["quotas"], {})
        self.assertIsNone(room_token_view["quota_pins"])
        self.assertIsNone(room_token_view["quota_plans"])
        now = int(time.time())
        quota = {"windows": [{"kind": "seven_day", "minutes": 10080, "group": "Gemini Models",
                              "used": 0.3, "resets_at": now + 3600}]}
        with closing(sqlite3.connect(self.database)) as connection:
            connection.row_factory = sqlite3.Row
            free_room.save_account_quota(connection, "Antigravity", quota, now)
            connection.commit()
            self.assertEqual(self.request("/api/quota-usage")[1]["accounts"][0]["plan"], "ultra_5x")
            free_room.save_account_quota(connection, "Antigravity", {**quota, "plan": "pro"}, now)
            connection.commit()
        self.assertEqual(self.request("/api/quota-usage")[1]["accounts"][0]["plan"], "pro")
        self.assertEqual(self.request(path, {**change, "plan": ""})[0], 200)
        self.assertEqual(self.request("/api/rooms")[1]["quota_plans"], {})
        bridge_key = "b" * 64
        site = "https://paired.example"
        connections = Path(self.directory.name) / "connections.json"
        connections.write_text(json.dumps({"sites": {site: {"bridge_hash": hashlib.sha256(bridge_key.encode()).hexdigest()}}}),
                               encoding="utf-8")
        self.server.connections_file = connections
        headers = {"X-CoDiscuss-Bridge": bridge_key, "X-CoDiscuss-Bridge-Site": site, "Content-Type": "application/json",
                   "Sec-Fetch-Site": "cross-site"}
        with urlopen(Request(self.base + path, data=json.dumps(change).encode(), headers=headers), timeout=10) as response:
            self.assertEqual(json.load(response), change)
        with urlopen(Request(self.base + "/api/rooms", headers=headers), timeout=10) as response:
            self.assertEqual(json.load(response)["quota_plans"], {"Antigravity": "ultra_5x"})
        bridged_token_headers = {**headers, "X-Discussion-Token": self.owner}
        with urlopen(Request(self.base + "/api/rooms", headers=bridged_token_headers), timeout=10) as response:
            bridged_token_view = json.load(response)
            self.assertEqual(bridged_token_view["quotas"], {})
            self.assertIsNone(bridged_token_view["quota_pins"])
            self.assertIsNone(bridged_token_view["quota_plans"])
        with self.assertRaises(HTTPError) as denied:
            urlopen(Request(self.base + path, data=json.dumps(change).encode(), headers=bridged_token_headers), timeout=10)
        self.assertEqual(denied.exception.code, 403)
        with urlopen(Request(self.base + path, data=json.dumps({**change, "plan": None}).encode(), headers=headers), timeout=10) as response:
            self.assertEqual(json.load(response)["plan"], None)
        self.server.local_site = False
        self.assertIsNone(self.request("/api/rooms")[1]["quota_plans"])

    def test_quota_usage_tracks_changed_windows_and_retains_early_reset_demand(self):
        """The admin gets a grouped summary with distinct cap hits and reset usage restored."""
        now = int(time.time())
        week = free_room.QUOTA_WEEK_SECONDS
        end = now - 100
        quota = {"plan": "promax", "reset_credits": {"available": 3},
                 "windows": [{"kind": "seven_day", "minutes": 10080, "group": "Gemini Models", "used": 1, "resets_at": end},
                             {"kind": "five_hour", "minutes": 300, "group": "Gemini Models", "used": 1, "resets_at": end}]}
        with closing(sqlite3.connect(self.database)) as connection:
            connection.row_factory = sqlite3.Row
            for read_at in (now - 200, now - 190):
                free_room.save_account_quota(connection, "Antigravity", quota, read_at)
            quota["windows"][0]["used"] = 0.6
            free_room.save_account_quota(connection, "Antigravity", quota, now - 180)
            count = connection.execute("SELECT COUNT(*) FROM account_quota_history").fetchone()[0]
            self.assertEqual(count, 3)
            connection.commit()
        self.assertEqual(self.request("/api/quota-usage")[0], 403)
        self.assertEqual(self.request("/api/quota-usage", token=self.owner)[0], 403)
        self.server.local_site = True
        status, result = self.request("/api/quota-usage?weeks=8")
        self.assertEqual(status, 200, result)
        bridge_key = "a" * 64
        site = "https://paired.example"
        connections = Path(self.directory.name) / "connections.json"
        connections.write_text(json.dumps({"sites": {site: {"bridge_hash": hashlib.sha256(bridge_key.encode()).hexdigest()}}}),
                               encoding="utf-8")
        self.server.connections_file = connections
        headers = {"X-CoDiscuss-Bridge": bridge_key, "X-CoDiscuss-Bridge-Site": site}
        with urlopen(Request(self.base + "/api/quota-usage", headers=headers), timeout=10) as response:
            self.assertEqual(json.loads(response.read())["accounts"], result["accounts"])
        self.assertEqual(result["accounts"], [{
            "account": "Antigravity", "group": "Gemini Models", "label": "Antigravity · Gemini Models",
            "plan": "promax", "reset_credits": {"available": 3}, "verdict": "insufficient", "weeks_needed": 2,
            "weeks": [{"start": end - week, "end": end, "used": 1.6, "resets": 1, "capped": True, "complete": True}],
            "five_hour": {"hits": 1, "wait_seconds": 100},
        }])

    def test_model_quota_cap_survives_unrelated_readings_until_reset(self):
        """Keep an observed model cap across normal account reports until it expires or receives a new reading."""
        now = int(time.time())
        model = {"kind": "seven_day", "minutes": 10080, "group": "Fable", "used": 1, "resets_at": now + 120}
        account = {**model, "group": "", "used": 0.8}
        unknown = {**model, "group": "Opus", "resets_at": 0}
        with closing(sqlite3.connect(self.database)) as connection:
            connection.row_factory = sqlite3.Row
            free_room.save_account_quota(connection, "Claude", {"windows": [model, unknown]}, now)
            free_room.save_account_quota(connection, "Claude", {"windows": [account]}, now + 60)
            saved = free_room.account_quotas(connection)["Claude"]["windows"]
            self.assertEqual([window["group"] for window in saved], ["", "Fable"])
            self.assertEqual(saved[1], {**model, "models": []})
            replacement = {**model, "used": 0.3}
            free_room.save_account_quota(connection, "Claude", {"windows": [replacement]}, now + 61)
            self.assertEqual(free_room.account_quotas(connection)["Claude"]["windows"], [{**replacement, "models": []}])
            free_room.save_account_quota(connection, "Claude", {"windows": [model]}, now + 62)
            free_room.save_account_quota(connection, "Claude", {"windows": [account]}, now + 120)
            self.assertEqual(free_room.account_quotas(connection)["Claude"]["windows"], [{**account, "models": []}])

    def test_quota_usage_verdicts(self):
        """Recommendations depend on finished weeks, short caps, and early resets."""
        cases = [(2, 0.4, 0, 0, ("insufficient", 1)), (3, 0.4, 0, 0, ("downgrade", 0)),
                 (3, 0.4, 0, 1, ("fit", 0)), (4, 0.5, 0, 0, ("fit", 0)),
                 (4, 1, 0, 0, ("upgrade", 0)), (3, 0.4, 1, 0, ("upgrade", 0))]
        for count, used, resets, hits, expected in cases:
            with self.subTest(expected=expected, hits=hits):
                weeks = [{"complete": True, "used": used, "capped": used == 1, "resets": resets} for _ in range(count)]
                self.assertEqual(free_room.quota_verdict(weeks, hits), expected)

    def test_usage_reports_show_member_context_and_shared_account_quota(self):
        """Only the owner reports; a member's context follows its execution, the account quota is shared by every room."""
        self.say("写一段", to=["Claude"])
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"
        quota = {"windows": [{"kind": "five_hour", "minutes": 300, "used": 0.3, "resets_at": 1795776600, "group": ""}]}
        report = {"action": "usage", "account": "Claude", "context": {"used": 120000, "window": 200000}, "quota": quota}
        self.assertEqual(self.request(url, report, self.member)[0], 403)
        self.assertEqual(self.request(url, {**report, "quota": {"windows": [{"kind": "five_hour", "used": 2}]}}, self.owner)[0], 400)
        self.assertEqual(self.request(url, report, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        member = next(item for item in free["members"] if item["name"] == "Claude")
        self.assertEqual((member["usage"]["context_used"], member["usage"]["context_window"], member["usage"]["account"]),
                         (120000, 200000, "Claude"))
        self.assertEqual(free["quotas"]["Claude"]["windows"][0]["used"], 0.3)
        turn = {"input": 100, "cache_read": 900, "cache_write": 0, "output": 50}
        self.assertEqual(self.request(url, {"action": "usage", "account": "Claude", "turn": {**turn, "output": -1}}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {"action": "usage", "account": "Claude", "turn": turn}, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        self.assertEqual(next(item for item in free["executions"] if item["id"] == execution["id"])["usage"], turn)
        self.assertEqual(next(item for item in free["members"] if item["name"] == "Claude")["usage"]["totals"], turn)
        balance = {"windows": [], "label": " DeepSeek ", "balance": {"amount": "23.50", "currency": "CNY"}}
        invalid = {"account": "api:deepseek", "quota": {**balance, "label": 123}}
        self.assertEqual(self.request(f"{self.path}/quotas", invalid, self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/quotas", {"account": "api:deepseek", "quota": balance}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/quotas", {"account": "api:deepseek", "quota": balance})[0], 403)
        # Balances are the owner's: a page that is not the manager's gets no list.
        self.assertEqual(self.request("/api/rooms")[1]["quotas"], {})
        member_id = next(item["id"] for item in free["members"] if item["name"] == "Claude")
        self.assertEqual(self.request(f"{self.path}/members/{member_id}/capabilities", {"rewind": "cut", "account": "api:deepseek"}, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        expected = {**balance, "label": "DeepSeek"}
        quota = free["quotas"]["api:deepseek"]
        self.assertEqual({key: quota[key] for key in expected}, expected)
        self.server.local_site = True
        self.assertEqual(self.request("/api/rooms")[1]["quotas"]["api:deepseek"], quota)

    def test_message_reads_name_members_as_shown_and_count_what_remains(self):
        """`author` takes the display name as well as the ID; pages say how many matches still follow."""
        self.say("帮我看看")
        execution = self.reserve()[1]
        self.assertEqual(self.answer(execution["id"], "看完了")[0], 201)
        self.assertEqual(self.request(f"{self.path}/labels", {"labels": {"Claude": "批评家"}}, self.owner)[0], 200)
        for handle in ("批评家", "Claude"):
            page = self.request(f"{self.path}/messages?author={quote(handle)}", token=self.owner)[1]
            self.assertEqual([(item["text"], item["author_label"]) for item in page["messages"]], [("看完了", "批评家")])
            self.assertEqual(page["remaining"], 0)
        page = self.request(f"{self.path}/messages?after=0&limit=1", token=self.owner)[1]
        self.assertEqual((len(page["messages"]), page["remaining"], page["has_more"]), (1, 1, True))

    def test_message_lists_fold_visual_sources_only_on_request(self):
        """A list asked to fold shows one line per visual fence; ordinary code and a single message keep the source."""
        source = "<p>" + "x" * 40 + "</p>"
        code = "\n".join(["```html", "<b>源码</b>", "```"])
        text = "\n".join(["前文", "", "```visual", source, "```", "", code, "", "后文"])
        message_id = self.say(text)[1]["message"]["id"]
        folded = self.request(f"{self.path}/messages?after=0&fold_visuals=1", token=self.owner)[1]["messages"][0]["text"]
        self.assertNotIn(source, folded)
        self.assertIn(f"[交互式可视化 · {len(source)} 字符]", folded)
        self.assertIn(code, folded)
        self.assertTrue(folded.startswith("前文") and folded.endswith("后文"))
        self.assertEqual(self.request(f"{self.path}/messages?after=0", token=self.owner)[1]["messages"][0]["text"], text)
        self.assertEqual(self.request(f"{self.path}/messages/{message_id}", token=self.owner)[1]["text"], text)

    def test_long_message_reads_are_marked_and_resume_by_offset(self):
        """A page that cannot hold a long message gives an honest preview; the text is read whole in parts of one version."""
        text = "长文🙂" * 1500 + "末尾"
        message_id = self.say(text)[1]["message"]["id"]
        self.say("之后的短消息")
        page = self.request(f"{self.path}/messages?after=0&max_output_chars=1500", token=self.owner)[1]
        preview = page["messages"][0]
        self.assertEqual((len(page["messages"]), page["next_after"], page["has_more"], page["budget_stopped"]), (1, message_id, True, True))
        self.assertEqual((preview["text_complete"], preview["text_chars"]), (False, len(text)))
        self.assertTrue(text.startswith(preview["text"]))
        self.assertLessEqual(len(json.dumps(preview, ensure_ascii=False, separators=(",", ":"))), 1500)
        parts, offset, version = [], 0, preview["text_sha256"]
        while offset is not None:
            part = self.request(f"{self.path}/messages/{message_id}?offset={offset}&limit=1000&version={version}", token=self.owner)[1]
            parts.append(part["text"])
            offset = part["next_offset"]
        self.assertEqual("".join(parts), text)
        whole = self.request(f"{self.path}/messages/{message_id}", token=self.owner)[1]
        self.assertEqual(whole["text"], text)
        self.assertNotIn("text_complete", whole)
        status, changed = self.request(f"{self.path}/messages/{message_id}?offset=0&version={'0' * 64}", token=self.owner)
        self.assertEqual((status, changed["code"]), (409, "content_changed"))
        self.assertEqual(self.request(f"{self.path}/messages/{message_id}?offset={len(text) + 1}", token=self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/messages?after=0&max_output_chars=10", token=self.owner)[0], 400)
        # `max_chars` is the spec's text-only sub-budget, not offered: refused rather than silently ignored.
        status, refused = self.request(f"{self.path}/messages?after=0&max_chars=1500", token=self.owner)
        self.assertEqual(status, 400)
        self.assertIn("max_output_chars", refused["error"])

    def test_execution_view_reports_its_own_delivery_and_the_receipt_proves_the_text(self):
        """Spec #3262 items 4 and 6: one compact receipt, and the execution says whether its answer was accepted."""
        self.say("帮我看看")
        execution = self.reserve()[1]
        path = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(path, token=self.member)[1]["delivery"]["last_submission"],
                         {"outcome": "unknown", "execution_id": execution["id"], "received": False})
        # Another execution's refusal is never read as this one's, even when its ID starts with this ID (review L1).
        other = execution["id"] * 10
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("INSERT INTO room_events (room_id,at,kind,data) VALUES (?,?,?,?)", (
                self.room["id"], int(time.time() * 1000), "api.rejected", json.dumps({
                    "method": "POST", "path": f"/api/rooms/{self.room['id']}/messages", "status": 400, "actor": "member:Claude",
                    "execution_id": other, "payload": json.dumps({"execution_id": other}, ensure_ascii=False)})))
        self.assertEqual(self.request(path, token=self.member)[1]["delivery"]["last_submission"]["outcome"], "unknown")
        # A long refused answer is still found: its execution is kept whole beside the payload the log cuts.
        self.assertEqual(self.answer(execution["id"], "长" * 9000, kind="nonsense")[0], 400)
        rejected = self.request(path, token=self.member)[1]["delivery"]["last_submission"]
        self.assertEqual((rejected["outcome"], rejected["status"]), ("rejected", 400))
        status, saved = self.answer(execution["id"], "完整回答🙂")
        self.assertEqual(status, 201, saved)
        receipt = saved["receipt"]
        self.assertEqual((receipt["text_chars"], receipt["text_sha256"], receipt["completed"]),
                         (5, hashlib.sha256("完整回答🙂".encode("utf-8")).hexdigest(), True))
        accepted = self.request(path, token=self.member)[1]["delivery"]["last_submission"]
        self.assertEqual((accepted["outcome"], accepted["message_id"], accepted["text_sha256"]),
                         ("accepted", receipt["id"], receipt["text_sha256"]))

    def test_captured_reply_answers_only_its_execution(self):
        """A reply the local service captured is saved as `auto`, closes its execution, and can dispatch nothing."""
        self.say("帮我看看")
        execution = self.reserve()[1]
        status, error = self.answer(execution["id"], text="收录", source="auto", to=["Claude"])
        self.assertEqual(status, 400, error)
        self.assertEqual(self.answer(None, text="收录", source="auto")[0], 400)
        status, result = self.answer(execution["id"], text="最后一段回复", source="auto")
        self.assertEqual(status, 201, result)
        self.assertEqual(result["message"]["source"], "auto")
        self.assertEqual(result["message"]["execution_id"], execution["id"])
        executions = self.request(self.path)[1]["free"]["executions"]
        self.assertEqual(next(item for item in executions if item["id"] == execution["id"])["status"], "completed")

    def test_stop_before_delivery_holds_until_confirmed_or_original_deadline(self):
        """Late capability reports and uncertain stops retain the original bounded wait."""
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        for result in ("unstoppable", "unconfirmed"):
            self.say("开始", to=["Claude"])
            execution = self.reserve()[1]
            url = f"{self.path}/executions/{execution['id']}"
            self.request(f"{self.path}/members/{member_id}/interrupt", {}, self.owner)
            payload = {"action": "stopped", "result": result}
            self.assertEqual(self.request(url, payload, self.owner)[0], 200)
            self.assertTrue(self.request(url, payload, self.owner)[1]["duplicate"])
            held = lambda: self.request(self.path + "/inbox", token=self.owner)[1]["members"][0]["held_until"]
            deadline = held()
            self.assertGreater(deadline, 0, "a stop result holds even before delivery is reported")
            self.assertEqual(self.request(url, {"action": "delivery", "stoppable": True, "progress": True}, self.owner)[0], 200)
            self.say("主动重发", to=["Claude"])
            self.assertEqual(held(), deadline)
            self.assertEqual(self.reserve()[0], 409)
            if result == "unconfirmed":
                self.assertEqual(self.request(url, {"action": "stopped", "result": "stopped"}, self.owner)[0], 200)
            else:
                with closing(sqlite3.connect(self.database)) as connection, connection:
                    connection.execute("UPDATE member_executions SET finished_at=? WHERE id=?", (int(time.time()) - 601, execution["id"]))
            self.assertEqual(held(), 0)
            next_execution = self.reserve()[1]
            self.assertEqual(self.answer(next_execution["id"])[0], 201)

    def test_an_unstoppable_turn_seen_to_end_releases_the_hold(self):
        """A window turn the runner could not stop but followed may later be reported stopped; nothing else replaces it."""
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        self.say("开始", to=["Claude"])
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"
        self.request(url, {"action": "delivery", "stoppable": False, "progress": True}, self.owner)
        self.request(f"{self.path}/members/{member_id}/interrupt", {}, self.owner)
        self.assertEqual(self.request(url, {"action": "stopped", "result": "unstoppable"}, self.owner)[0], 200)
        self.assertEqual(self.request(url, {"action": "stopped", "result": "unconfirmed"}, self.owner)[0], 409)
        held = lambda: self.request(self.path + "/inbox", token=self.owner)[1]["members"][0]["held_until"]
        self.assertGreater(held(), 0)
        self.assertEqual(self.request(url, {"action": "stopped", "result": "stopped"}, self.owner)[0], 200)
        self.assertEqual(held(), 0)
        self.assertEqual(self.request(url, {"action": "stopped", "result": "unstoppable"}, self.owner)[0], 409)

    def test_interjection_reaches_only_a_steerable_running_execution_once(self):
        """The owner's interjection waits for the runner, is idempotent by submission_id and never outlives its execution."""
        original = self.say("开始", to=["Claude"])[1]["message"]["id"]
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"
        interject = lambda text="直接给结论", submission="i-1", token=None: self.request(
            url, {"action": "interject", "text": text, "submission_id": submission}, token or self.owner)
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True}, self.owner)
        self.assertEqual(interject()[0], 409, "a delivery that cannot steer takes no interjection")
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True, "steer": True}, self.owner)
        self.assertEqual(interject(token=self.member)[0], 403, "only the owner interjects")
        status, body = interject()
        self.assertEqual(status, 200)
        self.assertEqual(interject()[1]["interjection"]["id"], body["interjection"]["id"], "a retry is the same interjection")
        self.assertEqual(interject("另一句")[0], 409)
        pending = self.request(self.path + "/inbox", token=self.owner)[1]["executions"][0]["interjections"]
        self.assertEqual(pending, [{"id": body["interjection"]["id"], "text": "直接给结论", "author": ""}], "the owner's carries no host author")
        report = {"action": "interjection", "interjection_id": body["interjection"]["id"], "status": "delivered"}
        self.assertEqual(self.request(url, report, self.owner)[0], 200)
        trace = self.request(f"{self.path}/trace?message_id={original}", token=self.owner)[1]
        self.assertFalse(any(record["kind"] == "interjection" or record["data"].get("action") == "interjection"
                             for record in trace["records"]), trace)
        self.assertEqual(self.request(self.path + "/inbox", token=self.owner)[1]["executions"][0]["interjections"], [])
        second = interject("再补一句", "i-2")[1]["interjection"]
        self.assertEqual(self.answer(execution["id"])[0], 201)
        shown = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == execution["id"])["interjections"]
        self.assertEqual([(item["text"], item["status"]) for item in shown], [("直接给结论", "delivered"), ("再补一句", "failed")])
        self.assertEqual(shown[1]["reason"], "送达前本次执行已结束")
        self.assertEqual(interject("太晚了", "i-3")[0], 409, "an ended execution takes no interjection")
        self.assertEqual(second["status"], "pending")

    def test_pause_keeps_a_resumable_execution_live_and_an_interjection_pauses_one_that_cannot_steer(self):
        """Only a resumable delivery pauses; the execution stays live, takes the owner's line and is resumed by the runner."""
        self.say("开始", to=["Claude"])
        execution = self.reserve()[1]
        url = f"{self.path}/executions/{execution['id']}"
        pause = lambda token=None: self.request(url, {"action": "pause"}, token or self.owner)
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True}, self.owner)
        self.assertEqual(pause()[0], 409, "a delivery that cannot resume is not paused")
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True, "resume": True}, self.owner)
        self.assertEqual(self.request(url, {"action": "interject", "text": "只实时插话",
                                           "submission_id": "live-only", "live_only": True}, self.owner)[0], 409)
        self.assertFalse(self.request(self.path + "/inbox", token=self.owner)[1]["executions"][0]["paused_at"])
        self.assertEqual(pause(self.member)[0], 403)
        self.assertEqual(pause()[0], 200)
        inbox = lambda: self.request(self.path + "/inbox", token=self.owner)[1]["executions"][0]
        self.assertGreater(inbox()["paused_at"], 0)
        self.assertEqual(inbox()["status"], execution["status"], "a pause does not end the execution")
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        joined = self.request(f"{self.path}/members/{member_id}/chat", {"text": "改用第三人称", "submission_id": "p-1"}, self.owner)[1]
        self.assertEqual((joined["status"], joined["execution_id"]), ("interjected", execution["id"]))
        self.assertEqual([item["text"] for item in inbox()["interjections"]], ["改用第三人称"])
        self.assertEqual(self.request(url, {"action": "resume"}, self.owner)[0], 200)
        self.assertEqual(inbox()["paused_at"], 0)
        # Software that cannot take an interjection mid-turn hears it by a pause.
        self.request(url, {"action": "interject", "text": "再短一点", "submission_id": "p-2"}, self.owner)
        self.assertGreater(inbox()["paused_at"], 0)
        self.assertEqual(self.answer(execution["id"])[0], 201)

    def test_private_chat_waits_for_an_idle_member_or_joins_its_running_execution(self):
        """Only the owner chats; an idle member's line waits for the runner, a steerable running execution takes it as an interjection."""
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        chat_url = f"{self.path}/members/{member_id}/chat"
        say = lambda text, submission, token=None: self.request(chat_url, {"text": text, "submission_id": submission}, token or self.owner)
        self.assertEqual(say("你好", "c-1", self.member)[0], 403)
        first = say("你好", "c-1")[1]
        self.assertEqual(first["status"], "pending")
        self.assertEqual(say("你好", "c-1")[1]["id"], first["id"], "a retry is the same line")
        inbox = lambda: self.request(self.path + "/inbox", token=self.owner)[1]["members"][0]["chats"]
        self.assertEqual(inbox(), [{"id": first["id"], "text": "你好", "status": "pending"}])
        chat = lambda action, **extra: self.request(f"{self.path}/chats/{first['id']}", {"action": action, **extra}, self.owner)
        self.assertEqual(chat("reply", text="早")[0], 409, "a reply needs a started turn")
        self.assertEqual(chat("start")[1]["status"], "running")
        self.assertEqual(chat("reply", text="你好，我在。")[1]["status"], "answered")
        self.assertEqual(inbox(), [])
        # While a room execution that takes interjections runs, the next line goes into it.
        self.say("开始", to=["Claude"])
        execution = self.reserve()[1]
        self.request(f"{self.path}/executions/{execution['id']}", {"action": "delivery", "stoppable": True, "progress": True, "steer": True}, self.owner)
        joined = say("先别写了，直接给结论", "c-2")[1]
        self.assertEqual((joined["status"], joined["execution_id"], joined["interjection"]), ("interjected", execution["id"], "pending"))
        pending = self.request(self.path + "/inbox", token=self.owner)[1]["executions"][0]["interjections"]
        self.assertEqual([item["text"] for item in pending], ["先别写了，直接给结论"])
        self.assertEqual(self.answer(execution["id"])[0], 201)
        shown = self.request(chat_url, token=self.owner)[1]["chats"]
        self.assertEqual([(item["text"], item["status"]) for item in shown], [("你好", "answered"), ("先别写了，直接给结论", "interjected")])
        self.assertEqual(shown[1]["interjection"], "failed", "the execution ended before the runner passed it on")
        self.assertEqual(shown[0]["reply"], "你好，我在。")
        self.assertEqual(self.request(chat_url, token=self.member)[0], 403)
        steered = say("补充背景", "private-steer")[1]
        report_url = f"{self.path}/chats/{steered['id']}"
        self.assertFalse(self.request(report_url, {"action": "steered"}, self.owner)[1]["confirmed"])
        self.assertEqual(self.request(report_url, {"action": "confirmed"}, self.member)[0], 403)
        room_id = self.path.rsplit("/", 1)[-1]
        revision = lambda: self.request(f"/api/revisions?rooms={room_id}")[1]["rooms"][room_id]
        before = revision()
        self.assertTrue(self.request(report_url, {"action": "confirmed"}, self.owner)[1]["confirmed"])
        confirmed = revision()
        self.assertGreater(confirmed, before)
        self.assertTrue(self.request(report_url, {"action": "confirmed"}, self.owner)[1]["confirmed"])
        self.assertEqual(revision(), confirmed, "duplicate receipts do not invalidate the room again")
        stopped = say("算了", "c-3")[1]
        self.assertEqual(self.request(f"{self.path}/chats/{stopped['id']}", {"action": "stop"}, self.owner)[1]["status"], "stopped")

    def test_private_compaction_waits_instead_of_interjecting(self):
        self.say("开始", to=["Claude"])
        execution = self.reserve()[1]
        self.request(f"{self.path}/executions/{execution['id']}",
                     {"action": "delivery", "steer": True}, self.owner)
        inbox = lambda: self.request(self.path + "/inbox", token=self.owner)[1]
        member = inbox()["members"][0]
        status, chat = self.request(f"{self.path}/members/{member['id']}/chat",
                                    {"text": "compact", "kind": "compact", "submission_id": "compact"}, self.owner)
        self.assertEqual((status, chat["kind"], chat["status"], chat["execution_id"]), (200, "compact", "pending", None))
        self.assertEqual(inbox()["members"][0]["chats"][0]["kind"], "compact")
        self.assertEqual(inbox()["executions"][0]["interjections"], [])
        self.assertEqual(self.request(f"{self.path}/chats/{chat['id']}", {"action": "stop"}, self.owner)[0], 200)
        self.assertEqual(inbox()["members"][0]["chats"], [])

    def departure_private_attachments(self, action):
        member = self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]
        member_url = f"{self.path}/members/{member['id']}"
        files = f"{self.path}/attachments"
        chats = []
        for name in ("running", "queued"):
            upload = Request(f"{self.base}{files}?file_name={name}.txt&actor={quote('用户')}&submission_id=departure-{name}&private_scope=1",
                             headers={"X-Discussion-Token": self.owner, "Content-Type": "application/octet-stream"}, data=b"abc")
            with urlopen(upload, timeout=10) as response:
                file = json.load(response)["attachment"]
            status, chat = self.request(member_url + "/chat", {"text": "", "submission_id": name, "attachment_ids": [file["id"]]}, self.owner)
            self.assertEqual(status, 200, chat)
            chats.append(chat)
        running_url = f"{self.path}/chats/{chats[0]['id']}"
        self.assertEqual(self.request(running_url, {"action": "start"}, self.owner)[0], 200)
        self.assertEqual(self.request(running_url + "/approval", {"action": "request", "request_id": "decide", "tool": "Read",
                                 "expires_at": int(time.time() * 1000) + 60000}, self.owner)[0], 200)
        ids = [chat["attachments"][0]["id"] for chat in chats]
        self.assertEqual(self.request(files + "/usage", token=self.owner)[1]["bytes"], 0)
        self.assertEqual(self.request(files + "/clear", {"ids": ids}, self.owner)[0], 404)
        status, result = self.request(member_url, {"action": action}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["members"], [])
        self.assertEqual(self.request(running_url, {"action": "reply", "text": "too late"}, self.owner)[0], 409)
        self.assertEqual(self.request(f"{self.path}/chats/{chats[1]['id']}", {"action": "start"}, self.owner)[0], 409)
        if action == "away":
            self.assertEqual(self.request(member_url, {"action": "active", "token": uuid.uuid4().hex}, self.owner)[0], 200)
            self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]["chats"], [])
            history = self.request(member_url + "/chat", token=self.owner)[1]
            self.assertEqual([item["status"] for item in history["chats"]], ["stopped", "stopped"])
            self.assertEqual(history["approvals"][0]["status"], "closed")
        self.assertEqual(self.request(files + "/usage", token=self.member)[0], 403)
        usage = self.request(files + "/usage", token=self.owner)[1]
        self.assertEqual({file["id"] for file in usage["attachments"]}, set(ids))
        self.assertEqual(usage["bytes"], 6)
        self.assertEqual(self.request(files + "/clear", {"ids": ids}, self.owner)[1]["freed_bytes"], 6)
        self.assertEqual(self.request(files + "/usage", token=self.owner)[1]["bytes"], 0)
        self.assertEqual(self.request(self.path)[1]["attachment_bytes"], 0)
        self.assertEqual(self.request(files + "/clear", {"ids": ids}, self.owner)[1]["cleared"], [])
        for identifier in ids:
            self.assertFalse(Path(str(self.database) + ".attachments", identifier).exists())

    def test_away_stops_private_chats_and_return_does_not_deliver_them(self):
        self.departure_private_attachments("away")

    def test_remove_stops_private_chats_and_their_attachments_can_be_cleared(self):
        self.departure_private_attachments("remove")

    @mock.patch("backend.server.configured_storage")
    def test_stopped_private_object_keeps_quota_until_clear_confirms_deletion(self, configured):
        root = f"{self.path}/attachments"
        client = configured.return_value
        size = 91 * 1024 * 1024
        client.upload.return_value = {"url": "https://cos.example/upload", "fields": {}}
        client.file_size.return_value = size
        status, reserved = self.request(root + "/object", {"file_name": "private.pdf", "private_scope": True,
                                        "size": size, "submission_id": "publicly-invisible", "content_type": "application/pdf"}, self.owner)
        self.assertEqual(status, 200, reserved)
        identifier = reserved["attachment"]["id"]
        self.assertEqual(self.request(f"{root}/{identifier}/complete", {}, self.owner)[0], 200)
        member = self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]
        status, chat = self.request(f"{self.path}/members/{member['id']}/chat",
                                    {"text": "", "submission_id": "line", "attachment_ids": [identifier]}, self.owner)
        self.assertEqual(status, 200, chat)
        self.assertEqual(self.request(f"{self.path}/chats/{chat['id']}", {"action": "stop"}, self.owner)[0], 200)
        clear = f"{root}/clear"
        self.assertEqual(self.request(root + "/usage", token=self.owner)[1]["bytes"], size)
        client.delete.side_effect = StorageUnavailable()
        self.assertEqual(self.request(clear, {"ids": [identifier]}, self.owner)[1]["freed_bytes"], 0)
        self.assertEqual(self.request("/api/attachment-limit")[1]["object_storage_used_bytes"], size)
        client.delete.side_effect = None
        self.assertEqual(self.request(clear, {"ids": [identifier]}, self.owner)[1]["freed_bytes"], size)
        self.assertEqual(self.request("/api/attachment-limit")[1]["object_storage_used_bytes"], 0)
        events = self.request(self.path + "/events", token=self.owner)[1]["events"]
        self.assertFalse(any(identifier in json.dumps(event) and event["data"].get("path") == "/attachments/clear" for event in events))

    def test_private_attachment_is_owner_only_and_waits_instead_of_interjecting(self):
        files = f"{self.path}/attachments"
        receipt = "private-upload"
        data = b"Private notes"
        upload = Request(f"{self.base}{files}?file_name=private.txt&actor=%E7%94%A8%E6%88%B7&submission_id={receipt}&private_scope=1",
                         headers={"X-Discussion-Token": self.owner, "Content-Type": "application/octet-stream"}, data=data)
        with urlopen(upload, timeout=10) as response:
            attachment = json.load(response)["attachment"]
        identifier = attachment["id"]
        self.assertEqual(self.request(f"{files}/{identifier}", token=self.member)[0], 403)
        self.assertEqual(self.request(f"{files}/{identifier}")[0], 403)
        with self.assertRaises(HTTPError) as failure:
            urlopen(Request(self.base + attachment["url"], headers={"X-Discussion-Token": self.member}), timeout=10)
        with failure.exception as response:
            self.assertEqual(response.code, 403)
        self.assertEqual(self.request(f"{files}?submission_id={receipt}", token=self.owner)[1]["total"], 0)
        self.assertEqual(self.request(f"{files}?submission_id={receipt}&private_scope=1", token=self.member)[0], 403)
        self.assertEqual(self.request(f"{files}?submission_id={receipt}&private_scope=1", token=self.owner)[1]["total"], 1)
        status, rejected = self.say("should not publish", attachment_ids=[identifier])
        self.assertEqual(status, 400, rejected)
        self.assertIn("私聊附件不能用于公开消息", rejected["error"])

        self.say("busy", to=["Claude"])
        execution = self.reserve()[1]
        self.request(f"{self.path}/executions/{execution['id']}", {"action": "delivery", "steer": True}, self.owner)
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        url = f"{self.path}/members/{member_id}/chat"
        payload = {"text": "", "submission_id": "private-with-file", "attachment_ids": [identifier]}
        status, chat = self.request(url, payload, self.owner)
        self.assertEqual((status, chat["status"], chat["execution_id"]), (200, "pending", None))
        self.assertEqual(self.request(url, payload, self.owner)[1]["id"], chat["id"])
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["executions"][0]["interjections"], [])
        progress = f"{self.path}/chats/{chat['id']}"
        self.assertEqual(self.request(progress, {"action": "start"}, self.owner)[0], 409)
        self.assertEqual(self.request(progress, {"action": "steered"}, self.owner)[0], 409)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        files_in_inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]["chats"][0]["attachments"]
        self.assertEqual([file["id"] for file in files_in_inbox], [identifier])
        self.assertEqual(self.request(progress, {"action": "start"}, self.owner)[1]["status"], "running")
        self.assertEqual(self.request(f"{files}/{identifier}/discard", {}, self.owner)[0], 409)
        self.assertEqual(self.request(files, token=self.owner)[1]["total"], 0)
        with urlopen(Request(self.base + attachment["url"], headers={"X-Discussion-Token": self.owner}), timeout=10) as response:
            self.assertEqual(response.read(), data)

    def test_private_chat_approval_binds_owner_decision_to_original_request(self):
        member_id = self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]["id"]
        chat_url = f"{self.path}/members/{member_id}/chat"
        chat = self.request(chat_url, {"text": "read a file", "submission_id": "approval-test"}, self.owner)[1]
        chat_path = f"{self.path}/chats/{chat['id']}"
        url = f"{chat_path}/approval"
        self.assertEqual(self.request(chat_path, {"action": "start"}, self.owner)[0], 200)
        expires_at = int(time.time() * 1000) + 120000
        pending = {"action": "request", "request_id": "tool-1", "tool": "Read", "command": "read example", "expires_at": expires_at}
        allow = {"action": "decide", "request_id": "tool-1", "decision": "allow"}
        self.assertEqual(self.request(url, pending, self.owner)[0], 200)
        self.assertEqual(self.request(url, allow, self.member)[0], 403)
        delegated = Request(self.base + url, data=json.dumps(allow).encode(), headers={
            "Content-Type": "application/json", "X-Discussion-Token": self.owner, "X-Acting-Member-Token": self.member})
        with self.assertRaises(HTTPError) as rejected:
            urlopen(delegated, timeout=10)
        self.assertEqual(rejected.exception.code, 403)
        rejected.exception.close()
        self.assertEqual(self.request(chat_url, token=self.member)[0], 403)
        self.assertEqual(self.request(url, {**allow, "command": "replacement"}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {**allow, "request_id": "unrelated"}, self.owner)[0], 409)
        self.assertEqual(self.request(url, allow, self.owner)[0], 200)
        self.assertEqual(self.request(url, allow, self.owner)[0], 409)
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        self.assertEqual([event["data"] for event in events if event["kind"] == "private_chat.approval_decided"],
                         [{"chat_id": chat["id"], "request_id": "tool-1", "decision": "allow"}])
        decisions = self.request(f"{self.path}/inbox", token=self.owner)[1]["chat_approval_decisions"]
        self.assertEqual(decisions, [{"chat_id": chat["id"], "request_id": "tool-1", "decision": "allow", "expires_at": expires_at}])
        self.assertEqual(self.request(url, {"action": "resolve", "request_id": "tool-1", "status": "allowed"}, self.owner)[0], 200)
        card = self.request(chat_url, token=self.owner)[1]["approvals"][0]
        self.assertEqual((card["command"], card["status"]), ("read example", "allowed"))
        self.assertEqual(self.request(url, {**pending, "request_id": "expired"}, self.owner)[0], 200)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE private_chat_approvals SET expires_at=0 WHERE request_id='expired'")
        self.assertEqual(self.request(url, {**allow, "request_id": "expired"}, self.owner)[0], 409)
        self.assertEqual(self.request(chat_url, token=self.owner)[1]["approvals"][-1]["status"], "expired")

    def test_private_chat_approval_records_timeout_and_process_exit_after_allow(self):
        member_id = self.request(f"{self.path}/inbox", token=self.owner)[1]["members"][0]["id"]
        chat_url = f"{self.path}/members/{member_id}/chat"
        chat = self.request(chat_url, {"text": "read a file", "submission_id": "approval-end"}, self.owner)[1]
        chat_path = f"{self.path}/chats/{chat['id']}"
        self.assertEqual(self.request(chat_path, {"action": "start"}, self.owner)[0], 200)
        url = f"{chat_path}/approval"
        for request_id in ("expired", "closed"):
            pending = {"action": "request", "request_id": request_id, "tool": "Read", "expires_at": int(time.time() * 1000) + 120000}
            self.assertEqual(self.request(url, pending, self.owner)[0], 200)
            self.assertEqual(self.request(url, {"action": "decide", "request_id": request_id, "decision": "allow"}, self.owner)[0], 200)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE private_chat_approvals SET expires_at=0 WHERE request_id='expired'")
        expired = {"action": "resolve", "request_id": "expired", "status": "expired"}
        for _ in range(2):
            self.assertEqual(self.request(url, expired, self.owner)[0], 200)
        self.assertEqual(self.request(chat_path, {"action": "fail", "reason": "process stopped"}, self.owner)[0], 200)
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        self.assertEqual([event["data"] for event in events if event["kind"] == "private_chat.approval_ended"],
                         [{"chat_id": chat["id"], "request_id": status, "decision": "allow", "status": status}
                          for status in ("expired", "closed")])

    def test_review_capability_owner_revision_and_invalidation(self):
        """Only owner attestations expose candidates; leaving and returning cannot resurrect old authority."""
        member_id = self.review_member_id()
        path = f"{self.path}/members/{member_id}/review-capability"
        status, state = self.request(path, token=self.owner)
        self.assertEqual(status, 200, state)
        payload = {"revision": state["revision"], "read_only": True, "config_version": "a" * 64}
        self.assertEqual(self.request(path, payload, self.member)[0], 403)
        self.assertEqual(self.request(path, {"read_only": True}, self.owner)[0], 400)
        self.assertEqual(self.request(path, {**payload, "revision": "stale"}, self.owner)[0], 409)
        self.assertEqual(self.request(path, payload, self.owner)[0], 200)
        status, roster = self.request(f"{self.path}/reviews/roster", token=self.owner)
        self.assertEqual(status, 200, roster)
        self.assertEqual(roster["members"][0]["name"], "Codex-review")
        self.assertNotIn("token_hash", json.dumps(roster))
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE room_members SET status='away' WHERE id=?", (member_id,))
            connection.execute("UPDATE room_members SET status='active' WHERE id=?", (member_id,))
        self.assertEqual(self.request(f"{self.path}/reviews/roster", token=self.owner)[1]["members"], [])
        self.assertEqual(self.request(path, payload, self.owner)[0], 409)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE room_members SET session_mode='borrowed' WHERE id=?", (member_id,))
        latest = self.request(path, token=self.owner)[1]
        self.assertEqual(self.request(path, {**payload, "revision": latest["revision"]}, self.owner)[0], 409)

    def test_review_capability_is_runtime_only_and_revocable(self):
        """Revoking local facts removes a candidate, and backup never restores an attestation."""
        member_id = self.review_member_id()
        path = f"{self.path}/members/{member_id}/review-capability"
        state = self.request(path, token=self.owner)[1]
        payload = {"revision": state["revision"], "read_only": True, "config_version": "b" * 64}
        self.assertEqual(self.request(path, payload, self.owner)[0], 200)
        backup = self.request(f"{self.path}/backup", token=self.owner)[1]
        self.assertNotIn("member_review_capabilities", backup["tables"])
        inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]
        reviewer = next(member for member in inbox["members"] if member["id"] == member_id)
        self.assertEqual(reviewer["review_capability"]["capability"]["config_version"], "b" * 64)
        self.assertEqual(self.request(path, {"revision": state["revision"], "read_only": False}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/reviews/roster", token=self.owner)[1]["members"], [])

    def test_review_advance_preserves_other_host_work_and_is_idempotent(self):
        """Only the matching handoff closes; task provenance stays hidden from the transcript."""
        batch_id, reviewer = self.completed_review_batch()
        self.say("还有另一个问题", to=["Claude"])
        host_execution = self.reserve()[1]
        path = f"{self.path}/reviews/{batch_id}/ready"
        status, ready = self.request(path, token=self.member)
        self.assertEqual(status, 200, ready)
        self.assertTrue(ready["ready"], ready)
        base = {"actor": "Claude", "batch_id": batch_id, "submission_id": "review-advance-test"}
        advance = f"{self.path}/reviews/advance"
        self.assertEqual(self.request(advance, base, self.member)[0], 400)
        self.assertEqual(self.request(advance, {**base, "revision": "stale"}, self.member)[0], 409)
        payload = {**base, "revision": ready["revision"]}
        status, result = self.request(advance, payload, self.member)
        self.assertEqual(status, 200, result)
        self.assertFalse(result["execution_completed"])
        repeated = self.request(advance, payload, self.member)[1]
        self.assertTrue(repeated["duplicate"])
        self.assertFalse(repeated["execution_completed"])
        self.assertEqual(self.request(advance, {**payload, "submission_id": "different-review-submit"}, self.member)[0], 409)
        self.assertEqual(self.request(f"{self.path}/messages/{result['review_batch_id']}")[0], 404)
        execution = self.request(f"{self.path}/executions", {"member_id": reviewer, "client_id": uuid.uuid4().hex}, self.owner)[1]
        self.assertEqual(execution["requests"][0]["review"]["batch_id"], batch_id)
        self.assertIn("只读评审", execution["requests"][0]["source_question"])
        state = self.request(f"{self.path}/executions/{host_execution['id']}", token=self.owner)[1]
        self.assertEqual([item["status"] for item in state["requests"]], ["completed", "delivering"])

    def test_review_survives_a_failed_then_retried_implementation(self):
        """K22: handling the failure hand-back keeps the review; the retry's success reopens one hand-back, never two."""
        reviewer = self.review_member_id()
        host_id = next(member["id"] for member in self.request(self.path)[1]["free"]["members"] if member["name"] == "Claude")
        self.request(f"{self.path}/members/{host_id}", {"action": "role", "role": "host"}, self.owner)
        path = f"{self.path}/members/{reviewer}/review-capability"
        state = self.request(path, token=self.owner)[1]
        self.request(path, {"revision": state["revision"], "read_only": True, "config_version": "a" * 64}, self.owner)
        implementer_token = uuid.uuid4().hex
        members = self.request(f"{self.path}/members", {"name": "Codex-impl", "adapter": "codex_cli", "token": implementer_token}, self.owner)[1]
        implementer = next(item["id"] for item in members["members"] if item["name"] == "Codex-impl")
        self.say("实现", to=["Claude"])
        host_work = self.reserve()[1]
        roster = self.request(f"{self.path}/reviews/roster", token=self.member)[1]
        status, result = self.answer(host_work["id"], to=["Codex-impl"], next_review="Codex-review", review_scope="验证实现",
                                    review_roster=roster["revision"])
        self.assertEqual(status, 201, result)
        batch_id = result["message"]["id"]
        failing = self.request(f"{self.path}/executions", {"member_id": implementer, "client_id": uuid.uuid4().hex}, self.owner)[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "额度不足"}, self.owner)
        # The host handles the failure's hand-back without advancing anything.
        handled = self.reserve()[1]
        self.assertEqual([item["purpose"] for item in handled["requests"]], ["handoff"])
        status, handled_answer = self.answer(handled["id"], text="等重试")
        self.assertEqual(status, 201, handled_answer)
        handled_requests = [item["id"] for item in self.request(f"{self.path}/executions/{handled['id']}", token=self.owner)[1]["requests"]]
        ready = f"{self.path}/reviews/{batch_id}/ready"
        self.assertFalse(self.request(ready, token=self.member)[1]["ready"])
        self.assertEqual(self.request(f"{self.path}/executions/{failing['id']}", {"action": "retry"}, self.owner)[0], 200)
        work = self.request(f"{self.path}/executions", {"member_id": implementer, "client_id": uuid.uuid4().hex}, self.owner)[1]
        self.assertEqual(self.answer(work["id"], token=implementer_token, author="Codex-impl", text="重试后完成")[0], 201)
        handoffs = [item for item in self.request(self.path)[1]["free"]["requests"]
                    if item["member"] == "Claude" and item["purpose"] == "handoff"]
        self.assertEqual([item["status"] for item in handoffs], ["completed", "pending"], "one new hand-back, the handled one kept")
        # L2: the host's answer to the failure's hand-back keeps its request.
        self.assertEqual([item["id"] for item in self.request(f"{self.path}/executions/{handled['id']}", token=self.owner)[1]["requests"]], handled_requests)
        self.assertEqual(handoffs[0]["answer_id"], handled_answer["message"]["id"])
        self.reserve()
        status, facts = self.request(ready, token=self.member)
        self.assertTrue(facts["ready"], facts)
        advance = f"{self.path}/reviews/advance"
        payload = {"actor": "Claude", "batch_id": batch_id, "submission_id": "k22-advance", "revision": facts["revision"]}
        self.assertEqual(self.request(advance, payload, self.member)[0], 200)
        self.assertEqual(self.request(advance, {**payload, "submission_id": "k22-again"}, self.member)[0], 409)
        reviews = [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex-review"]
        self.assertEqual(len(reviews), 1, "the reviewer is dispatched exactly once")

    def test_review_preauthorization_is_atomic_and_history_only_on_import(self):
        """Bind a distinct reviewer to a real dispatch; stale or replayed changes cannot alter it."""
        member_id = self.review_member_id()
        host_id = next(member["id"] for member in self.request(self.path)[1]["free"]["members"] if member["name"] == "Claude")
        self.request(f"{self.path}/members/{host_id}", {"action": "role", "role": "host"}, self.owner)
        path = f"{self.path}/members/{member_id}/review-capability"
        capability = self.request(path, token=self.owner)[1]
        self.request(path, {"revision": capability["revision"], "read_only": True, "config_version": "a" * 64}, self.owner)
        self.request(f"{self.path}/members", {"name": "Antigravity", "adapter": "gemini", "token": uuid.uuid4().hex}, self.owner)
        self.say("实现功能后交评审", to=["Claude"])
        execution = self.reserve()[1]
        roster = self.request(f"{self.path}/reviews/roster", token=self.member)[1]
        base = {"to": ["Antigravity"], "next_review": "Codex-review", "review_scope": "核对功能", "submission_id": "review-implementation-1"}
        self.assertEqual(self.answer(execution["id"], **base)[0], 400)
        self.assertEqual(self.answer(execution["id"], **base, review_roster="stale")[0], 409)
        status, refused = self.answer(execution["id"], **{**base, "to": ["Codex-review"]}, review_roster=roster["revision"])
        self.assertEqual(status, 400, refused)
        self.assertIn("实现者", refused["error"])
        status, saved = self.answer(execution["id"], **base, review_roster=roster["revision"])
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.answer(execution["id"], **base, review_roster=roster["revision"])[1]["duplicate"], True)
        self.assertEqual(self.answer(execution["id"], **{**base, "review_scope": "改范围"}, review_roster=roster["revision"])[0], 409)
        batch_id = saved["message"]["id"]
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM review_plans WHERE batch_id=?", (batch_id,)).fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM free_handoffs WHERE batch_id=?", (batch_id,)).fetchone()[0], 1)
        backup = self.request(f"{self.path}/backup", token=self.owner)[1]
        self.assertEqual(backup["tables"]["review_plans"][0]["scope"], "核对功能")
        copied = json.loads(json.dumps(backup).replace(self.room["id"], "reviewcopy"))
        status, imported = self.request("/api/rooms/import", copied, uuid.uuid4().hex)
        self.assertEqual(status, 201, imported)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT status,config_version,member_revision FROM review_plans WHERE room_id=?", (imported["id"],)).fetchone(), ("imported", "", ""))

    def test_room_view_reports_free_mode_and_members_without_secrets(self):
        """The public view lists members and states but never any credential hash."""
        room = self.request(self.path)[1]
        self.assertEqual(room["mode"], "free")
        # The user is the client; the only member that answers by itself hosts.
        self.assertEqual(room["host"], getattr(self, "expected_host", "Claude"))
        self.assertEqual(room["free"]["members"][0]["name"], "Claude")
        self.assertNotIn("token_hash", json.dumps(room))
        self.assertNotIn("control_hash", json.dumps(room))
        backup = self.request(f"{self.path}/backup")[1]
        self.assertNotIn("token_hash", json.dumps(backup))
        self.assertNotIn("control_hash", json.dumps(backup))

    def test_imported_free_room_keeps_requests_and_invites_members_back(self):
        """Requests follow renumbered members and messages; members return only with new credentials."""
        self.assertEqual(self.say("请看看")[0], 201)
        execution = self.reserve()[1]
        self.assertEqual(self.answer(execution["id"], "看完了")[0], 201)
        self.assertEqual(self.say("再看一处")[0], 201)
        self.assertEqual(self.request(f"{self.path}/labels", {"labels": {"Claude": "批评家"}}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/descriptions", {"descriptions": {"Claude": "审设定"}}, self.owner)[0], 200)
        backup = json.loads(json.dumps(self.request(f"{self.path}/backup")[1]).replace(self.room["id"], "freecopy"))
        importer = uuid.uuid4().hex
        status, result = self.request("/api/rooms/import", backup, importer)
        self.assertEqual(status, 201, result)
        room = self.request("/api/rooms/freecopy")[1]
        self.assertEqual((room["mode"], room["phase"]), ("free", "discussing"))
        member = room["free"]["members"][0]
        self.assertEqual((member["name"], member["status"]), ("Claude", "away"))
        self.assertEqual((room["labels"], room["descriptions"]), ({"Claude": "批评家"}, {"Claude": "审设定"}))
        requests = sorted(room["free"]["requests"], key=lambda item: item["id"])
        self.assertEqual([item["status"] for item in requests], ["completed", "cancelled"])
        self.assertEqual(self.request("/api/rooms/freecopy/messages", {"author": "用户", "text": "旧凭据", "submission_id": "old-credential"}, self.owner)[0], 403)
        renewed = uuid.uuid4().hex
        self.assertEqual(self.request(f"/api/rooms/freecopy/members/{member['id']}", {"action": "active", "token": renewed}, importer)[0], 200)
        self.assertEqual(self.request("/api/rooms/freecopy/messages", {"author": "用户", "text": "继续", "submission_id": "continue-after-import", "to": ["Claude"]}, importer)[0], 201)

    def test_creation_requires_owner_credential_and_retries_idempotently(self):
        """A free room needs a control credential; the same submission returns the original room."""
        payload = {"title": "无凭据", "goal": "x", "mode": "free",
                   "members": [{"name": "Claude", "adapter": "claude", "token": self.member}]}
        self.assertEqual(self.request("/api/rooms", payload)[0], 400)
        status, again = self.request("/api/rooms", {"title": "自由单聊", "goal": "遥控一个本地 CLI", "mode": "free",
                                                     "members": [{"name": "Claude", "adapter": "claude", "token": self.member}],
                                                     "submission_id": "free-room-1"}, self.owner)
        self.assertEqual((status, again["id"], again["duplicate"]), (200, self.room["id"], True))

    def test_only_the_owner_credential_can_speak_as_user(self):
        """Missing, wrong, member and other-room credentials cannot write or create requests."""
        other_owner = uuid.uuid4().hex
        other = self.request("/api/rooms", {"title": "另一房间", "goal": "x", "mode": "free",
                                            "members": [{"name": "Codex", "token": uuid.uuid4().hex}]}, other_owner)[1]
        for token in (None, uuid.uuid4().hex, self.member, other_owner):
            status, _ = self.request(f"{self.path}/messages", {"author": "用户", "text": "冒充",
                                                               "submission_id": uuid.uuid4().hex, "source": "user"}, token)
            self.assertEqual(status, 403, token)
        status, _ = self.request(f"{self.path}/messages", {"author": "Claude", "text": "主人冒充成员",
                                                           "submission_id": uuid.uuid4().hex}, self.owner)
        self.assertEqual(status, 403)
        self.assertEqual(self.request(self.path)[1]["free"]["requests"], [])
        self.assertEqual(self.request(f"/api/rooms/{other['id']}")[1]["message_count"], 0)

    def test_single_member_is_named_by_default_and_answer_completes_requests(self):
        """Two messages queue two requests; one execution carries both and one answer closes them."""
        first = self.say("请改首页标题")[1]["message"]
        self.say("另外先别动 footer")
        requests = self.request(self.path)[1]["free"]["requests"]
        self.assertEqual([item["status"] for item in requests], ["pending", "pending"])
        status, execution = self.reserve()
        self.assertEqual(status, 200, execution)
        self.assertEqual([item["message_id"] for item in execution["requests"]], [first["id"], first["id"] + 1])
        self.assertEqual(execution["read_until"], 0)
        self.assertEqual(self.reserve()[0], 409)
        status, saved = self.answer(execution["id"])
        self.assertEqual(status, 201, saved)
        self.assertEqual(saved["message"]["kind"], "chat")
        room = self.request(self.path)[1]["free"]
        self.assertEqual([item["status"] for item in room["requests"]], ["completed", "completed"])
        self.assertEqual(room["members"][0]["execution"]["status"], "completed")
        self.assertEqual(room["members"][0]["read_until"], saved["message"]["id"])

    def test_event_log_records_request_lifecycle(self):
        """Triggers log a message, its request and execution in order (who else may read it: see HostTests)."""
        message = self.say("请改首页标题")[1]["message"]
        execution = self.reserve()[1]
        self.answer(execution["id"])
        log = self.request(f"{self.path}/events", token=self.owner)[1]
        kinds = [event["kind"] for event in log["events"]]
        created = next(event for event in log["events"] if event["kind"] == "request.created")
        self.assertEqual(created["data"]["message_id"], message["id"])
        self.assertEqual(log["members"][str(created["data"]["member_id"])], "Claude")
        self.assertLess(kinds.index("message.posted"), kinds.index("request.created"))
        self.assertLess(kinds.index("request.created"), kinds.index("execution.created"))
        statuses = [event["data"]["status"] for event in log["events"] if event["kind"] == "request.changed"]
        self.assertEqual(statuses[-1], "completed")
        later = self.request(f"{self.path}/events?after={log['last_id']}", token=self.owner)[1]
        self.assertEqual(later["events"], [])

    def test_event_log_records_each_write_with_its_sender_even_when_rejected(self):
        """Writes are logged before their effects with who sent them; a rolled-back rejection stays; credentials never do."""
        self.say("请改首页标题")
        self.assertGreaterEqual(self.answer(999)[0], 400)  # an answer bound to no execution is rejected
        log = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        writes = [event for event in log if event["kind"].startswith("api.")]
        said = next(event for event in writes if event["data"]["path"] == "/messages" and event["data"]["actor"] == "owner")
        self.assertLess(log.index(said), next(index for index, event in enumerate(log) if event["kind"] == "message.posted"))
        self.assertIn("请改首页标题", said["data"]["payload"])
        rejected = [event for event in writes if event["kind"] == "api.rejected"]
        self.assertTrue(rejected and rejected[-1]["data"]["actor"] == "member:Claude" and rejected[-1]["data"]["error"])
        created = next(event for event in writes if event["data"]["path"] == "/")
        self.assertNotIn(self.member, created["data"]["payload"])
        self.assertNotIn(self.owner, json.dumps(log, ensure_ascii=False))

    def test_retried_reservation_returns_the_same_execution(self):
        """A lost reserve response is recovered with the same local client id."""
        self.say("任务")
        client_id = uuid.uuid4().hex
        first = self.reserve(client_id)[1]
        again = self.reserve(client_id)[1]
        self.assertEqual(first["id"], again["id"])

    def test_late_and_unbound_answers_are_rejected(self):
        """Interrupted executions refuse late answers, and an answer cannot be reposted as plain chat."""
        self.say("开始")
        execution = self.reserve()[1]
        self.assertEqual(self.answer(None)[0], 400)
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        self.assertEqual(self.request(f"{self.path}/members/{member_id}/interrupt", {}, None)[0], 403)
        view = self.request(f"{self.path}/members/{member_id}/interrupt", {}, self.owner)[1]
        self.assertEqual(view["members"][0]["execution"]["status"], "cancelled")
        self.assertEqual(self.answer(execution["id"])[0], 409)
        self.assertEqual(self.answer(None)[0], 400)
        self.assertEqual([item["status"] for item in view["requests"]], ["cancelled"])
        self.assertEqual(self.request(self.path)[1]["message_count"], 1)

    def test_retract_takes_back_a_message_only_until_a_member_starts_it(self):
        """A queued message leaves AI reads and its request ends; once a member starts one, retracting is refused."""
        first = self.say("先别做这个")[1]["message"]["id"]
        retract = f"{self.path}/messages/{first}/retract"
        self.assertEqual(self.request(retract, {}, self.member)[0], 403)
        status, result = self.request(retract, {}, self.owner)
        self.assertEqual((status, result["text"], result["duplicate"]), (200, "先别做这个", False))
        self.assertTrue(self.request(retract, {}, self.owner)[1]["duplicate"])
        self.assertEqual(self.messages(), [])
        self.assertEqual(self.messages(include=True), [(first, "", "retracted")])
        room = self.request(self.path)[1]
        self.assertEqual(room["withdrawals"], [{"message_id": first, "kind": "retracted"}])
        self.assertEqual([item["status"] for item in room["free"]["requests"]], ["cancelled"])
        second = self.say("做这个")[1]["message"]["id"]
        execution = self.reserve()[1]
        self.assertEqual(self.request(f"{self.path}/messages/{second}/retract", {}, self.owner)[0], 409)
        answer = self.answer(execution["id"])[1]["message"]["id"]
        self.assertEqual(self.request(f"{self.path}/messages/{answer}/retract", {}, self.owner)[0], 400)

    def test_rewind_takes_back_history_and_tells_the_runner_what_to_cut(self):
        """Editing a message hides it and everything after, ends open work and lists the member's taken-back executions."""
        first = self.say("一")[1]["message"]["id"]
        kept = self.reserve()[1]
        first_answer = self.answer(kept["id"], "一好了")[1]["message"]["id"]
        second = self.say("二")[1]["message"]["id"]
        taken = self.reserve()[1]
        self.answer(taken["id"], "二好了")
        self.say("三")
        claude_id = next(item["id"] for item in self.request(self.path)[1]["free"]["members"] if item["name"] == "Claude")
        # The plan shows what the runner reported its adapter does to the session; without a report the session is kept.
        unreported = self.request(f"{self.path}/rewind?message_id={second}", None, self.owner)[1]
        self.assertEqual(next(item for item in unreported["members"] if item["name"] == "Claude")["session"], "kept")
        self.assertEqual(self.request(f"{self.path}/members/{claude_id}/capabilities", {"rewind": "shred"}, self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/members/{claude_id}/capabilities", {"rewind": "cut"}, self.owner)[0], 200)
        status, plan = self.request(f"{self.path}/rewind?message_id={second}", None, self.owner)
        self.assertEqual(status, 200, plan)
        self.assertEqual(plan["messages"], 3)
        self.assertFalse(plan["restore_files"])
        self.assertEqual(plan["execution_ids"], [taken["id"]])
        claude = next(item for item in plan["members"] if item["name"] == "Claude")
        self.assertEqual((claude["executions"], claude["session"]), ([taken["id"]], "cut"))
        self.assertEqual(self.request(f"{self.path}/rewind?message_id={second}", None, None)[0], 403)
        self.assertEqual(self.request(f"{self.path}/rewind", {"message_id": second}, self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/rewind", {"message_id": second, "revision": "stale"}, self.owner)[0], 409)
        status, result = self.request(f"{self.path}/rewind", {"message_id": second, "revision": plan["revision"]}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertFalse(result["restore_files"])
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["file_rewinds"], [])
        self.assertEqual(self.messages(), [(first, "一", ""), (first_answer, "一好了", "")])
        self.assertEqual([kind for _, _, kind in self.messages(include=True)], ["", "", "rewound", "rewound", "rewound"])
        room = self.request(self.path)[1]
        self.assertEqual(room["free"]["members"][0]["read_until"], second - 1)
        self.assertEqual(room["free"]["requests"][-1]["status"], "cancelled")
        self.assertEqual(self.request(f"{self.path}/rewind?message_id={second}", None, self.owner)[0], 409)
        self.say("改过的二")
        self.assertEqual(self.reserve()[1]["rewound_executions"], [taken["id"]])
        self.assertEqual(self.request(f"{self.path}/rewind?message_id={first_answer}", None, self.owner)[0], 400)

    def test_opt_in_file_rewind_enqueues_the_plan_only_for_the_room_runner(self):
        """An explicit boolean and a valid plan are required, independent of session-cut support."""
        message_id = self.say("改文件")[1]["message"]["id"]
        execution = self.reserve()[1]
        plan = self.request(f"{self.path}/rewind?message_id={message_id}", token=self.owner)[1]
        self.assertEqual(plan["members"][0]["session"], "kept")
        payload = {"message_id": message_id, "revision": plan["revision"], "restore_files": 1}
        self.assertEqual(self.request(f"{self.path}/rewind", payload, self.owner)[0], 400)
        payload["restore_files"] = True
        self.assertEqual(self.request(f"{self.path}/rewind", payload, self.member)[0], 403)
        status, result = self.request(f"{self.path}/rewind", payload, self.owner)
        self.assertEqual(status, 200, result)
        self.assertTrue(result["restore_files"])
        self.assertIsNone(result["restore_result"])
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.member)[0], 403)
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["file_rewinds"],
                         [{"rewind_id": result["rewind_id"], "execution_ids": [execution["id"]],
                           "unconfirmed_stops": [execution["id"]]}])

    def test_file_rewind_result_gates_delivery_and_is_room_bound_and_idempotent(self):
        """Only accepted, safe-to-share result fields release the room's reservation gate."""
        message_id = self.say("改文件")[1]["message"]["id"]
        execution = self.reserve()[1]
        plan = self.request(f"{self.path}/rewind?message_id={message_id}", token=self.owner)[1]
        _, rewind = self.request(f"{self.path}/rewind", {
            "message_id": message_id, "revision": plan["revision"], "restore_files": True}, self.owner)
        url = f"{self.path}/rewind/{rewind['rewind_id']}/files"
        self.assertIsNone(self.request(url, token=self.owner)[1]["restore_result"])
        self.say("改后的任务")
        self.assertEqual(self.reserve()[0], 409)
        files = {"counts": {"restored": 1, "skipped_modified": 0, "skipped_untracked": 0},
                 "restored": [{"path": "C:/private.md"}], "skipped_modified": [], "skipped_untracked": []}
        self.assertEqual(self.request(url, {"restore_result": files}, self.owner)[0], 400)
        files["restored"] = [{"path": "src/new.md", "root": "/secret/project"}]
        self.assertEqual(self.request(url, {"restore_result": files}, self.owner)[0], 400)
        files["restored"] = [{"path": "src/new.md"}]
        self.assertEqual(self.request(url, {"restore_result": files}, self.member)[0], 403)
        self.assertFalse(self.request(url, {"restore_result": files}, self.owner)[1]["duplicate"])
        self.assertTrue(self.request(url, {"restore_result": files}, self.owner)[1]["duplicate"])
        self.assertEqual(self.request(url, token=self.owner)[1]["restore_result"], files)
        files["restored"] = [{"path": "other.md"}]
        self.assertEqual(self.request(url, {"restore_result": files}, self.owner)[0], 409)
        _, other = self.request("/api/rooms", {"title": "另一房间", "goal": "测试房间隔离", "mode": "free",
                                               "submission_id": "separate-rewind-room", "members": []}, self.owner)
        self.assertEqual(self.request(f"/api/rooms/{other['id']}/rewind/{rewind['rewind_id']}/files", token=self.owner)[0], 404)
        self.assertEqual(self.request(f"{self.path}/rewind/{rewind['rewind_id'] + 1}/files", token=self.owner)[0], 404)
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["file_rewinds"], [])
        self.assertNotEqual(self.reserve()[1]["id"], execution["id"])

    def test_running_execution_counts_each_tool_in_the_order_first_used(self):
        """The room view tells a working card how many times each tool ran; thinking and writing are not tool calls."""
        self.say("一")
        running = self.reserve()[1]
        room_id = self.path.rsplit("/", 1)[-1]
        calls = [("thinking", ""), ("tool", "Read"), ("tool", "Read"), ("command", "Bash"), ("editing", "Edit"), ("tool", "Read"), ("writing", "")]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.executemany("INSERT INTO execution_segments (source,execution_id,seq,room_id,phase,tool,start_ms,end_ms) VALUES ('free',?,?,?,?,?,0,1)",
                                   [(running["id"], seq, room_id, phase, tool) for seq, (phase, tool) in enumerate(calls, 1)])
        execution = self.request(self.path)[1]["free"]["members"][0]["execution"]
        self.assertEqual([(item["tool"], item["count"]) for item in execution["tools"]], [("Read", 3), ("Bash", 1), ("Edit", 1)])

    def test_interrupt_voids_the_running_turn_and_keeps_what_arrived_meanwhile(self):
        """Stopping a member voids its running turn; a message sent meanwhile waits for its next turn, with any new one."""
        self.say("一")
        stopped = self.reserve()[1]
        room_id = self.path.rsplit("/", 1)[-1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.executemany("INSERT INTO execution_segments (source,execution_id,seq,room_id,phase,start_ms,end_ms) VALUES ('free',?,?,?,?,0,1)",
                                   [(stopped["id"], seq, room_id, phase) for seq, phase in enumerate(("thinking", "command", "editing"))])
        self.say("二")
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        view = self.request(f"{self.path}/members/{member_id}/interrupt", {}, self.owner)[1]
        self.assertEqual([item["status"] for item in view["requests"]], ["cancelled", "pending"])
        free = self.request(self.path)[1]["free"]
        self.assertEqual(free["requests"][0]["cancel_reason"], "user_stop")
        voided = next(item for item in free["executions"] if item["id"] == stopped["id"])
        self.assertEqual(voided["status"], "cancelled")
        # The stopped card still shows how long the work ran and how many actions it took.
        self.assertEqual(voided["steps"], 2)
        self.assertGreater(voided["finished_at"], 0)
        self.say("三")
        execution = self.reserve()[1]
        self.assertEqual(len(execution["requests"]), 2)

    def test_queued_messages_wait_for_idle_room_pause_on_stop_and_send_now(self):
        """Owner messages sent while a member works wait in order; the stop pauses them; send-now and resume post them once."""
        texts = lambda: [text for _, text, _ in self.messages()]
        self.assertEqual(self.say("一", queue=True)[0], 201)
        self.assertEqual(texts(), ["一"])
        execution = self.reserve()[1]
        status, second = self.say("二", queue=True)
        self.assertEqual((status, len(second["queue"]["items"])), (201, 1))
        third_id = self.say("三", queue=True)[1]["queued"]
        self.assertEqual(texts(), ["一"])
        self.assertEqual(self.answer(execution["id"], "答一")[0], 201)
        self.assertEqual(texts(), ["一", "答一", "二"])
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        self.reserve()
        queue = self.request(f"{self.path}/members/{member_id}/interrupt", {}, self.owner)[1]["queued_messages"]
        self.assertEqual((queue["paused"], [item["text"] for item in queue["items"]]), (True, ["三"]))
        self.assertEqual(texts(), ["一", "答一", "二"])
        self.assertEqual(self.request(f"{self.path}/queue", {"action": "reorder", "ids": [third_id, 0]}, self.owner)[0], 409)
        self.assertEqual(self.request(f"{self.path}/queue", {"action": "resume"}, self.owner)[0], 200)
        self.assertEqual(texts(), ["一", "答一", "二", "三"])
        self.reserve()
        fourth_id = self.say("四", queue=True)[1]["queued"]
        queue = self.request(f"{self.path}/queue", {"action": "send", "id": fourth_id}, self.owner)[1]
        self.assertEqual((queue["items"], texts()), ([], ["一", "答一", "二", "三", "四"]))

    def test_queued_message_attachments_include_size_storage_and_order(self):
        """Queued message attachments expose size, storage and cleared_at in submission order for composer restore."""
        def upload(name, data):
            request = Request(f"{self.base}{self.path}/attachments?actor=%E7%94%A8%E6%88%B7&file_name={name}&submission_id={uuid.uuid4().hex}",
                              data=data, headers={"Content-Type": "image/png", "X-Discussion-Token": self.owner})
            with urlopen(request, timeout=10) as response:
                return json.loads(response.read())["attachment"]["id"]

        self.assertEqual(self.say("先忙起来", queue=True)[0], 201)
        self.reserve()
        first, second = upload("a.png", b"1234"), upload("b.png", b"12345678")
        # Force reverse ID order if needed so preserving attachment_ids order is actually exercised.
        ordered = [max(first, second), min(first, second)]
        expected_sizes = {first: 4, second: 8}
        status, queued = self.say("[图片 #272] [图片 #273]", queue=True, attachment_ids=ordered, attachment_start=272)
        self.assertEqual(status, 201, queued)
        self.assertEqual(queued["queue"]["items"][0]["attachment_start"], 272)
        attachments = queued["queue"]["items"][0]["attachments"]
        self.assertEqual([item["id"] for item in attachments], ordered)
        for item in attachments:
            self.assertEqual(item["size"], expected_sizes[item["id"]])
            self.assertIsNone(item["storage"])
            self.assertIsNone(item["cleared_at"])

    def test_unlinked_hosts_exchange_messages_with_pair_limit(self):
        """Track a queued round trip between unrelated rooms and enforce their shared limit."""
        self.review_member_id()
        other_owner = uuid.uuid4().hex
        other = self.request("/api/rooms", {"title": "测试房", "host": "Codex", "members": [
            {"name": "Codex", "token": uuid.uuid4().hex}]}, other_owner)[1]["id"]
        peer = f"/api/rooms/{other}"
        self.say("先处理本房任务")
        relay = {"room_id": other, "host": "Codex", "expect": "reply"}
        self.assertEqual(self.say("打断", relay=relay, interrupt=True)[0], 403)
        execution = self.reserve()[1]["id"]
        queued = self.say("请给结果", relay=relay, queue=True)[1]["queued"]
        receipt = self.request(peer + "/room-relay-sent", {"target_room_id": self.room["id"], "host": "Codex",
            "text": "请给结果", "queued_id": queued, "submission_id": uuid.uuid4().hex}, other_owner)[1]
        receipt_path = peer + "/messages/" + str(receipt["message_id"])
        self.assertEqual(self.request(receipt_path)[1]["relay_sent_state"], "queued")
        self.assertEqual(self.answer(execution)[0], 201)
        delivered = self.request(receipt_path)[1]
        self.assertEqual(delivered["relay_sent_state"], "delivered")
        reply = {"room_id": self.room["id"], "host": "Claude", "expect": "none", "reply_to": delivered["relay_sent_message_id"]}
        status, result = self.request(peer + "/messages", {"author": "用户", "text": "完成", "submission_id": uuid.uuid4().hex,
                                                          "relay": reply}, other_owner)
        self.assertEqual(status, 201, result)
        self.assertEqual(self.request(receipt_path)[1]["relay_sent_state"], "replied")
        self.assertEqual(self.say("超过上限", relay={**relay, "limit": 2})[0], 409)

    def test_room_post_answers_only_the_matching_relay(self):
        """A bound reply closes its request once; an ordinary send leaves the current execution open."""
        other = self.request("/api/rooms", {"title": "来源", "host": "Codex", "members": [
            {"name": "Codex", "token": uuid.uuid4().hex}]}, uuid.uuid4().hex)[1]["id"]
        original = self.say("请回答", relay={"room_id": other, "host": "Codex"})[1]["message"]["id"]
        unrelated = self.say("另一项工作")[1]["message"]["id"]
        execution = self.reserve()[1]["id"]
        body = {"target_room_id": other, "reply_to": original, "text": "正式答复", "execution_id": execution,
                "submission_id": uuid.uuid4().hex}
        def send():
            request = Request(self.base + self.path + "/host-room-post", data=json.dumps(body).encode(),
                              headers={"Content-Type": "application/json", "X-Discussion-Token": self.owner,
                                       "X-Acting-Member-Token": self.member})
            with urlopen(request) as response:
                return json.load(response)
        answer_id = send()["answer_id"]
        self.assertEqual(send()["answer_id"], answer_id)
        view = self.request(self.path)[1]["free"]
        self.assertEqual(next(e["status"] for e in view["executions"] if e["id"] == execution), "completed")
        local = self.request(self.path + f"/messages?after={unrelated}")[1]["messages"]
        self.assertEqual([(m["id"], m["text"], m["execution_id"]) for m in local], [(answer_id, "正式答复", execution)])
        self.assertEqual(local[0]["source"], "room_relay_sent")
        peer = self.request(f"/api/rooms/{other}/messages?after=0")[1]["messages"]
        self.assertEqual([(m["text"], m["relay_reply_to"], m["relay_expect"]) for m in peer], [("正式答复", original, "none")])
        remaining = self.reserve()[1]
        self.assertEqual([r["message_id"] for r in remaining["requests"]], [unrelated])
        current = remaining["id"]
        body.update(execution_id=current, submission_id=uuid.uuid4().hex, text="补充")
        self.assertNotIn("answer_id", send())
        self.assertEqual(self.answer(current)[0], 201)

    def test_linked_host_queue_interrupt_and_identity(self):
        """Both directions queue, but only the parent may steer or stop a running host."""
        parent = self.request("/api/rooms", {"title": "父房间", "members": [
            {"name": "Codex", "token": uuid.uuid4().hex}], "host": "Codex"}, self.owner)[1]["id"]
        self.review_member_id()
        for target, source, relation in [(self.room["id"], parent, "parent"), (parent, self.room["id"], "child")]:
            self.request(f"/api/rooms/{target}/room-link", {"relation": relation, "room_id": source, "host": "Codex"}, self.owner)
        relay = {"room_id": parent, "host": "父主持"}
        first = self.say("交接", relay=relay, queue=True)[1]["message"]
        self.assertEqual((first["relay_member"], first["relay_relation"]), ("Codex", "parent"))
        running = self.reserve()[1]
        self.assertEqual([r["purpose"] for r in running["requests"]], ["ask"])
        url = f"{self.path}/executions/{running['id']}"
        self.request(url, {"action": "delivery", "stoppable": False, "progress": True}, self.owner)
        queued = self.say("跟进", relay={**relay, "member": "Codex"}, queue=True)[1]
        self.assertEqual((queued["queue"]["items"][0]["relay_host"], queued["queue"]["items"][0]["to"]), ("父主持", ["Claude"]))
        blocked = self.say("变更", relay=relay, interrupt=True)[1]
        self.assertTrue(blocked["queued"])
        self.assertFalse(blocked["interrupted"])
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True, "steer": True}, self.owner)
        self.assertTrue(self.say("插话", relay=relay, interrupt=True)[1]["interrupted"])
        inbox = self.request(self.path + "/inbox", token=self.owner)[1]
        self.assertIn("父房间", inbox["executions"][0]["interjections"][0]["text"])
        self.request(url, {"action": "delivery", "stoppable": True, "progress": True, "steer": False}, self.owner)
        self.assertTrue(self.say("重跑", relay=relay, interrupt=True)[1]["interrupted"])
        self.assertEqual(self.answer(running["id"])[0], 409)
        self.answer(self.reserve()[1]["id"])
        self.assertIn("跟进", [text for _, text, _ in self.messages()])
        status, _ = self.request(f"/api/rooms/{parent}/messages", {"author": "用户", "text": "反向打断",
            "submission_id": uuid.uuid4().hex, "relay": {"room_id": self.room["id"], "host": "Claude"}, "interrupt": True}, self.owner)
        self.assertEqual(status, 403)

    def test_send_now_interrupts_a_busy_recipient_unless_it_cannot_stop(self):
        """Send-now stops the recipient's turn so the message goes next; an unstoppable recipient keeps it queued."""
        self.say("一", queue=True)
        running = self.reserve()[1]
        self.request(f"{self.path}/executions/{running['id']}", {"action": "delivery", "stoppable": False, "progress": True}, self.owner)
        queued_id = self.say("二", queue=True)[1]["queued"]
        status, refused = self.request(f"{self.path}/queue", {"action": "send", "id": queued_id}, self.owner)
        self.assertEqual(status, 409, refused)
        self.assertEqual([item["id"] for item in self.request(f"{self.path}/queue", {"action": "resume"}, self.owner)[1]["items"]], [queued_id])
        self.assertEqual([text for _, text, _ in self.messages()], ["一"])
        self.request(f"{self.path}/executions/{running['id']}", {"action": "delivery", "stoppable": True, "progress": True}, self.owner)
        self.assertEqual(self.request(f"{self.path}/queue", {"action": "send", "id": queued_id}, self.owner)[0], 200)
        self.assertEqual(self.answer(running["id"], "迟到的回答")[0], 409)
        delivered = self.reserve()[1]
        # The interrupted turn's own message goes out again with the one sent now: neither is left unanswered.
        self.assertEqual([request["message_id"] for request in delivered["requests"]], [self.messages()[0][0], self.messages()[-1][0]])
        # The interrupted card stays under the first message; the new turn's card shows under the message sent now.
        first, now = self.messages()[0][0], self.messages()[-1][0]
        cards = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual((cards[running["id"]]["status"], cards[running["id"]]["layout_after"]), ("cancelled", first))
        self.assertEqual(cards[delivered["id"]]["layout_after"], now)

    def test_failure_affects_only_its_requests_and_release_requeues(self):
        """A failed execution keeps the room usable; a proven non-delivery returns requests to the queue."""
        self.say("一")
        first = self.reserve()[1]
        status, failed = self.request(f"{self.path}/executions/{first['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.assertEqual((status, failed["status"]), (200, "failed"))
        room = self.request(self.path)[1]
        self.assertEqual(room["phase"], "discussing")
        self.assertEqual(room["free"]["requests"][0]["status"], "failed")
        self.say("二")
        second = self.reserve()[1]
        released = self.request(f"{self.path}/executions/{second['id']}", {"action": "release", "reason": "未送达"}, self.owner)[1]
        self.assertEqual(released["status"], "cancelled")
        third = self.reserve()[1]
        self.assertEqual([item["message_id"] for item in third["requests"]], [item["message_id"] for item in second["requests"]])

    def test_expired_lease_fails_the_execution_and_rejects_its_answer(self):
        """A runner that stopped renewing cannot leave a stale writer behind."""
        self.say("一")
        execution = self.reserve()[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET created_at=unixepoch()-3600,lease_until=unixepoch()-3480 WHERE id=?", (execution["id"],))
        self.assertEqual(self.answer(execution["id"])[0], 409)
        inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]
        self.assertEqual(inbox["executions"], [])
        self.assertEqual(self.request(self.path)[1]["free"]["requests"][0]["status"], "failed")
        self.assertEqual(self.request(self.path)[1]["free"]["members"][0]["execution"]["result"], "执行租约到期，接入程序未续租")

    def test_site_stall_keeps_lapsed_leases_until_renewals_resume(self):
        """A stalled site lapses every lease at once: the execution survives, renews and answers once the site recovers."""
        self.say("一")
        execution = self.reserve()[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET lease_until=unixepoch()-200 WHERE id=?", (execution["id"],))
        now = int(time.time())
        # The site took no renewal for five minutes; renewals resumed just now.
        with mock.patch.dict(free_room.renewal_clock, {"last": now - 300, "resumed": now - 300}):
            self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["executions"][0]["id"], execution["id"])
            free_room.record_renewal(now)
            renewed = self.request(f"{self.path}/executions/{execution['id']}", {"action": "renew"}, self.owner)
            self.assertEqual(renewed[0], 200, renewed)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        # While renewals keep reaching the site, a runner that stopped renewing still fails its execution.
        self.say("二")
        stopped = self.reserve()[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET lease_until=unixepoch()-90 WHERE id=?", (stopped["id"],))
        with mock.patch.dict(free_room.renewal_clock, {"last": now, "resumed": now - 600}):
            self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["executions"], [])

    def test_runner_endpoints_need_the_owner_credential(self):
        """Inbox, reservation and lifecycle actions refuse member and missing credentials."""
        self.say("一")
        for token in (None, self.member):
            self.assertEqual(self.request(f"{self.path}/inbox", token=token)[0], 403)
            self.assertEqual(self.request(f"{self.path}/executions", {"member_id": 1, "client_id": "client-0001"}, token)[0], 403)
        execution = self.reserve()[1]
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", token=self.member)[0], 200)
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", {"action": "renew"}, self.member)[0], 403)

    def test_archived_room_stops_messages_and_delivery(self):
        """Archiving keeps history readable but ends new requests and executions."""
        self.say("一")
        self.assertEqual(self.request(f"{self.path}/archive", {"actor": "用户"}, self.owner)[0], 200)
        self.assertEqual(self.say("二")[0], 400)
        self.assertEqual(self.reserve()[0], 409)

    def auto_archive_entry(self):
        """Read the room's live archive setting in the directory."""
        return next(room for room in self.request("/api/rooms")[1]["rooms"] if room["id"] == self.room["id"])

    def age_auto_archive(self):
        """Move known activity far enough back to exercise expiry without waiting."""
        old = "2020-01-01T00:00:00+00:00"
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE rooms SET created_at=? WHERE id=?", (old, self.room["id"]))
            connection.execute("UPDATE room_directory SET archive_set_at=? WHERE room_id=?", (old, self.room["id"]))
            connection.execute("UPDATE messages SET created_at=? WHERE room_id=?", (old, self.room["id"]))
        return old

    def test_auto_archive_setting_and_activity_restart_idle_time(self):
        """Only the owner sets 0 or 1, and public messages and private chats restart the countdown."""
        old = self.age_auto_archive()
        entry = self.auto_archive_entry()
        self.assertEqual((entry["archive_after_days"], entry["archive_from"]), (0, None))
        url = f"{self.path}/auto-archive"
        setting = {"actor": "用户", "days": 1}
        self.assertEqual(self.request(url, setting, self.member)[0], 403)
        for invalid in (7, True, "1"):
            self.assertEqual(self.request(url, {**setting, "days": invalid}, self.owner)[0], 400)
        self.assertEqual(self.request(url, setting, self.owner)[0], 200)
        entry = self.auto_archive_entry()
        self.assertEqual(entry["archive_after_days"], 1)
        self.assertGreater(entry["archive_from"], old)
        archive_expired_rooms(self.server)
        self.assertFalse(self.auto_archive_entry()["archived"])

        self.age_auto_archive()
        status, posted = self.say("房间新消息")
        self.assertEqual(status, 201)
        self.assertEqual(self.auto_archive_entry()["archive_from"], posted["message"]["created_at"])

        self.age_auto_archive()
        member_id = self.request(self.path)[1]["free"]["members"][0]["id"]
        status, chat = self.request(f"{self.path}/members/{member_id}/chat",
                                    {"text": "新的私聊", "submission_id": uuid.uuid4().hex}, self.owner)
        self.assertEqual(status, 200, chat)
        chat_at = datetime.fromtimestamp(chat["updated_at"], timezone.utc).isoformat(timespec="seconds")
        self.assertEqual(self.auto_archive_entry()["archive_from"], chat_at)
        self.assertEqual(self.request(url, {**setting, "days": 0}, self.owner)[0], 200)
        self.assertIsNone(self.auto_archive_entry()["archive_from"])
        self.assertEqual(self.request(url, setting, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/rename", {"actor": "用户", "title": "留下的房间"}, self.owner)[0], 200)
        self.assertEqual(self.auto_archive_entry()["archive_after_days"], 0)

    def test_auto_archive_expiry_and_restore(self):
        """Idle rooms are archived through the usual path, with a room update and no restart on restore."""
        self.assertEqual(self.request(f"{self.path}/auto-archive", {"actor": "用户", "days": 1}, self.owner)[0], 200)
        self.age_auto_archive()
        self.assertEqual(self.request(f"{self.path}/pin", {"actor": "用户", "pinned": True}, self.owner)[0], 200)
        archive_expired_rooms(self.server)
        self.assertFalse(self.auto_archive_entry()["archived"])
        self.assertEqual(self.request(f"{self.path}/pin", {"actor": "用户", "pinned": False}, self.owner)[0], 200)
        version = self.server.hub.update_version
        archive_expired_rooms(self.server)
        entry = self.auto_archive_entry()
        self.assertEqual((entry["archived"], entry["archive_after_days"], entry["archive_from"]), (True, 0, None))
        self.assertEqual(self.server.hub.changed_rooms(version), [self.room["id"]])
        self.assertEqual(self.say("存档后不能再发言")[0], 400)
        self.assertEqual(self.request(f"{self.path}/restore", {"actor": "用户"}, self.owner)[0], 200)
        archive_expired_rooms(self.server)
        entry = self.auto_archive_entry()
        self.assertEqual((entry["archived"], entry["archive_after_days"], entry["archive_from"]), (False, 0, None))
        self.assertEqual(self.request(f"{self.path}/auto-archive", {"actor": "用户", "days": 1}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/archive", {"actor": "用户"}, self.owner)[0], 200)
        self.assertEqual(self.auto_archive_entry()["archive_after_days"], 0)

    def test_auto_archive_waits_for_work_and_open_question(self):
        """A pending request, a live execution and a handoff question each block auto-archive."""
        self.assertEqual(self.request(f"{self.path}/auto-archive", {"actor": "用户", "days": 1}, self.owner)[0], 200)
        self.assertEqual(self.say("还要处理", to=["Claude"])[0], 201)
        self.age_auto_archive()
        archive_expired_rooms(self.server)
        self.assertFalse(self.auto_archive_entry()["archived"])
        status, execution = self.reserve()
        self.assertEqual(status, 200, execution)
        archive_expired_rooms(self.server)
        self.assertFalse(self.auto_archive_entry()["archived"])
        status, question = self.request(f"{self.path}/questions", {
            "actor": "Claude", "execution_id": execution["id"], "submission_id": uuid.uuid4().hex,
            "contract": "handoff", "blocking": True, "explanation": "等待决定",
            "questions": [{"id": "pick", "prompt": "下一步做什么？"}],
        }, self.member)
        self.assertEqual((status, question["status"]), (201, "waiting_user"), question)
        self.assertTrue(question["execution_completed"])
        self.age_auto_archive()
        archive_expired_rooms(self.server)
        self.assertFalse(self.auto_archive_entry()["archived"])

    def test_room_deletion_removes_free_records(self):
        """Deleting a free room leaves no member, request or execution rows."""
        self.say("一")
        execution = self.reserve()[1]
        self.answer(execution["id"])
        self.assertEqual(self.request(f"{self.path}/delete", {"actor": "用户", "confirm_title": "自由单聊"}, self.owner)[0], 200)
        with closing(sqlite3.connect(self.database)) as connection:
            for table in ("room_modes", "room_members", "member_requests", "member_executions"):
                self.assertEqual(connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)


class MultiMemberTests(FreeRoomTests):
    """Several members: structured recipients, parallel work, membership changes and manual members."""

    expected_host = "Codex"

    def setUp(self):
        """Reuse the single-member room and add Codex as a second runner member."""
        super().setUp()
        self.codex = uuid.uuid4().hex
        status, view = self.request(f"{self.path}/members", {"name": "Codex", "adapter": "codex_cli", "token": self.codex}, self.owner)
        self.assertEqual(status, 200, view)
        # Codex hosts so that Claude's mentions stay suggestions.
        status, view = self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "role", "role": "host"}, self.owner)
        self.assertEqual(status, 200, view)

    def member_id(self, name):
        """Resolve a member's stable id from the public view."""
        return next(member["id"] for member in self.request(self.path)[1]["free"]["members"] if member["name"] == name)

    def reserve_for(self, name):
        """Reserve one member's open requests."""
        return self.request(f"{self.path}/executions", {"member_id": self.member_id(name), "client_id": uuid.uuid4().hex,
                                                        "cwd": "d:/project"}, self.owner)

    def start_session(self, goal="讨论目标", named_followup=False):
        """Start a revision-bound discussion session and return its view."""
        discussion = f"{self.path}/discussion"
        current = self.request(discussion)[1]
        status, result = self.request(discussion, {"action": "start", "goal": goal, "revision": current["revision"],
                                                   "named_followup": named_followup}, self.owner)
        self.assertEqual(status, 200, result)
        return result

    def session_roster(self):
        """Read the latest session roster using the current host's member credential."""
        return self.request(f"{self.path}/turns/roster", token=self.codex)[1]

    def arrange_session(self, turns, roster=None, submission_id=None):
        """Submit a host plan against the roster revision it was read from."""
        roster = roster or self.session_roster()
        payload = {"actor": "Codex", "turns": turns, "roster": roster["revision"],
                   "submission_id": submission_id or uuid.uuid4().hex}
        return self.request(f"{self.path}/turns", payload, self.codex)

    def say(self, text, token=None, **extra):
        """Single-member defaults do not apply here: name Claude unless told otherwise."""
        return super().say(text, token, **({"to": ["Claude"]} | extra))

    def test_concurrent_discussion_starts_keep_separate_submission_identities(self):
        """Only one competing start succeeds; replaying the loser cannot adopt the winning session."""
        path = f"{self.path}/discussion"
        revision = self.request(path)[1]["revision"]
        barrier = threading.Barrier(2)
        results = {}

        def start(submission_id):
            barrier.wait()
            results[submission_id] = self.request(path, {"action": "start", "goal": "并发启动",
                                                         "revision": revision, "submission_id": submission_id}, self.owner)

        threads = [threading.Thread(target=start, args=(name,)) for name in ("launch-first", "launch-second")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(result[0] for result in results.values()), [200, 409])
        winner = next(name for name, result in results.items() if result[0] == 200)
        current = self.request(path)[1]["session"]
        self.assertEqual(current["start_submission_id"], winner)
        loser = next(name for name in results if name != winner)
        self.assertEqual(self.request(path, {"action": "start", "goal": "并发启动", "revision": revision,
                                             "submission_id": loser}, self.owner)[0], 409)

    def test_a_free_room_starts_and_ends_a_discussion_and_stays_one_room(self):
        """A discussion session uses revisioned controls and leaves the room in free collaboration."""
        discussion = f"{self.path}/discussion"
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": uuid.uuid4().hex, "access": "manual"}, self.owner)
        first = self.say("先聊几句")[1]["message"]["id"]
        self.assertEqual(self.request(discussion, {"action": "start"}, self.member)[0], 403)
        initial = self.request(discussion)[1]
        self.assertIsNone(initial["session"])
        self.assertEqual(self.request(discussion, {"action": "start"}, self.owner)[0], 400)
        self.assertEqual(self.request(discussion, {"action": "end"}, self.owner)[0], 400)
        status, started = self.request(discussion, {"action": "start", "revision": initial["revision"],
                                                    "goal": "选方案", "limits": {"max_rounds": 2, "max_minutes": 30}}, self.owner)
        self.assertEqual(status, 200, started)
        self.assertEqual((started["session"]["status"], started["session"]["goal"], started["session"]["limits"]["max_rounds"]),
                         ("active", "选方案", 2))
        self.assertEqual(started["session"]["started_message_id"], first)
        self.assertEqual(self.request(discussion, {"action": "start", "revision": started["revision"]}, self.owner)[0], 409)
        self.assertEqual(self.request(f"{self.path}/messages/{first}")[1]["text"], "先聊几句")
        self.assertEqual(self.request(f"{self.path}/messages")[1]["total"], 1)
        self.assertEqual(self.request(f"{self.path}/messages?withdrawn=include")[1]["total"], 1)
        # A direct question remains a free-room request and does not alter the discussion session.
        direct_message = self.request(f"{self.path}/messages", {"author": "用户", "text": "@Claude 现在怎么样", "to": ["Claude"], "submission_id": uuid.uuid4().hex}, self.owner)[1]["message"]
        direct = self.request(self.path, token=self.owner)[1]["free"]["requests"]
        self.assertEqual([(item["purpose"], item["status"]) for item in direct if item["message_id"] == direct_message["id"]],
                         [("ask", "pending")])
        self.assertEqual(self.request(discussion, {"action": "end", "revision": "stale"}, self.owner)[0], 409)
        current = self.request(discussion)[1]
        status, ended = self.request(discussion, {"action": "end", "revision": current["revision"]}, self.owner)
        self.assertEqual(status, 200, ended)
        self.assertEqual(ended["session"], None)
        # The room remains free; its ordinary direct question stays pending and can be handled normally.
        requests = self.request(self.path)[1]["free"]["requests"]
        self.assertEqual([(item["member"], item["purpose"], item["status"]) for item in requests if item["message_id"] == direct_message["id"]],
                         [("Claude", "ask", "pending")])
        # The room can open a new session after the previous one concludes.
        self.assertEqual(super().say("没有点名")[0], 201)
        latest = self.request(discussion)[1]
        status, again = self.request(discussion, {"action": "start", "revision": latest["revision"], "goal": "第二轮"}, self.owner)
        self.assertEqual(status, 200, again)
        self.assertEqual((again["session"]["goal"], again["session"]["status"]), ("第二轮", "active"))

    def test_session_plans_require_fresh_roster_and_cover_all_waiting_experts(self):
        """Single and multi-speaker plans require a current roster, and a whole round must cover its waiting members."""
        gemini_token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini_token}, self.owner)
        self.request(f"{self.path}/members", {"name": "Claude-review", "token": uuid.uuid4().hex}, self.owner)
        self.start_session(named_followup=True)
        self.assertTrue(self.request(self.path)[1]["named_followup"])
        self.assertTrue(self.request(f"{self.path}/discussion")[1]["session"]["named_followup"])
        roster = self.session_roster()
        self.assertEqual(set(roster["waiting"]), {"Claude", "Antigravity", "Claude-review"})
        turns = self.request(f"{self.path}/turns")[1]
        self.assertEqual(turns["total"], 0, "host system tasks are not public discussion turns")
        with closing(sqlite3.connect(self.database)) as connection:
            host_task_id = connection.execute("SELECT id FROM session_requests WHERE purpose='discuss_host' ORDER BY id DESC LIMIT 1").fetchone()[0]
        self.assertEqual(self.request(f"{self.path}/turns/{host_task_id}")[0], 404)
        single = {"actor": "Codex", "expert": "Claude", "question": "单人安排", "submission_id": uuid.uuid4().hex}
        self.assertEqual(self.request(f"{self.path}/turns", single, self.codex)[0], 400)
        self.assertEqual(self.request(f"{self.path}/turns", {**single, "roster": "stale"}, self.codex)[0], 409)
        full_round = [{"expert": name, "question": f"请回答 {name}"} for name in ("Claude", "Antigravity", "Claude-review")]
        multi = {"actor": "Codex", "turns": full_round[:2], "submission_id": uuid.uuid4().hex}
        self.assertEqual(self.request(f"{self.path}/turns", multi, self.codex)[0], 400)
        self.assertEqual(self.request(f"{self.path}/turns", {**multi, "roster": "stale"}, self.codex)[0], 409)
        status, missing = self.arrange_session(full_round[:2], roster)
        self.assertEqual(status, 400, missing)
        self.assertIn("Claude-review", missing["error"])
        status, plan = self.arrange_session(full_round, roster)
        self.assertEqual(status, 201, plan)
        self.assertEqual((plan["turn"]["status"], plan["queued"][0]["status"]), ("open", "queued"))

    def test_session_relay_opens_one_request_and_does_not_merge_a_direct_question(self):
        """A direct ask and the next discussion request never share a live execution."""
        gemini_token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini_token}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "先发言"},
                                             {"expert": "Antigravity", "question": "再发言"}])
        self.assertEqual(status, 201, plan)
        inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]
        pending = next(item for member in inbox["members"] if member["name"] == "Claude" for item in member["pending"]
                       if item["purpose"] == "discuss")
        self.assertEqual((pending["session_request_id"], pending["session_id"], pending["round"], pending["position"],
                          pending["source_question"], pending["cause_kind"]),
                         (plan["turn"]["id"], plan["turn"]["session_id"], plan["turn"]["round"], plan["turn"]["position"],
                          "先发言", "scheduled_speaker"))
        self.assertEqual(self.say("请 Antigravity 另答一个问题", to=["Antigravity"])[0], 201)
        ask_execution = self.reserve_for("Antigravity")[1]
        self.assertEqual([request["purpose"] for request in ask_execution["requests"]], ["ask"])
        execution = self.reserve_for("Claude")[1]
        self.assertEqual([request["purpose"] for request in execution["requests"]], ["discuss"])
        discuss_request = execution["requests"][0]
        self.assertEqual((discuss_request["session_request_id"], discuss_request["session_id"], discuss_request["round"],
                          discuss_request["position"], discuss_request["read_until"], discuss_request["source_question"],
                          discuss_request["cause_kind"], discuss_request["source_message_id"], discuss_request["cause_request_id"]),
                         (plan["turn"]["id"], plan["turn"]["session_id"], plan["turn"]["round"], plan["turn"]["position"],
                          plan["turn"]["read_until"], "先发言", "scheduled_speaker", None, None))
        open_plans = [item for item in self.request(f"{self.path}/turns")[1]["turns"] if item["purpose"] == "discuss" and item["status"] == "open"]
        self.assertEqual([item["expert"] for item in open_plans], ["Claude"])
        self.assertEqual(self.answer(execution["id"], token=self.member)[0], 201)
        turns = self.request(f"{self.path}/turns")[1]["turns"]
        self.assertEqual([(item["expert"], item["status"]) for item in turns if item["purpose"] == "discuss"],
                         [("Claude", "answered"), ("Antigravity", "open")])
        self.assertEqual(self.reserve_for("Antigravity")[0], 409, "the ask execution still owns Antigravity's session")
        ask_answer = {"author": "Antigravity", "text": "普通提问答复", "source": "cli", "execution_id": ask_execution["id"],
                      "submission_id": uuid.uuid4().hex}
        self.assertEqual(self.request(f"{self.path}/messages", ask_answer, gemini_token)[0], 201)
        asks = [item for item in self.request(self.path)[1]["free"]["requests"] if item["purpose"] == "ask"]
        self.assertEqual([(item["member"], item["status"]) for item in asks], [("Antigravity", "completed")])
        next_execution = self.reserve_for("Antigravity")[1]
        self.assertEqual([request["purpose"] for request in next_execution["requests"]], ["discuss"])

    def test_detach_discussion_counts_as_spoken_and_opens_next_turn(self):
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": uuid.uuid4().hex}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "先发言"},
                                             {"expert": "Antigravity", "question": "再发言"}])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]
        endpoint = f"{self.path}/executions/{execution['id']}"
        status, detached = self.request(endpoint, {"action": "detach"}, self.owner)
        self.assertEqual(status, 200, detached)
        self.assertEqual(detached["status"], execution["status"])
        self.assertNotIn("Claude", self.session_roster()["waiting"])
        self.assertEqual(self.request(self.path)[1]["limits"]["answered"], 1)
        turns = self.request(f"{self.path}/turns")[1]["turns"]
        self.assertEqual([(item["expert"], item["status"]) for item in turns if item["purpose"] == "discuss"],
                         [("Claude", "answered"), ("Antigravity", "open")])
        self.assertEqual(self.reserve_for("Antigravity")[0], 200)
        discussion = f"{self.path}/discussion"
        current = self.request(discussion)[1]
        status, ended = self.request(discussion, {"action": "end", "revision": current["revision"]}, self.owner)
        self.assertEqual(status, 200, ended)
        status, result = self.answer(execution["id"], text="收束后补充")
        self.assertEqual(status, 201, result)
        self.assertEqual(result["message"]["execution_id"], execution["id"])
        self.assertTrue(result["message"]["background_supplement"])

    def test_detach_discussion_late_answer_does_not_advance_the_round_again(self):
        token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": token}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "先发言"},
                                             {"expert": "Antigravity", "question": "再发言"}])
        self.assertEqual(status, 201, plan)
        first = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{first['id']}", {"action": "detach"}, self.owner)[0], 200)
        active = self.request(f"{self.path}/turns")[1]["turns"]
        before = self.request(self.path)[1]["limits"]
        self.assertEqual(before["answered"], 1)
        self.assertEqual(self.answer(first["id"])[0], 201)
        self.assertEqual(self.request(f"{self.path}/turns")[1]["turns"], active)
        self.assertEqual(self.request(self.path)[1]["limits"]["answered"], before["answered"])
        second = self.reserve_for("Antigravity")[1]
        self.assertEqual(self.answer(second["id"], token=token, author="Antigravity")[0], 201)
        after = self.request(self.path)[1]["limits"]
        self.assertEqual((after["answered"], after["completed_rounds"]), (2, 1))

    def test_detach_rejects_host_discussion_planning(self):
        self.start_session()
        opened = self.reserve_for("Codex")[1]
        self.assertEqual([item["purpose"] for item in opened["requests"]], ["discuss_host"])
        endpoint = f"{self.path}/executions/{opened['id']}"
        status, result = self.request(endpoint, {"action": "detach"}, self.owner)
        self.assertEqual(status, 409, result)
        self.assertIn("主持人正在安排讨论", result["error"])
        current = self.request(endpoint, token=self.owner)[1]
        self.assertEqual(current["requests"][0]["status"], "delivering")
        self.assertFalse(current["background_supplement"])

    def test_failed_session_request_returns_to_host_without_ending_session(self):
        """A failed speaker request is handed to the host while the session remains active."""
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "失败测试"}])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}",
                                      {"action": "fail", "reason": "测试投递失败"}, self.owner)[0], 200)
        session = self.request(f"{self.path}/discussion")[1]["session"]
        self.assertEqual(session["status"], "active")
        turns = self.request(f"{self.path}/turns")[1]["turns"]
        self.assertEqual([item["status"] for item in turns if item["purpose"] == "discuss"], ["failed"])
        with closing(sqlite3.connect(self.database)) as connection:
            host_questions = [row[0] for row in connection.execute("""SELECT m.text FROM member_requests r
                JOIN messages m ON m.id=r.message_id WHERE r.room_id=? AND r.purpose='discuss_host'""", (self.room["id"],))]
        self.assertTrue(any("测试投递失败" in text for text in host_questions))

    def test_interrupting_open_discussion_speaker_cancels_plan_and_advances_queue(self):
        """Stopping a speaker ends its session row before the next queued speaker is opened."""
        gemini_token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini_token}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([
            {"expert": "Claude", "question": "先发言"},
            {"expert": "Antigravity", "question": "接着发言"},
        ])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]

        interrupted = self.request(f"{self.path}/members/{self.member_id('Claude')}/interrupt", {}, self.owner)

        self.assertEqual(interrupted[0], 200, interrupted[1])
        turns = [item for item in self.request(f"{self.path}/turns")[1]["turns"] if item["purpose"] == "discuss"]
        self.assertEqual([(item["expert"], item["status"]) for item in turns],
                         [("Claude", "cancelled"), ("Antigravity", "open")])
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", token=self.owner)[1]["status"], "cancelled")
        self.assertEqual(self.reserve_for("Antigravity")[0], 200)

    def test_failed_session_speaker_does_not_freeze_round_progress(self):
        """A failed speaker can be retried, after which the next complete plan advances to round two."""
        gemini_token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini_token}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([
            {"expert": "Claude", "question": "第一轮 Claude"},
            {"expert": "Antigravity", "question": "第一轮 Antigravity"},
        ])
        self.assertEqual(status, 201, plan)
        failed = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{failed['id']}",
                                      {"action": "fail", "reason": "CLI 退出"}, self.owner)[0], 200)
        roster = self.session_roster()
        self.assertEqual(roster["round"], 1)
        self.assertEqual(self.request(f"{self.path}/turns/continue", {
            "actor": "Codex", "revision": roster["revision"],
        }, self.codex)[0], 200)
        gemini = self.reserve_for("Antigravity")[1]
        self.assertEqual(self.answer(gemini["id"], token=gemini_token, author="Antigravity")[0], 201)
        roster = self.session_roster()
        self.assertEqual(roster["waiting"], ["Claude"])
        status, retry = self.arrange_session([{"expert": "Claude", "question": "重试第一轮 Claude"}], roster)
        self.assertEqual(status, 201, retry)
        claude = self.reserve_for("Claude")[1]
        self.assertEqual(self.answer(claude["id"], token=self.member)[0], 201)

        roster = self.session_roster()
        self.assertEqual(roster["round"], 1)
        status, second_round = self.arrange_session([
            {"expert": "Claude", "question": "第二轮 Claude"},
            {"expert": "Antigravity", "question": "第二轮 Antigravity"},
        ], roster)
        self.assertEqual(status, 201, second_round)
        self.assertEqual([second_round["turn"]["round"], second_round["queued"][0]["round"]], [2, 2])

    def test_member_leaving_mid_round_does_not_end_the_discussion_early(self):
        """A finished round stays one round after the roster shrinks, so an away expert never trips the round limit."""
        tokens = {"Antigravity": uuid.uuid4().hex, "DeepSeek": uuid.uuid4().hex}
        for name, token in tokens.items():
            self.request(f"{self.path}/members", {"name": name, "token": token}, self.owner)
        tokens["Claude"] = self.member
        discussion = f"{self.path}/discussion"
        current = self.request(discussion)[1]
        self.assertEqual(self.request(discussion, {"action": "start", "goal": "讨论目标", "revision": current["revision"],
                                                   "limits": {"max_rounds": 2}}, self.owner)[0], 200)
        roster = None
        for round_names in (["Claude", "Antigravity", "DeepSeek"], ["Claude"]):
            status, plan = self.arrange_session([{"expert": name, "question": "发言"} for name in round_names], roster)
            self.assertEqual(status, 201, plan)
            for name in round_names:
                execution = self.reserve_for(name)[1]
                self.assertEqual(self.answer(execution["id"], token=tokens[name], author=name)[0], 201)
            roster = self.session_roster()

        self.request(f"{self.path}/members/{self.member_id('Antigravity')}", {"action": "away"}, self.owner)

        session = self.request(discussion)[1]["session"]
        self.assertEqual((session or {}).get("status"), "active", "离开一位专家后讨论被判到限结束")

    def test_discussion_reaching_its_limit_wakes_the_host_once(self):
        """必 7: a discussion ended by its round limit hands the host one notice to wrap up; reading again adds none."""
        discussion = f"{self.path}/discussion"
        current = self.request(discussion)[1]
        self.assertEqual(self.request(discussion, {"action": "start", "goal": "讨论目标", "revision": current["revision"],
                                                   "limits": {"max_rounds": 1}}, self.owner)[0], 200)
        status, plan = self.arrange_session([{"expert": "Claude", "question": "发言"}])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.answer(execution["id"])[0], 201)
        self.request(discussion)
        self.request(self.path)
        self.assertIsNone(self.request(discussion)[1]["session"], "the discussion ended")
        notices = [item[1] for item in self.messages() if "已到轮数上限并结束" in item[1]]
        requests = [(item["member"], item["purpose"], item["status"]) for item in self.request(self.path)[1]["free"]["requests"]]
        self.assertEqual(len(notices), 1, (notices, self.messages(), requests))
        self.assertEqual(requests.count(("Codex", "notice", "pending")), 1)

    def test_initial_session_execution_reads_no_messages_when_cutoff_is_zero(self):
        """An initial independent opinion has a real empty read boundary and cannot read later user text."""
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": uuid.uuid4().hex}, self.owner)
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "独立观点"}])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]
        later = self.say("后续私有用户消息")[1]["message"]["id"]
        query = f"?execution_id={execution['id']}"
        result = self.request(f"{self.path}/messages{query}", token=self.member)
        self.assertEqual(result[0], 200, result)
        self.assertEqual(result[1]["total"], 0)
        # Past its own boundary a member learns why, and the same answer for an ID that does not exist: no probing.
        status, refused = self.request(f"{self.path}/messages/{later}{query}", token=self.member)
        self.assertEqual((status, refused["code"], refused["read_scope"]["request_read_until"]), (403, "reading_boundary", 0))
        status, missing = self.request(f"{self.path}/messages/{later + 999}{query}", token=self.member)
        self.assertEqual((status, missing["code"]), (403, "reading_boundary"))
        # The same boundary covers the files of later messages: list, metadata and content (必 2).
        upload = Request(f"{self.base}{self.path}/attachments?actor=%E7%94%A8%E6%88%B7&file_name=later.txt&submission_id={uuid.uuid4().hex}",
                         data=b"later", headers={"Content-Type": "application/octet-stream", "X-Discussion-Token": self.owner})
        with urlopen(upload, timeout=10) as response:
            file_id = json.loads(response.read())["attachment"]["id"]
        self.assertEqual(self.say("带附件的后续消息", attachment_ids=[file_id])[0], 201)
        for suffix in ("", "/content"):
            status, refused = self.request(f"{self.path}/attachments/{file_id}{suffix}{query}", token=self.member)
            self.assertEqual((status, refused["code"]), (403, "reading_boundary"))
        listed = self.request(f"{self.path}/attachments{query}", token=self.member)[1]["attachments"]
        self.assertNotIn(file_id, [item["id"] for item in listed])
        self.assertEqual(self.request(f"{self.path}/attachments/{file_id}", token=self.owner)[0], 200)
        # Without any credential the ways to learn the ID are bounded too (review M4); the bytes stay reachable by
        # their unguessable ID because the owner's page shows images with a plain <img src>.
        status, refused = self.request(f"{self.path}/attachments/{file_id}")
        self.assertEqual((status, refused["code"]), (403, "reading_boundary"))
        self.assertNotIn(file_id, [item["id"] for item in self.request(f"{self.path}/attachments")[1]["attachments"]])
        with urlopen(Request(f"{self.base}{self.path}/attachments/{file_id}/content"), timeout=10) as response:
            self.assertEqual(response.read(), b"later")
        anchor = execution["requests"][0]["message_id"]
        status, pointed = self.request(f"{self.path}/messages/{anchor}{query}", token=self.member)
        self.assertEqual((status, pointed["code"], pointed["request_id"]), (404, "internal_task_anchor", execution["requests"][0]["id"]))
        self.say("Antigravity 也请回答", to=["Antigravity"])
        other = self.reserve_for("Antigravity")[1]
        self.assertEqual(self.request(f"{self.path}/messages?execution_id={other['id']}", token=self.member)[0], 403)

    def test_initial_session_anonymous_message_reads_keep_the_server_cutoff(self):
        """Omitting a member credential cannot bypass initial-stage message restrictions through API or /r."""
        self.start_session()
        status, posted = self.request(f"{self.path}/messages", {
            "author": "用户", "text": "匿名不可见的后续原文", "to": ["Claude"],
            "submission_id": uuid.uuid4().hex,
        }, self.owner)
        self.assertEqual(status, 201, posted)
        later = posted["message"]["id"]

        self.assertEqual(self.request(f"{self.path}/messages")[1]["total"], 0)
        self.assertEqual(self.request(f"{self.path}/messages/{later}")[0], 403)
        self.assertEqual(self.request(f"{self.path}/messages", token=self.member)[1]["total"], 0)
        self.assertNotIn("匿名不可见的后续原文", self.read_text(f"/r/{self.room['id']}/messages"))
        self.assertNotIn("匿名不可见的后续原文", self.read_text(
            f"/r/{self.room['id']}/search?q={quote('匿名不可见')}"))

    def test_initial_session_hides_room_state_execution_details_timeline_and_backup(self):
        """Anonymous initial readers cannot reach later answers through summary and activity endpoints."""
        gemini_token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini_token}, self.owner)
        self.assertEqual(self.say("边界前普通任务")[0], 201)
        prior_execution = self.reserve_for("Claude")[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET status='failed',result=? WHERE id=?",
                               ("普通执行失败原因", prior_execution["id"]))
        self.start_session()
        self.assertEqual(self.say("边界后私有失败任务", to=["Antigravity"])[0], 201)
        private_execution = self.reserve_for("Antigravity")[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET status='failed',result=? WHERE id=?",
                               ("边界后私有失败原因", private_execution["id"]))
        status, plan = self.arrange_session([{"expert": "Claude", "question": "不可公开的安排问题"}])
        self.assertEqual(status, 201, plan)
        execution = self.reserve_for("Claude")[1]
        execution_path = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(execution_path, {"action": "renew", "notes": [
            {"seq": 1, "text": "不可公开的执行过程"},
        ]}, self.owner)[0], 200)
        self.assertTrue(all(not item['last_note'] for item in self.request(self.path + '/progress')[1]['executions']))
        self.assertNotIn('不可公开的执行过程', json.dumps(self.request(self.path)[1], ensure_ascii=False))
        for token, wanted in ((self.member, "不可公开的执行过程"), (gemini_token, "")):
            free = self.request(self.path, token=token)[1]["free"]
            member_run = next(item["execution"] for item in free["members"] if item["name"] == "Claude")
            room_run = next(item for item in free["executions"] if item["id"] == execution["id"])
            progress_run = next(item for item in self.request(self.path + "/progress", token=token)[1]["executions"]
                                if item["id"] == execution["id"])
            self.assertEqual([row["last_note"] for row in (member_run, room_run, progress_run)], [wanted] * 3)
        status, answer = self.answer(execution["id"], "不可公开的独立观点答复")
        self.assertEqual(status, 201, answer)
        self.assertEqual(self.request(f"{self.path}/state", {
            "actor": "Codex", "text": "不可公开的状态摘要", "brief": "不可公开的主持简报",
            "until": answer["message"]["id"],
        }, self.codex)[0], 200)

        anonymous_room = self.request(self.path)[1]
        hidden_free_failure = next(item for item in anonymous_room["free"]["executions"]
                                   if item["id"] == private_execution["id"])
        hidden_member_failure = next(item for item in anonymous_room["free"]["members"]
                                     if item["name"] == "Antigravity")["execution"]
        self.assertEqual((hidden_free_failure["result"], hidden_member_failure["result"]), ("", ""))
        member_room = self.request(self.path, token=gemini_token)[1]
        self.assertEqual(next(item for item in member_room["free"]["executions"]
                              if item["id"] == private_execution["id"])["result"], "")
        owner_room = self.request(self.path, token=self.owner)[1]
        owner_free_failure = next(item for item in owner_room["free"]["executions"]
                                  if item["id"] == private_execution["id"])
        owner_member_failure = next(item for item in owner_room["free"]["members"]
                                    if item["name"] == "Antigravity")["execution"]
        self.assertEqual((owner_free_failure["result"], owner_member_failure["result"]),
                         ("边界后私有失败原因", "边界后私有失败原因"))
        self.assertIsNone(next(item for item in anonymous_room["free"]["executions"]
                               if item["id"] == execution["id"])["answer_id"])
        self.assertNotIn("不可公开的独立观点答复", json.dumps(anonymous_room, ensure_ascii=False))
        self.assertEqual(anonymous_room["state_text"], "")
        self.assertIsNone(anonymous_room["host_brief"])
        # Hidden is not the same as empty: the room says which fields were withheld and why (spec #3187 section 5).
        self.assertEqual({field: note["reason"] for field, note in anonymous_room["field_notes"].items()},
                         {"state_text": "reading_boundary", "host_brief": "reading_boundary"})
        self.assertNotIn("不可公开的状态摘要", self.read_text(f"/r/{self.room['id']}/state"))
        self.assertIn("不可公开的状态摘要", self.request(self.path, token=self.codex)[1]["state_text"])
        self.assertEqual(self.request(f"{execution_path}/notes")[1]["notes"], [])
        self.assertEqual(self.request(execution_path)[0], 403)
        timeline = self.request(f"{self.path}/timeline")[1]["executions"]
        hidden = next(item for item in timeline if item["id"] == execution["id"])
        self.assertEqual((hidden["task"], hidden["result"], hidden["last_note"], hidden["reason"]), ("", "", "", ""))
        self.assertIsNone(hidden["answer_id"])
        prior = next(item for item in timeline if item["id"] == prior_execution["id"])
        self.assertEqual((prior["task"], prior["reason"]), ("边界前普通任务", "普通执行失败原因"))
        backup_status, backup = self.request(f"{self.path}/backup")
        self.assertEqual(backup_status, 403)
        self.assertIn("独立观点阶段需房主凭据导出", backup["error"])
        self.assertEqual(self.request(f"{self.path}/backup", token=self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/backup", token=self.codex)[0], 200)
        host_timeline = self.request(f"{self.path}/timeline", token=self.codex)[1]["executions"]
        visible = next(item for item in host_timeline if item["id"] == execution["id"])
        self.assertEqual(visible["result"], "不可公开的独立观点答复")
        self.assertEqual(visible["last_note"], "不可公开的执行过程")

    def test_discussion_task_messages_are_hidden_from_ordinary_reads_and_counts(self):
        """Internal task anchors stay out of room messages, search, incremental reads and public message counts."""
        before = self.request(self.path)[1]
        self.start_session("隐藏任务锚点唯一词")
        after = self.request(self.path)[1]
        self.assertEqual((after["message_count"], after["latest_id"]), (before["message_count"], before["latest_id"]))
        with closing(sqlite3.connect(self.database)) as connection:
            task_ids = [row[0] for row in connection.execute("SELECT message_id FROM task_message_sources WHERE session_id=(SELECT MAX(id) FROM discussion_sessions WHERE room_id=?)", (self.room["id"],))]
            self.assertTrue(task_ids)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM scheduler_decisions WHERE room_id=?", (self.room["id"],)).fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM member_requests WHERE room_id=? AND purpose='route'", (self.room["id"],)).fetchone()[0], 0)
        search_term = quote("隐藏任务锚点唯一词")
        for query in ("", "?after=0", "?withdrawn=include", f"?q={search_term}"):
            status, result = self.request(f"{self.path}/messages{query}")
            self.assertEqual(status, 200, result)
            self.assertTrue(set(task_ids).isdisjoint(item["id"] for item in result["messages"]))
        self.assertEqual(self.request(f"{self.path}/messages/{task_ids[0]}")[0], 403)
        self.assertNotIn("隐藏任务锚点唯一词", self.read_text(f"/r/{self.room['id']}/search?q={search_term}"))
        self.assertNotEqual(self.request(f"{self.path}/messages/{task_ids[0]}/retract", {}, self.owner)[0], 200)

    def test_session_pause_cancel_and_end_revoke_executions_and_reject_late_answers(self):
        """Pausing, cancelling a plan and ending a session invalidate its execution before a late answer arrives."""
        self.start_session()
        status, plan = self.arrange_session([{"expert": "Claude", "question": "暂停测试"}])
        self.assertEqual(status, 201, plan)
        first = self.reserve_for("Claude")[1]
        view = self.request(f"{self.path}/discussion")[1]
        paused = self.request(f"{self.path}/discussion", {"action": "pause", "revision": view["revision"]}, self.owner)
        self.assertEqual(paused[0], 200, paused[1])
        self.assertEqual(self.answer(first["id"], token=self.member)[0], 409)
        self.assertEqual(self.request(f"{self.path}/executions/{first['id']}", token=self.owner)[1]["status"], "cancelled")
        view = self.request(f"{self.path}/discussion")[1]
        self.assertEqual(self.request(f"{self.path}/discussion", {"action": "resume", "revision": view["revision"]}, self.owner)[0], 200)
        status, plan = self.arrange_session([{"expert": "Claude", "question": "取消测试"}])
        self.assertEqual(status, 201, plan)
        second = self.reserve_for("Claude")[1]
        cancelled = self.request(f"{self.path}/turns/{plan['turn']['id']}", {"status": "cancelled", "actor": "Codex"}, self.codex)
        self.assertEqual(cancelled[0], 200, cancelled[1])
        self.assertEqual(self.answer(second["id"], token=self.member)[0], 409)
        with closing(sqlite3.connect(self.database)) as connection:
            host_requests = connection.execute("SELECT COUNT(*) FROM session_requests WHERE purpose='discuss_host'").fetchone()[0]
        self.assertEqual(self.request(f"{self.path}/turns/{plan['turn']['id']}",
                                      {"status": "cancelled", "actor": "Codex"}, self.codex)[0], 409)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM session_requests WHERE purpose='discuss_host'").fetchone()[0],
                             host_requests)
        status, plan = self.arrange_session([{"expert": "Claude", "question": "结束测试"}])
        self.assertEqual(status, 201, plan)
        third = self.reserve_for("Claude")[1]
        view = self.request(f"{self.path}/discussion")[1]
        ended = self.request(f"{self.path}/discussion", {"action": "end", "revision": view["revision"]}, self.owner)
        self.assertEqual(ended[0], 200, ended[1])
        self.assertEqual(self.answer(third["id"], token=self.member)[0], 409)

    def test_unnamed_message_with_several_members_goes_only_to_the_host(self):
        """With two members an unnamed message is routed by the host; nothing is broadcast."""
        self.assertEqual(super().say("没有点名")[0], 201)
        self.assertEqual([(item["member"], item["purpose"]) for item in self.request(self.path)[1]["free"]["requests"]], [("Codex", "route")])

    def test_naming_two_members_creates_two_requests_that_run_in_parallel(self):
        """One message to both members queues one request each; both can execute at once."""
        self.assertEqual(self.say("一起看看", to=["Claude", "Codex", "Claude"])[0], 201)
        self.assertEqual(self.say("不在场", to=["Antigravity"])[0], 400)
        requests = self.request(self.path)[1]["free"]["requests"]
        self.assertEqual(sorted(item["member"] for item in requests), ["Claude", "Codex"])
        self.assertEqual(self.reserve_for("Claude")[0], 200)
        self.assertEqual(self.reserve_for("Codex")[0], 200)
        self.assertEqual(self.request(self.path)[1]["experts"], {"Claude": "cli", "Codex": "cli"})

    def test_members_are_named_by_display_name_and_the_id_still_works(self):
        """The host dispatches @Gemini to the Antigravity member; a member's prose @Gemini is a suggestion for it."""
        self.request(f"{self.path}/members", {"name": "Antigravity", "adapter": "antigravity_cli", "token": uuid.uuid4().hex}, self.owner)
        labels = {member["name"]: member["label"] for member in self.request(self.path)[1]["members"]}
        self.assertEqual(labels, {"Claude": "Claude", "Codex": "Codex", "Antigravity": "Gemini"})
        self.say("请安排续写", to=["Codex"])
        host_work = self.reserve_for("Codex")[1]
        status, saved = self.answer(host_work["id"], "@Gemini 请续写第二章", token=self.codex, author="Codex", to=["Gemini"])
        self.assertEqual(status, 201, saved)
        dispatched = [item["member"] for item in self.request(self.path)[1]["free"]["requests"] if item["message_id"] == saved["message"]["id"]]
        self.assertEqual(dispatched, ["Antigravity"])
        self.say("请 Claude 看看")
        work = self.reserve_for("Claude")[1]
        # A 、-separated list names every member in it, not just the first.
        status, saved = self.answer(work["id"], "建议 @Codex、@Gemini 核对连续性。")
        self.assertEqual(status, 201, saved)
        self.assertEqual(sorted(item["member"] for item in saved["message"]["suggestions"]), ["Antigravity", "Codex"])

    def test_member_suggestion_requires_owner_and_converts_once_with_fresh_chain(self):
        """A suggestion for an ordinary member stays inert, then one owner confirmation creates a deliverable request."""
        antigravity = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "adapter": "antigravity_cli", "token": antigravity}, self.owner)
        original = self.say("先请 Claude 看看")[1]["message"]
        execution = self.reserve_for("Claude")[1]
        status, saved = self.answer(execution["id"], "建议 @Gemini 检查边界。", to=["Antigravity", "Antigravity"])
        self.assertEqual(status, 201, saved)
        source = saved["message"]
        self.assertEqual([item["member"] for item in source["suggestions"]], ["Antigravity"])
        self.assertEqual(len(self.request(self.path)[1]["free"]["requests"]), 1)
        payload = {"message_id": source["id"], "member_id": self.member_id("Antigravity")}
        for token in (None, "wrong-token", self.member, self.codex):
            self.assertEqual(self.request(f"{self.path}/suggestions", payload, token)[0], 403)
        status, converted = self.request(f"{self.path}/suggestions", payload, self.owner)
        self.assertEqual(status, 200, converted)
        request = converted["request"]
        self.assertFalse(converted["duplicate"])
        self.assertEqual((request["message_id"], request["created_by"]), (source["id"], "user"))
        self.assertNotIn(request["chain_id"], (source["id"], original["id"]))
        confirmation = self.request(f"{self.path}/messages/{request['chain_id']}")[1]
        self.assertEqual((confirmation["author"], confirmation["reply_to"]), ("用户", source["id"]))
        for _ in range(2):
            retry = self.request(f"{self.path}/suggestions", payload, self.owner)[1]
            self.assertTrue(retry["duplicate"])
            self.assertEqual(retry["request"]["id"], request["id"])
        delivered = self.reserve_for("Antigravity")[1]
        self.assertEqual([item["message_id"] for item in delivered["requests"]], [source["id"]])
        self.assertEqual(self.answer(delivered["id"], author="Antigravity", token=antigravity)[0], 201)
        retry = self.request(f"{self.path}/suggestions", payload, self.owner)[1]
        self.assertEqual(retry["request"]["status"], "completed")
        source = self.request(f"{self.path}/messages/{source['id']}")[1]
        self.assertEqual(source["suggestions"][0]["request_id"], request["id"])
        self.assertEqual(len(self.request(self.path)[1]["free"]["requests"]), 2)

    def test_member_mention_wakes_the_host_once_the_room_is_idle(self):
        """A member's @host waits while other work is open, then wakes the host once with a notice."""
        antigravity = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "adapter": "antigravity_cli", "token": antigravity}, self.owner)
        self.say("请 Gemini 查资料", to=["Antigravity"])
        self.say("请 Claude 看看", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        status, saved = self.answer(execution["id"], "我没有改工作流的权限，需要 @Codex 处理。")
        self.assertEqual(status, 201, saved)
        host_requests = lambda: [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex"]
        self.assertEqual(host_requests(), [])
        busy = self.reserve_for("Antigravity")[1]
        self.assertEqual(self.answer(busy["id"], author="Antigravity", token=antigravity)[0], 201)
        woken = host_requests()
        self.assertEqual([item["purpose"] for item in woken], ["notice"])
        notice = self.request(f"{self.path}/messages/{woken[0]['message_id']}")[1]
        self.assertIn(f"#{saved['message']['id']}", notice["text"])
        self.assertIn("需要 @Codex 处理", notice["text"], "the notice says what the mention is about")
        work = self.reserve_for("Codex")[1]
        self.assertEqual(self.answer(work["id"], "已处理。", token=self.codex, author="Codex")[0], 201)
        self.assertEqual(len(host_requests()), 1)
        # COVERAGE 5: Claude's next task says what became of its @.
        self.say("Claude 继续", to=["Claude"])
        following = self.reserve_for("Claude")[1]
        self.assertEqual(following["mentions"], [{"message_id": saved["message"]["id"], "member": "Codex", "outcome": "picked_up",
                                                  "by": woken[0]["message_id"]}])

    def test_a_mention_the_host_reads_with_a_later_request_is_recorded(self):
        """COVERAGE 5: an @ merged into the host's next request leaves an event and reads as picked up by that request."""
        antigravity = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "adapter": "antigravity_cli", "token": antigravity}, self.owner)
        self.say("请 Gemini 查资料", to=["Antigravity"])  # keeps the room busy, so the @ is not handed over at once
        self.say("请 Claude 看看", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        status, saved = self.answer(execution["id"], "需要 @Codex 决定。")
        self.assertEqual(status, 201, saved)
        time.sleep(1.1)  # request times are in seconds; the owner's next message comes after the mention
        self.say("Codex 先看这个", to=["Codex"])
        busy = self.reserve_for("Antigravity")[1]
        self.assertEqual(self.answer(busy["id"], author="Antigravity", token=antigravity)[0], 201)
        work = self.reserve_for("Codex")[1]
        self.assertEqual(self.answer(work["id"], "看过了。", token=self.codex, author="Codex")[0], 201)
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        merged = [event for event in events if event["kind"] == "mention.merged"]
        self.assertEqual([event["data"]["message_id"] for event in merged], [saved["message"]["id"]])
        self.say("Claude 继续", to=["Claude"])
        self.assertEqual(self.reserve_for("Claude")[1]["mentions"][0]["outcome"], "picked_up")
        self.assertEqual(self.reserve_for("Claude")[0], 409)

    def test_a_model_change_leaves_a_system_record_and_wakes_nobody(self):
        """COVERAGE 9: the service reports a saved model change; the room shows it and no member is woken."""
        path = f"{self.path}/members/{self.member_id('Claude')}"
        self.assertEqual(self.request(path, {"action": "model_changed", "from": "x" * 101, "to": "b"}, self.owner)[0], 400)
        self.assertEqual(self.request(path, {"action": "model_changed", "from": "a", "to": "b"}, self.member)[0], 403)
        status, result = self.request(path, {"action": "model_changed", "from": "opus · high", "to": "sonnet"}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.messages()[-1][1], "用户把 Claude 的模型从 opus · high 换为 sonnet，下次执行起生效。")
        # Through host-control the host's own credential rides along, and the record names the host instead.
        host = next(member for member in self.request(self.path)[1]["free"]["members"] if member["role"] == "host")
        if host["name"] == "Claude":
            acting = Request(self.base + path, headers={"Content-Type": "application/json", "X-Discussion-Token": self.owner, "X-Acting-Member-Token": self.member},
                             data=json.dumps({"action": "model_changed", "from": "sonnet", "to": "opus"}).encode())
            with urlopen(acting) as response:
                self.assertEqual(response.status, 200)
            self.assertEqual(self.messages()[-1][1], "主持人 Claude 把自己的模型从 sonnet 换为 opus，下次执行起生效。")
        self.assertEqual(self.request(self.path)[1]["free"]["requests"], [])

    def test_a_host_control_leaves_a_record_only_under_the_hosts_credential(self):
        """host-control leaves a line naming the host by its own credential; the owner alone cannot, nobody is woken."""
        path = f"{self.path}/host-actions"
        record = {"action": "steer", "member": "Claude", "detail": "先跑测试", "submission_id": "steer-record-1"}
        self.assertEqual(self.request(path, record, self.owner)[0], 403)

        def acting(payload):
            request = Request(self.base + path, headers={"Content-Type": "application/json", "X-Discussion-Token": self.owner,
                                                         "X-Acting-Member-Token": self.codex}, data=json.dumps(payload).encode())
            try:
                with urlopen(request) as response:
                    return response.status, json.loads(response.read())
            except HTTPError as error:
                return error.code, json.loads(error.read())
        self.assertEqual(acting({**record, "action": "nope"})[0], 400)
        status, first = acting(record)
        self.assertEqual((status, first["duplicate"]), (200, False), first)
        self.assertTrue(acting(record)[1]["duplicate"])
        card = self.request(f"{self.path}/messages?after=0")[1]["messages"][-1]
        self.assertEqual((card["source"], card["text"]), ("host_action", "主持人 Codex 向 Claude 插话：先跑测试"))
        self.assertEqual(self.request(self.path)[1]["free"]["requests"], [])

    def test_rooms_a_host_created_link_both_ways_and_its_relayed_message_wakes_the_child_host(self):
        """create-room leaves a link card on each side (owner credential, idempotent); room-post labels where it came from."""
        child_owner, child_member = uuid.uuid4().hex, uuid.uuid4().hex
        status, child = self.request("/api/rooms", {"title": "子房间", "goal": "拆出的任务", "mode": "free",
                                                    "members": [{"name": "Claude", "adapter": "claude", "token": child_member}],
                                                    "submission_id": "child-room-1"}, child_owner)
        self.assertEqual(status, 201, child)
        child_path = f"/api/rooms/{child['id']}"
        link = {"relation": "child", "room_id": child["id"], "host": "Claude"}
        self.assertEqual(self.request(f"{self.path}/room-link", link, self.member)[0], 403)
        self.assertEqual(self.request(f"{self.path}/room-link", {**link, "room_id": "nope"}, self.owner)[0], 400)
        status, first = self.request(f"{self.path}/room-link", link, self.owner)
        self.assertEqual((status, first["duplicate"]), (200, False), first)
        self.assertTrue(self.request(f"{self.path}/room-link", link, self.owner)[1]["duplicate"])
        self.request(f"{child_path}/room-link", {"relation": "parent", "room_id": self.room["id"], "host": "Claude"}, child_owner)
        card = self.request(f"{self.path}/messages?after=0")[1]["messages"][-1]
        self.assertEqual((card["source"], card["link_room"], card["link_relation"], card["link_title"]), ("room_link", child["id"], "child", "子房间"))
        self.assertEqual(self.request(self.path)[1]["free"]["requests"], [])
        # The parent host speaks in the child room with that room's owner credential; only the owner may carry a relay.
        relay = {"room_id": self.room["id"], "host": "Claude"}
        payload = {"author": "用户", "text": "请先列出方案", "submission_id": uuid.uuid4().hex, "relay": relay}
        self.assertEqual(self.request(f"{child_path}/messages", {**payload, "author": "Claude", "source": "cli"}, child_member)[0], 403)
        status, saved = self.request(f"{child_path}/messages", payload, child_owner)
        self.assertEqual(status, 201, saved)
        message = self.request(f"{child_path}/messages?after=0")[1]["messages"][-1]
        self.assertEqual((message["relay_room"], message["relay_host"], message["relay_title"], message["relay_to"]), (self.room["id"], "Claude", "自由单聊", "Claude"))
        self.assertEqual([(item["member"], item["status"]) for item in self.request(child_path)[1]["free"]["requests"]], [("Claude", "pending")])

    def test_room_list_counts_members_for_first_open_placeholders(self):
        rooms = self.request("/api/rooms")[1]["rooms"]
        listed = next(room for room in rooms if room["id"] == self.room["id"])
        detail = self.request(self.path)[1]
        self.assertEqual(listed["member_count"], len([m for m in detail["members"] if m["status"] in ("active", "away")]))

    def test_child_delegation_receipt_replays_with_original_whitespace(self):
        status, child = self.request("/api/rooms", {"title": "子房间", "host": "Claude",
            "members": [{"name": "Claude", "token": uuid.uuid4().hex}]}, self.owner)
        self.assertEqual(status, 201, child)
        target = child["id"]
        child_base = f"/api/rooms/{target}"
        link = {"relation": "parent", "room_id": self.room["id"], "host": "Codex"}
        self.assertEqual(self.request(child_base + "/room-link", link, self.owner)[0], 200)
        text = " \t完成委派\n"
        submission = uuid.uuid4().hex
        payload = dict(target_room_id=target, text=text, submission_id=submission, expect="reply")
        request = Request(self.base + self.path + "/host-room-post", data=json.dumps(payload).encode(),
                          headers={"Content-Type": "application/json", "X-Discussion-Token": self.owner,
                                   "X-Acting-Member-Token": self.codex})
        with urlopen(request, timeout=10) as response:
            self.assertEqual(response.status, 200)
            delivered = json.load(response)["message"]["id"]
        card, = [message for message in self.request(self.path + "/messages")[1]["messages"]
                 if message.get("relay_sent_message_id") == delivered]
        self.assertEqual(card["text"], "完成委派")
        signature = json.dumps([target, submission], separators=(",", ":"))
        receipt = dict(target_room_id=target, host="Claude", member="Codex", text=text,
                       target_message_id=delivered, submission_id="sent-" + hashlib.sha256(signature.encode()).hexdigest())
        status, replay = self.request(self.path + "/room-relay-sent", receipt, self.owner)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay, dict(message_id=card["id"], duplicate=True))

    def test_outgoing_relay_receipts_survive_target_deletion_without_routing(self):
        target = self.request("/api/rooms", {"title": "接收房", "members": [
            {"name": "Codex", "token": uuid.uuid4().hex}]}, self.owner)[1]["id"]
        endpoint = self.path + "/room-relay-sent"
        text = "**完整正文**\n第二行"
        payload = dict(target_room_id=target, host="主持", member="Codex", text=f" \t{text}\r\n", submission_id=uuid.uuid4().hex)
        self.request(self.path + "/room-link", dict(relation="child", room_id=target, host="Codex"), self.owner)
        self.assertEqual(self.request(endpoint, payload, self.member)[0], 403)
        self.assertEqual(self.request(endpoint, {**payload, "text": " "}, self.owner)[0], 400)
        def last_speech():
            rooms = self.request("/api/rooms")[1]["rooms"]
            return next(room["latest_speech_at"] for room in rooms if room["id"] == self.room["id"])
        previous = last_speech()
        for message_id, queued, interrupted in [(17, None, False), (18, None, True), (None, 31, False)]:
            data = dict(payload, target_message_id=message_id, queued_id=queued, interrupted=interrupted, submission_id=uuid.uuid4().hex)
            status, saved = self.request(endpoint, data, self.owner)
            self.assertEqual(status, 200, saved)
            self.assertFalse(saved["duplicate"])
            status, retry = self.request(endpoint, {**data, "text": f"\n{text}\t"}, self.owner)
            self.assertEqual(status, 200, retry)
            self.assertEqual(retry, dict(message_id=saved["message_id"], duplicate=True))
            self.assertEqual(self.request(endpoint, {**data, "text": f"{text}!"}, self.owner)[0], 409)
            url = f"{self.path}/messages/{saved['message_id']}"
            row = self.request(url)[1]
            self.assertEqual([row[k] for k in ("author", "source", "kind", "submitted_by", "text")],
                             ["系统", "room_relay_sent", "notice", "系统", text])
            self.assertEqual([row["relay_sent_" + k] for k in ("room", "title", "relation", "host", "message_id", "queued_id", "interrupted")],
                             [target, "接收房", "child", "主持", message_id, queued, interrupted])
        self.assertEqual(self.request(self.path)[1]["free"]["requests"], [])
        self.assertEqual(last_speech(), previous)
        relay = dict(room_id=target, host="主持", limit=1)
        self.assertEqual(self.say("第一条跨房消息", relay=relay)[0], 201)
        self.assertEqual(self.say("达到互传上限", relay=relay)[0], 409)
        self.assertEqual(self.request(f"/api/rooms/{target}/delete", dict(actor="用户", confirm_title="接收房"), self.owner)[0], 200)
        self.assertIsNone(self.request(url)[1]["relay_sent_title"])

    def test_quoted_mention_of_the_host_wakes_nobody(self):
        """应 8: a host's name inside quotation marks is quoted, not called on."""
        self.say("请 Claude 看看", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.answer(execution["id"], "用户原话是“@Codex 先别动”，又说\"@Codex 别急\"，我照做了。")[0], 201)
        self.assertEqual([item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex"], [])

    def test_inch_marks_do_not_hide_a_real_mention_of_the_host(self):
        """L6: unpaired ASCII quotes used as inch marks keep the mention between them."""
        self.say("请 Claude 看看", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.answer(execution["id"], "5\" 屏放不下，@Codex 请决定是否换 6\" 屏。")[0], 201)
        woken = [item["purpose"] for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex"]
        self.assertEqual(woken, ["notice"])

    def test_owner_read_positions_are_shared_and_only_unread_can_move_back(self):
        first = self.say("First", to=["Claude"])[1]["message"]["id"]
        last = self.say("Second", to=["Claude"])[1]["message"]["id"]
        url = f"{self.path}/owner-read"
        self.assertEqual(self.request(url, token=self.owner), (200, {"message_id": last}))
        self.assertEqual(self.request(url, {"message_id": last}, self.member)[0], 403)
        self.assertEqual(self.request(url, {}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {"message_id": last, "unread": 1}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {"message_id": last + 1000}, self.owner)[0], 404)

        def room_data():
            return next(row for row in self.request("/api/rooms")[1]["rooms"] if row["id"] == self.room["id"])

        self.assertEqual(room_data()["owner_read_until"], 0)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("DELETE FROM room_owner_reads WHERE room_id=?", (self.room["id"],))
        self.assertEqual(room_data()["owner_read_until"], last)
        init_database(self.database, seed=False)
        newest = self.say("Third", to=["Claude"])[1]["message"]["id"]
        self.assertGreater(newest, last)
        self.assertEqual(room_data()["owner_read_until"], last)

        saved = {"owner_read_until": last, "failure_dismissed_at": last}
        self.assertEqual(self.request(url, {"message_id": last, "dismiss_failure": True}, self.owner), (200, saved))
        self.assertEqual(self.request(url, {"message_id": first, "dismiss_failure": True}, self.owner), (200, saved))
        saved["owner_read_until"] = first
        self.assertEqual(self.request(url, {"message_id": last, "unread": True}, self.owner), (200, saved))
        room = next(row for row in self.request("/api/rooms")[1]["rooms"] if row["id"] == self.room["id"])
        self.assertEqual({key: room[key] for key in saved}, saved)
        self.assertEqual(self.request(self.path)[1]["owner_read_until"], saved["owner_read_until"])

    def test_quota_failure_is_classified_held_and_retry_warns(self):
        """必 9: a usage-limit failure tells the host it is lasting with the reset time, holds deliveries, and retry warns."""
        self.say("请 Claude 看看", to=["Claude"])
        failing = self.reserve_for("Claude")[1]
        url = f"{self.path}/executions/{failing['id']}"
        self.assertEqual(self.request(url, {"action": "fail", "reason": "Claude 5-hour 用量已达上限，3pm 重置",
                                            "failure_class": "unknown"}, self.owner)[0], 400)
        reset_at = int(time.time()) + 5 * 3600
        status, failed = self.request(url, {"action": "fail", "reason": "Claude 5-hour 用量已达上限，3pm 重置",
                                            "failure_class": "quota", "resets": "3pm", "reset_at": reset_at}, self.owner)
        self.assertEqual(status, 200, failed)
        self.assertEqual(failed["failure"], {"class": "quota", "resets": "3pm", "reset_at": reset_at, "lasting": True})
        def attention():
            room = next(item for item in self.request("/api/rooms")[1]["rooms"] if item["id"] == self.room["id"])
            return room["attention"], room["quota_resets_at"]

        self.assertEqual(attention(), ("quota", reset_at))
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE execution_failures SET reset_at=1 WHERE execution_id=?", (failing["id"],))
        self.assertEqual(attention(), ("failed", None))
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE execution_failures SET reset_at=? WHERE execution_id=?", (reset_at, failing["id"]))
        notice = self.messages()[-1][1]
        self.assertIn("额度已用尽", notice)
        self.assertIn("重置时间：3pm", notice)
        claude = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
        self.assertEqual((claude["held_until"], claude["quota_until"]), (reset_at, reset_at), "held until the reset, not a fixed hour")
        # The owner's new message is tried at once (2026-11-16: a message nobody answers is worse than one more failure).
        self.say("再问一次", to=["Claude"])
        again = self.reserve_for("Claude")
        self.assertEqual(again[0], 200, again)
        self.request(f"{self.path}/executions/{again[1]['id']}", {"action": "fail", "reason": "仍然超限",
                                                                   "failure_class": "quota", "resets": "3pm", "reset_at": reset_at}, self.owner)
        self.assertEqual(self.reserve_for("Claude")[0], 409, "a second usage-limit failure holds it again")
        status, retried = self.request(f"{self.path}/executions/{again[1]['id']}", {"action": "retry"}, self.owner)
        self.assertEqual(status, 200, retried)
        self.assertIn("额度重置前重试多半仍会失败", retried["warning"])
        self.assertEqual(attention(), ("", None))
        self.assertEqual(self.reserve_for("Claude")[0], 200, "the owner's retry lifts the hold")

    def test_signed_out_and_truncated_failures_are_classified_without_a_quota_hold(self):
        """A signed-out member asks for signing in again and retry warns; neither class holds deliveries like quota."""
        self.say("请 Claude 看看", to=["Claude"])
        failing = self.reserve_for("Claude")[1]
        url = f"{self.path}/executions/{failing['id']}"
        status, failed = self.request(url, {"action": "fail", "reason": "Antigravity CLI ERROR：Eligibility check failed: UNAUTHENTICATED (401)",
                                            "failure_class": "auth"}, self.owner)
        self.assertEqual(status, 200, failed)
        self.assertEqual(failed["failure"], {"class": "auth", "lasting": True})
        self.assertIn("重新登录", self.messages()[-1][1])
        self.say("再问一次", to=["Claude"])
        claude = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
        self.assertFalse(claude.get("held_until"), "only quota holds deliveries until a reset")
        status, retried = self.request(url, {"action": "retry"}, self.owner)
        self.assertEqual(status, 200, retried)
        self.assertIn("重新登录该软件之前，重试仍会失败", retried["warning"])
        truncated = self.reserve_for("Claude")[1]
        status, failed = self.request(f"{self.path}/executions/{truncated['id']}", {"action": "fail",
            "reason": "模型输出在 1 个 token 处达到输出上限后结束，未提交结果", "failure_class": "output_truncated"}, self.owner)
        self.assertEqual(status, 200, failed)
        self.assertEqual(failed["failure"], {"class": "output_truncated", "lasting": False})

    def test_compaction_and_policy_failures_are_visible_without_quota_holds(self):
        """The room exposes actionable classes, not a reset timer or an automatic retry."""
        for kind, advice in (("compaction_failed", "缩短输入或拆分任务"), ("policy_blocked", "不要原样重试"),
                             ("region_blocked", "当前网络出口地区不被支持，请检查代理")):
            with self.subTest(kind=kind):
                self.say("请 Claude 处理", to=["Claude"])
                execution = self.reserve_for("Claude")[1]
                status, failed = self.request(f"{self.path}/executions/{execution['id']}", {
                    "action": "fail", "reason": "structured failure", "failure_class": kind}, self.owner)
                self.assertEqual(status, 200, failed)
                self.assertEqual(failed["failure"], {"class": kind, "lasting": False})
                self.assertFalse(failed.get("retry"))
                self.assertIn(advice, self.messages()[-1][1])
                view = self.request(self.path)[1]
                card = next(item for item in view["free"]["executions"] if item["id"] == execution["id"])
                self.assertEqual(card["failure_class"], kind)
                member = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
                self.assertFalse(member.get("held_until"))

    def test_captured_reply_mentioning_the_host_wakes_nobody(self):
        """A captured reply keeps its @host text but never asks the host, even once the room is idle."""
        self.say("请 Claude 看看", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        status, saved = self.answer(execution["id"], "需要 @Codex 处理。", source="auto")
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.request(f"{self.path}/messages/{saved['message']['id']}")[1]["text"], "需要 @Codex 处理。")
        self.assertEqual([item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex"], [])

    def test_away_voids_work_and_return_needs_a_new_credential(self):
        """Leaving cancels only that member's work; old credential copies never revive."""
        self.say("两人", to=["Claude", "Codex"])
        claude = self.reserve_for("Claude")[1]
        codex = self.reserve_for("Codex")[1]
        codex_id = self.member_id("Codex")
        view = self.request(f"{self.path}/members/{codex_id}", {"action": "away"}, self.owner)[1]
        statuses = {member["name"]: (member["status"], member["execution"]["status"]) for member in view["members"]}
        self.assertEqual(statuses, {"Claude": ("active", "dispatched"), "Codex": ("away", "cancelled")})
        self.assertEqual(self.say("只给离开的人", to=["Codex"])[0], 400)
        late = {"author": "Codex", "text": "迟到", "submission_id": uuid.uuid4().hex, "execution_id": codex["id"]}
        self.assertEqual(self.request(f"{self.path}/messages", late, self.codex)[0], 403)
        self.assertEqual(self.request(f"{self.path}/members/{codex_id}", {"action": "active", "token": self.codex}, self.owner)[0], 400)
        renewed = uuid.uuid4().hex
        self.assertEqual(self.request(f"{self.path}/members/{codex_id}", {"action": "active", "token": renewed}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/messages", {**late, "submission_id": uuid.uuid4().hex}, self.codex)[0], 403)
        self.assertEqual(self.request(f"{self.path}/messages", {**late, "submission_id": uuid.uuid4().hex}, renewed)[0], 409)
        self.assertEqual(self.answer(claude["id"])[0], 201)

    def test_a_member_back_from_away_has_its_dropped_questions_listed_to_the_host(self):
        """Coming back does not re-dispatch what leaving cancelled; the host is told which messages, once."""
        asked = self.say("给 Codex", to=["Codex"])[1]["message"]["id"]
        codex_id = self.member_id("Codex")
        back = lambda: self.request(f"{self.path}/members/{codex_id}", {"action": "active", "token": uuid.uuid4().hex}, self.owner)[0]
        self.request(f"{self.path}/members/{codex_id}", {"action": "away"}, self.owner)
        self.assertEqual(back(), 200)
        notices = [text for _, text, _ in self.messages() if "已请回" in text]
        self.assertEqual(len(notices), 1)
        self.assertIn(f"#{asked}", notices[0])
        self.assertNotIn(("Codex", "pending"), [(item["member"], item["status"]) for item in self.request(self.path)[1]["free"]["requests"]])
        self.request(f"{self.path}/members/{codex_id}", {"action": "away"}, self.owner)
        self.assertEqual(back(), 200)
        self.assertEqual(len([text for _, text, _ in self.messages() if "已请回" in text]), 1, "the same dropped questions are listed once")

    def test_removed_host_hands_unnamed_message_to_the_new_host(self):
        """An unnamed message waiting on the host must still reach its successor, and the cancelled request says why."""
        message = FreeRoomTests.say(self, "没点名的问题")[1]["message"]
        codex_id = self.member_id("Codex")
        self.assertEqual(self.request(f"{self.path}/members/{codex_id}", {"action": "remove"}, self.owner)[0], 200)
        room = self.request(self.path)[1]
        mine = [(item["member"], item["status"], item["purpose"], item["cancel_reason"]) for item in room["free"]["requests"]
                if item["message_id"] == message["id"]]
        self.assertEqual(room["host"], "Claude")
        self.assertEqual(sorted(mine), [("Claude", "pending", "route", None), ("Codex", "cancelled", "route", "member_removed")])

    def test_switching_host_moves_unstarted_routes_and_stop_records_its_reason(self):
        """A host change moves pending unnamed messages; stopping a member records user_stop."""
        message = FreeRoomTests.say(self, "没点名的问题")[1]["message"]
        claude_id = self.member_id("Claude")
        self.assertEqual(self.request(f"{self.path}/members/{claude_id}", {"action": "role", "role": "host"}, self.owner)[0], 200)
        room = self.request(self.path)[1]
        mine = sorted((item["member"], item["status"], item["cancel_reason"]) for item in room["free"]["requests"] if item["message_id"] == message["id"])
        self.assertEqual(mine, [("Claude", "pending", None), ("Codex", "cancelled", "rerouted")])
        self.reserve_for("Claude")
        self.assertEqual(self.request(f"{self.path}/members/{claude_id}/interrupt", {}, self.owner)[0], 200)
        room = self.request(self.path)[1]
        self.assertEqual([item["cancel_reason"] for item in room["free"]["requests"] if item["member"] == "Claude"], ["user_stop"])

    def test_archive_voids_open_work(self):
        """Archiving a free room cancels delivering and pending requests so nothing is answered or delivered later."""
        self.say("给 Claude", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        self.say("再来一条", to=["Claude"])
        self.assertEqual(self.request(f"{self.path}/archive", {"actor": "用户"}, self.owner)[0], 200)
        room = self.request(self.path)[1]
        self.assertEqual({(item["status"], item["cancel_reason"]) for item in room["free"]["requests"]}, {("cancelled", "archived")})
        self.assertEqual(next(item for item in room["free"]["executions"] if item["id"] == execution["id"])["status"], "cancelled")

    def test_registered_manual_member_can_be_adopted_in_a_free_room(self):
        """Once registered and its CLI reported a session, the owner's service takes the member over like a woken one."""
        gemini = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini, "access": "manual"}, self.owner)
        gemini_id = self.member_id("Antigravity")
        renewed = uuid.uuid4().hex + uuid.uuid4().hex
        adopt = {"action": "adopt", "adapter": "antigravity_cli", "session_id": "session-1", "token": renewed}
        self.assertEqual(self.request(f"{self.path}/members/{gemini_id}", adopt, self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/register", {}, gemini)[0], 200)
        self.assertEqual(self.request(f"{self.path}/members/{gemini_id}", adopt, self.owner)[0], 400, "no session reported yet")
        # The CLI reports its session in headers on any call; reading the room is enough.
        urlopen(Request(self.base + self.path, headers={"X-Discussion-Token": gemini, "X-Discussion-Session": adopt["session_id"],
                                                         "X-Discussion-Session-Client": "antigravity"}), timeout=10).close()
        self.assertEqual(self.request(f"{self.path}/members/{gemini_id}", {**adopt, "token": self.member}, self.owner)[0], 400, "a credential already in use")
        # A refused takeover is kept for the reported session, so the page can say why requests stay undelivered.
        failed = {"action": "adopt_failed", "session_id": "session-1", "reason": "会话属于其他目录"}
        self.assertEqual(self.request(f"{self.path}/members/{gemini_id}", {**failed, "session_id": "other"}, self.owner)[0], 400)
        status, view = self.request(f"{self.path}/members/{gemini_id}", failed, self.owner)
        self.assertEqual(status, 200, view)
        self.assertEqual(next(item for item in view["members"] if item["name"] == "Antigravity")["adopt_error"], "会话属于其他目录")
        status, adopted = self.request(f"{self.path}/members/{gemini_id}", adopt, self.owner)
        self.assertEqual(status, 200, adopted)
        member = next(item for item in adopted["members"] if item["name"] == "Antigravity")
        self.assertEqual((member["access"], member["session_mode"], member["adopt_error"]), ("runner", "borrowed", ""))
        # The service now answers with the credential it generated; the browser-made one no longer works.
        self.assertEqual(self.request(f"{self.path}/register", {}, gemini)[0], 403)
        inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]
        self.assertIn("Antigravity", [item["name"] for item in inbox["members"]])

        def speak(token):
            return self.request(f"{self.path}/messages", {"author": "Antigravity", "text": "我来开场", "source": "cli", "proactive": True,
                                                          "submission_id": uuid.uuid4().hex}, token)
        status, refused = speak(gemini)
        self.assertEqual((status, refused.get("code")), (403, "adopted"), "the old manual credential still cannot write, and says so")
        self.assertIn("主动发言凭据", refused["error"])
        # Before any task reaches it, the taken-over member speaks with the credential the service wrote at takeover.
        status, saved = speak(renewed)
        self.assertEqual((status, saved["message"]["proactive"]), (201, 1), saved)
        self.say("@Antigravity 看看", to=["Antigravity"])
        self.assertEqual(speak(renewed)[0], 409, "a pending request is still answered first")

    def test_manual_member_answers_by_request_and_is_never_delivered(self):
        """A manual member is skipped by the runner and closes only its own open requests."""
        gemini = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": gemini, "access": "manual"}, self.owner)
        self.assertEqual(self.say("先别点 Antigravity", to=["Antigravity"])[0], 400, "an unregistered manual member does not exist yet")
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[1]["observers"], [])
        self.assertEqual(self.request(f"{self.path}/register", {}, gemini)[0], 200)
        self.say("请 Antigravity 看看", to=["Antigravity", "Claude"])
        inbox = self.request(f"{self.path}/inbox", token=self.owner)[1]
        self.assertEqual([member["name"] for member in inbox["members"]], ["Claude", "Codex"])
        self.assertEqual([member["name"] for member in inbox["observers"]], ["Antigravity"])
        self.assertEqual(self.reserve_for("Antigravity")[0], 404)
        requests = {item["member"]: item["id"] for item in self.request(self.path)[1]["free"]["requests"]}

        def post(**extra):
            return self.request(f"{self.path}/messages", {"author": "Antigravity", "text": "我的看法", "source": "cli",
                                                          "submission_id": uuid.uuid4().hex, **extra}, gemini)
        self.assertEqual(post(request_ids=[requests["Claude"]])[0], 409)
        self.assertEqual(post(execution_id=1)[0], 400)
        self.assertEqual(post(request_ids=[requests["Antigravity"]])[0], 201)
        self.assertEqual(post()[0], 201)
        states = {item["member"]: item["status"] for item in self.request(self.path)[1]["free"]["requests"]}
        self.assertEqual(states, {"Antigravity": "completed", "Claude": "pending"})

    def test_file_diffs_show_counts_with_the_room_and_patches_to_the_owner(self):
        """Only attributed counts travel with cards. File metadata has a separate read from patches."""
        self.say("改首页", to=["Claude"])
        execution = self.reserve_for("Claude")[1]
        diffs = [{"path": "index.html", "added": 2, "removed": 1, "patch": "@@ -1,1 +1,2 @@\n-a\n+b\n+c", "truncated": False},
                 {"path": "logo.png", "skipped": "binary"}, {"path": "other.css", "added": 5, "removed": 0, "patch": "+css"},
                 {"path": "elsewhere.txt", "added": 1, "removed": 0, "patch": "+x"}]
        body = {"action": "report", "changes": ["index.html", "logo.png", "other.css"],
                "edited": ["index.html", "logo.png", "elsewhere.txt"], "diffs": diffs}
        status, saved = self.request(f"{self.path}/executions/{execution['id']}",
                                     {**body, "provisional": True}, self.owner)
        self.assertEqual(status, 200, saved)
        report = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == execution["id"])
        self.assertEqual(report["change_summary"], {"count": 2, "added": 2, "removed": 1, "counted": True, "provisional": True,
                                                   "changes": ["index.html", "logo.png"],
                                                   "diff_stats": [{"path": "index.html", "added": 2, "removed": 1, "truncated": False},
                                                                  {"path": "logo.png", "skipped": "binary"}]})
        batch = self.request(f"{self.path}/messages?after=0&cards=1&withdrawn=include")[1]["cards"]
        history = next(item for item in batch["executions"] if item["id"] == execution["id"])
        self.assertEqual(history["change_summary"], report["change_summary"])
        for card in (report, history):
            self.assertFalse({"changes", "edited", "diff_stats", "diffs"} & card.keys())
        details_path = f"{self.path}/executions/{execution['id']}/changes"
        status, details = self.request(details_path, token=self.member)
        self.assertEqual(status, 200, details)
        self.assertEqual(details["changes"], ["index.html", "logo.png", "other.css"])
        self.assertEqual(details["edited"], ["index.html", "logo.png"])
        self.assertEqual(details["diff_stats"], [{"path": "index.html", "added": 2, "removed": 1, "truncated": False},
                                                 {"path": "logo.png", "skipped": "binary"},
                                                 {"path": "other.css", "added": 5, "removed": 0, "truncated": False}])
        self.assertEqual(self.request(details_path, token=self.codex)[0], 200)
        path = f"{self.path}/executions/{execution['id']}/diff"
        self.assertEqual(self.request(path, token=self.member)[0], 403)
        self.assertEqual(self.request(path, token=self.owner)[1]["diffs"][0]["patch"], diffs[0]["patch"])
        final_paths = [f"file-{index}.js" for index in range(6)]
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}",
                                      {**body, "changes": final_paths, "edited": final_paths}, self.owner)[0], 200)
        final = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == execution["id"])
        self.assertEqual(final["change_summary"], {"count": 6, "added": 0, "removed": 0, "counted": False, "provisional": False})
        self.assertEqual(self.request(details_path, token=self.owner)[1]["changes"], final_paths)

    def test_room_visitors_can_read_file_metadata_but_not_patches(self):
        """No control credential is needed for filenames in the room's normal read mode."""
        self.say("检查改动", to=["Codex"])
        execution = self.reserve_for("Codex")[1]
        path = f"{self.path}/executions/{execution['id']}"
        body = {"action": "report", "changes": ["main.js"], "edited": ["main.js"],
                "diffs": [{"path": "main.js", "added": 1, "removed": 0, "patch": "+new"}]}
        self.assertEqual(self.request(path, body, self.owner)[0], 200)
        status, details = self.request(f"{path}/changes")
        self.assertEqual(status, 200, details)
        self.assertEqual(details["changes"], ["main.js"])
        self.assertEqual(details["diff_stats"], [{"path": "main.js", "added": 1, "removed": 0, "truncated": False}])
        self.assertEqual(self.request(f"{path}/changes", token=self.member)[0], 200)
        self.assertEqual(self.request(f"{path}/diff")[0], 403)
        self.start_session()
        status, blocked = self.request(f"{path}/changes")
        self.assertEqual((status, blocked["code"]), (403, "reading_boundary"))
        self.assertEqual(self.request(f"{path}/changes", token=self.member)[0], 403)
        view = self.request(self.path)[1]["free"]["executions"]
        summary = next(item["change_summary"] for item in view if item["id"] == execution["id"])
        self.assertTrue(summary["unavailable"])
        self.assertFalse({"changes", "diff_stats"} & summary.keys())
        self.assertEqual(self.request(f"{self.path}/executions/changes?ids={execution['id']}")[1]["items"], {})
        self.assertEqual(self.request(f"{path}/changes", token=self.owner)[0], 200)

    def test_execution_changes_batch_keeps_valid_rows_when_some_are_unavailable(self):
        """One batch returns the same patch-free details, even with missing or damaged entries."""
        self.say("并行修改", to=["Claude", "Codex"])
        first, damaged = (self.reserve_for(member)[1]["id"] for member in ("Claude", "Codex"))
        path = f"{self.path}/executions/{first}"
        report = {"action": "report", "changes": ["main.js"], "edited": ["main.js"],
                  "diffs": [{"path": "main.js", "added": 1, "removed": 0, "patch": "+private"}]}
        self.assertEqual(self.request(path, report, self.owner)[0], 200)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET diffs=? WHERE id=?", ("invalid", damaged))
        batch = f"{self.path}/executions/changes?ids="
        status, result = self.request(f"{batch}{first},{damaged},{damaged + 100},{first}")
        self.assertEqual(status, 200, result)
        self.assertEqual(result, {"items": {str(first): self.request(path + "/changes")[1]}})
        self.assertNotIn("patch", result["items"][str(first)]["diff_stats"][0])
        self.assertEqual(self.request(batch + "invalid")[0], 400)
        self.assertEqual(self.request(batch + ",".join(["1"] * 101))[0], 400)

    def test_changes_without_edited_files_are_not_reported_as_conflicts(self):
        """Overlapping snapshots alone cannot tell who wrote a file, so they are not flagged; the report is recorded once."""
        self.say("改首页", to=["Claude", "Codex"])
        claude, codex = self.reserve_for("Claude")[1], self.reserve_for("Codex")[1]

        def report(execution, files):
            return self.request(f"{self.path}/executions/{execution['id']}", {"action": "report", "changes": files}, self.owner)
        self.assertEqual(report(claude, ["index.html", "a.css"])[0], 200)
        self.assertEqual(report(claude, ["b.css"])[0], 409)
        # What had changed when the answer arrived is replaced once by the report after the software exits.
        early = {"action": "report", "provisional": True, "changes": ["early.css"]}
        self.assertEqual(self.request(f"{self.path}/executions/{codex['id']}", early, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/executions/{codex['id']}", early, self.owner)[0], 409)
        self.assertEqual(report(codex, "x")[0], 400)
        self.assertEqual(report(codex, ["index.html"])[0], 200)
        self.assertEqual(self.request(self.path)[1]["free"]["conflicts"], [])

    def test_conflicts_follow_the_files_each_member_reported_editing(self):
        """Concurrent snapshots see each other's files: only a file both sides' edit tools wrote is flagged."""
        self.say("分头改", to=["Claude", "Codex"])
        claude, codex = self.reserve_for("Claude")[1], self.reserve_for("Codex")[1]

        def report(execution, edited):
            body = {"action": "report", "changes": ["a.css", "index.html", "shared.md"], "edited": edited}
            return self.request(f"{self.path}/executions/{execution['id']}", body, self.owner)
        self.assertEqual(report(claude, ["a.css", "shared.md", "outside.txt"])[0], 200)
        self.assertEqual(report(codex, ["index.html", "shared.md"])[0], 200)
        conflicts = self.request(self.path)[1]["free"]["conflicts"]
        self.assertEqual(conflicts, [{"members": ["Claude", "Codex"], "executions": [claude["id"], codex["id"]], "files": ["shared.md"]}])

class HostRoomTests(FreeRoomTests):
    """A room hosted by Claude with Codex and Antigravity as runner members; shared by host and goal tests."""

    expected_host = "Claude"
    member_id = MultiMemberTests.member_id
    reserve_for = MultiMemberTests.reserve_for
    def say(self, text, token=None, **extra):
        """Name Claude unless told otherwise, as in the multi-member cases."""
        return FreeRoomTests.say(self, text, token, **({"to": ["Claude"]} | extra))

    def setUp(self):
        """Claude hosts; Codex and a third runner member, Antigravity, work."""
        super().setUp()
        self.codex, self.gemini = uuid.uuid4().hex, uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Codex", "token": self.codex}, self.owner)
        self.request(f"{self.path}/members", {"name": "Antigravity", "token": self.gemini}, self.owner)
        status, view = self.request(f"{self.path}/members/{self.member_id('Claude')}", {"action": "role", "role": "host"}, self.owner)
        self.assertEqual(status, 200, view)
        self.tokens = {"Claude": self.member, "Codex": self.codex, "Antigravity": self.gemini}

    def requests(self):
        """Current requests as (member, purpose, status) triples."""
        return [(item["member"], item["purpose"], item["status"]) for item in self.request(self.path)[1]["free"]["requests"]]

    def work(self, name, **extra):
        """Reserve a member's requests and answer them, optionally naming members as the host."""
        execution = self.reserve_for(name)[1]
        status, saved = self.request(f"{self.path}/messages", {"author": name, "text": f"{name} 完成", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex, "execution_id": execution["id"], **extra}, self.tokens[name])
        self.assertEqual(status, 201, saved)
        return execution


class HostTests(HostRoomTests):
    """An AI host routes unnamed messages, dispatches members, and is woken once per finished batch."""

    def test_declared_waits_follow_messages_and_survive_duplicate_submission(self):
        self.assertEqual(self.say("Cannot mark a user message", awaiting_user=True)[0], 400)
        self.assertEqual(self.answer(None, awaiting_user=True)[0], 400)
        self.say("Please proceed")
        execution_id = self.reserve_for("Claude")[1]["id"]
        self.assertEqual(self.answer(execution_id, awaiting_user=1)[0], 400)
        submission = {"awaiting_user": True, "submission_id": uuid.uuid4().hex}
        status, saved = self.answer(execution_id, **submission)
        self.assertEqual(status, 201, saved)
        message_id = saved["message"]["id"]
        status, saved = self.answer(execution_id, **submission)
        self.assertEqual(status, 200, saved)
        self.assertEqual(self.answer(execution_id, **(submission | {"awaiting_user": False}))[0], 409)

        self.work_proactive_wait()
        waits = self.request(self.path)[1]["free"]["waits"]
        self.assertEqual([(item["message_id"], item["member"]) for item in waits][:1], [(message_id, "Claude")])
        self.assertEqual(len(waits), 2)
        listing = self.request("/api/rooms")[1]["rooms"]
        room = next(room for room in listing if room["id"] == self.room["id"])
        self.assertEqual(room["waiting_user_since"], waits[0]["created_at"])
        self.assertEqual(room["attention"], "waiting_user")

        status, saved = self.say("Please continue")
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        listing = self.request("/api/rooms")[1]["rooms"]
        self.assertIsNone(next(room for room in listing if room["id"] == self.room["id"])["waiting_user_since"])
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        opened = [event["data"]["wait_id"] for event in events if event["kind"] == "wait.opened"]
        closed = [event["data"] for event in events if event["kind"] == "wait.closed"]
        self.assertEqual(opened, [item["id"] for item in waits])
        self.assertCountEqual(
            [(row["wait_id"], row["end_message_id"], row["end_reason"]) for row in closed],
            [(item["id"], saved["message"]["id"], "user") for item in waits],
        )

    def test_owner_can_end_a_wait_without_writing_in_the_room(self):
        """不用等我: the owner ends a wait a host marked by mistake; nothing is posted and the room stops waiting."""
        self.say("Please proceed")
        execution_id = self.reserve_for("Claude")[1]["id"]
        status, saved = self.answer(execution_id, awaiting_user=True, submission_id=uuid.uuid4().hex)
        self.assertEqual(status, 201, saved)
        messages = len(self.request(f"{self.path}/messages")[1]["messages"])
        url = f"{self.path}/owner-read"
        self.assertEqual(self.request(url, {"message_id": 0, "end_wait": 1}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {"message_id": 0, "end_wait": True}, self.tokens["Claude"])[0], 403)
        self.assertEqual(self.request(url, {"message_id": 0, "end_wait": True}, self.owner)[0], 200)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        room = next(row for row in self.request("/api/rooms")[1]["rooms"] if row["id"] == self.room["id"])
        self.assertIsNone(room["waiting_user_since"])
        self.assertEqual(len(self.request(f"{self.path}/messages")[1]["messages"]), messages)
        self.assert_wait_closed(saved["message"]["id"], "user")

    def assert_wait_closed(self, message_id, reason):
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        closed = [event["data"] for event in events
                  if event["kind"] == "wait.closed" and event["data"]["message_id"] == message_id]
        self.assertEqual([(row["end_reason"], row["end_message_id"]) for row in closed], [(reason, 0)])

    def test_wait_replaced_by_next_reply_from_same_member(self):
        first = self.work_proactive_wait()
        second = self.work_proactive_wait()
        waits = self.request(self.path)[1]["free"]["waits"]
        self.assertEqual([row["message_id"] for row in waits], [second])
        self.assert_wait_closed(first, "superseded")

        self.work_proactive_wait(awaiting_user=False)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(second, "superseded")

    def test_wait_closed_on_any_new_message_from_other_member_or_relay(self):
        self.say("Please proceed")
        execution = self.reserve_for("Claude")[1]["id"]
        first = self.answer(execution, awaiting_user=True)[1]["message"]["id"]
        # Another member posting a plain message clears Claude's open wait.
        status, other = self.request(f"{self.path}/messages", {
            "author": "Codex", "text": "补充进展", "proactive": True, "submission_id": uuid.uuid4().hex,
        }, self.tokens["Codex"])
        self.assertEqual(status, 201, other)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(first, "superseded")

        # A cross-room relay message also clears open waits without recording a direct user reply.
        second = self.work_proactive_wait()
        parent = self.request("/api/rooms", {"title": "父房", "members": [{"name": "Codex", "token": uuid.uuid4().hex}]}, self.owner)[1]["id"]
        status, relayed = self.say("同步通知", relay={"room_id": parent, "host": "主持", "expect": "none"})
        self.assertEqual(status, 201, relayed)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(second, "superseded")

    def test_wait_closed_on_rewind(self):
        anchor = self.say("Go ahead")[1]["message"]["id"]
        execution = self.reserve_for("Claude")[1]["id"]
        waiting = self.answer(execution, awaiting_user=True)[1]["message"]["id"]
        plan = self.request(f"{self.path}/rewind?message_id={anchor}", token=self.owner)[1]
        status, result = self.request(f"{self.path}/rewind", {
            "message_id": anchor, "revision": plan["revision"],
        }, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(waiting, "withdrawn")

    def test_wait_closed_on_dispatch_withdrawal(self):
        self.say("Go ahead")
        execution = self.reserve_for("Claude")[1]["id"]
        status, saved = self.answer(execution, to=["Antigravity"], awaiting_user=True)
        self.assertEqual(status, 201, saved)
        waiting = saved["message"]["id"]
        status, result = self.request(f"{self.path}/dispatches/{waiting}/withdraw", {}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(waiting, "withdrawn")

    def test_wait_closed_on_member_removal(self):
        waiting = self.work_proactive_wait()
        status, result = self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "remove"}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.request(self.path)[1]["free"]["waits"], [])
        self.assert_wait_closed(waiting, "member_removed")

    def test_wait_flag_rejected_on_special_message_routes(self):
        self.assertEqual(self.say("trigger", steward_proactive=True, awaiting_user=False)[0], 400)
        self.assertEqual(self.say("relay", relay={"room_id": "parent", "host": "Claude"},
                                  interrupt=True, awaiting_user=False)[0], 400)

    def work_proactive_wait(self, awaiting_user=True):
        status, saved = self.request(f"{self.path}/messages", {
            "author": "Codex", "text": "Please confirm", "submission_id": uuid.uuid4().hex,
            "proactive": True, "awaiting_user": awaiting_user,
        }, self.codex)
        self.assertEqual(status, 201, saved)
        return saved["message"]["id"]

    def test_host_reads_the_event_log_and_others_executions_without_private_chats_or_message_text(self):
        """The host diagnoses from the log and any member's execution; private chats and message text stay out of its copy."""
        FreeRoomTests.say(self, "请改首页标题", to=["Codex"])
        execution = self.reserve_for("Codex")[1]
        codex = self.member_id("Codex")
        self.request(f"{self.path}/members/{codex}/chat", {"text": "私下的话", "submission_id": "c-1"}, self.owner)
        status, log = self.request(f"{self.path}/events", token=self.member)
        self.assertEqual(status, 200, log)
        text = json.dumps(log, ensure_ascii=False)
        self.assertNotIn("私下的话", text)
        self.assertNotIn("请改首页标题", text)
        self.assertIn("execution.created", [event["kind"] for event in log["events"]])
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", token=self.member)[0], 200)
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", token=self.gemini)[0], 403)

    def test_a_member_reads_only_the_events_that_concern_it(self):
        """A member sees its own work, its own writes and why others' actions changed it; nothing of another member's."""
        FreeRoomTests.say(self, "写第一集")
        dispatch = self.host_dispatch(to=["Codex", "Antigravity"])
        self.request(f"{self.path}/members/{self.member_id('Codex')}/chat", {"text": "私下的话", "submission_id": "c-2"}, self.owner)
        self.assertEqual(self.request(f"{self.path}/messages", {"author": "Codex", "text": "未绑定执行", "source": "cli",
                                                                "submission_id": "refused-1"}, self.codex)[0], 400)
        self.assertEqual(self.request(f"{self.path}/dispatches/{dispatch}/withdraw", {}, self.owner)[0], 200)
        codex = self.member_id("Codex")
        status, log = self.request(f"{self.path}/events", token=self.codex)
        self.assertEqual(status, 200, log)
        events = log["events"]
        self.assertTrue(events)
        for event in events:
            data = event["data"]
            self.assertTrue(data.get("member_id") in (None, codex) and data.get("actor") in (None, "member:Codex"), event)
        kinds = [event["kind"] for event in events]
        self.assertIn("request.created", kinds)
        self.assertIn("api.rejected", kinds, "its own refused write")
        self.assertTrue(any(event["kind"] == "request.cancel_reason" and event["data"]["reason"] for event in events),
                        "the withdrawal says why its request ended")
        text = json.dumps(log, ensure_ascii=False)
        self.assertNotIn("私下的话", text)
        self.assertNotIn("写第一集", text)
        self.assertNotIn("派活", text)
        # The host still reads all of it, including the other member's requests.
        everything = self.request(f"{self.path}/events", token=self.member)[1]["events"]
        self.assertTrue(any(event["data"].get("member_id") == self.member_id("Antigravity") for event in everything))
        status, trace = self.request(f"{self.path}/trace?message_id={dispatch}", token=self.codex)
        self.assertEqual(status, 200, trace)
        self.assertTrue(any(record["kind"] == "request" for record in trace["records"]))
        self.assertTrue(all(record["data"].get("member_id") in (None, codex) for record in trace["records"]))
        self.assertNotIn("私下的话", json.dumps(trace, ensure_ascii=False))
        self.assertEqual(self.request(f"{self.path}/trace?message_id={dispatch}", token=uuid.uuid4().hex)[0], 403)
        # In a discussion the member's reading boundary also bounds the log.
        with mock.patch("backend.session_room.session_message_access", return_value=dispatch - 1):
            bounded = self.request(f"{self.path}/events", token=self.codex)[1]["events"]
        self.assertTrue(bounded)
        self.assertFalse([event for event in bounded if event["data"].get("message_id") == dispatch])
        self.assertEqual(self.request(f"{self.path}/events", token=uuid.uuid4().hex)[0], 403)

    def host_dispatch(self, **extra):
        """The host answers its route request by dispatching; returns the dispatch message id."""
        execution = self.reserve_for("Claude")[1]
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex, "execution_id": execution["id"], **extra}, self.member)
        self.assertEqual(status, 201, saved)
        return saved["message"]["id"]

    def test_private_dispatch_reason_survives_retry_review_and_management_backup(self):
        self.say("安排工作")
        host = self.reserve_for("Claude")[1]["id"]
        reason = "曾按相同标准验收过这组文件"
        body = "请验收文件。\n分工理由：这行是用户要求保留的原文"
        fields = {"to": ["Codex"], "dispatch_reason": reason, "submission_id": "private-reason-01"}
        status, result = self.answer(host, body, **fields)
        self.assertEqual(status, 201, result)
        message_id = result["message"]["id"]
        self.assertEqual(self.answer(host, body, **fields)[0], 200)
        self.assertEqual(self.answer(host, body, **{**fields, "dispatch_reason": "不同依据"})[0], 409)
        for route in (f"/messages/{message_id}", "/messages?after=0&withdrawn=include&cards=1", "/timeline", "/events"):
            ordinary = self.request(self.path + route, token=self.owner)[1]
            self.assertNotIn(reason, json.dumps(ordinary, ensure_ascii=False))
        shown = self.request(f"{self.path}/messages/{message_id}", token=self.codex)[1]
        self.assertEqual(shown["text"], body)
        self.assertNotIn("dispatch_reason", shown)
        self.assertNotIn("message_dispatch_reasons", self.request(f"{self.path}/backup", token=self.codex)[1]["tables"])
        self.server.local_site = True
        self.assertEqual(self.request(f"/api/dispatches?room={self.room['id']}")[1]["records"][0]["reason"], reason)
        rating = f"{self.path}/dispatch-feedback/{message_id}"
        self.assertEqual(self.request(rating, {"rating": "bad"}, self.owner)[0], 200)
        self.assertEqual(self.request(rating, token=self.owner)[1]["reason"], reason)
        backup = self.request(f"{self.path}/backup", token=self.owner)[1]
        self.assertEqual(backup["tables"]["message_dispatch_reasons"], [{"message_id": message_id, "reason": reason}])
        backup["tables"]["rooms"][0]["id"] = "reasoncopy"
        self.assertEqual(self.request("/api/rooms/import", backup, uuid.uuid4().hex)[0], 201)
        imported, = self.request("/api/dispatches?room=reasoncopy")[1]["records"]
        self.assertNotEqual(imported["message_id"], message_id)
        self.assertEqual(imported["reason"], reason)

    def test_dispatch_reason_on_a_zero_chain_matches_the_work_actually_sent(self):
        """A legacy request may lack its chain. An unbound batch cannot send, but a detached request can."""
        self.say("安排复核")
        host = self.reserve_for("Claude")[1]["id"]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_requests SET chain_id=0 WHERE execution_id=?", (host,))
        fields = {"dispatch_reason": "熟悉基线", "submission_id": "zero-chain-reason"}
        for _ in range(2):
            self.assertEqual(self.answer(host, to=["Codex"], **fields)[0], 400)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertIsNone(connection.execute("SELECT id FROM messages WHERE submission_id=?", (fields["submission_id"],)).fetchone())
        status, sent = self.answer(host, detach=["Codex"], **fields)
        self.assertEqual(status, 201, sent)
        self.assertTrue(sent["message"]["host_dispatch"])
        self.assertEqual(self.answer(host, detach=["Codex"], **fields)[0], 200)
        rows = self.request(f"{self.path}/backup", token=self.owner)[1]["tables"]["message_dispatch_reasons"]
        self.assertEqual(rows, [{"message_id": sent["message"]["id"], "reason": "熟悉基线"}])

    def test_dispatch_reason_uses_the_summary_character_limit(self):
        dispatch = {"proactive": True, "to": ["Codex"], "submission_id": "reason-length-check"}
        limit = "🧪" * 1000
        for text, extra in (("请复核", {"dispatch_reason": limit + "字"}), ("请复核\n分工理由：" + limit + "字", {})):
            status, result = self.answer(None, text, **dispatch, **extra)
            self.assertEqual(status, 400, result)
        status, result = self.answer(None, "请复核\n分工理由：  " + limit, **dispatch)
        self.assertEqual(status, 201, result)
        self.assertEqual(self.answer(None, "请复核", **dispatch, dispatch_reason=limit)[0], 200)
        rows = self.request(f"{self.path}/backup", token=self.owner)[1]["tables"]["message_dispatch_reasons"]
        self.assertEqual(rows, [{"message_id": result["message"]["id"], "reason": limit}])

    def test_legacy_dispatch_reason_moves_only_from_a_final_prose_line(self):
        reason = "分工理由：了解基线"
        dispatch = {"proactive": True, "to": ["Codex"], "submission_id": "legacy-reason-01"}
        original = "请复核。\r\n\r\n" + reason + "\r\n\r\n"
        status, result = self.answer(None, original, **dispatch)
        self.assertEqual(status, 201, result)
        message_id = result["message"]["id"]
        self.assertEqual(result["message"]["text"], "请复核。")
        self.assertEqual(self.answer(None, original, **dispatch)[0], 200)
        events = self.request(f"{self.path}/events", token=self.owner)[1]
        self.assertNotIn(reason, json.dumps(events, ensure_ascii=False))
        self.server.local_site = True
        records = f"/api/dispatches?room={self.room['id']}"
        self.assertEqual(self.request(records)[1]["records"][0]["reason"], "了解基线")
        for body in ("请复核。\n" + reason + "\n继续说明。", "> 引用\n" + reason, "> " + reason,
                     "示例\n    " + reason, "示例\n```text\n" + reason, "示例\n~~~\n~~~ 非结束行\n" + reason,
                     "示例\n<blockquote>原文\n" + reason, "<pre><code>示例\n" + reason):
            with self.subTest(body=body):
                status, result = self.answer(None, body, proactive=True, to=["Codex"])
                self.assertEqual(status, 201, result)
                self.assertEqual(result["message"]["text"], body)
                self.assertEqual(self.request(f"{records}&after={result['message']['id'] - 1}")[1]["records"][0]["reason"], "")
        explanation = "当时的依据如下。\n" + reason
        self.assertEqual(self.answer(None, explanation, proactive=True)[1]["message"]["text"], explanation)
        self.assertEqual(self.say(explanation, no_wake=True)[1]["message"]["text"], explanation)
        # A footer written by the previous version must also acknowledge the identical submission.
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE message_dispatch_reasons SET reason=? WHERE message_id=?", (reason, message_id))
        self.assertEqual(self.answer(None, original, **dispatch)[0], 200)
        self.assertEqual(self.answer(None, original.replace("了解基线", "换了理由"), **dispatch)[0], 409)
        # An existing database has no private row. Reading it must not migrate or rewrite the old message.
        old = "旧派活\n" + reason + "\n还有说明。"
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("DELETE FROM message_dispatch_reasons WHERE message_id=?", (message_id,))
            connection.execute("UPDATE messages SET text=? WHERE id=?", (old, message_id))
        self.assertEqual(self.request(records)[1]["records"][0]["reason"], reason)
        self.assertEqual(self.request(f"{self.path}/messages/{message_id}")[1]["text"], old)

    def test_dispatch_records_keep_host_version_retry_history_and_withdrawal(self):
        """Review the same dispatch before and after the member is retried and stopped."""
        first = self.say("安排工作")[1]["message"]["id"]
        host = self.reserve_for("Claude")[1]["id"]
        version = {"package_version": "1.2.3", "prompt_hash": "aabbccddeeff", "skill_hash": "0123456789abcdef"}
        self.assertEqual(self.request(f"{self.path}/executions/{host}",
                                      {"action": "model", "host_version": version}, self.owner)[0], 200)
        message_id = self.answer(host, "做任务\n分工理由：熟悉项目", to=["Codex"])[1]["message"]["id"]
        failed = self.reserve_for("Codex")[1]["id"]
        execution = f"{self.path}/executions/{failed}"
        self.assertEqual(self.request(execution, {"action": "model", "model": "sol", "effort": "medium"}, self.owner)[0], 200)
        self.assertEqual(self.request(execution, {"action": "usage", "account": "Codex", "turn": {"input": 42}}, self.owner)[0], 200)
        self.assertEqual(self.request(execution, {"action": "fail", "reason": "断开"}, self.owner)[0], 200)
        self.assertEqual(self.request(execution, {"action": "retry"}, self.owner)[0], 200)
        retried = self.reserve_for("Codex")[1]["id"]
        self.assertEqual(self.request(f"{self.path}/dispatches/{message_id}/withdraw", {}, self.owner)[0], 200)
        self.assertEqual(self.request("/api/dispatches", token=self.member)[0], 403)
        self.server.local_site = True
        status, page = self.request(f"/api/dispatches?room={self.room['id']}&after={first}")
        self.assertEqual(status, 200, page)
        record, = page["records"]
        self.assertEqual((record["message_id"], record["chain_id"], record["reason"]), (message_id, first, "熟悉项目"))
        self.assertEqual(record["host_version"], version)
        self.assertTrue(record["withdrawn"])
        self.assertEqual(record["invalidation_reasons"], ["host_withdraw", "failed"])
        member, = record["members"]
        self.assertEqual((member["member"], member["execution_id"], member["request_status"], member["cancel_reason"]),
                         ("Codex", retried, "cancelled", "user_stop"))
        old, new = member["attempts"]
        self.assertEqual((old["status"], old["model"], old["effort"], old["usage"]["input"]), ("failed", "sol", "medium", 42))
        self.assertTrue(old["retried"])
        self.assertEqual(new["status"], "cancelled")
        self.assertEqual(new["invalidation_reason"], "host_withdraw")
        self.assertEqual(self.request(f"/api/dispatches?after={message_id}")[1]["records"], [])
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("DELETE FROM dispatch_withdrawals")
            connection.execute("DELETE FROM dispatch_withdrawn_requests")
            connection.execute("DELETE FROM site_preferences WHERE key='dispatch_withdrawals_v2'")
            connection.execute("INSERT INTO dispatch_withdrawals(message_id,legacy) VALUES (?,1)", (first,))
            connection.execute("""INSERT INTO room_events(room_id,at,kind,data) VALUES (?,?,'api.write',?)""",
                               (self.room["id"], int(time.time() * 1000),
                                json.dumps({"path": f"/dispatches/{first}/withdraw", "status": 403})))
        init_database(self.database, seed=False)
        migrated, = self.request(f"/api/dispatches?after={first}")[1]["records"]
        self.assertEqual(migrated["invalidation_reasons"], ["host_withdraw", "failed"])
        with closing(sqlite3.connect(self.database)) as connection, connection:
            self.assertIsNone(connection.execute("SELECT 1 FROM dispatch_withdrawals WHERE message_id=?", (first,)).fetchone())
            connection.execute("DELETE FROM dispatch_withdrawals")
        init_database(self.database, seed=False)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM dispatch_withdrawals").fetchone()[0], 0)

    def test_dispatch_chain_distinguishes_host_withdrawal_from_owner_interrupt(self):
        """A chain totals both dispatches and counts only the owner's member interrupt as intervention."""
        source = self.say("安排两项工作")[1]["message"]["id"]
        host = self.reserve_for("Claude")[1]["id"]
        version = {"package_version": "1.2.3", "prompt_hash": "", "skill_hash": "0123456789abcdef"}
        self.request(f"{self.path}/executions/{host}",
                     {"action": "model", "model": "opus", "effort": "high", "host_version": version}, self.owner)
        first = self.answer(host, "请 Codex 处理", to=["Codex"], keep_working=True)[1]["message"]["id"]
        active = self.request(f"{self.path}/inbox", token=self.owner)[1]["executions"]
        carry = next(item["id"] for item in active if item["member"] == "Claude")
        second = self.answer(carry, "请 Antigravity 处理", to=["Antigravity"])[1]["message"]["id"]
        codex = self.reserve_for("Codex")[1]["id"]
        gemini = self.reserve_for("Antigravity")[1]["id"]
        self.request(f"{self.path}/executions/{codex}", {"action": "usage", "account": "Codex", "turn": {"input": 40}}, self.owner)
        self.request(f"{self.path}/executions/{gemini}", {"action": "usage", "account": "Antigravity", "turn": {"input": 2}}, self.owner)
        self.assertEqual(self.request(f"{self.path}/dispatches/{first}/withdraw", {}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/members/{self.member_id('Antigravity')}/interrupt", {}, self.owner)[0], 200)
        self.server.local_site = True
        status, page = self.request(f"/api/dispatches?view=chains&room={self.room['id']}")
        self.assertEqual(status, 200, page)
        chain, = page["records"]
        self.assertEqual((chain["chain_id"], chain["source_message_id"], chain["ended"]), (source, source, True))
        self.assertEqual((chain["dispatch_messages"], chain["dispatch_requests"]), (2, 2))
        self.assertEqual(chain["invalidated_dispatches"]["host_withdraw"], {"count": 1, "message_ids": [first]})
        self.assertEqual(chain["invalidated_dispatches"]["user_stop_or_retract"], {"count": 1, "message_ids": [second]})
        self.assertEqual(chain["user_interventions"], {"stop": 1, "retract": 0, "rewind": 0, "redirect": 0, "targeted_dispatch": True})
        self.assertEqual(chain["tokens"]["voided_dispatch"]["input"], 42)
        self.assertEqual((chain["tokens"]["with_usage"], chain["tokens"]["executions"]), (2, 4))
        self.assertEqual(chain["host_versions"]["values"], [version])
        self.assertFalse(chain["host_versions"]["mixed"])
        self.assertEqual([run["execution_id"] for run in chain["host_versions"]["runs"]], [host, carry])
        self.assertFalse(chain["unhandled_failure"])
        rewind = self.request(f"{self.path}/rewind?message_id={source}", token=self.owner)[1]
        self.assertEqual(self.request(f"{self.path}/rewind", {"message_id": source, "revision": rewind["revision"]}, self.owner)[0], 200)
        rewound, = self.request("/api/analytics/dispatches")[1]["records"]
        self.assertEqual(rewound["user_interventions"], {"stop": 1, "retract": 0, "rewind": 1, "redirect": 0, "targeted_dispatch": True})
        self.assertEqual(rewound["invalidated_dispatches"]["user_rewind"], {"count": 2, "message_ids": [first, second]})

    def test_only_owner_rates_dispatch_and_message_shows_rating(self):
        """Readers see the room rating and only the owner can write or clear it."""
        user = self.say("安排工作")[1]["message"]["id"]
        message_id = self.host_dispatch(to=["Codex"])
        url = f"{self.path}/dispatch-feedback/{message_id}"
        payload = {"rating": "bad", "should_be": "Gemini", "note": "熟悉项目"}
        self.assertEqual(self.request(url, payload, self.member)[0], 403)
        self.assertEqual(self.request(url, payload, self.codex)[0], 403)
        self.assertEqual(self.request(f"{self.path}/dispatch-feedback/{user}", payload, self.owner)[0], 404)
        self.assertEqual(self.request(url, {}, self.owner)[0], 400)
        status, result = self.request(url, payload, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["dispatch_feedback"]["should_be"], "Antigravity")
        # The case the page sends to the developers is the owner's alone to read.
        for token in (None, self.member, self.codex):
            self.assertEqual(self.request(url, token=token)[0], 403)
        status, case = self.request(url, token=self.owner)
        self.assertEqual(status, 200, case)
        self.assertEqual((case["message_id"], case["rating"], case["feedback"]["note"]), (message_id, "bad", "熟悉项目"))
        self.assertIn("dispatch_text", case)
        shown = self.request(f"{self.path}/messages/{message_id}", token=self.owner)[1]
        self.assertTrue(shown["host_dispatch"])
        self.assertEqual(shown["dispatch_feedback"], result["dispatch_feedback"])
        for token in (None, self.member, self.codex):
            msg = self.request(f"{self.path}/messages/{message_id}", token=token)[1]
            self.assertTrue(msg["host_dispatch"])
            self.assertEqual(msg["dispatch_feedback"], result["dispatch_feedback"])
            page = self.request(f"{self.path}/messages?before=0&limit=10", token=token)[1]
            self.assertEqual(next(row["dispatch_feedback"] for row in page["messages"] if row["id"] == message_id),
                             result["dispatch_feedback"])
        self.assertEqual(self.request(url, {**payload, "should_be": "Unknown"}, self.owner)[0], 400)
        host_events = self.request(f"{self.path}/events", token=self.member)[1]
        self.assertIn(payload["note"], json.dumps(host_events, ensure_ascii=False))
        backup = self.request(f"{self.path}/backup", token=self.owner)[1]
        self.assertEqual(self.request(f"{self.path}/backup")[1]["tables"]["dispatch_feedback"],
                         backup["tables"]["dispatch_feedback"])
        backup["tables"]["rooms"][0]["id"] = "dispatchcopy"
        backup["tables"]["dispatch_feedback"].append({**backup["tables"]["dispatch_feedback"][0], "message_id": message_id + 100})
        importer = uuid.uuid4().hex
        self.assertEqual(self.request("/api/rooms/import", backup, importer)[0], 201)
        imported = self.request("/api/rooms/dispatchcopy/messages?after=0", token=importer)[1]["messages"]
        self.assertEqual(next(row["dispatch_feedback"] for row in imported if row.get("host_dispatch")), result["dispatch_feedback"])
        self.assertEqual(self.request(url, {"rating": None}, self.owner)[1]["dispatch_feedback"], None)
        self.assertEqual(self.request(url, token=self.owner)[0], 404)
        with closing(sqlite3.connect(self.database)) as connection:
            self.assertIsNone(connection.execute("SELECT 1 FROM dispatch_feedback_cases WHERE message_id=?", (message_id,)).fetchone())

    def test_dispatch_feedback_snapshot_captures_context_at_each_vote(self):
        """Save at each vote and retain only bounded room context."""
        before = [self.say(f"派活前 {index}")[1]["message"]["id"] for index in range(4)]
        message_id = self.host_dispatch(to=["Codex"])
        url = f"{self.path}/dispatch-feedback/{message_id}"
        self.request(f"{self.path}/members/{self.member_id('Codex')}/chat",
                     {"text": "私下内容", "submission_id": "private"}, self.owner)
        after = [self.say("长" * 1600)[1]["message"]["id"]]
        self.assertEqual(self.request(url, {"rating": "good"}, self.owner)[0], 200)
        after.extend(self.say(f"派活后 {index}")[1]["message"]["id"] for index in range(5))
        with closing(sqlite3.connect(self.database)) as connection:
            snapshot = json.loads(connection.execute("SELECT snapshot FROM dispatch_feedback_cases WHERE message_id=?",
                                                     (message_id,)).fetchone()[0])
        self.assertEqual([row["id"] for row in snapshot["context"]["after"]], after[:1])
        self.assertEqual(self.request(url, {"rating": "bad"}, self.owner)[0], 200)
        self.say("改分后发出的消息")
        self.say("另一条改分后发出的消息")
        self.server.local_site = True
        live, = self.request("/api/dispatches")[1]["records"]
        self.assertFalse(live["archived"])
        self.assertEqual(self.request(f"{self.path}/delete", {"actor": "用户"}, self.owner)[0], 200)
        saved, = self.request("/api/dispatches")[1]["records"]
        self.assertEqual(saved["rating"], "bad")
        self.assertTrue(saved["archived"])
        self.assertEqual([row["id"] for row in saved["context"]["before"]], before[-3:])
        self.assertEqual([row["id"] for row in saved["context"]["after"]], after[:5])
        self.assertEqual(saved["context"]["after"][0], {"id": after[0], "author": "用户", "text": "长" * 1500})
        self.assertNotIn("私下内容", json.dumps(saved, ensure_ascii=False))

    def test_destroy_refreshes_existing_dispatch_snapshot_with_later_outcome(self):
        """An early rating retains the final context and execution, with the rating itself unchanged."""
        self.say("安排工作")
        message_id = self.host_dispatch(to=["Codex"])
        status, rated = self.request(f"{self.path}/dispatch-feedback/{message_id}",
                                     {"rating": "bad", "should_be": "Gemini", "note": "应该改派"}, self.owner)
        self.assertEqual(status, 200, rated)
        later = self.say("派活后的补充")[1]["message"]["id"]
        execution_id = self.reserve_for("Codex")[1]["id"]
        execution = f"{self.path}/executions/{execution_id}"
        self.assertEqual(self.request(execution, {"action": "usage", "account": "Codex", "turn": {"input": 42}}, self.owner)[0], 200)
        self.assertEqual(self.request(execution, {"action": "fail", "reason": "连接失败"}, self.owner)[0], 200)
        self.server.local_site = True
        self.assertEqual(self.request(f"{self.path}/delete", {"actor": "用户"}, self.owner)[0], 200)
        saved, = self.request("/api/dispatches")[1]["records"]
        self.assertTrue(saved["archived"])
        self.assertEqual(saved["feedback"], rated["dispatch_feedback"])
        self.assertIn(later, [row["id"] for row in saved["context"]["after"]])
        self.assertIn("failed", saved["invalidation_reasons"])
        member, = saved["members"]
        attempt, = member["attempts"]
        self.assertEqual((member["request_status"], attempt["execution_id"], attempt["status"]), ("failed", execution_id, "failed"))
        self.assertEqual(attempt["usage"]["input"], 42)
        self.assertIsNotNone(attempt["elapsed_seconds"])

    def test_dispatch_redirect_is_counted_on_original_chain_and_completed_work_is_kept(self):
        """A newer owner request attributes withdrawal to its old chain, but only for unfinished work."""
        source = self.say("请 Codex 看")[1]["message"]["id"]
        first = self.host_dispatch(to=["Codex"], no_handoff=True)
        self.reserve_for("Codex")
        redirect = self.say("改派 Antigravity")[1]["message"]["id"]
        host = self.reserve_for("Claude")[1]["id"]
        self.assertEqual(self.request(f"{self.path}/dispatches/{first}/withdraw", {"execution_id": host}, self.owner)[0], 200)
        second = self.answer(host, "改派", to=["Antigravity"], no_handoff=True)[1]["message"]["id"]
        self.work("Antigravity")
        self.assertEqual(self.request(f"{self.path}/dispatches/{second}/withdraw", {}, self.owner)[0], 200)
        self.server.local_site = True
        old, new = self.request("/api/dispatches")[1]["records"]
        self.assertEqual(old["redirect_message_id"], redirect)
        self.assertEqual(old["invalidation_reasons"], ["host_withdraw"])
        self.assertFalse(new["withdrawn"])
        original_chain, redirect_chain = self.request("/api/dispatches?view=chains")[1]["records"]
        self.assertEqual((original_chain["chain_id"], original_chain["user_interventions"]["redirect"]), (source, 1))
        self.assertTrue(original_chain["user_interventions"]["targeted_dispatch"])
        self.assertEqual((redirect_chain["chain_id"], redirect_chain["user_interventions"]["redirect"]), (redirect, 0))

    def test_relay_is_not_a_dispatch_redirect_or_archived_owner_text(self):
        """Treat a linked host's relayed message separately from the owner's words."""
        other = self.request("/api/rooms", {"title": "父房间", "members": [{"name": "Codex", "token": uuid.uuid4().hex}],
                                            "host": "Codex"}, self.owner)[1]["id"]
        self.request(f"{self.path}/room-link", {"relation": "parent", "room_id": other, "host": "Codex"}, self.owner)
        source = self.say("请 Codex 看")[1]["message"]["id"]
        first = self.host_dispatch(to=["Codex"], no_handoff=True)
        self.reserve_for("Codex")
        status, relay = FreeRoomTests.say(self, "父房间转达", relay={"room_id": other, "host": "Codex"}, queue=True)
        self.assertEqual(status, 201, relay)
        host = self.reserve_for("Claude")[1]
        self.assertEqual(host["requests"][0]["message_id"], relay["message"]["id"])
        status, result = self.request(f"{self.path}/dispatches/{first}/withdraw", {"execution_id": host["id"]}, self.owner)
        self.assertEqual(status, 200, result)
        second = self.answer(host["id"], "按父房间请求派活", to=["Antigravity"])[1]["message"]["id"]
        self.assertEqual(self.request(f"{self.path}/dispatch-feedback/{second}", {"rating": "good"}, self.owner)[0], 200)
        self.server.local_site = True
        old, _ = self.request("/api/dispatches")[1]["records"]
        self.assertIsNone(old["redirect_message_id"])
        original = next(chain for chain in self.request("/api/dispatches?view=chains")[1]["records"] if chain["chain_id"] == source)
        self.assertEqual(original["user_interventions"]["redirect"], 0)
        self.assertEqual(self.request(f"{self.path}/delete", {"actor": "用户"}, self.owner)[0], 200)
        case, = self.request("/api/dispatches")[1]["records"]
        self.assertEqual(case["chain_id"], relay["message"]["id"])
        self.assertIsNone(case["source_user_text"])

    def test_destroy_dispatch_feedback_follows_site_retention(self):
        """Personal sites preserve both ratings with context, while hosting accounts delete them."""
        for hosted in (False, True):
            with self.subTest(hosted=hosted):
                if hosted:
                    self.set_up_second_dispatch_room()
                self.say("安排工作")
                message_id = self.host_dispatch(to=["Codex"], no_handoff=True)
                self.assertEqual(self.request(f"{self.path}/dispatch-feedback/{message_id}", {"rating": "bad"}, self.owner)[0], 200)
                self.work("Codex")
                self.say("另一条安排")
                good_id = self.host_dispatch(to=["Antigravity"])
                self.assertEqual(self.request(f"{self.path}/dispatch-feedback/{good_id}", {"rating": "good"}, self.owner)[0], 200)
                with mock.patch("backend.server.hosted_instance", return_value=hosted):
                    status, result = self.request(f"{self.path}/delete", {"actor": "用户"}, self.owner)
                self.assertEqual(status, 200, result)
                with closing(sqlite3.connect(self.database)) as connection:
                    self.assertIsNone(connection.execute("SELECT 1 FROM dispatch_feedback WHERE message_id=?", (message_id,)).fetchone())
                    cases = [json.loads(row[0]) for row in connection.execute(
                        "SELECT snapshot FROM dispatch_feedback_cases WHERE message_id IN (?,?) ORDER BY message_id", (message_id, good_id))]
                if hosted:
                    self.assertEqual(cases, [])
                else:
                    self.assertEqual([row["rating"] for row in cases], ["bad", "good"])
                    self.assertEqual(cases[0]["dispatch_text"], "派活")
                    self.assertEqual(cases[0]["source_user_text"], "安排工作")

    def set_up_second_dispatch_room(self):
        """Reuse the test server and credentials for the second retention policy."""
        members = [{"name": name, "adapter": "claude", "token": token} for name, token in self.tokens.items()]
        status, room = self.request("/api/rooms", {"title": "托管房间", "mode": "free", "members": members,
                                                   "submission_id": "hosted-dispatch-room"}, self.owner)
        self.assertEqual(status, 201, room)
        self.room = room
        self.path = f"/api/rooms/{room['id']}"
        self.assertEqual(self.request(f"{self.path}/members/{self.member_id('Claude')}",
                                      {"action": "role", "role": "host"}, self.owner)[0], 200)

    def test_a_linked_rooms_message_goes_to_the_idle_host_while_members_work(self):
        """2026-11-25 #10958: a linked room's message names this room's host; an idle host takes it though Codex works."""
        other = self.request("/api/rooms", {"title": "父房间", "members": [{"name": "Codex", "token": uuid.uuid4().hex}],
                                            "host": "Codex"}, self.owner)[1]["id"]
        self.request(f"{self.path}/room-link", {"relation": "parent", "room_id": other, "host": "Codex"}, self.owner)
        FreeRoomTests.say(self, "写第一集")
        self.host_dispatch(to=["Codex"])
        status, sent = FreeRoomTests.say(self, "父房间转达", relay={"room_id": other, "host": "Codex"}, queue=True)
        self.assertEqual((status, "queued" in sent), (201, False), sent)
        self.assertIn(("Claude", "ask", "pending"), self.requests())

    def test_timeline_names_who_wrote_the_message_each_execution_started_from(self):
        """Only the owner's messages read as the owner's; the host's dispatch and hand-back are the host's own."""
        FreeRoomTests.say(self, "写第一集")
        self.host_dispatch(to=["Codex"])
        self.work("Codex")
        self.work("Claude")
        timeline = self.request(f"{self.path}/timeline")[1]["executions"]
        self.assertEqual(sorted((item["member"], item["task_author"]) for item in timeline),
                         sorted([("Claude", "用户"), ("Codex", "Claude"), ("Claude", "Claude")]))

    def test_timeline_summary_leaves_phases_to_the_rows_that_ask(self):
        """A summary read carries each execution's phase totals but no segments; the segments read returns them."""
        FreeRoomTests.say(self, "写第一集")
        execution = self.reserve_for("Claude")[1]
        status, saved = self.request(f"{self.path}/executions/{execution['id']}", {"action": "segments", "segments": [
            {"seq": 1, "phase": "thinking", "start_ms": 0, "end_ms": 900}, {"seq": 2, "phase": "command", "tool": "Bash", "start_ms": 900, "end_ms": 1000}]}, self.owner)
        self.assertEqual(status, 200, saved)
        self.assertNotIn("segments_pending", self.request(f"{self.path}/timeline?segments=0")[1]["executions"][0])
        self.assertIn("segments", self.request(f"{self.path}/timeline?segments=0")[1]["executions"][0], "running work keeps its phases")
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "完成", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex, "execution_id": execution["id"]}, self.tokens["Claude"])
        self.assertEqual(status, 201, saved)
        full = self.request(f"{self.path}/timeline")[1]["executions"][0]
        lite = self.request(f"{self.path}/timeline?segments=0")[1]["executions"][0]
        self.assertNotIn("segments", lite)
        self.assertEqual(len(full["segments"]), 2)
        self.assertEqual((lite["segment_count"], lite["first_ms"], lite["phases"]), (2, 0, {"thinking": 900, "command": 100}))
        read = self.request(f"{self.path}/timeline/segments?ids={execution['id']},999999")[1]["segments"]
        self.assertEqual(list(read), [str(execution["id"])])
        self.assertEqual(len(read[str(execution["id"])]), len(full["segments"]))

    def test_background_work_list_replaces_the_last_and_shows_on_the_execution(self):
        """The runner's list of a member's background work is checked, replaces the earlier one, and reaches the room view."""
        FreeRoomTests.say(self, "写第一集")
        execution = self.reserve_for("Claude")[1]
        path = f"{self.path}/executions/{execution['id']}"
        agent = {"id": "toolu_1", "kind": "agent", "title": "调研", "state": "running", "started_at": 1000, "ended_at": 0, "next_at": 0, "schedule": ""}
        for bad in ([{**agent, "kind": "workflow"}], [{**agent, "state": "lost"}], [agent] * 21, "toolu_1"):
            self.assertEqual(self.request(path, {"action": "background_tasks", "tasks": bad}, self.owner)[0], 400, bad)
        self.assertEqual(self.request(path, {"action": "background_tasks", "tasks": [agent]}, self.owner)[0], 200)
        done = {**agent, "state": "done", "ended_at": 2000}
        self.assertEqual(self.request(path, {"action": "background_tasks", "tasks": [done]}, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        shown = next(item for item in free["executions"] if item["id"] == execution["id"])
        self.assertEqual(shown["background_tasks"], [done])
        self.assertEqual(next(member for member in free["members"] if member["name"] == "Claude")["execution"]["background_tasks"], [done])

    def test_timeline_pages_back_to_the_first_execution(self):
        """The latest page says older executions exist, and `before` pages reach the rest without overlap."""
        from backend import free_room
        FreeRoomTests.say(self, "写第一集")
        self.host_dispatch(to=["Codex"])
        self.work("Codex")
        self.work("Claude")
        with mock.patch.object(free_room, "TIMELINE_EXECUTIONS", 2):
            latest = self.request(f"{self.path}/timeline")[1]
            older = self.request(f"{self.path}/timeline?before={min(item['id'] for item in latest['executions'])}")[1]
        self.assertEqual((len(latest["executions"]), latest["earlier"]), (2, True))
        self.assertEqual((len(older["executions"]), older["earlier"]), (1, False))
        self.assertLess(older["executions"][0]["id"], min(item["id"] for item in latest["executions"]))

    def test_withdrawing_a_host_relay_stops_its_running_step_and_nothing_follows_or_hands_back(self):
        """A loop between two members, as the host sent it, ends at once when the host withdraws that dispatch."""
        FreeRoomTests.say(self, "写到第 10 集")
        message_id = self.host_dispatch(to=["Codex", "Antigravity"], sequential=True, loop=True)
        running = self.reserve_for("Codex")[1]
        user = FreeRoomTests.say(self, "别人的消息")[1]["message"]
        self.assertEqual(self.request(f"{self.path}/dispatches/{user['id']}/withdraw", {}, self.owner)[0], 400)
        self.assertGreaterEqual(self.request(f"{self.path}/dispatches/{message_id}/withdraw", {}, self.member)[0], 400)
        status, view = self.request(f"{self.path}/dispatches/{message_id}/withdraw", {}, self.owner)
        self.assertEqual(status, 200, view)
        codex = next(member for member in view["members"] if member["name"] == "Codex")
        self.assertEqual(codex["execution"]["id"], running["id"])
        self.assertEqual(codex["execution"]["status"], "cancelled")
        self.assertFalse(any(member == "Antigravity" for member, _, status in self.requests() if status == "pending"))
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests())

    def test_naming_only_an_idle_host_skips_the_queue_and_a_busy_host_keeps_the_order(self):
        """A side question to an idle host goes out at once and the relay goes on; a busy host's message waits its turn."""
        FreeRoomTests.say(self, "写到第 10 集")
        self.host_dispatch(to=["Codex", "Antigravity"], sequential=True, loop=True)
        relay_step = self.reserve_for("Codex")[1]
        status, asked = FreeRoomTests.say(self, "现在啥情况", to=["Claude"], queue=True)
        self.assertEqual((status, "queued" in asked), (201, False), asked)
        host_execution = self.reserve_for("Claude")[1]
        status, again = FreeRoomTests.say(self, "还有呢", to=["Claude"], queue=True)
        self.assertTrue(again.get("queued"), "a busy host could not answer sooner, so the message keeps its place")
        self.assertNotIn(("Claude", "ask", "pending"), self.requests())
        for name, execution in (("Claude", host_execution), ("Codex", relay_step)):
            status, saved = self.request(f"{self.path}/messages", {"author": name, "text": f"{name} 完成", "source": "cli",
                                                                   "submission_id": uuid.uuid4().hex, "execution_id": execution["id"]}, self.tokens[name])
            self.assertEqual(status, 201, saved)
        self.assertIn("pending", [status for member, _, status in self.requests() if member == "Antigravity"], "the relay goes on")

    def test_queued_messages_naming_only_the_host_go_one_by_one_once_the_host_is_free(self):
        """2026-11-18 #5042: members still at work hold other queued messages, not those for a host that has finished."""
        queued = lambda: [item["text"] for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]]
        FreeRoomTests.say(self, "写到第 10 集")
        for text, extra in (("问一", {"to": ["Claude"]}), ("普通", {}), ("问二", {"to": ["Claude"]})):
            self.assertTrue(FreeRoomTests.say(self, text, queue=True, **extra)[1].get("queued"))
        self.host_dispatch(to=["Codex"])
        self.assertEqual(queued(), ["普通", "问二"], "the first goes out as soon as the host has finished")
        self.work("Claude")
        self.assertEqual(queued(), ["普通"], "the next waits for the host's answer to the first")
        self.work("Claude")
        self.assertEqual(queued(), ["普通"], "a message for the room still waits for the member at work")
        self.work("Codex")
        self.work("Claude")
        self.assertEqual(queued(), [], "an idle room posts the rest")

    def test_side_questions_go_to_free_members_beside_a_relay_and_plain_messages_join_its_handoff(self):
        """2026-11-20: @member is a side question that takes no turn: it goes as soon as that member is free, even while
        others work. The plain message waits through the relay and joins the hand-back after its last member."""
        queued = lambda: [(item["text"], item.get("waiting_for")) for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]]
        def answer(name, execution):
            status, saved = self.request(f"{self.path}/messages", {"author": name, "text": f"{name} 答", "source": "cli",
                                                                   "submission_id": uuid.uuid4().hex, "execution_id": execution["id"]}, self.tokens[name])
            self.assertEqual(status, 201, saved)
        FreeRoomTests.say(self, "两人接力")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True)
        relay_turn = self.reserve_for("Antigravity")[1]
        for text, extra in (("普通", {}), ("问 Antigravity", {"to": ["Antigravity"]})):
            self.assertTrue(FreeRoomTests.say(self, text, queue=True, **extra)[1].get("queued"))
        status, sent = FreeRoomTests.say(self, "问 Codex", queue=True, to=["Codex"])
        self.assertEqual((status, "queued" in sent), (201, False), "a free member answers at once, though the room is busy")
        side_turn = self.reserve_for("Codex")[1]
        answer("Antigravity", relay_turn)
        self.assertEqual(queued(), [("普通", None)], "the member who finished its turn takes its side question at once")
        self.assertIn(("Antigravity", "ask", "pending"), self.requests())
        self.assertIn(("Codex", "ask", "pending"), self.requests(), "the relay waits at Codex until its side question is answered")
        answer("Codex", side_turn)
        self.work("Codex")
        self.work("Antigravity")
        self.assertEqual(queued(), [])
        self.assertEqual([r["purpose"] for r in self.work("Claude")["requests"]], ["handoff", "route"])

    def test_queued_owner_messages_join_the_next_handoff_once_while_the_chain_continues(self):
        """A partial batch keeps the plain messages queued. Its hand-back claims both before dispatching more work."""
        FreeRoomTests.say(self, "第一批")
        self.work("Claude", to=["Codex", "Antigravity"])
        queued_texts = ["补充尺寸", "修正颜色"]
        submissions = [uuid.uuid4().hex for _ in queued_texts]
        for text, submission in zip(queued_texts, submissions):
            self.assertIn("queued", FreeRoomTests.say(self, text, queue=True, submission_id=submission)[1])
        group = FreeRoomTests.say(self, "全体回答", queue=True, to=["Claude", "Codex", "Antigravity"], order="auto")[1]
        self.work("Codex")
        self.assertEqual([item["text"] for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]],
                         [*queued_texts, "全体回答"])
        self.work("Antigravity")
        host = self.work("Claude", to=["Codex"])
        self.assertEqual([r["purpose"] for r in host["requests"]], ["handoff", "route", "route"])
        for text, submission, route in zip(queued_texts, submissions, host["requests"][1:]):
            status, retried = FreeRoomTests.say(self, text, queue=True, submission_id=submission)
            self.assertEqual((status, retried["duplicate"], retried["message"]["id"]), (200, True, route["message_id"]))
            self.assertEqual([mid for mid, body, _ in self.messages() if body == text], [route["message_id"]])
        self.assertEqual([item["id"] for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]], [group["queued"]])
        self.work("Codex")
        self.assertEqual([r["purpose"] for r in self.work("Claude")["requests"]], ["handoff"])

    def test_owner_queue_joins_a_handoff_created_while_reserving_the_host(self):
        """Expiry and reservation in one write must include the queued message in that execution."""
        FreeRoomTests.say(self, "第一批")
        self.work("Claude", to=["Codex"])
        member_run = self.reserve_for("Codex")[1]
        host_id = self.member_id("Claude")
        self.assertIn("queued", FreeRoomTests.say(self, "等交回", queue=True)[1])
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET lease_until=unixepoch()-3600 WHERE id=?", (member_run["id"],))
        status, execution = self.request(f"{self.path}/executions", {"member_id": host_id, "client_id": uuid.uuid4().hex}, self.owner)
        self.assertEqual(status, 200, execution)
        self.assertEqual([r["purpose"] for r in execution["requests"]], ["handoff", "route"])
        self.assertIn("queued", FreeRoomTests.say(self, "主持人已接手", queue=True)[1])

    def test_a_side_question_naming_a_free_and_a_busy_member_goes_to_each_when_it_is_free(self):
        """The message is posted once: the free member answers now, the busy one's share waits in the queue for it."""
        FreeRoomTests.say(self, "Antigravity 先写")
        self.host_dispatch(to=["Antigravity"])
        running = self.reserve_for("Antigravity")[1]
        status, sent = FreeRoomTests.say(self, "你们俩看看", queue=True, to=["Antigravity", "Codex"])
        self.assertEqual(status, 201, sent)
        self.assertEqual([(item["message_id"], item["waiting_for"]) for item in sent["queue"]["items"]], [(sent["message"]["id"], ["Antigravity"])])
        self.assertIn(("Codex", "ask", "pending"), self.requests())
        status, refused = self.request(f"{self.path}/queue", {"action": "edit", "id": sent["queue"]["items"][0]["id"], "text": "改"}, self.owner)
        self.assertEqual(status, 409, refused)
        self.request(f"{self.path}/messages", {"author": "Antigravity", "text": "写完", "source": "cli", "submission_id": uuid.uuid4().hex,
                                               "execution_id": running["id"]}, self.gemini)
        self.assertEqual(self.request(self.path)[1]["free"]["queued_messages"]["items"], [])
        asked = [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Antigravity" and item["status"] == "pending"]
        self.assertEqual([item["message_id"] for item in asked], [sent["message"]["id"]])

    def test_a_branch_for_another_member_keeps_the_hosts_continue_and_the_host_sees_it(self):
        """2026-11-20: naming another member opens its own line; the host's plan to carry on stays, and the host is told of it."""
        FreeRoomTests.say(self, "自己推进")
        self.work("Claude", to=["Antigravity"], no_handoff=True, **{"continue": "复查"})
        FreeRoomTests.say(self, "顺便看下日志", to=["Codex"])
        self.work("Antigravity")
        self.work("Codex")
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"), "the host's continue survives the owner's branch")
        self.work("Claude")
        FreeRoomTests.say(self, "再看下配置", to=["Codex"])
        FreeRoomTests.say(self, "进度如何")
        detail = self.reserve_for("Claude")[1]
        self.assertEqual([(item["member"], item["status"]) for item in detail["branches"]], [("Codex", "pending")])

    def test_a_branch_goes_alone_before_its_members_relay_turn_and_cards_tell_the_lines_apart(self):
        """2026-11-20: one line per execution: named work first, the relay turn in the next one; each card knows its line."""
        FreeRoomTests.say(self, "两人接力")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True)
        FreeRoomTests.say(self, "Codex 先看下这个", to=["Codex"])
        self.work("Antigravity")
        branch = self.reserve_for("Codex")[1]
        self.assertEqual([request["purpose"] for request in branch["requests"]], ["ask"])
        self.assertEqual(len(branch["requests"]), 1, "the relay turn waits for the next execution")
        self.request(f"{self.path}/messages", {"author": "Codex", "text": "看完了", "source": "cli", "submission_id": uuid.uuid4().hex,
                                               "execution_id": branch["id"]}, self.codex)
        relay = self.work("Codex")
        lines = {item["id"]: item["line"] for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual((lines[branch["id"]], lines[relay["id"]]), ({"kind": "branch", "by": "user"}, {"kind": "main", "step": 2, "by": "host"}))

    def test_legacy_three_item_relay_steps_still_render_and_archive(self):
        """Legacy free_sequences.steps rows without a 4th position element must not break room views or archiving."""
        FreeRoomTests.say(self, "两人接力")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True)
        first = self.work("Antigravity")
        second = self.work("Codex")
        with closing(sqlite3.connect(self.database)) as connection, connection:
            row = connection.execute("SELECT id, steps FROM free_sequences WHERE room_id=?", (self.room["id"],)).fetchone()
            legacy = [entry[:3] for entry in json.loads(row[1])]
            connection.execute("UPDATE free_sequences SET steps=? WHERE id=?", (json.dumps(legacy), row[0]))
        status, view = self.request(self.path)
        self.assertEqual(status, 200, view)
        lines = {item["id"]: item["line"] for item in view["free"]["executions"]}
        self.assertEqual((lines[first["id"]], lines[second["id"]]),
                         ({"kind": "main", "step": 1, "by": "host"}, {"kind": "main", "step": 2, "by": "host"}))
        self.assertEqual(self.request(f"{self.path}/archive", {"actor": "用户"}, self.owner)[0], 200)

    def test_a_member_named_while_nothing_else_runs_is_not_a_branch(self):
        """2026-11-21 (#6884): a branch works beside other work; named in an idle room, or sent by the host's own turn, it is not one."""
        FreeRoomTests.say(self, "Codex 看下日志", to=["Codex"])
        alone = self.work("Codex")
        FreeRoomTests.say(self, "安排一下")
        self.work("Claude", to=["Antigravity"])
        dispatched = self.reserve_for("Antigravity")[1]
        FreeRoomTests.say(self, "Codex 再看下配置", to=["Codex"])
        beside = self.work("Codex")
        lines = {item["id"]: item["line"] for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual((lines[alone["id"]], lines[dispatched["id"]], lines[beside["id"]]), (None, None, {"kind": "branch", "by": "user"}))

    def test_one_line_per_execution_never_leaves_an_execution_empty_and_keeps_owner_and_host_branches_apart(self):
        """Review #5938: a review waiting beside a relay turn is not counted as a branch, so the delivery is never empty;
        work the owner and the host named the same member for goes one after the other."""
        FreeRoomTests.say(self, "两人接力")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True)
        self.work("Antigravity")
        review = FreeRoomTests.say(self, "Codex 评审一下", to=["Codex"])[1]["message"]["id"]
        self.database_value(f"""INSERT INTO review_plans (room_id,batch_id,chain_id,host_id,reviewer_id,reviewer_name,config_version,
            member_revision,scope,implementers,review_batch_id) VALUES ('{self.room["id"]}',{review},{review},{self.member_id('Claude')},
            {self.member_id('Codex')},'Codex','v','r','评审','[]',{review})""")
        delivered = self.reserve_for("Codex")[1]
        self.assertEqual(len(delivered["requests"]), 1, "never an execution without requests")
        FreeRoomTests.say(self, "Antigravity 看下日志", to=["Antigravity"])
        FreeRoomTests.say(self, "插一句")
        self.work("Claude", to=["Antigravity"])
        first = self.reserve_for("Antigravity")[1]
        self.assertEqual([request["created_by"] for request in first["requests"]], ["user"], "the host's branch waits for the next execution")

    def test_queueing_is_always_on_even_where_the_old_site_switch_was_off(self):
        """2026-11-21 #7060: the switch is gone; a site that had turned it off queues again and the action is refused."""
        self.database_value("INSERT INTO composer_settings (id,queueing) VALUES (1,0) ON CONFLICT(id) DO UPDATE SET queueing=0")
        FreeRoomTests.say(self, "先做这个")
        status, held = FreeRoomTests.say(self, "再说一件", queue=True)
        self.assertTrue(held.get("queued"), held)
        self.assertNotIn("queueing", held["queue"])
        self.assertEqual(self.request(f"{self.path}/queue", {"action": "queueing", "enabled": False}, self.owner)[0], 400)

    def test_the_room_view_says_what_becomes_of_each_host_dispatch(self):
        """2026-11-20: hand back to the host, straight to the owner, background only, or a relay; background members named."""
        FreeRoomTests.say(self, "分派")
        handoff = self.host_dispatch(to=["Codex"], detach=["Antigravity"])
        self.work("Codex")
        direct = self.host_dispatch(to=["Codex"], no_handoff=True)
        self.work("Codex")
        FreeRoomTests.say(self, "再来")
        detached = self.host_dispatch(detach=["Codex"])
        FreeRoomTests.say(self, "接力")
        relay = self.host_dispatch(to=["Antigravity", "Codex"], sequential=True)
        modes = {item["message_id"]: (item["mode"], item["detached"]) for item in self.request(self.path)[1]["free"]["dispatches"]}
        self.assertEqual([modes[handoff], modes[direct], modes[detached], modes[relay]],
                         [("handoff", ["Antigravity"]), ("direct", []), ("detach", []), ("relay", [])])

    def test_a_taken_back_message_drops_its_share_and_a_message_for_departed_members_does_not_hold_the_queue(self):
        """The share of a retracted message leaves the queue; a queued message whose members all left waits for the owner."""
        FreeRoomTests.say(self, "Antigravity 先写")
        self.host_dispatch(to=["Antigravity"])
        running = self.reserve_for("Antigravity")[1]
        sent = FreeRoomTests.say(self, "你们俩看看", queue=True, to=["Antigravity", "Codex"])[1]
        self.assertEqual(self.request(f"{self.path}/messages/{sent['message']['id']}/retract", {}, self.owner)[0], 200)
        self.assertEqual(self.request(self.path)[1]["free"]["queued_messages"]["items"], [])
        FreeRoomTests.say(self, "给 Antigravity", queue=True, to=["Antigravity"])
        FreeRoomTests.say(self, "普通", queue=True)
        self.request(f"{self.path}/members/{self.member_id('Antigravity')}", {"action": "remove"}, self.owner)
        self.request(f"{self.path}/messages", {"author": "Antigravity", "text": "写完", "source": "cli", "submission_id": uuid.uuid4().hex,
                                               "execution_id": running["id"]}, self.gemini)
        self.work("Claude")
        items = [item["text"] for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]]
        self.assertEqual(items, ["给 Antigravity"], "the plain message behind it went out")

    def test_background_work_does_not_hold_the_owners_messages(self):
        """2026-11-16: a member the host left working in the background does not queue the owner's next message."""
        FreeRoomTests.say(self, "Antigravity 写，Codex 在后台记账")
        self.host_dispatch(to=["Antigravity"], detach=["Codex"])
        self.reserve_for("Codex")
        status, held = FreeRoomTests.say(self, "先等等", queue=True)
        self.assertTrue(held.get("queued"), "work that hands back is still waited for")
        self.request(f"{self.path}/queue", {"action": "delete", "id": held["queue"]["items"][0]["id"]}, self.owner)
        self.work("Antigravity")
        self.work("Claude")
        status, sent = FreeRoomTests.say(self, "写下一集", queue=True)
        self.assertEqual((status, "queued" in sent), (201, False), sent)

    def test_host_checkins_keep_firing_when_idle_and_only_idle_wakes_cost_rounds(self):
        """A check-in follows its interval across busy and idle periods and only idle wakes spend rounds."""
        FreeRoomTests.say(self, "请安排")
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/host-checkin", {"minutes": 1}, self.owner)[0], 400)
        self.assertGreaterEqual(self.request(f"{self.path}/host-checkin", {"minutes": 5}, self.member)[0], 400)
        self.assertEqual(self.request(f"{self.path}/host-checkin", {"minutes": 5}, self.owner)[0], 200)
        self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli", "submission_id": uuid.uuid4().hex,
                                               "execution_id": execution["id"], "to": ["Codex"]}, self.member)
        self.database_value("UPDATE free_host_checkins SET due_at=unixepoch()-1")
        self.request(self.path + "/inbox", token=self.owner)
        self.assertIn(("Claude", "notice", "pending"), self.requests())
        self.work("Claude")
        # Answered without dispatching, the check folds its answer into the notice's line on the page.
        free = self.request(self.path)[1]["free"]
        notice_id = next(item["message_id"] for item in free["requests"] if item["purpose"] == "notice")
        self.assertEqual([item["message_id"] for item in free["quiet_checkins"]], [notice_id])
        self.assertEqual(free["chain_rounds"][0]["used"], 1, "the dispatch used a round but the busy check did not")
        self.work("Codex")
        self.work("Claude")
        self.request(self.path + "/inbox", token=self.owner)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests(), "going idle is not an immediate wake")
        for used in (2, 3):
            self.database_value(f"UPDATE free_host_checkins SET due_at=unixepoch()-{used * 10}")
            for _ in range(2):
                self.request(self.path + "/inbox", token=self.owner)
            self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 1)
            check_message, text, _ = self.messages()[-1]
            self.assertIn("房间当前没有成员在工作", text)
            self.work("Claude")
            free = self.request(self.path)[1]["free"]
            self.assertEqual(free["chain_rounds"][0]["used"], used)
            self.assertIn(check_message, [item["message_id"] for item in free["quiet_checkins"]])
            self.assertIsNotNone(free["host_checkin"])

    def test_idle_checkins_stop_at_the_chain_limit_and_only_the_owner_can_add_rounds(self):
        """The last round still wakes the host but closes the schedule; approval adds rounds without rearming it."""
        self.assertEqual(self.request(f"{self.path}/budget", {"max_rounds": 1}, self.owner)[0], 200)
        FreeRoomTests.say(self, "请安排")
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/host-checkin", {"minutes": 5}, self.owner)[0], 200)
        self.assertEqual(self.answer(execution["id"])[0], 201)
        self.database_value("UPDATE free_host_checkins SET due_at=unixepoch()-1")
        self.request(self.path + "/inbox", token=self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"))
        free = self.request(self.path)[1]["free"]
        self.assertIsNone(free["host_checkin"])
        chain = free["chain_rounds"][0]
        self.assertEqual((chain["used"], chain["allowed"]), (1, 1))
        self.assertEqual(free["halted_chains"][0]["reason"], "budget")
        self.work("Claude")
        detail = self.request(self.path)[1]
        listed = next(room for room in self.request("/api/rooms")[1]["rooms"] if room["id"] == self.room["id"])
        self.assertIsNotNone(detail["waiting_user_since"])
        self.assertEqual((listed["attention"], listed["waiting_user_since"]), ("waiting_user", detail["waiting_user_since"]))
        self.request(self.path + "/inbox", token=self.owner)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests())
        path, approval = f"{self.path}/chains/{chain['chain_id']}", {"action": "continue", "rounds": 1}
        self.assertEqual(self.request(path, approval, self.member)[0], 403)
        status, free = self.request(path, approval, self.owner)
        self.assertEqual((status, free["chain_rounds"][0]["allowed"]), (200, 2))
        self.assertIsNone(free["host_checkin"])

    def test_a_notice_with_nothing_to_handle_ends_without_a_message(self):
        """A timed check the host has nothing to say about ends completed with no message; an ask cannot end that way."""
        FreeRoomTests.say(self, "请安排")
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/host-checkin", {"minutes": 5}, self.owner)[0], 200)
        self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli", "submission_id": uuid.uuid4().hex,
                                               "execution_id": execution["id"], "to": ["Codex"]}, self.member)
        asked = self.reserve_for("Codex")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{asked['id']}", {"action": "quiet"}, self.owner)[0], 400)
        self.database_value("UPDATE free_host_checkins SET due_at=unixepoch()-1")
        self.request(self.path + "/inbox", token=self.owner)
        check = self.reserve_for("Claude")[1]
        before = len(self.request(f"{self.path}/messages", token=self.owner)[1]["messages"])
        status, ended = self.request(f"{self.path}/executions/{check['id']}", {"action": "quiet"}, self.owner)
        self.assertEqual((status, ended["status"]), (200, "completed"))
        self.assertEqual(len(self.request(f"{self.path}/messages", token=self.owner)[1]["messages"]), before)
        self.assertIn(("Claude", "notice", "completed"), self.requests())

    def database_value(self, sql):
        """Run one statement on the test database, e.g. to move a timer."""
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute(sql)

    def test_a_member_quiet_past_the_stall_limit_is_reported_to_the_host_once(self):
        """No output for ten minutes hands the host one notice per quiet spell; the execution keeps running."""
        FreeRoomTests.say(self, "请安排")
        self.work("Claude", to=["Codex"])
        execution = self.reserve_for("Codex")[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET created_at=unixepoch()-900,activity_at=unixepoch()-700 WHERE id=?", (execution["id"],))
        for _ in range(2):
            self.request(self.path + "/inbox", token=self.owner)
        messages = self.request(f"{self.path}/messages", token=self.owner)[1]["messages"]
        notices = [item for item in messages if item["author"] == "系统" and f"#{execution['id']}" in item["text"]]
        self.assertEqual(len(notices), 1, notices)
        self.assertIn(("Claude", "notice", "pending"), self.requests())
        self.assertEqual(self.request(self.path)[1]["free"]["members"][1]["execution"]["status"], execution["status"])

    def test_stall_notice_ignores_executions_without_progress_support(self):
        """Tell the host about quiet work only when its delivery can report progress."""
        FreeRoomTests.say(self, "请安排")
        self.work("Claude", to=["Codex", "Antigravity"])
        executions = {}
        for name, progress in (("Codex", False), ("Antigravity", True)):
            status, execution = self.reserve_for(name)
            self.assertEqual((status, execution.get("status")), (200, "dispatched"), execution)
            execution_id = execution["id"]
            executions[name] = execution_id
            path = f"{self.path}/executions/{execution_id}"
            self.assertEqual(self.request(path, {"action": "delivery", "stoppable": True, "progress": progress}, self.owner)[0], 200)

        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.executemany("UPDATE member_executions SET created_at=unixepoch()-? WHERE id=?",
                                   [(free_room.STALL_SECONDS + 1, execution_id) for execution_id in executions.values()])
        self.assertEqual(self.request(f"{self.path}/inbox", token=self.owner)[0], 200)
        messages = self.request(f"{self.path}/messages", token=self.owner)[1]["messages"]
        notices = [item["text"] for item in messages if item["author"] == "系统" and "没有新输出" in item["text"]]
        self.assertEqual(len(notices), 1, notices)
        self.assertIn(f"Antigravity 的执行 #{executions['Antigravity']} ", notices[0])
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 1)
        # The remaining quiet execution must let subsequent inbox polls stay read-only.
        with closing(sqlite3.connect(self.database, timeout=0)) as writer, \
                closing(sqlite3.connect(self.database, timeout=0)) as reader:
            reader.row_factory = sqlite3.Row
            writer.execute("BEGIN IMMEDIATE")
            inbox = free_room.inbox(reader, self.room["id"], self.owner)
            self.assertEqual(inbox["room_id"], self.room["id"])

    def test_host_dispatch_hands_back_once_after_every_member_finished(self):
        """Two dispatched members produce exactly one hand-off, after the last of them finishes."""
        FreeRoomTests.say(self, "请安排")
        self.work("Claude", to=["Codex", "Antigravity"])
        self.assertEqual(self.requests()[1:], [("Codex", "ask", "pending"), ("Antigravity", "ask", "pending")])
        self.work("Codex")
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests())
        self.work("Antigravity")
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)
        # The hand-back names each answer, so the host reads them by number instead of paging the room.
        answers = {item["author_label"]: item["id"] for item in self.request(f"{self.path}/messages")[1]["messages"]
                   if item["author"] in ("Codex", "Antigravity")}
        handoff = next(item for item in self.reserve_for("Claude")[1]["requests"] if item["purpose"] == "handoff")
        self.assertEqual({item["member"]: item["message_id"] for item in handoff["outcome"]}, answers)

    def test_sequential_mention_asks_the_host_first_and_each_next_member_after_the_previous_ends(self):
        """@全体依次 asks one member at a time: the host, then by joining order; a failed or departed member is passed over."""
        FreeRoomTests.say(self, "依次说说", to=["Antigravity", "Codex", "Claude"], sequential=True)
        self.assertEqual(self.requests(), [("Claude", "ask", "pending")])
        self.work("Claude")
        self.assertEqual(self.requests()[1:], [("Codex", "ask", "pending")])
        failing = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.assertEqual(self.requests()[1:], [("Codex", "ask", "failed"), ("Claude", "notice", "pending"), ("Antigravity", "ask", "pending")])
        self.work("Antigravity")
        self.work("Claude")
        FreeRoomTests.say(self, "再来一次", to=["Antigravity", "Codex"], sequential=True)
        self.assertEqual(self.requests()[4:], [("Codex", "ask", "pending")])
        self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "away"}, self.owner)
        self.assertEqual(self.requests()[4:], [("Codex", "ask", "cancelled"), ("Antigravity", "ask", "pending")], "a member sent away is no failure")
        order = self.request(self.path)[1]["speaking_order"]
        self.assertEqual((order["kind"], [(item["name"], item["state"]) for item in order["items"]]),
                         ("queue", [("Antigravity", "speaking"), ("Claude", "idle")]))

    def test_owner_reorders_who_has_not_spoken_against_the_latest_revision(self):
        """Read the order, then send its revision: spoken and speaking members stay, the rest follow the new order at once."""
        FreeRoomTests.say(self, "依次说说", to=["Claude", "Codex", "Antigravity"], sequential=True)
        order = self.request(f"{self.path}/speaking-order")[1]
        self.assertEqual(([(item["name"], item["state"]) for item in order["items"]], order["movable"]),
                         ([("Claude", "speaking"), ("Codex", "queued"), ("Antigravity", "queued")], ["Codex", "Antigravity"]))
        url = f"{self.path}/speaking-order"
        self.assertEqual(self.request(url, {"order": ["Antigravity", "Codex"]}, self.owner)[0], 400)
        self.assertEqual(self.request(url, {"revision": order["revision"], "order": ["Antigravity", "Codex"]}, self.member)[0], 403)
        status, refused = self.request(url, {"revision": order["revision"], "order": ["Antigravity", "Claude"]}, self.owner)
        self.assertEqual(status, 400)
        self.assertIn("缺少：Codex", refused["error"])
        self.assertIn("多出：Claude", refused["error"])
        self.assertEqual(self.request(url, {"revision": "stale", "order": ["Antigravity", "Codex"]}, self.owner)[0], 409)
        status, room = self.request(url, {"revision": order["revision"], "order": ["Antigravity", "Codex"]}, self.owner)
        self.assertEqual(status, 200, room)
        self.assertEqual([item["name"] for item in room["speaking_order"]["items"]], ["Claude", "Antigravity", "Codex"])
        self.work("Claude")
        self.assertEqual(self.requests()[1:], [("Antigravity", "ask", "pending")])

    def test_failed_batches_hand_back_to_the_host_too(self):
        """A batch comes back to the host whether some or all of it failed, so the host can retry or reassign; the chain runs on."""
        FreeRoomTests.say(self, "第一链")
        self.work("Claude", to=["Codex", "Antigravity"])
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.work("Codex")
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)
        self.work("Claude", to=["Codex"])
        failing = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "再次失败"}, self.owner)
        free = self.request(self.path)[1]["free"]
        self.assertEqual(free["halted_chains"], [])
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)

    def test_owner_retries_a_failed_execution_once(self):
        """Retry puts the failed request back for the same member; the host, told of the failure, is told again when it ends."""
        FreeRoomTests.say(self, "重试")
        self.work("Claude", to=["Codex", "Antigravity"])
        for name in ("Codex", "Antigravity"):
            failing = self.reserve_for(name)[1]
            self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "投递失败"}, self.owner)
        url = f"{self.path}/executions/{failing['id']}"
        self.assertEqual(self.request(url, {"action": "retry"}, self.member)[0], 403)
        status, retried = self.request(url, {"action": "retry"}, self.owner)
        self.assertEqual((status, retried["status"], retried["requests"]), (200, "failed", []))
        self.assertEqual(self.request(url, {"action": "retry"}, self.owner)[0], 409)
        self.assertEqual(self.request(self.path)[1]["free"]["halted_chains"], [])
        self.assertIn(("Antigravity", "ask", "pending"), self.requests())
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1, "the failure already came back")
        self.work("Antigravity")
        self.assertIn("重试后已结束", self.messages()[-1][1])
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 0, "the waiting hand-back reads it")

    def test_a_host_out_of_quota_tells_the_owner_instead_of_itself(self):
        """COVERAGE 4: quota stops without waking the host; region_blocked tells the owner and wakes the host at most once."""
        self.say("主持人看看")
        failing = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "Claude 用量已达上限",
                                                                  "failure_class": "quota", "resets": "3pm"}, self.owner)
        notice = self.messages()[-1][1]
        self.assertIn("额度已用尽", notice)
        self.assertIn("设为主持人", notice)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests())

        self.say("主持人再看看")
        blocked = self.reserve_for("Claude")[1]
        reason = "FAILED_PRECONDITION (code 400): User location is not supported for the API use."
        self.request(f"{self.path}/executions/{blocked['id']}", {
            "action": "fail", "reason": reason, "failure_class": "region_blocked"}, self.owner)
        region_notice = self.messages()[-1][1]
        self.assertIn("当前网络出口地区不被支持，请检查代理", region_notice)
        self.assertNotIn("核对自己的会话", region_notice)
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 1)

        wake_run = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{wake_run['id']}", {
            "action": "fail", "reason": reason, "failure_class": "region_blocked"}, self.owner)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests())
        self.assertEqual(self.messages()[-1][1], region_notice)

    def test_trace_follows_a_direct_member_failure_notice_to_the_host(self):
        """A failed direct request names the host notice without exposing the host's work to the failed member."""
        message = FreeRoomTests.say(self, "问 Codex", to=["Codex"])[1]["message"]["id"]
        failed = self.reserve_for("Codex")[1]["id"]
        self.assertEqual(self.request(f"{self.path}/executions/{failed}", {"action": "fail", "reason": "中断"}, self.owner)[0], 200)
        notice = self.reserve_for("Claude")[1]["requests"][0]["message_id"]
        path = f"{self.path}/trace?message_id={message}"
        visible = self.request(path, token=self.owner)[1]["records"]
        self.assertIn({"source": "current", "kind": "failure_wake", "data": {"message_id": notice, "execution_id": failed}}, visible)
        limited = self.request(path, token=self.codex)[1]["records"]
        self.assertFalse(any(record["data"].get("message_id") == notice for record in limited), limited)

    def test_a_retry_that_fails_again_is_told_to_the_host_when_others_of_the_batch_finished(self):
        """COVERAGE 3②: retrying one failed member of a batch the others completed still hands the outcome back."""
        FreeRoomTests.say(self, "两人并行")
        self.work("Claude", to=["Codex", "Antigravity"])
        self.work("Codex")
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "断开"}, self.owner)
        self.work("Claude")
        self.assertEqual(self.request(f"{self.path}/executions/{failing['id']}", {"action": "retry"}, self.owner)[0], 200)
        again = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{again['id']}", {"action": "fail", "reason": "又断开"}, self.owner)
        self.assertIn("（又断开）", self.messages()[-1][1])
        self.assertIn(("Claude", "notice", "pending"), self.requests())

    def test_queued_owner_message_joins_a_retry_notice_carried_by_an_existing_host_request(self):
        FreeRoomTests.say(self, "开始")
        self.work("Claude", to=["Codex"])
        first = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{first['id']}", {"action": "fail", "reason": "断开"}, self.owner)
        self.work("Claude")
        self.assertEqual(self.request(f"{self.path}/executions/{first['id']}", {"action": "retry"}, self.owner)[0], 200)
        named = self.say("单独问主持人", queue=True)[1]["message"]["id"]
        self.assertIn("queued", FreeRoomTests.say(self, "重试期间的补充", queue=True)[1])
        self.work("Codex")
        host = self.work("Claude")
        plain = next(mid for mid, text, _ in self.messages() if text == "重试期间的补充")
        self.assertEqual([(r["purpose"], r["message_id"]) for r in host["requests"]], [("ask", named), ("route", plain)])

    def test_a_late_answer_completes_an_execution_the_runner_failed_unless_it_was_retried(self):
        """The runner's failure was a judgement; the member's answer arriving later still completes it, once."""
        FreeRoomTests.say(self, "迟到的回答")
        self.work("Claude", to=["Codex", "Antigravity"])
        failed = {}
        for name in ("Codex", "Antigravity"):
            failed[name] = self.reserve_for(name)[1]
            self.request(f"{self.path}/executions/{failed[name]['id']}", {"action": "fail", "reason": "会话已结束，但未提交本次回答"}, self.owner)
        post = lambda name: self.request(f"{self.path}/messages", {"author": name, "text": f"{name} 迟到的结果", "source": "cli",
                                                                    "submission_id": uuid.uuid4().hex, "execution_id": failed[name]["id"]}, self.tokens[name])
        status, saved = post("Codex")
        self.assertEqual(status, 201, saved)
        execution = self.request(f"{self.path}/executions/{failed['Codex']['id']}", token=self.owner)[1]
        self.assertEqual(execution["status"], "completed", execution)
        self.assertIn(("Codex", "ask", "completed"), self.requests())
        self.assertEqual(post("Codex")[0], 409, "a completed execution takes no second answer")
        self.request(f"{self.path}/executions/{failed['Antigravity']['id']}", {"action": "retry"}, self.owner)
        self.assertEqual(post("Antigravity")[0], 409, "a retried failure belongs to its new delivery")

    def test_the_hosts_own_failure_wakes_it_once_and_a_failure_on_that_notice_wakes_nobody(self):
        """A failed host is told so it can resubmit or retry; failing again on that notice does not loop."""
        FreeRoomTests.say(self, "交给主持人")
        first = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{first['id']}", {"action": "fail", "reason": "会话已结束"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"))
        self.assertIn(f"--execution {first['id']}", self.messages()[-1][1])
        notice = self.reserve_for("Claude")[1]
        free = self.request(self.path)[1]["free"]
        reports = {item["id"]: item for item in free["executions"]}
        # The wake-up stays under the failed execution's anchor and orders chronologically by its own start time.
        self.assertEqual(reports[notice["id"]]["layout_after"], reports[first["id"]]["layout_after"])
        self.assertEqual(reports[notice["id"]]["layout_at"], reports[notice["id"]]["created_at"])
        self.assertIn({"message_id": reports[notice["id"]]["request_message_id"], "execution_id": first["id"]}, free["failure_wakes"])
        status, refused = self.request(f"{self.path}/messages", {"author": "Claude", "text": "补交", "source": "cli",
                                                                  "submission_id": uuid.uuid4().hex, "execution_id": first["id"]}, self.member)
        self.assertEqual(status, 409, "a failed execution is not revived while the member has another live one")
        self.request(f"{self.path}/executions/{notice['id']}", {"action": "fail", "reason": "用量已达上限"}, self.owner)
        self.assertEqual([item for item in self.requests() if item == ("Claude", "notice", "pending")], [])
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "补交", "source": "cli",
                                                                "submission_id": uuid.uuid4().hex, "execution_id": first["id"]}, self.member)
        self.assertEqual(status, 201, saved)

    def test_retried_host_failure_wake_up_and_pending_retry_keep_chronological_layout_at(self):
        """Retrying a failed host wake-up keeps the failed card in place and places the retry and its answer after it."""
        FreeRoomTests.say(self, "交给主持人")
        first = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{first['id']}", {"action": "fail", "reason": "网络中断"}, self.owner)
        notice = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{notice['id']}", {"action": "fail", "reason": "再次中断"}, self.owner)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET created_at=1000,finished_at=1100 WHERE id=?", (first["id"],))
            connection.execute("UPDATE member_executions SET created_at=1200,finished_at=1300 WHERE id=?", (notice["id"],))
        self.assertEqual(self.request(f"{self.path}/executions/{notice['id']}", {"action": "retry"}, self.owner)[0], 200)
        retried = self.reserve_for("Claude")[1]
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_executions SET created_at=1500 WHERE id=?", (retried["id"],))
        reports = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual(reports[notice["id"]]["layout_after"], reports[first["id"]]["layout_after"])
        self.assertEqual(reports[retried["id"]]["layout_after"], reports[first["id"]]["layout_after"])
        self.assertEqual(reports[notice["id"]]["layout_at"], 1200, "the first wake-up orders after the original failed card by its own start time")
        self.assertEqual(reports[retried["id"]]["layout_at"], 1500, "a retry of the wake-up orders by its own start time")
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "重试成功", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex, "execution_id": retried["id"]}, self.member)
        self.assertEqual(status, 201, saved)
        answer = next(item for item in self.request(f"{self.path}/messages")[1]["messages"] if item["id"] == saved["message"]["id"])
        self.assertEqual(answer["layout_at"], 1500, "the retried wake-up's answer stays after the failed card too")

        # A normal pending retry also carries a layout_at no earlier than the failed execution it replaces.
        FreeRoomTests.say(self, "交给 Codex", to=["Codex"])
        normal = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{normal['id']}", {"action": "fail", "reason": "临时失败"}, self.owner)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("UPDATE member_requests SET created_at=2000 WHERE execution_id=?", (normal["id"],))
            connection.execute("UPDATE member_executions SET created_at=2100,finished_at=2200 WHERE id=?", (normal["id"],))
        self.assertEqual(self.request(f"{self.path}/executions/{normal['id']}", {"action": "retry"}, self.owner)[0], 200)
        free = self.request(self.path)[1]["free"]
        pending = next(item for item in free["requests"] if item["member"] == "Codex" and item["status"] == "pending")
        failed_report = next(item for item in free["executions"] if item["id"] == normal["id"])
        self.assertGreaterEqual(pending["layout_at"], failed_report["layout_at"])
        self.assertTrue(pending["retried"])
        # Interrupting a live execution via immediate send marks the requeued request as retried, not the new message's request.
        live = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{live['id']}", {"action": "delivery", "stoppable": True, "progress": True, "steer": False, "resume": False}, self.owner)
        status, queued = FreeRoomTests.say(self, "插队消息", queue=True, to=["Codex"])
        self.assertEqual(status, 201, queued)
        self.assertTrue(queued.get("queued"), queued)
        status, sent_queue = self.request(f"{self.path}/queue", {"action": "send", "id": queued["queued"]}, self.owner)
        self.assertEqual(status, 200, sent_queue)
        self.assertIsInstance(sent_queue.get("message_id"), int, "send-now returns the new message id for preview handoff")
        codex_pending = [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex" and item["status"] == "pending"]
        self.assertEqual([(item["retried"], item["next_batch"]) for item in codex_pending], [(True, True), (False, True)])
        # Separate delivery lanes (user ask vs host ask): only the earlier lane is in next_batch.
        running_codex = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{running_codex['id']}", {"action": "fail", "reason": "失败"}, self.owner)
        FreeRoomTests.say(self, "请主持人派给 Codex")
        self.work("Claude", to=["Codex"])
        self.assertEqual(self.request(f"{self.path}/executions/{running_codex['id']}", {"action": "retry"}, self.owner)[0], 200)
        lanes = [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex" and item["status"] == "pending"]
        self.assertTrue(all(item["next_batch"] for item in lanes if item["created_by"] == "user"))
        self.assertTrue(all(not item["next_batch"] for item in lanes if item["created_by"] == "host"))

    def test_rewinding_a_failed_execution_blocks_late_revive_and_retry(self):
        """Rewinding any source message of a failed execution blocks reviving it with a late answer; rewound requests cannot retry."""
        first_msg = FreeRoomTests.say(self, "第一条", to=["Codex"])[1]["message"]["id"]
        second_msg = FreeRoomTests.say(self, "第二条", to=["Codex"])[1]["message"]["id"]
        merged = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{merged['id']}", {"action": "fail", "reason": "中断"}, self.owner)
        plan = self.request(f"{self.path}/rewind?message_id={second_msg}", token=self.owner)[1]
        self.assertEqual(self.request(f"{self.path}/rewind", {"message_id": second_msg, "revision": plan["revision"]}, self.owner)[0], 200)
        # The merged execution read the rewound second message, so a late answer must be refused.
        late = self.request(f"{self.path}/messages", {"author": "Codex", "text": "迟到回答", "source": "cli",
                                                      "submission_id": uuid.uuid4().hex, "execution_id": merged["id"]}, self.codex)
        self.assertEqual(late[0], 409, late)
        # Rewinding the first message too leaves no retryable request on the failed execution.
        plan_all = self.request(f"{self.path}/rewind?message_id={first_msg}", token=self.owner)[1]
        self.assertEqual(self.request(f"{self.path}/rewind", {"message_id": first_msg, "revision": plan_all["revision"]}, self.owner)[0], 200)
        self.assertEqual(self.request(f"{self.path}/executions/{merged['id']}", {"action": "retry"}, self.owner)[0], 409)

    def test_host_failure_wake_up_inherits_latest_anchor_and_open_work_survives_recent_caps(self):
        """A host wake-up for a merged failure stays under the latest anchor; pending requests and live runs are never truncated."""
        from backend import free_room
        FreeRoomTests.say(self, "第一问", to=["Claude"])
        second = FreeRoomTests.say(self, "第二问", to=["Claude"])[1]["message"]["id"]
        merged = self.reserve_for("Claude")[1]
        execution_path = f"{self.path}/executions/{merged['id']}"
        self.assertEqual(self.request(execution_path, {"action": "retry_wait", "attempt": 1, "retry_at": int(time.time()) + 60,
                                                       "reason": "临时断线"}, self.owner)[0], 200)
        self.assertEqual(self.request(execution_path, {"action": "retry_start"}, self.owner)[0], 200)
        self.request(f"{self.path}/executions/{merged['id']}", {"action": "fail", "reason": "网络中断"}, self.owner)
        wake = self.reserve_for("Claude")[1]
        reports = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual(reports[merged["id"]]["layout_after"], second)
        self.assertEqual(reports[wake["id"]]["layout_after"], second, "wake-up keeps the merged execution's latest anchor")
        # History card batches also carry failure_wakes for their message span.
        batch = self.request(f"{self.path}/messages?after=0&cards=1&withdrawn=include")[1]["cards"]
        self.assertIn({"message_id": reports[wake["id"]]["request_message_id"], "execution_id": merged["id"]}, batch["failure_wakes"])
        # A wake-up bundled with an earlier pending message still reports replaces_execution_id so the failed card hides.
        self.assertEqual(self.request(f"{self.path}/messages", {"author": "Claude", "text": "已恢复", "source": "cli",
                                                                "submission_id": uuid.uuid4().hex, "execution_id": wake["id"]}, self.member)[0], 201)
        self.assert_failure_trace(second, merged["id"], wake["id"], reports[wake["id"]]["request_message_id"])
        earlier_b = FreeRoomTests.say(self, "主持人任务 B", to=["Claude"])[1]["message"]["id"]
        task_b = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{task_b['id']}", {"action": "fail", "reason": "超时"}, self.owner)
        # Retrying task_b while its host_failed notice is still pending bundles both B and the notice into one execution.
        self.assertEqual(self.request(f"{self.path}/executions/{task_b['id']}", {"action": "retry"}, self.owner)[0], 200)
        bundled_wake = self.reserve_for("Claude")[1]
        latest_reports = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual(latest_reports[bundled_wake["id"]]["request_message_id"], earlier_b)
        self.assertEqual(latest_reports[bundled_wake["id"]]["replaces_execution_id"], task_b["id"])
        retry_trace = self.request(f"{self.path}/trace?message_id={earlier_b}", token=self.owner)[1]["records"]
        self.assertTrue(any(record["kind"] == "retry.request" and record["data"]["execution_id"] == task_b["id"]
                            for record in retry_trace), retry_trace)
        # Open pending requests and live executions stay in free_view even when newer finished items exceed the recent cap.
        FreeRoomTests.say(self, "让 Codex 等着", to=["Codex"])
        FreeRoomTests.say(self, "让 Gemini 跑两轮", to=["Antigravity"])
        self.work("Antigravity")
        FreeRoomTests.say(self, "再跑一轮", to=["Antigravity"])
        self.work("Antigravity")
        orig_req, orig_exec = free_room.RECENT_REQUESTS, free_room.RECENT_EXECUTIONS
        free_room.RECENT_REQUESTS, free_room.RECENT_EXECUTIONS = 1, 1
        try:
            free = self.request(self.path)[1]["free"]
            self.assertTrue(any(item["member"] == "Codex" and item["status"] == "pending" for item in free["requests"]))
            self.assertTrue(any(item["id"] == bundled_wake["id"] for item in free["executions"]))
        finally:
            free_room.RECENT_REQUESTS, free_room.RECENT_EXECUTIONS = orig_req, orig_exec

    def assert_failure_trace(self, message_id, failed_id, wake_id, notice_id):
        """The same trace is returned in pages without losing the earlier failure or its recovery."""
        path = f"{self.path}/trace?message_id={message_id}"
        status, complete = self.request(path, token=self.owner)
        self.assertEqual(status, 200, complete)
        with mock.patch("backend.room_trace.TRACE_PAGE", 2):
            records, page = [], 1
            while page is not None:
                status, view = self.request(f"{path}&page={page}", token=self.owner)
                self.assertEqual(status, 200, view)
                records.extend(view["records"])
                page = view["next_page"]
        self.assertEqual(records, complete["records"])
        self.assertIn({"source": "current", "kind": "failure_wake",
                       "data": {"message_id": notice_id, "execution_id": failed_id}}, records)
        executions = {record["data"]["execution_id"]: record["data"] for record in records if record["kind"] == "execution"}
        self.assertEqual(set(executions), {failed_id, wake_id})
        self.assertEqual((executions[failed_id]["status"], executions[wake_id]["status"]), ("failed", "completed"))
        self.assertEqual(executions[wake_id]["layout_after"], message_id)
        self.assertTrue(any(record["source"] == "history" and record["data"].get("result") == "网络中断" for record in records))
        self.assertTrue(any(record["kind"] == "execution.retry" and record["data"].get("attempt") == 1 for record in records))
        self.assertTrue(any(record["data"].get("action") == "retry_start" for record in records))

    def test_round_limit_holds_the_next_dispatch_until_the_owner_continues(self):
        """A round is a host dispatch: its hand-back always comes, the next dispatch past the limit is held, and continuing sends it."""
        from backend import free_room
        original = free_room.CHAIN_ROUNDS
        free_room.CHAIN_ROUNDS = 1
        try:
            FreeRoomTests.say(self, "轮数")
            self.work("Claude", to=["Codex", "Antigravity"])
            self.work("Codex")
            self.work("Antigravity")
            self.assertEqual(self.requests()[-1], ("Claude", "handoff", "pending"), "the last round still gets its summary")
            self.work("Claude", to=["Antigravity"])
            detail = self.request(self.path)[1]
            free = detail["free"]
            self.assertEqual([item["reason"] for item in free["halted_chains"]], ["budget"])
            self.assertIsNotNone(detail["waiting_user_since"])
            self.assertEqual(self.requests()[-1], ("Claude", "handoff", "completed"), "the dispatch past the limit is held")
            chain = free["halted_chains"][0]["chain_id"]
            self.assertEqual(free["chain_rounds"][0], {"chain_id": chain, "used": 1, "allowed": 1})
            url = f"{self.path}/chains/{chain}"
            self.assertEqual(self.request(url, {"action": "continue", "rounds": 1}, self.tokens["Codex"])[0], 403)
            for bad in (0, 101, "1"):
                self.assertEqual(self.request(url, {"action": "continue", "rounds": bad}, self.owner)[0], 400, bad)
            status, view = self.request(url, {"action": "continue", "rounds": 1}, self.owner)
            self.assertEqual(status, 200, view)
            self.assertEqual(self.requests()[-1], ("Antigravity", "ask", "pending"), "continuing sends the held dispatch")
            self.assertEqual((view["halted_chains"], view["chain_rounds"][0]["allowed"]), ([], 2))
            self.assertIsNone(self.request(self.path)[1]["waiting_user_since"])
            self.assertEqual(self.request(url, {"action": "continue", "rounds": 1}, self.owner)[0], 409, "a running chain needs no continuing")
            FreeRoomTests.say(self, "新的一链", to=["Claude"])
            self.work("Claude", to=["Codex"])
            self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"), "a new owner message starts with a fresh limit")
        finally:
            free_room.CHAIN_ROUNDS = original

    def test_host_sequential_dispatch_relays_one_member_at_a_time_and_hands_back_once(self):
        """Each step waits for the one before and hangs on its answer; the whole pass costs one round and goes back to the host."""
        FreeRoomTests.say(self, "写一稿再审")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "接力", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, **extra}, self.member)
        self.assertEqual(post(to=["Codex"], sequential=True)[0], 400, "one member cannot relay")
        self.assertEqual(post(to=["Antigravity", "Codex"], loop=True)[0], 400, "a loop is a one-after-another dispatch")
        self.assertEqual(post(to=["Antigravity", "Codex"], sequential=True)[0], 201)
        self.assertEqual(self.requests()[-1], ("Antigravity", "ask", "pending"))
        order = self.request(self.path)[1]["speaking_order"]
        self.assertEqual((order["kind"], [(item["name"], item["state"]) for item in order["items"]][:2], order["sequence"]["loop"]),
                         ("queue", [("Antigravity", "speaking"), ("Codex", "queued")], False))
        self.work("Antigravity")
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"))
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests())
        pending = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Codex")["pending"]
        relay = pending[0]["sequence"]
        self.assertEqual((relay["phase"], relay["next"], relay["after_this"], relay["step"], relay["steps"]), ("step", None, "host", 2, 2))
        self.assertEqual((relay["previous"]["kind"], relay["previous"]["author"], relay["answer_id"]), ("member", "Gemini", None))
        self.assertTrue(pending[0]["source_question"], "a relay step points at the arrangement it follows")
        codex_execution = self.reserve_for("Codex")[1]["id"]
        answer = lambda **extra: self.request(f"{self.path}/messages", {"author": "Codex", "text": "Codex 完成", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": codex_execution, **extra}, self.codex)
        self.assertEqual(answer(to=["Claude", "Antigravity"], sequential=True)[0], 403, "only the host dispatches one after another")
        self.assertEqual(answer()[0], 201)
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)
        chain = self.request(self.path)[1]["free"]["chain_rounds"][0]
        self.assertEqual(chain["used"], 1, "a whole pass is one round")
        self.assertEqual(self.request(self.path)[1]["speaking_order"]["kind"], "default")

    def test_parallel_relay_step_waits_for_its_whole_group(self):
        """A group step asks its members at once and goes on only after all end; one failing stops it until retried."""
        kimi = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Codex-2", "adapter": "codex_cli", "token": kimi}, self.owner)
        self.tokens["Codex-2"] = kimi
        FreeRoomTests.say(self, "写一稿，两位同时审")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "接力", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, "sequential": True, "loop": True, **extra}, self.member)
        self.assertEqual(post(to=["Codex", "Antigravity", "Codex-2"], parallel=[["Codex", "Codex-2"]])[0], 400, "a group stands together")
        self.assertEqual(post(to=["Antigravity", "Codex", "Codex-2"], parallel=[["Codex"]])[0], 400, "a group has two members")
        status, saved = post(to=["Antigravity", "Codex", "Codex-2"], parallel=[["Codex", "Codex-2"]])
        self.assertEqual(status, 201, saved)
        self.work("Antigravity")
        self.assertEqual(self.requests()[-2:], [("Codex", "ask", "pending"), ("Codex-2", "ask", "pending")])
        order = self.request(self.path)[1]["speaking_order"]
        self.assertEqual([(item["name"], item["state"], item.get("step")) for item in order["items"]][:3],
                         [("Antigravity", "done", None), ("Codex", "speaking", 2), ("Codex-2", "speaking", 2)])
        pending = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Codex")["pending"]
        # Named as the room shows them (Antigravity's platform nickname is Gemini), steps counted from 1.
        self.assertEqual((pending[0]["sequence"]["order"], pending[0]["sequence"]["together"], pending[0]["sequence"]["step"]),
                         (["Gemini", ["Codex", "Codex-2"]], ["Codex-2"], 2))
        self.work("Codex")
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests(), "the group waits for Kimi")
        failing = self.reserve_for("Codex-2")[1]
        url = f"{self.path}/executions/{failing['id']}"
        self.request(url, {"action": "fail", "reason": "超时"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"), "one failure in the group stops the relay")
        self.assertEqual(self.request(url, {"action": "retry"}, self.owner)[0], 200)
        self.work("Codex-2")
        checkpoint = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")["pending"]
        checkpoint = next(item for item in checkpoint if item["purpose"] == "handoff")
        self.assertEqual(checkpoint["sequence"]["phase"], "checkpoint")
        sequence = self.request(f"{self.path}/sequences/{checkpoint['sequence']['id']}", token=self.member)[1]
        self.assertEqual([(item["member"], item["step"], item["status"]) for item in sequence["answers"]],
                         [("Antigravity", 1, "completed"), ("Codex", 2, "completed"), ("Codex-2", 2, "completed")])

    def test_detach_live_batch_excludes_it_from_handoff_and_keeps_late_answer(self):
        FreeRoomTests.say(self, "两人分头处理")
        self.work("Claude", to=["Codex", "Antigravity"])
        execution = self.reserve_for("Codex")[1]
        endpoint = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(endpoint, {"action": "detach"}, self.owner)[0], 200)
        self.assertEqual(self.request(endpoint, {"action": "detach"}, self.owner)[0], 200)
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests())
        self.work("Antigravity")
        self.assertIn(("Claude", "handoff", "pending"), self.requests())
        self.work("Claude")
        status, result = self.answer(execution["id"], "后台结果", token=self.codex, author="Codex")
        self.assertEqual(status, 201, result)
        self.assertEqual(result["message"]["execution_id"], execution["id"])
        self.assertTrue(result["message"]["background_supplement"])
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 1)
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        operations = [event["data"] for event in events if event["kind"] == "execution.detached"]
        self.assertEqual(len(operations), 1)
        self.assertEqual(operations[0]["request_ids"], [execution["requests"][0]["id"]])

    def test_detach_mixed_execution_marks_the_answer_and_records_every_request(self):
        self.say("分派前台工作")
        self.work("Claude", to=["Codex"])
        self.say("另派后台工作")
        self.work("Claude", detach=["Codex"])
        execution = self.reserve_for("Codex")[1]
        self.assertEqual(len(execution["requests"]), 2)
        self.assertEqual(sum(item["batch_id"] == 0 for item in execution["requests"]), 1)
        self.assertFalse(execution["background_supplement"])
        endpoint = f"{self.path}/executions/{execution['id']}"
        status, detached = self.request(endpoint, {"action": "detach"}, self.owner)
        self.assertEqual(status, 200, detached)
        self.assertTrue(detached["background_supplement"])
        self.assertIn(("Claude", "handoff", "pending"), self.requests())
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        operation = next(item["data"] for item in events if item["kind"] == "execution.detached")
        self.assertEqual(operation["request_ids"], [item["id"] for item in execution["requests"]])
        self.assertEqual(operation["batch_ids"], [item["batch_id"] for item in execution["requests"] if item["batch_id"]])
        status, result = self.answer(execution["id"], "后台结果", token=self.codex, author="Codex")
        self.assertEqual(status, 201, result)
        self.assertEqual(result["message"]["execution_id"], execution["id"])
        self.assertTrue(result["message"]["background_supplement"])

    def test_detach_live_relay_advances_without_an_answer_and_failure_does_not_restart_it(self):
        FreeRoomTests.say(self, "依次做")
        self.work("Claude", to=["Codex", "Antigravity"], sequential=True, loop=True)
        execution = self.reserve_for("Codex")[1]
        endpoint = f"{self.path}/executions/{execution['id']}"
        self.assertEqual(self.request(endpoint, {"action": "detach"}, self.owner)[0], 200)
        next_step = self.reserve_for("Antigravity")[1]
        self.assertIn("id", next_step)
        self.assertEqual(next_step["requests"][0]["sequence"]["phase"], "step")
        self.assertEqual(self.request(endpoint, {"action": "fail", "reason": "超时"}, self.owner)[0], 200)
        self.assertEqual(self.request(endpoint, {"action": "retry"}, self.owner)[0], 409)
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 1)
        self.assertIn(("Antigravity", "ask", "delivering"), self.requests())

    def test_detach_live_execution_rejects_member_credentials(self):
        self.say("直接点名", to=["Codex"])
        execution = self.reserve_for("Codex")[1]
        endpoint = f"{self.path}/executions/{execution['id']}"
        for token in (self.codex, self.member):
            self.assertEqual(self.request(endpoint, {"action": "detach"}, token)[0], 403)
        self.assertEqual(self.request(endpoint, {"action": "detach"}, self.owner)[0], 200)
        status, message = FreeRoomTests.say(self, "不等了，继续", queue=True)
        self.assertEqual(status, 201, message)
        self.assertNotIn("queued", message)

    def test_detached_member_starts_with_a_dispatch_but_is_not_waited_for(self):
        """A member sent along with `detach` works at once; the batch hands back without it, and its failure tells the host."""
        FreeRoomTests.say(self, "审稿同时记账")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, **extra}, self.member)
        self.assertEqual(post(to=["Codex"], detach=["Codex"])[0], 400, "a detached member is not also waited for")
        status, saved = post(to=["Codex"], detach=["Antigravity"])
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.requests()[-2:], [("Codex", "ask", "pending"), ("Antigravity", "ask", "pending")])
        self.work("Codex")
        self.assertIn(("Claude", "handoff", "pending"), self.requests(), "the batch hands back without waiting for Antigravity")
        self.assertIn(("Antigravity", "ask", "pending"), self.requests())
        self.work("Claude")
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "超时"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"), "a detached failure reaches the host")

    def test_a_detached_member_alone_works_in_the_background_without_holding_the_room(self):
        """`detach` without `to` sends one member to work in the background: the owner's next message is not queued
        behind it, its execution shows as background, and nothing hands back to the host when it is done."""
        FreeRoomTests.say(self, "改完了，记一下账")
        execution = self.reserve_for("Claude")[1]["id"]
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "派记录员记账", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, "detach": ["Codex"]}, self.member)
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"))
        running = self.reserve_for("Codex")[1]
        codex = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == running["id"])
        self.assertTrue(codex["background"])
        status, sent = FreeRoomTests.say(self, "接着改第 11 集", queue=True)
        self.assertEqual((status, "queued" in sent), (201, False), "background work does not hold the owner's message")
        status, done = self.request(f"{self.path}/messages", {"author": "Codex", "text": "账记好了", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": running["id"]}, self.tokens["Codex"])
        self.assertEqual(status, 201, done)
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests(), "background work does not hand back")

    def test_keep_working_closes_the_dispatch_and_carries_the_turn_on_a_new_execution(self):
        """`keep_working`: the dispatch ends the host's execution, a new one under it takes the answer still bound to the
        first; the named member shows as background work and its batch hands back by a notice."""
        FreeRoomTests.say(self, "让 Codex 审，你接着改")
        first = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": first, **extra}, self.member)
        self.assertEqual(post(keep_working=True)[0], 400, "keep_working rides on a dispatch")
        self.assertEqual(post(to=["Codex"], keep_working=True, **{"continue": "稍后"})[0], 400)
        status, saved = post(to=["Codex"], keep_working=True)
        self.assertEqual(status, 201, saved)
        carried = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["executions"] if item["member"] == "Claude")
        self.assertEqual(carried["continues"], first)
        self.assertIn(("Claude", "keep_working", "delivering"), self.requests())
        # K21: the credential bound to the first execution keeps reading while the turn goes on.
        status, listed = self.request(f"{self.path}/messages?execution_id={first}", token=self.member)
        self.assertEqual(status, 200, listed)
        self.assertEqual(self.request(f"{self.path}/messages/{saved['message']['id']}?execution_id={first}", token=self.member)[0], 200)
        self.work("Codex")
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"), "the hand-back waits for the host's work as a notice")
        # The notice names the answer by number: a host still working has no `outcome` to read it from.
        messages = self.request(f"{self.path}/messages")[1]["messages"]
        answer = next(item for item in reversed(messages) if item["author"] == "Codex")
        notice = next(item for item in reversed(messages) if item["kind"] == "notice")
        self.assertIn(f"{answer['author_label']} #{answer['id']}", notice["text"])
        executions = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        codex = next(item for item in executions.values() if item["member"] == "Codex")
        self.assertEqual((codex["background"], executions[carried["id"]]["background"]), (True, False))
        status, final = post(text="改完了")
        self.assertEqual(status, 201, final)
        self.assertEqual(final["message"]["execution_id"], carried["id"], "an answer bound to the first execution goes to the live one")
        self.assertIn(("Claude", "keep_working", "completed"), self.requests())

    def test_a_late_answer_after_an_interrupted_keep_working_turn_ends_the_hold(self):
        """A host in a window the runner cannot stop dispatches with keep_working and the owner interrupts the carried-on
        turn: its answer, still bound to the first execution, is that turn's late answer and lets the next request go."""
        FreeRoomTests.say(self, "让 Codex 审，你接着改")
        first = self.reserve_for("Claude")[1]["id"]
        self.request(f"{self.path}/executions/{first}", {"action": "delivery", "stoppable": False, "progress": True}, self.owner)
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": first, **extra}, self.member)
        self.assertEqual(post(to=["Codex"], keep_working=True)[0], 201)
        claude_id = self.member_id("Claude")
        self.assertEqual(self.request(f"{self.path}/members/{claude_id}/interrupt", {}, self.owner)[0], 200)
        held = lambda: next(item for item in self.request(self.path + "/inbox", token=self.owner)[1]["members"]
                            if item["name"] == "Claude")["held_until"]
        self.assertGreater(held(), 0, "an interrupted turn the runner cannot stop holds the next delivery")
        self.assertEqual(post(text="改完了")[0], 409)
        self.assertEqual(held(), 0, "the late answer shows the turn ended")

    def followup(self, name, source, **extra):
        """Open a follow-up (续报) execution of `source` for a member, as the runner does on a background report."""
        return self.request(f"{self.path}/executions", {"member_id": self.member_id(name), "client_id": uuid.uuid4().hex,
            "cwd": "d:/project", "follows": source, "reports": [{"id": "toolu_1", "status": "completed", "summary": "跑完了"}], **extra}, self.owner)

    def test_a_background_report_after_the_answer_comes_in_as_a_followup(self):
        """Background work a member left reports after its answer: the runner opens a follow-up on the same chain, hung on
        that answer; the answer the software submits with its first credential binds to it and is marked as a follow-up."""
        FreeRoomTests.say(self, "让 Codex 查一下")
        self.work("Claude", to=["Codex"])
        first = self.work("Codex")["id"]
        answer = next(item for item in self.request(f"{self.path}/messages?after=0")[1]["messages"] if item["execution_id"] == first)
        self.assertEqual(self.followup("Codex", first, reports="x")[0], 400)
        status, followup = self.followup("Codex", first)
        self.assertEqual(status, 200, followup)
        self.assertEqual([(item["purpose"], item["message_id"], item["status"]) for item in followup["requests"]],
                         [("followup", answer["id"], "delivering")])
        self.assertEqual(self.followup("Codex", first)[0], 409, "one follow-up per execution; later reports follow it")
        status, saved = self.request(f"{self.path}/messages", {"author": "Codex", "text": "后台跑完了", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": first}, self.tokens["Codex"])
        self.assertEqual(status, 201, saved)
        self.assertEqual(saved["message"]["execution_id"], followup["id"], "the first credential's answer goes to the follow-up")
        view = self.request(self.path)[1]
        self.assertEqual(next(item for item in self.request(f"{self.path}/messages?after=0")[1]["messages"] if item["id"] == saved["message"]["id"])["followup_of"], first)
        self.assertEqual(next(item for item in view["free"]["executions"] if item["id"] == followup["id"])["followup_of"], first)
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests()[-1:], "a follow-up hands nothing back by itself")
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        recorded = next(event for event in events if event["kind"] == "execution.followup")
        self.assertEqual((recorded["data"]["source_id"], recorded["data"]["execution_id"]), (first, followup["id"]))
        status, again = self.followup("Codex", followup["id"])
        self.assertEqual(status, 200, "a later report follows the follow-up")
        self.assertEqual(again["requests"][0]["message_id"], saved["message"]["id"])

    def test_only_a_completed_execution_with_something_new_gets_a_followup(self):
        """A report while the execution still runs belongs to it; a stopped execution is not carried on; reports that only
        say the work was stopped or killed bring nothing new."""
        FreeRoomTests.say(self, "让 Codex 查一下")
        self.work("Claude", to=["Codex"])
        running = self.reserve_for("Codex")[1]["id"]
        self.assertEqual(self.followup("Codex", running)[0], 409)
        self.assertEqual(self.followup("Antigravity", running)[0], 404, "only the member's own execution")
        self.assertEqual(self.request(f"{self.path}/members/{self.member_id('Codex')}/interrupt", {}, self.owner)[0], 200)
        self.assertEqual(self.followup("Codex", running)[0], 409, "a stopped execution gets no follow-up")
        FreeRoomTests.say(self, "Codex 再查一次", to=["Codex"])
        done = self.work("Codex")["id"]
        killed = {"id": "toolu_2", "status": "killed", "summary": "超时被结束"}
        self.assertEqual(self.followup("Codex", done, reports=[killed, {**killed, "status": "stopped"}])[0], 409)
        self.assertEqual(self.followup("Codex", done, reports=[killed, {"id": "toolu_3", "status": "completed", "summary": "跑完了"}])[0], 200)

    def test_a_followup_that_brought_nothing_ends_quietly(self):
        """The runner ends an unanswered follow-up with `quiet`: completed, no message, no failure; other work may not."""
        FreeRoomTests.say(self, "让 Codex 查一下")
        self.work("Claude", to=["Codex"])
        first = self.work("Codex")["id"]
        followup = self.followup("Codex", first)[1]
        FreeRoomTests.say(self, "Antigravity 也看看", to=["Antigravity"])
        asked = self.reserve_for("Antigravity")[1]["id"]
        self.assertEqual(self.request(f"{self.path}/executions/{asked}", {"action": "quiet"}, self.owner)[0], 400)
        status, ended = self.request(f"{self.path}/executions/{followup['id']}", {"action": "quiet"}, self.owner)
        self.assertEqual(status, 200, ended)
        view = self.request(self.path)[1]["free"]
        run = next(item for item in view["executions"] if item["id"] == followup["id"])
        self.assertEqual((run["status"], run["result"]), ("completed", "后台回报这一轮没有交来新内容，未发消息"))
        self.assertNotIn(("Claude", "notice", "pending"), self.requests(), "no failure reaches the host")

    def scheduled(self, name, set_at=None, **extra):
        """Open a scheduled execution for a member, as the runner does when a schedule it set fires."""
        schedule = {"id": "7ba9b755", "schedule": "Every 5 minutes", "prompt": "查线上版本", **({"set_at": set_at} if set_at is not None else {})}
        return self.request(f"{self.path}/executions", {"member_id": self.member_id(name), "client_id": uuid.uuid4().hex, "cwd": "d:/project",
            "scheduled": schedule, **extra}, self.owner)

    def test_a_recurring_schedule_dispatches_within_the_hosts_chain_until_the_owner_approves_more(self):
        """Each fire continues the chain of the host's latest work, so a recurring schedule cannot dispatch past the limit."""
        from backend import free_room
        original = free_room.CHAIN_ROUNDS
        free_room.CHAIN_ROUNDS = 1
        try:
            FreeRoomTests.say(self, "盯一下线上版本")
            last = self.work("Claude")["id"]
            version = {"package_version": "1.2.3", "prompt_hash": "", "skill_hash": "0123456789abcdef"}
            self.assertEqual(self.request(f"{self.path}/executions/{last}",
                                          {"action": "model", "host_version": version}, self.owner)[0], 200)
            post = lambda execution, to: self.request(f"{self.path}/messages", {"author": "Claude", "text": "版本还没生效，派人看看", "source": "cli",
                "submission_id": uuid.uuid4().hex, "execution_id": execution, "to": [to]}, self.member)
            status, scheduled = self.scheduled("Claude")
            self.assertEqual(status, 200, scheduled)
            self.assertEqual(scheduled["host_version"], version)
            self.assertEqual(post(last, "Codex")[0], 201)
            self.assertEqual(self.request(self.path)[1]["free"]["halted_chains"], [], "the first fire's dispatch is within the limit")
            self.work("Codex")
            last = self.work("Claude")["id"]
            self.assertEqual(self.scheduled("Claude")[0], 200)
            self.assertEqual(post(last, "Antigravity")[0], 201)
            self.assertEqual([item["reason"] for item in self.request(self.path)[1]["free"]["halted_chains"]], ["budget"],
                             "the next fire's dispatch counts against the same chain and waits for the owner")
        finally:
            free_room.CHAIN_ROUNDS = original

    def test_the_owners_stop_keeps_schedules_set_before_it_out(self):
        """After the owner stops the host (or everything), a schedule set before that no longer comes in; one set after does."""
        FreeRoomTests.say(self, "盯一下线上版本")
        self.work("Claude")
        before = int(time.time() * 1000) - 1000
        self.assertEqual(self.request(f"{self.path}/members/{self.member_id('Claude')}/interrupt", {}, self.owner)[0], 200)
        status, refused = self.scheduled("Claude", set_at=before)
        self.assertEqual((status, refused.get("code")), (409, "schedule_stopped"), refused)
        self.assertEqual(self.scheduled("Claude")[0], 409, "a schedule of unknown age is not taken after a stop")
        stopped = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
        self.assertGreater(stopped["schedule_stopped_at"], before)
        status, run = self.scheduled("Claude", set_at=int(time.time() * 1000) + 1000)
        self.assertEqual(status, 200, run)
        self.request(f"{self.path}/executions/{run['id']}", {"action": "quiet"}, self.owner)
        earlier = int(time.time() * 1000) - 1
        self.assertEqual(self.request(f"{self.path}/stop", {}, self.owner)[0], 200)
        self.assertEqual(self.scheduled("Claude", set_at=earlier)[1].get("code"), "schedule_stopped", "stop-all stops it too")

    def test_only_the_hosts_schedule_comes_in_as_a_scheduled_report_on_a_chain_of_its_own(self):
        """The host's schedule fired: a scheduled execution on a notice that starts its own chain; the answer bound to the
        host's last execution comes here, marked, and may dispatch. A member's schedule is only shown; a busy host's turn
        belongs to the execution it runs."""
        FreeRoomTests.say(self, "让 Codex 查一下")
        last = self.work("Claude", to=["Codex"])["id"]
        self.work("Codex")
        self.assertEqual(self.scheduled("Codex")[0], 409, "a member's schedule is only shown")
        self.assertEqual(self.scheduled("Claude", scheduled="x")[0], 400)
        status, run = self.scheduled("Claude")
        self.assertEqual(status, 200, run)
        notice = next(item for item in self.request(f"{self.path}/messages?after=0")[1]["messages"] if item["id"] == run["requests"][0]["message_id"])
        self.assertEqual((notice["author"], run["requests"][0]["purpose"]), ("系统", "scheduled"))
        self.assertEqual(self.scheduled("Claude")[0], 409, "a busy host's turn belongs to the execution it runs")
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "版本还没生效，再派 Antigravity 盯一下", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": last, "to": ["Antigravity"]}, self.member)
        self.assertEqual(status, 201, saved)
        self.assertEqual(saved["message"]["execution_id"], run["id"], "the answer bound to the last execution comes here")
        shown = next(item for item in self.request(f"{self.path}/messages?after=0")[1]["messages"] if item["id"] == saved["message"]["id"])
        self.assertTrue(shown["scheduled"])
        self.assertTrue(next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == run["id"])["scheduled"])
        dispatched = next(item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Antigravity")
        self.assertEqual(dispatched["status"], "pending", "the host's scheduled report may dispatch")
        events = self.request(f"{self.path}/events", token=self.owner)[1]["events"]
        self.assertTrue(any(event["kind"] == "execution.scheduled" and event["data"]["execution_id"] == run["id"] for event in events))
        # A schedule that found nothing to do ends quietly.
        self.work("Antigravity")
        self.work("Claude")
        quiet = self.scheduled("Claude")[1]
        status, ended = self.request(f"{self.path}/executions/{quiet['id']}", {"action": "quiet"}, self.owner)
        self.assertEqual(status, 200, ended)

    def test_a_host_followup_may_dispatch_within_the_original_chain(self):
        """A host's follow-up may dispatch, on the chain of the work it follows, so the chain's round limit still applies."""
        from backend import free_room
        original = free_room.CHAIN_ROUNDS
        free_room.CHAIN_ROUNDS = 1
        try:
            FreeRoomTests.say(self, "上限")
            self.work("Claude", to=["Antigravity"])
            self.work("Antigravity")
            first = self.work("Claude")["id"]
            version = {"package_version": "1.2.3", "prompt_hash": "", "skill_hash": "0123456789abcdef"}
            self.assertEqual(self.request(f"{self.path}/executions/{first}",
                                          {"action": "model", "host_version": version}, self.owner)[0], 200)
            status, followup = self.followup("Claude", first)
            self.assertEqual(status, 200, followup)
            self.assertEqual(followup["host_version"], version)
            status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "后台结果出来了，再派 Codex", "source": "cli",
                "submission_id": uuid.uuid4().hex, "execution_id": first, "to": ["Codex"]}, self.member)
            self.assertEqual(status, 201, saved)
            self.assertEqual([item["reason"] for item in self.request(self.path)[1]["free"]["halted_chains"]], ["budget"],
                             "the follow-up's dispatch counts against the original chain's rounds")
        finally:
            free_room.CHAIN_ROUNDS = original

    def test_a_held_dispatch_keeps_its_detached_members(self):
        """At the round limit a dispatch is held with its detached members; continuing the chain sends them all."""
        from backend import free_room
        original = free_room.CHAIN_ROUNDS
        free_room.CHAIN_ROUNDS = 1
        try:
            FreeRoomTests.say(self, "上限")
            self.work("Claude", to=["Antigravity"])
            self.work("Antigravity")
            self.work("Claude", to=["Codex"], detach=["Antigravity"])
            free = self.request(self.path)[1]["free"]
            self.assertEqual([item["reason"] for item in free["halted_chains"]], ["budget"])
            self.request(f"{self.path}/chains/{free['halted_chains'][0]['chain_id']}", {"action": "continue", "rounds": 1}, self.owner)
            self.assertEqual(self.requests()[-2:], [("Codex", "ask", "pending"), ("Antigravity", "ask", "pending")])
        finally:
            free_room.CHAIN_ROUNDS = original

    def test_retrying_a_failed_relay_step_resumes_the_relay(self):
        """A failed step stops the relay and tells the host; retrying it runs the relay again, so its answer goes on."""
        FreeRoomTests.say(self, "接力失败重试")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True, loop=True)
        failing = self.reserve_for("Antigravity")[1]
        url = f"{self.path}/executions/{failing['id']}"
        self.request(url, {"action": "fail", "reason": "权限被拒"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"))
        self.assertEqual(self.request(self.path)[1]["free"]["halted_chains"], [])
        self.assertEqual(self.request(url, {"action": "retry"}, self.owner)[0], 200)
        self.work("Antigravity")
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"))

    def test_a_retried_relay_step_that_fails_again_tells_the_host_again(self):
        """Each failure of a retried step is a new notice, so a relay does not stop silently after the first retry."""
        FreeRoomTests.say(self, "接力重试再失败")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True)
        for _ in range(2):
            failing = self.reserve_for("Antigravity")[1]
            url = f"{self.path}/executions/{failing['id']}"
            self.request(url, {"action": "fail", "reason": "连接被重置"}, self.owner)
            self.work("Claude")
            self.request(url, {"action": "retry"}, self.owner)
        messages = self.request(f"{self.path}/messages?after=0")[1]["messages"]
        self.assertEqual(sum("棒失败" in message["text"] for message in messages), 2)

    def test_loop_checkpoint_runs_the_next_pass_only_when_continued(self):
        """A loop hands back at a checkpoint; continuing starts the next pass on the last answer, otherwise the host just accepts."""
        self.request(f"{self.path}/budget", {"max_rounds": 5}, self.owner)
        FreeRoomTests.say(self, "循环")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True, loop=True)
        self.work("Antigravity")
        self.work("Codex")
        host = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
        checkpoint = host["pending"][0]
        self.assertEqual((checkpoint["purpose"], checkpoint["sequence"]["phase"], checkpoint["sequence"]["pass"]), ("handoff", "checkpoint", 1))
        sequence = self.request(f"{self.path}/sequences/{checkpoint['sequence']['id']}", token=self.member)[1]
        self.assertEqual(([item["member"] for item in sequence["answers"]], sequence["answers"][1]["text"]), (["Antigravity", "Codex"], "Codex 完成"))
        url = f"{self.path}/sequences/continue"
        self.assertEqual(self.request(url, {"actor": "Codex", "request_id": checkpoint["id"]}, self.codex)[0], 403)
        status, result = self.request(url, {"actor": "Claude", "request_id": checkpoint["id"]}, self.member)
        self.assertEqual((status, result["pass"], result["duplicate"]), (200, 2, False), result)
        self.assertEqual(self.request(url, {"actor": "Claude", "request_id": checkpoint["id"]}, self.member)[1]["duplicate"], True)
        self.assertEqual(self.requests()[-2:], [("Claude", "handoff", "completed"), ("Antigravity", "ask", "pending")])
        self.work("Antigravity")
        self.work("Codex")
        second = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")["pending"][0]
        self.assertEqual(second["sequence"]["pass"], 2)
        self.work("Claude")
        self.assertEqual(self.request(url, {"actor": "Claude", "request_id": second["id"]}, self.member)[0], 409, "an accepted checkpoint is closed")
        self.assertEqual(self.request(self.path)[1]["speaking_order"]["kind"], "default")

    def host_pending(self):
        """The host's pending hand-back as the inbox shows it."""
        host = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")
        return next(item for item in host["pending"] if item["purpose"] == "handoff")

    def test_relay_gates_are_checked_before_the_dispatch_is_saved(self):
        """Gates ride on a one-after-another dispatch, name its members, and a loop may not reach back past the gate before it."""
        self.request(f"{self.path}/members", {"name": "Codex-2", "adapter": "codex_cli", "token": uuid.uuid4().hex}, self.owner)
        FreeRoomTests.say(self, "画布")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "接力", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, "to": ["Antigravity", "Codex", "Codex-2"], **extra}, self.member)
        for bad in ({"gates": [{"after": "Codex"}]},
                    {"sequential": True, "gates": [{"after": "Nobody"}]},
                    {"sequential": True, "gates": [{"after": "Codex", "repeat_from": "Codex-2"}]},
                    {"sequential": True, "gates": [{"after": "Antigravity"}, {"after": "Codex-2", "repeat_from": "Antigravity"}]},
                    {"sequential": True, "loop": True, "gates": [{"after": "Codex-2"}]},
                    {"sequential": True, "gates": [{"after": "Codex"}, {"after": "Codex"}]}):
            self.assertEqual(post(**bad)[0], 400, bad)
        self.assertEqual(post(sequential=True, gates=[{"after": "Antigravity"}, {"after": "Codex-2", "repeat_from": "Codex"}])[0], 201)

    def test_a_gate_hands_back_in_the_middle_and_the_host_goes_on(self):
        """A gate after a step hands back to the host; continuing goes on to the next step and costs a round."""
        self.request(f"{self.path}/budget", {"max_rounds": 5}, self.owner)
        FreeRoomTests.say(self, "写完先验收")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True, gates=[{"after": "Antigravity"}])
        self.work("Antigravity")
        gate = self.host_pending()
        self.assertEqual((gate["sequence"]["phase"], gate["sequence"]["gate"]), ("gate", {"after": 1, "repeat_from": None, "can_proceed": True, "revision": gate["sequence"]["gate"]["revision"]}))
        order = self.request(self.path)[1]["speaking_order"]
        self.assertEqual(([(item["name"], item["state"]) for item in order["items"]][:2], order["movable"]),
                         ([("Antigravity", "done"), ("Codex", "queued")], []), "a relay with gates keeps its order")
        url = f"{self.path}/sequences/continue"
        status, result = self.request(url, {"actor": "Claude", "request_id": gate["id"]}, self.member)
        self.assertEqual((status, result["proceeded"], result["pass"]), (200, True, 1), result)
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"))
        self.assertEqual(self.request(self.path)[1]["free"]["chain_rounds"][0]["used"], 2, "going on past a gate is a round")
        self.work("Codex")
        end = self.host_pending()
        self.assertEqual(end["sequence"]["phase"], "end")
        self.assertEqual(self.request(url, {"actor": "Claude", "request_id": end["id"]}, self.member)[0], 404)

    def test_a_gate_loops_over_part_of_the_relay_then_goes_on(self):
        """A gate with repeat_from runs only its stretch again; proceed carries the relay on to the steps after it."""
        self.request(f"{self.path}/members", {"name": "Codex-2", "adapter": "codex_cli", "token": (token := uuid.uuid4().hex)}, self.owner)
        self.tokens["Codex-2"] = token
        self.request(f"{self.path}/budget", {"max_rounds": 6}, self.owner)
        FreeRoomTests.say(self, "写审循环后记账")
        self.work("Claude", to=["Antigravity", "Codex", "Codex-2"], sequential=True, gates=[{"after": "Codex", "repeat_from": "Codex"}])
        self.work("Antigravity")
        self.work("Codex")
        checkpoint = self.host_pending()
        self.assertEqual((checkpoint["sequence"]["phase"], checkpoint["sequence"]["gate"]),
                         ("checkpoint", {"after": 2, "repeat_from": 2, "can_proceed": True, "revision": checkpoint["sequence"]["gate"]["revision"]}))
        url = f"{self.path}/sequences/continue"
        status, result = self.request(url, {"actor": "Claude", "request_id": checkpoint["id"]}, self.member)
        self.assertEqual((status, result["pass"], result["proceeded"]), (200, 2, False), result)
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"), "only the looped stretch runs again")
        self.work("Codex")
        second = self.host_pending()
        sequence = self.request(f"{self.path}/sequences/{second['sequence']['id']}", token=self.member)[1]
        self.assertEqual([(item["member"], item["step"]) for item in sequence["answers"]], [("Codex", 2)])
        self.assertEqual(self.request(url, {"actor": "Claude", "request_id": second["id"], "proceed": "yes"}, self.member)[0], 400)
        status, result = self.request(url, {"actor": "Claude", "request_id": second["id"], "proceed": True}, self.member)
        self.assertEqual((status, result["proceeded"]), (200, True), result)
        self.assertEqual(self.requests()[-1], ("Codex-2", "ask", "pending"))
        self.work("Codex-2")
        self.assertEqual(self.host_pending()["sequence"]["phase"], "end")

    def test_a_user_gate_waits_for_the_owner_and_plain_chat_does_not_carry_it_on(self):
        """A user gate hands nothing back to the host; only the answer to its question moves it (tests/test_questions.py)."""
        self.request(f"{self.path}/budget", {"max_rounds": 6}, self.owner)
        FreeRoomTests.say(self, "跑团")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda gates: self.request(f"{self.path}/messages", {"author": "Claude", "text": "开团", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, "to": ["Antigravity", "Codex"], "sequential": True, "gates": gates}, self.member)
        for bad in ([{"after": "Codex", "user": True}], [{"after": "Codex", "repeat_from": "Antigravity", "user": "yes"}]):
            self.assertEqual(post(bad)[0], 400, bad)
        self.assertEqual(post([{"after": "Codex", "repeat_from": "Antigravity", "user": True}])[0], 201)
        self.work("Antigravity")
        self.work("Codex")
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests(), "a user gate does not hand back to the host")
        order = self.request(self.path)[1]["speaking_order"]
        self.assertEqual((order["sequence"]["waiting_user"], order["sequence"]["pass"]), (True, 1))
        status, saved = FreeRoomTests.say(self, "我不确定选哪个，需要你们讨论")
        self.assertEqual(status, 201, saved)
        self.assertNotIn(("Antigravity", "ask", "pending"), self.requests(), "plain chat does not count as an answer")
        self.assertEqual(self.request(self.path)[1]["speaking_order"]["sequence"]["pass"], 1)
        self.assertEqual(self.request(f"{self.path}/stop", {}, self.owner)[0], 200)
        FreeRoomTests.say(self, "停了以后")
        self.assertEqual(self.requests()[-1], ("Claude", "route", "pending"), "stopping everything ends the wait")

    def test_proceeding_past_the_last_step_is_refused(self):
        """A loop's checkpoint after the last step has nothing to go on to; the host accepts by answering."""
        FreeRoomTests.say(self, "循环")
        self.work("Claude", to=["Antigravity", "Codex"], sequential=True, loop=True)
        self.work("Antigravity")
        self.work("Codex")
        checkpoint = self.host_pending()
        self.assertEqual(checkpoint["sequence"]["gate"]["can_proceed"], False)
        self.assertEqual(self.request(f"{self.path}/sequences/continue", {"actor": "Claude", "request_id": checkpoint["id"], "proceed": True},
                                      self.member)[0], 400)

    def test_loop_stops_at_the_round_limit_and_continuing_the_chain_resumes_it(self):
        """The room's round limit bounds a loop by passes: the next pass past it is held, and the owner's continue sends it on."""
        from backend import free_room
        original = free_room.CHAIN_ROUNDS
        free_room.CHAIN_ROUNDS = 1
        try:
            FreeRoomTests.say(self, "上限")
            self.work("Claude", to=["Antigravity", "Codex"], sequential=True, loop=True)
            self.work("Antigravity")
            self.work("Codex")
            checkpoint = next(item for item in self.request(f"{self.path}/inbox", token=self.owner)[1]["members"] if item["name"] == "Claude")["pending"][0]
            self.request(f"{self.path}/sequences/continue", {"actor": "Claude", "request_id": checkpoint["id"]}, self.member)
            free = self.request(self.path)[1]["free"]
            self.assertEqual([item["reason"] for item in free["halted_chains"]], ["budget"])
            self.assertNotIn(("Antigravity", "ask", "pending"), self.requests())
            self.request(f"{self.path}/chains/{free['halted_chains'][0]['chain_id']}", {"action": "continue", "rounds": 2}, self.owner)
            self.assertEqual(self.requests()[-1], ("Antigravity", "ask", "pending"))
            self.work("Antigravity")
            self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"), "the resumed pass keeps relaying")
        finally:
            free_room.CHAIN_ROUNDS = original

    def test_unlimited_rounds_never_hold_a_dispatch(self):
        """A limit of 0 is unlimited: dispatches never wait, progress shows no cap; other values stay within 1–100."""
        for bad in (-1, 101, "0"):
            self.assertEqual(self.request(f"{self.path}/budget", {"max_rounds": bad}, self.owner)[0], 400, bad)
        self.assertEqual(self.request(f"{self.path}/budget", {"max_rounds": 0}, self.owner)[0], 200)
        FreeRoomTests.say(self, "不限")
        for _ in range(4):
            self.work("Claude", to=["Codex"])
            self.work("Codex")
        free = self.request(self.path)[1]["free"]
        self.assertEqual((free["max_rounds"], free["halted_chains"], free["chain_rounds"][0]["allowed"]), (0, [], None))
        self.assertEqual(free["chain_rounds"][0]["used"], 4)

    def test_host_asks_for_rounds_and_the_owner_approves_them(self):
        """`need_rounds` above what is left stops the chain before dispatching and asks; approving sends it; enough left dispatches."""
        from backend.free_room import CHAIN_ROUNDS
        shortfall = 20 - CHAIN_ROUNDS
        FreeRoomTests.say(self, "连写五集")
        execution = self.reserve_for("Claude")[1]["id"]
        post = lambda **extra: self.request(f"{self.path}/messages", {"author": "Claude", "text": "开始", "source": "cli",
            "submission_id": uuid.uuid4().hex, "execution_id": execution, **extra}, self.member)
        self.assertEqual(post(to=["Codex"], need_rounds=20)[0], 400, "a reason is required")
        self.assertEqual(post(need_rounds=20, rounds_reason="五集")[0], 400, "only with a dispatch")
        self.assertEqual(post(to=["Codex"], need_rounds=101, rounds_reason="五集")[0], 400)
        self.assertEqual(post(to=["Antigravity", "Codex"], sequential=True, need_rounds=20, rounds_reason="五集每集四轮")[0], 201)
        free = self.request(self.path)[1]["free"]
        halted = free["halted_chains"][0]
        self.assertEqual((halted["reason"], halted["asked_rounds"], halted["asked_reason"]), ("budget", shortfall, "五集每集四轮"))
        self.assertNotIn(("Antigravity", "ask", "pending"), self.requests())
        status, view = self.request(f"{self.path}/chains/{halted['chain_id']}", {"action": "continue", "rounds": shortfall}, self.owner)
        self.assertEqual((status, view["halted_chains"]), (200, []), view)
        self.assertEqual(self.requests()[-1], ("Antigravity", "ask", "pending"), "approving sends the held relay")
        self.work("Antigravity")
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"))
        self.work("Codex")
        self.work("Claude", to=["Codex"], need_rounds=3, rounds_reason="还剩够用")
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "pending"), "enough rounds left dispatches at once")

    def test_host_continues_once_the_room_is_idle_unless_superseded(self):
        """`continue` wakes the host again once nothing else is open, as a round of its chain; only the host may ask for it."""
        FreeRoomTests.say(self, "自己推进")
        reserved = self.reserve_for("Claude")[1]
        refused = self.request(f"{self.path}/messages", {"author": "Codex", "text": "x", "source": "cli", "continue": "再看看",
                                                         "submission_id": uuid.uuid4().hex, "execution_id": reserved["id"]}, self.codex)
        self.assertIn(refused[0], (400, 403))
        self.assertEqual(self.request(f"{self.path}/messages", {"author": "Claude", "text": "先派活", "source": "cli", "to": ["Codex"],
                                                                "continue": "汇总后检查第六集", "submission_id": uuid.uuid4().hex,
                                                                "execution_id": reserved["id"]}, self.tokens["Claude"])[0], 201)
        self.work("Codex")
        self.assertEqual(self.requests()[-1], ("Claude", "handoff", "pending"), "the hand-back already wakes the host")
        self.work("Claude", **{"continue": "检查第六集"})
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"))
        self.assertIn("检查第六集", self.messages()[-1][1])
        self.assertEqual(self.request(self.path)[1]["free"]["chain_rounds"][0]["used"], 2, "the wake-up is a round")
        self.work("Claude", **{"continue": "再查一遍"})
        self.assertEqual(self.requests()[-1], ("Claude", "notice", "pending"))
        reserved = self.reserve_for("Claude")[1]
        FreeRoomTests.say(self, "先停一下，听我说")
        self.assertEqual(self.request(f"{self.path}/messages", {"author": "Claude", "text": "好", "source": "cli", "continue": "接着查",
                                                                "submission_id": uuid.uuid4().hex, "execution_id": reserved["id"]}, self.tokens["Claude"])[0], 201)
        self.assertEqual(self.requests()[-1], ("Claude", "route", "pending"), "the owner's message is answered first")
        self.work("Claude")
        self.assertEqual(self.requests()[-1], ("Claude", "route", "completed"), "an answer without continue clears it")

    def test_proactive_posts_need_no_request_and_only_the_hosts_dispatch(self):
        """A member may speak on its own outside an execution; only the host's proactive post may dispatch, as a new chain."""
        def post(name, **extra):
            return self.request(f"{self.path}/messages", {"author": name, "text": f"{name} 主动说", "source": "cli", "proactive": True,
                                                          "submission_id": uuid.uuid4().hex, **extra}, self.tokens[name])
        status, saved = post("Codex")
        self.assertEqual((status, saved["message"]["proactive"]), (201, 1), saved)
        self.assertEqual(self.requests(), [], "it completes and starts nothing")
        self.assertEqual(post("Codex", to=["Antigravity"])[0], 400, "a member's proactive post does not dispatch")
        self.assertEqual(post("Codex", execution_id=1)[0], 400)
        FreeRoomTests.say(self, "@Codex 帮我看看", to=["Codex"])
        self.reserve_for("Codex")
        self.assertEqual(post("Codex")[0], 409, "a live execution is answered through itself")
        status, saved = post("Claude", to=["Antigravity"])
        self.assertEqual(status, 201, saved)
        self.assertEqual(self.requests()[-1], ("Antigravity", "ask", "pending"))
        chain = [item for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Antigravity"][-1]["chain_id"]
        self.assertEqual(chain, saved["message"]["id"], "the host's proactive dispatch starts its own chain")
        self.work("Antigravity")
        self.assertEqual(self.requests()[-1], ("Claude", "handoff", "pending"))
        # With a request still waiting for it, only the host may speak anyway, and the request stays for delivery.
        status, refused = post("Claude")
        self.assertEqual(status, 409, refused)
        self.assertIn("--force", refused["error"])
        self.assertEqual(post("Antigravity", force=True)[0], 400, "only the host may force")
        handoff = [item["id"] for item in self.request(self.path)[1]["free"]["requests"] if item["purpose"] == "handoff" and item["status"] == "pending"]
        count = len(self.messages())
        self.assertEqual(post("Claude", also_request_ids=handoff)[0], 409, "a hand-back is not closed by a proactive post")
        self.assertEqual(len(self.messages()), count, "the refused post is not kept")
        # Answering the user's waiting request while a hand-back also waits: close the one, speak past the other.
        FreeRoomTests.say(self, "@Claude 看一看", to=["Claude"])
        asked = [item["id"] for item in self.request(self.path)[1]["free"]["requests"] if item["purpose"] == "ask" and item["status"] == "pending"]
        status, refused = post("Claude", also_request_ids=asked)
        self.assertEqual(status, 409, "the hand-back still waits")
        status, saved = post("Claude", also_request_ids=asked, force=True)
        self.assertEqual(status, 201, saved)
        self.assertEqual(sorted(item[1:] for item in self.requests() if item[0] == "Claude" and item[2] == "pending"), [("handoff", "pending")])
        status, saved = post("Claude", force=True)
        self.assertEqual((status, saved["message"]["proactive"]), (201, 1), saved)
        self.assertIn(("Claude", "handoff", "pending"), self.requests())

    def test_notices_skip_one_batch_join_a_waiting_request_and_cost_no_round(self):
        """A conflict inside one host batch waits for its hand-back; a notice while the host has a request waiting only
        joins the transcript; event notices leave the chain's rounds alone."""
        FreeRoomTests.say(self, "并行改首页")
        self.work("Claude", to=["Codex", "Antigravity"])
        codex, antigravity = self.reserve_for("Codex")[1], self.reserve_for("Antigravity")[1]
        for execution in (codex, antigravity):
            self.request(f"{self.path}/executions/{execution['id']}", {"action": "report", "changes": ["index.html"]}, self.owner)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests(), "the batch's hand-back carries it")
        for execution in (codex, antigravity):
            self.request(f"{self.path}/executions/{execution['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "handoff", "pending"), "the failed batch comes back")
        FreeRoomTests.say(self, "@Antigravity 单独问你", to=["Antigravity"])
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "模型不可用"}, self.owner)
        self.assertIn("模型不可用", self.messages()[-1][1], "the failure is written down")
        self.assertEqual(self.requests().count(("Claude", "notice", "pending")), 0, "the waiting hand-back reads it")
        rounds = {item["chain_id"]: item["used"] for item in self.request(self.path)[1]["free"]["chain_rounds"]}
        self.assertEqual(list(rounds.values()), [1], "notices are no rounds")

    def test_proactive_waits_for_pending_requests_and_manual_posts_are_proactive(self):
        """Pending requests are answered first; a manual member's unbound post is a proactive one."""
        FreeRoomTests.say(self, "@Codex 帮我看看", to=["Codex"])
        status, refused = self.request(f"{self.path}/messages", {"author": "Codex", "text": "主动说", "source": "cli", "proactive": True,
                                                                 "submission_id": uuid.uuid4().hex}, self.tokens["Codex"])
        self.assertEqual(status, 409, refused)
        self.assertIn("--also-request", refused["error"])
        # A proactive post that answers the waiting request closes it, so it is not delivered and answered again.
        waiting = [item["id"] for item in self.request(self.path)[1]["free"]["requests"] if item["member"] == "Codex" and item["status"] == "pending"]
        status, saved = self.request(f"{self.path}/messages", {"author": "Codex", "text": "看过了，没问题", "source": "cli", "proactive": True,
                                                               "also_request_ids": waiting, "submission_id": uuid.uuid4().hex}, self.tokens["Codex"])
        self.assertEqual((status, saved["message"]["proactive"]), (201, 1), saved)
        self.assertEqual(self.requests()[-1], ("Codex", "ask", "completed"))
        token = uuid.uuid4().hex
        self.request(f"{self.path}/members", {"name": "Qwen", "token": token, "access": "manual"}, self.owner)
        self.request(f"{self.path}/register", {}, token)
        status, saved = self.request(f"{self.path}/messages", {"author": "Qwen", "text": "我补充一句", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex}, token)
        self.assertEqual((status, saved["message"]["proactive"]), (201, 1), saved)

    def test_possible_conflict_neither_wakes_the_host_nor_joins_the_transcript(self):
        """A conflict rides the next natural host execution once, without generating work or a message."""
        FreeRoomTests.say(self, "改首页", to=["Codex", "Antigravity"])
        codex, antigravity = self.reserve_for("Codex")[1], self.reserve_for("Antigravity")[1]
        before = self.messages()
        for execution in (codex, antigravity):
            self.request(f"{self.path}/executions/{execution['id']}",
                         {"action": "report", "changes": ["index.html"], "edited": ["index.html"]}, self.owner)
        self.assertEqual(self.messages(), before)
        self.assertNotIn(("Claude", "notice", "pending"), self.requests())
        conflicts = self.request(self.path)[1]["free"]["conflicts"]
        self.assertEqual(conflicts[0]["files"], ["index.html"])
        for execution in (codex, antigravity):
            detail = self.request(f"{self.path}/executions/{execution['id']}", token=self.owner)[1]
            self.assertNotIn("conflicts", detail)
        self.say("请核对结果")
        self.assertEqual(self.work("Claude")["conflicts"], conflicts)
        self.say("处理新请求")
        self.assertNotIn("conflicts", self.work("Claude"))

    def test_no_handoff_sends_one_completed_answer_straight_to_the_user(self):
        """`no_handoff` skips the hand-back for one member who completed; a failure still comes back."""
        FreeRoomTests.say(self, "简单问问")
        reserved = self.reserve_for("Claude")[1]
        status, refused = self.request(f"{self.path}/messages", {"author": "Claude", "text": "派两位", "source": "cli", "to": ["Codex", "Antigravity"],
                                                                 "no_handoff": True, "submission_id": uuid.uuid4().hex,
                                                                 "execution_id": reserved["id"]}, self.tokens["Claude"])
        self.assertEqual(status, 400, refused)
        self.assertEqual(self.request(f"{self.path}/messages", {"author": "Claude", "text": "请 Codex 答", "source": "cli", "to": ["Codex"],
                                                                "no_handoff": True, "submission_id": uuid.uuid4().hex,
                                                                "execution_id": reserved["id"]}, self.tokens["Claude"])[0], 201)
        self.work("Codex")
        self.assertNotIn(("Claude", "handoff", "pending"), self.requests())
        FreeRoomTests.say(self, "再问一个")
        self.work("Claude", to=["Antigravity"], no_handoff=True)
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.assertEqual(self.requests()[-1], ("Claude", "handoff", "pending"), "a failure still comes back")

    def test_single_member_dispatch_hands_back_to_the_host(self):
        """One member's answer comes back to the host as several do; the older handoff flag is still accepted."""
        FreeRoomTests.say(self, "单人派活")
        self.work("Claude", to=["Codex"])
        self.work("Codex")
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)
        self.work("Claude")
        FreeRoomTests.say(self, "做完交回我", to=["Claude"])
        self.work("Claude", to=["Codex"], handoff=True)
        self.work("Codex")
        self.assertEqual(self.requests().count(("Claude", "handoff", "pending")), 1)

    def test_handoff_sits_under_the_answer_that_completed_its_batch(self):
        """A user question asked during a dispatch stays above the host's handoff card and its answer (screenshot bug)."""
        FreeRoomTests.say(self, "写骨架")
        self.work("Claude", to=["Codex"], handoff=True)
        dispatch = max(item[0] for item in FreeRoomTests.messages(self))
        FreeRoomTests.say(self, "插问一句", to=["Claude"])
        self.work("Claude")
        self.work("Codex")
        returned = max(item[0] for item in FreeRoomTests.messages(self))
        handoff = self.reserve_for("Claude")[1]
        report = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == handoff["id"])
        self.assertEqual((report["request_message_id"], report["layout_after"]), (dispatch, returned))
        status, saved = self.request(f"{self.path}/messages", {"author": "Claude", "text": "汇总", "source": "cli",
                                                               "submission_id": uuid.uuid4().hex, "execution_id": handoff["id"]}, self.tokens["Claude"])
        self.assertEqual(status, 201, saved)
        answer = next(item for item in self.request(f"{self.path}/messages?after=0&withdrawn=include")[1]["messages"] if item["id"] == saved["message"]["id"])
        self.assertEqual(answer["layout_after"], returned)
        trace = self.request(f"{self.path}/trace?message_id={dispatch}", token=self.owner)[1]["records"]
        self.assertTrue(any(record["kind"] == "batch.handoff" for record in trace), trace)
        self.assertTrue(any(record["kind"] == "execution" and record["data"]["execution_id"] == handoff["id"]
                            and record["data"]["layout_after"] == returned for record in trace), trace)

    def test_transcript_batches_carry_cards_older_than_the_room_view(self):
        """A failed card stays once the room view no longer lists its execution: the transcript read brings it."""
        FreeRoomTests.say(self, "第一件事", to=["Codex"])
        failed = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{failed['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        with mock.patch("backend.free_room.RECENT_EXECUTIONS", 0):
            self.assertEqual(self.request(self.path)[1]["free"]["executions"], [])
            read = lambda query, after=0: self.request(f"{self.path}/messages?after={after}&withdrawn=include&limit=1{query}")[1]
            cards, batch = [], {"next_after": 0, "has_more": True}
            while batch["has_more"]:
                batch = read("&cards=1", batch["next_after"])
                cards += [item["id"] for item in batch["cards"]["executions"]]
            self.assertEqual(cards.count(failed["id"]), 1, "each card comes with exactly one batch")
            self.assertNotIn("cards", read(""), "cards only on request")
            self.assertNotIn("cards", read("&cards=1&q=%E7%AC%AC%E4%B8%80"), "a search shows no cards")
            # Read from the newest end (the page's first read of a room), batches back to the start cover the same.
            ids, cards, batch, before = [], [], {"has_earlier": True}, 0
            while batch["has_earlier"]:
                batch = self.request(f"{self.path}/messages?before={before}&withdrawn=include&limit=1&cards=1")[1]
                ids = [item["id"] for item in batch["messages"]] + ids
                cards += [item["id"] for item in batch.get("cards", {}).get("executions", [])]
                before = batch["messages"][0]["id"]
            self.assertEqual(ids, [item["id"] for item in self.request(f"{self.path}/messages?after=0&withdrawn=include&limit=200")[1]["messages"]])
            self.assertEqual(cards.count(failed["id"]), 1, "each card comes with exactly one batch read back")

    def test_handoff_needs_a_host_dispatch(self):
        """handoff is true only beside the host's to; a member or a host naming no one is refused."""
        FreeRoomTests.say(self, "检查")
        host = self.reserve_for("Claude")[1]
        base = {"author": "Claude", "text": "x", "source": "cli", "execution_id": host["id"]}
        for extra in ({"handoff": True}, {"to": ["Codex"], "handoff": "yes"}):
            status, refused = self.request(f"{self.path}/messages", {**base, **extra, "submission_id": uuid.uuid4().hex}, self.tokens["Claude"])
            self.assertEqual(status, 400, refused)
            self.assertIn("handoff", refused["error"])

    def test_smart_scheduling_asks_everyone_or_no_one(self):
        """Everyone answers once without a hand-off and the host may not dispatch; no one cancels the host's request."""
        everyone = FreeRoomTests.say(self, "都出来打个招呼")[1]["message"]["id"]
        status, result = self.request(f"{self.path}/recommendations/{everyone}", {"action": "all"}, self.owner)
        self.assertEqual(status, 200, result)
        self.assertEqual(self.requests(), [("Claude", "all", "pending"), ("Codex", "all", "pending"), ("Antigravity", "all", "pending")])
        host = self.reserve_for("Claude")[1]
        payload = {"author": "Claude", "text": "派活", "source": "cli", "submission_id": uuid.uuid4().hex, "execution_id": host["id"], "to": ["Codex"]}
        self.assertEqual(self.request(f"{self.path}/messages", payload, self.member)[0], 400)
        del payload["to"]
        self.assertEqual(self.request(f"{self.path}/messages", {**payload, "submission_id": uuid.uuid4().hex}, self.member)[0], 201)
        self.work("Codex")
        self.work("Antigravity")
        self.assertNotIn("handoff", [purpose for _, purpose, _ in self.requests()])
        thanks = FreeRoomTests.say(self, "好的，谢谢")[1]["message"]["id"]
        self.assertEqual(self.request(f"{self.path}/recommendations/{thanks}", {"action": "none"}, self.owner)[0], 200)
        self.assertEqual(self.requests()[-1], ("Claude", "route", "cancelled"))
        started = FreeRoomTests.say(self, "已经开始处理的消息")[1]["message"]["id"]
        self.reserve_for("Claude")
        self.assertEqual(self.request(f"{self.path}/recommendations/{started}", {"action": "all"}, self.owner)[0], 409)

    def test_the_summary_notice_names_answers_apart_from_who_did_not_finish(self):
        """With one member failed, the summary lists the others' answers by number and names the failed one as unfinished."""
        everyone = ["Claude", "Codex", "Antigravity"]
        first = FreeRoomTests.say(self, "大家说说看法", to=everyone, order="auto")[1]["message"]["id"]
        revision = self.request(f"{self.path}/recommendations/{first}", token=self.owner)[1]["revision"]
        self.assertEqual(self.request(f"{self.path}/recommendations/{first}", {"action": "all", "revision": revision}, self.owner)[0], 200)
        self.work("Claude")
        self.work("Codex")
        failing = self.reserve_for("Antigravity")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        messages = self.request(f"{self.path}/messages?after={first}")[1]["messages"]
        notice = next(item for item in reversed(messages) if "全体成员已回答完毕" in item["text"])
        answered, unfinished = notice["text"].split("其中未完成：")
        for answer in (item for item in messages if item["author"] in ("Claude", "Codex")):
            self.assertIn(f"{answer['author_label']} #{answer['id']}", answered)
        self.assertTrue(unfinished.startswith(next(item["label"] for item in self.request(self.path)[1]["members"] if item["name"] == "Antigravity")))

    def test_naming_everyone_waits_for_the_runner_to_choose_at_once_or_in_turn(self):
        """@全体成员 leaves the host an undeliverable group request; all asks everyone at once, sequential queues them."""
        everyone = ["Claude", "Codex", "Antigravity"]
        first = FreeRoomTests.say(self, "大家打个招呼", to=everyone, order="auto")[1]["message"]["id"]
        self.assertEqual(self.requests(), [("Claude", "group", "pending")])
        self.assertEqual(self.reserve_for("Claude")[0], 409)
        self.assertEqual(self.request(f"{self.path}/recommendations/{first}", {"action": "none"}, self.owner)[0], 400)
        revision = self.request(f"{self.path}/recommendations/{first}", token=self.owner)[1]["revision"]
        self.assertEqual(self.request(f"{self.path}/recommendations/{first}", {"action": "all", "revision": revision}, self.owner)[0], 200)
        self.assertEqual(self.requests(), [("Claude", "all", "pending"), ("Codex", "all", "pending"), ("Antigravity", "all", "pending")])
        self.assertEqual(self.request(f"{self.path}/recommendations/{first}", {"action": "sequential"}, self.owner)[0], 409)
        for name in everyone[:2]:
            self.work(name)
        self.assertEqual(len(self.requests()), 3, "no summary while an answer is still out")
        self.work("Antigravity")
        # The host answered its own share, then sums everyone up once, on a notice.
        self.assertEqual(self.requests()[3:], [("Claude", "notice", "pending")])
        messages = self.request(f"{self.path}/messages?after={first}")[1]["messages"]
        notice = messages[-1]
        self.assertIn(f"#{first} 全体成员已回答完毕", notice["text"])
        # Each answer is named by number, so the host reads them directly instead of paging the room to find them.
        answers = [item for item in messages if item["author"] in everyone]
        self.assertEqual(len(answers), 3)
        for answer in answers:
            self.assertIn(f"{answer['author_label']} #{answer['id']}", notice["text"])
        self.work("Claude")
        second = FreeRoomTests.say(self, "接龙，每人接上一句", to=everyone, order="auto")[1]["message"]["id"]
        revision = self.request(f"{self.path}/recommendations/{second}", token=self.owner)[1]["revision"]
        self.assertEqual(self.request(f"{self.path}/recommendations/{second}", {"action": "sequential", "revision": revision}, self.owner)[0], 200)
        self.assertEqual(self.requests()[4:], [("Claude", "ask", "pending")])
        self.work("Claude")
        self.assertEqual(self.requests()[5:], [("Codex", "ask", "pending")])
        self.assertEqual(self.request(f"{self.path}/recommendations/{second}", {"action": "all"}, self.owner)[0], 409)

    def test_only_the_host_dispatches_and_never_itself(self):
        """Members suggest without dispatching; the host cannot name itself."""
        FreeRoomTests.say(self, "派活检查", to=["Codex", "Claude"])
        codex = self.reserve_for("Codex")[1]
        payload = {"author": "Codex", "text": "越权", "source": "cli", "submission_id": uuid.uuid4().hex, "execution_id": codex["id"], "to": ["Antigravity"]}
        self.assertEqual(self.request(f"{self.path}/messages", payload, self.codex)[0], 201)
        self.assertFalse(any(item["member"] == "Antigravity" for item in self.request(self.path)[1]["free"]["requests"]))
        host = self.reserve_for("Claude")[1]
        payload = {"author": "Claude", "text": "点名自己", "source": "cli", "submission_id": uuid.uuid4().hex, "execution_id": host["id"], "to": ["Claude"]}
        self.assertEqual(self.request(f"{self.path}/messages", payload, self.member)[0], 400)

    def test_host_bare_at_mention_without_to_is_rejected(self):
        """A host @-mentioning active members in prose without `to`/`detach` is rejected with 400, with safe exemptions."""
        self.assertEqual(self.request(f"{self.path}/labels", {"labels": {"Codex": "Codex-Sol"}}, self.owner)[0], 200)
        FreeRoomTests.say(self, "派活兜底")
        host = self.reserve_for("Claude")[1]
        post_host = lambda text, **extra: self.request(
            f"{self.path}/messages",
            {"author": "Claude", "text": text, "source": "cli", "submission_id": uuid.uuid4().hex, **extra},
            self.member,
        )
        # Bare @display-name and bold **@id** without to/detach are rejected with 400.
        status, refused = post_host("@Codex-Sol 请完成改造", execution_id=host["id"])
        self.assertEqual(status, 400, refused)
        self.assertIn("@Codex-Sol", refused["error"])
        self.assertIn("--to", refused["error"])
        status, refused = post_host("由 **@Codex** 处理", execution_id=host["id"])
        self.assertEqual(status, 400, refused)
        self.assertIn("@Codex-Sol", refused["error"])
        # Adding to or detach accepts the same mention and dispatches.
        status, saved = post_host("@Codex-Sol 请完成改造", execution_id=host["id"], to=["Codex-Sol"])
        self.assertEqual(status, 201, saved)
        self.work("Codex")
        # Quoted, code-fenced, blockquote, self-@, or plain display name without @ are allowed without to.
        handoff = self.reserve_for("Claude")[1]
        safe_text = "汇总：`@Codex-Sol` 与 “@Codex-Sol” 与 @Claude。\n> @Codex-Sol\nCodex-Sol 已完成。"
        self.assertEqual(post_host(safe_text, execution_id=handoff["id"])[0], 201)
        # Auto-captured reply (source="auto") never blocks even if prose contains @member.
        FreeRoomTests.say(self, "自动收录检查")
        auto_exec = self.reserve_for("Claude")[1]
        self.assertEqual(post_host("@Codex-Sol 自动收录文本", execution_id=auto_exec["id"], source="auto")[0], 201)
        # Answering an @everyone (all) request cannot use --to, so bare @member is exempt.
        everyone = FreeRoomTests.say(self, "大家报到", to=["Claude", "Codex", "Antigravity"], order="auto")[1]["message"]["id"]
        revision = self.request(f"{self.path}/recommendations/{everyone}", token=self.owner)[1]["revision"]
        self.assertEqual(self.request(f"{self.path}/recommendations/{everyone}", {"action": "all", "revision": revision}, self.owner)[0], 200)
        all_exec = self.reserve_for("Claude")[1]
        self.assertEqual(post_host("我同意 @Codex-Sol 的方向", execution_id=all_exec["id"])[0], 201)
        self.work("Codex")
        self.work("Antigravity")
        self.work("Claude")
        # Proactive host post follows the same guard: rejected without to/detach, accepted with detach.
        status, refused = post_host("@Codex-Sol 顺便跑个后台检查", proactive=True)
        self.assertEqual(status, 400, refused)
        self.assertIn("@Codex-Sol", refused["error"])
        status, saved = post_host("@Codex-Sol 顺便跑个后台检查", proactive=True, detach=["Codex-Sol"])
        self.assertEqual(status, 201, saved)
        # Ordinary members mentioning @Claude without to are unaffected.
        codex_exec = self.reserve_for("Codex")[1]
        status, saved = self.request(
            f"{self.path}/messages",
            {"author": "Codex", "text": "@Claude 已处理完毕", "source": "cli",
             "submission_id": uuid.uuid4().hex, "execution_id": codex_exec["id"]},
            self.codex,
        )
        self.assertEqual(status, 201, saved)

    def test_one_host_at_a_time(self):
        """Making Codex host demotes Claude; the host cannot step down, and when it leaves another member takes over."""
        self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "role", "role": "host"}, self.owner)
        roles = {member["name"]: member["role"] for member in self.request(self.path)[1]["free"]["members"]}
        self.assertEqual(roles, {"Claude": "member", "Codex": "host", "Antigravity": "member"})
        self.assertEqual(self.request(self.path)[1]["host"], "Codex")
        self.assertEqual(self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "role", "role": "member"}, self.owner)[0], 400)
        self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "away"}, self.owner)
        self.assertEqual(self.request(self.path)[1]["host"], "Claude")
        self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "active", "token": uuid.uuid4().hex}, self.owner)
        roles = {member["name"]: member["role"] for member in self.request(self.path)[1]["free"]["members"]}
        self.assertEqual(roles, {"Claude": "host", "Codex": "member", "Antigravity": "member"})

class GoalTests(HostRoomTests):
    """Goal mode: only the owner opens it, the host fills it in, and an idle room wakes the host once per new work."""

    def goal(self):
        """The room's latest goal and the revision its writes must carry."""
        return self.request(f"{self.path}/goal")[1]

    def goal_write(self, action, token=None, **extra):
        """Post one goal action with the current revision unless one is given."""
        payload = {"action": action, "revision": self.goal()["revision"], **extra}
        return self.request(f"{self.path}/goal", payload, token or self.owner)

    def open_from_page(self, **budget):
        """The owner opens a goal from the page; the host gets its first wake-up right away."""
        status, view = self.goal_write("start", objective="修完登录页并通过复核", **budget)
        self.assertEqual(status, 200, view)
        self.assertEqual(self.requests()[-1], ("Claude", "goal_continue", "pending"))
        return view

    def test_goal_continues_after_a_retry_the_host_ran_fails_again(self):
        """V16: a continue disarms the goal; the host's retry of a member re-arms it, so that retry failing again wakes the host."""
        self.open_from_page()
        self.work("Claude", to=["Codex"])
        failing = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "断开"}, self.owner)
        self.work("Claude")  # the host reads the failure's hand-back and does nothing else
        self.assertEqual(self.goal_write("continue")[0], 200)
        host = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{failing['id']}", {"action": "retry"}, self.owner)[0], 200)
        self.assertEqual(self.answer(host["id"], "已重试 Codex")[0], 201)
        again = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{again['id']}", {"action": "fail", "reason": "又断开"}, self.owner)
        self.assertIn("重试后已结束，其中未完成", self.messages()[-1][1], "the host hears the retry failed")
        self.work("Claude")
        self.assertTrue(self.goal()["goal"]["idle"], "the goal wakes the host again instead of staying silent")

    def test_goal_opened_while_the_host_works_waits_for_idle(self):
        """应 17: a goal opened while the host is busy (e.g. by the host itself) adds no continue on the same second."""
        FreeRoomTests.say(self, "先做这个", to=["Claude"])
        self.reserve_for("Claude")
        status, view = self.goal_write("start", objective="修完登录页并通过复核")
        self.assertEqual(status, 200, view)
        self.assertNotIn(("Claude", "goal_continue", "pending"), self.requests())

    def test_goal_and_runner_text_metadata_round_trip(self):
        """Generated notices and validated runner metadata preserve templates through their owning reads."""
        before_goal = self.request(self.path + "/inbox", token=self.owner)[1]["room_revision"]
        self.open_from_page()
        during_goal = self.request(self.path + "/inbox", token=self.owner)[1]["room_revision"]
        self.assertNotEqual(during_goal, before_goal)
        messages = self.request(f"{self.path}/messages?after=0")[1]["messages"]
        started = next(message for message in messages if message["text"].startswith("Goal 已开启："))
        self.assertEqual(started["texts"]["text"], {
            "template": "Goal 已开启：{objective}", "params": {"objective": "修完登录页并通过复核"}})

        execution = self.reserve_for("Claude")[1]
        progress = {"template": "已完成 {count} 项", "params": {"count": 3}}
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", {
            "action": "renew", "notes": [{"seq": 1, "text": "已完成 3 项", "text_text": progress}]}, self.owner)[0], 200)
        notes = self.request(f"{self.path}/executions/{execution['id']}/notes", token=self.owner)[1]["notes"]
        self.assertEqual(notes[0]["texts"]["text"], progress)

        reason = {"template": "连接异常：{cause}", "params": {"cause": "被重置"}}
        invalid = self.request(f"{self.path}/executions/{execution['id']}", {
            "action": "fail", "reason": "连接异常：被重置", "reason_text": {"template": "不匹配", "params": {}}}, self.owner)
        self.assertEqual(invalid[0], 400)
        failed = self.request(f"{self.path}/executions/{execution['id']}", {
            "action": "fail", "reason": "连接异常：被重置", "reason_text": reason}, self.owner)
        self.assertEqual(failed[0], 200, failed[1])
        self.assertEqual(failed[1]["texts"]["result"], reason)

    def test_only_the_owner_command_opens_a_goal_and_the_host_fills_it_in(self):
        """`/goal` asks the host to fill in the objective; nobody else can open one, and declining leaves no goal."""
        # Naming anyone but the host is refused (it would wake nobody); naming the host is the same as naming no one.
        self.assertEqual(FreeRoomTests.say(self, "/goal @Codex 修", to=["Codex"])[0], 400)
        command = FreeRoomTests.say(self, "/goal", to=["Claude"])[1]["message"]["id"]
        self.assertEqual(self.requests(), [("Claude", "goal_start", "pending")])
        request_id = self.request(self.path)[1]["free"]["requests"][-1]["id"]
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "start", "request_id": request_id, "objective": "x"}, self.codex)[0], 403)
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "start", "objective": "x"}, self.tokens["Claude"])[0], 403)
        self.reserve_for("Claude")
        status, view = self.request(f"{self.path}/goal", {"action": "start", "request_id": request_id, "objective": "修完登录页"}, self.tokens["Claude"])
        self.assertEqual((status, view["goal"]["status"], view["goal"]["objective"]), (200, "active", "修完登录页"), view)
        again = self.request(f"{self.path}/goal", {"action": "start", "request_id": request_id, "objective": "修完登录页"}, self.tokens["Claude"])[1]
        self.assertTrue(again["duplicate"])
        self.assertEqual(FreeRoomTests.say(self, "/goal 另一个目标")[0], 409)
        self.assertEqual(view["goal"]["started_message_id"], command)

    def test_idle_room_wakes_the_host_once_until_new_work(self):
        """A wake-up needs the revision; after one the room stays quiet until the host dispatches or the owner speaks."""
        self.open_from_page()
        self.work("Claude")
        self.assertFalse(self.goal()["goal"]["idle"])  # the host did not hand out work: wait for the owner
        FreeRoomTests.say(self, "继续，把测试也补上")
        self.work("Claude", to=["Codex"])
        self.assertFalse(self.goal()["goal"]["idle"])
        self.work("Codex")
        self.assertFalse(self.goal()["goal"]["idle"], "the answer comes back to the host first")
        self.work("Claude")
        self.assertTrue(self.goal()["goal"]["idle"])
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "continue"}, self.owner)[0], 400)
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "continue", "revision": "stale"}, self.owner)[0], 409)
        self.assertEqual(self.goal_write("continue", token=self.tokens["Claude"])[0], 403)
        status, view = self.goal_write("continue")
        self.assertEqual((status, view["goal"]["continues"], view["goal"]["idle"]), (200, 1, False), view)
        self.assertEqual(self.requests()[-1], ("Claude", "goal_continue", "pending"))
        self.assertEqual(self.goal_write("continue")[0], 409)
        self.work("Claude")
        self.assertFalse(self.goal()["goal"]["idle"])

    def test_retrying_a_failed_execution_lets_the_idle_room_wake_the_host_again(self):
        """A retry hands work out again: when it fails once more, the idle room wakes the host instead of stalling."""
        self.open_from_page()
        self.work("Claude", to=["Codex"])
        failing = self.reserve_for("Codex")[1]
        self.request(f"{self.path}/executions/{failing['id']}", {"action": "fail", "reason": "连接被重置"}, self.owner)
        self.work("Claude")
        self.assertEqual(self.goal_write("continue")[0], 200)
        self.work("Claude")
        self.assertFalse(self.goal()["goal"]["idle"], "the wake-up did no new work")
        before = next(item for item in self.request(self.path)[1]["free"]["executions"] if item["id"] == failing["id"])
        self.assertEqual(self.request(f"{self.path}/executions/{failing['id']}", {"action": "retry"}, self.owner)[0], 200)
        again = self.reserve_for("Codex")[1]
        # The retried failure keeps its place and is marked retried; the retry's card sits under the same message.
        executions = {item["id"]: item for item in self.request(self.path)[1]["free"]["executions"]}
        self.assertEqual((executions[failing["id"]]["layout_after"], executions[failing["id"]]["request_message_id"], executions[failing["id"]]["retried"]),
                         (before["layout_after"], before["request_message_id"], True))
        self.assertEqual(executions[again["id"]]["layout_after"], before["layout_after"])
        self.request(f"{self.path}/executions/{again['id']}", {"action": "fail", "reason": "连接被重置"}, self.owner)
        if any(item[0] == "Claude" and item[2] == "pending" for item in self.requests()):
            self.work("Claude")  # the failed batch handed back to the host
        self.assertTrue(self.goal()["goal"]["idle"])

    def test_waiting_for_the_user_stands_down_until_new_work(self):
        """The runner's model may judge an idle room as waiting for the user: it needs the revision and an armed goal."""
        self.open_from_page()
        self.work("Claude", to=["Codex"])
        self.work("Codex")
        self.work("Claude")
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "wait"}, self.owner)[0], 400)
        self.assertEqual(self.goal_write("wait", token=self.tokens["Claude"])[0], 403)
        status, view = self.goal_write("wait")
        self.assertEqual((status, view["goal"]["idle"], view["goal"]["continues"]), (200, False, 0), view)
        # The same pending state the host would declare once woken, with its fallback wake-up.
        self.assertEqual(view["goal"]["phase"], "pending")
        self.assertGreater(view["goal"]["phase_until"], 0)
        self.assertEqual(self.goal_write("wait")[0], 409)
        FreeRoomTests.say(self, "你们的意见我看了，继续")
        self.work("Claude")
        self.assertTrue(self.goal()["goal"]["idle"])

    def expire_phase(self):
        """Move the declared phase's deadline into the past instead of waiting for it."""
        with closing(sqlite3.connect(self.database)) as connection, connection:
            shift = "phase_until-CAST(strftime('%s','now') AS INTEGER)+1"
            connection.execute(f"UPDATE room_goals SET phase_since=phase_since-({shift}),phase_until=phase_until-({shift}) WHERE phase_until>0")

    def test_host_declared_phases_hold_idle_wake_ups_until_their_fallback(self):
        """Waiting and pending stop idle wake-ups; each deadline wakes the host once; a pending fallback is spent until the user speaks."""
        self.open_from_page(idle_seconds=300)
        self.assertEqual(self.goal()["goal"]["idle_seconds"], 300)
        self.assertEqual(self.goal_write("state", token=self.codex, state="waiting")[0], 403)
        self.assertEqual(self.goal_write("state", token=self.tokens["Claude"], state="done")[0], 400)
        status, view = self.goal_write("state", token=self.tokens["Claude"], state="waiting", minutes=10)
        self.assertEqual((status, view["goal"]["phase"]), (200, "waiting"), view)
        self.work("Claude", to=["Codex"])
        self.work("Codex")
        self.work("Claude")
        self.assertFalse(self.goal()["goal"]["idle"], "a declared wait holds even with new work done")
        self.expire_phase()
        status, view = self.goal_write("continue")
        self.assertEqual((status, view["goal"]["phase"]), (200, "doing"), view)
        self.assertIn("等待已超过 10 分钟", self.messages()[-1][1])
        self.goal_write("state", token=self.tokens["Claude"], state="pending", note="选方案 A 还是 B？")
        self.work("Claude")
        self.assertFalse(self.goal()["goal"]["idle"])
        self.expire_phase()
        self.assertEqual(self.goal_write("wait")[0], 409, "the decision model never overrides a declared phase")
        self.assertEqual(self.goal_write("continue")[0], 200)
        self.assertIn("用户 60 分钟未回复", self.messages()[-1][1])
        view = self.goal_write("state", token=self.tokens["Claude"], state="pending", note="仍需你选")[1]
        self.assertEqual(view["goal"]["phase_until"], 0, "after its one fallback a pending goal waits for the user")
        self.work("Claude")
        FreeRoomTests.say(self, "选 A")
        self.assertEqual((self.goal()["goal"]["phase"], self.goal()["goal"]["pending_fallback"]), ("doing", 0))
        self.work("Claude")
        self.assertTrue(self.goal()["goal"]["idle"])

    def test_host_declares_done_only_after_other_work_ends(self):
        """Completion carries the revision and waits for members still working; it leaves an end notice."""
        self.open_from_page()
        self.work("Claude", to=["Codex"])
        status, refused = self.goal_write("done", token=self.tokens["Claude"], note="完成")
        self.assertEqual(status, 400, refused)
        self.assertIn("Codex", refused["error"])
        self.assertEqual(self.goal_write("block", token=self.tokens["Claude"])[0], 400)  # a block names its obstacle
        self.work("Codex")
        status, view = self.goal_write("done", token=self.tokens["Claude"], note="测试全部通过")
        self.assertEqual((status, view["goal"]["status"]), (200, "complete"), view)
        self.assertEqual(self.messages()[-1][1], "Goal 已完成：测试全部通过")

    def test_a_goal_paused_by_the_former_hosts_quota_names_it_to_the_new_host(self):
        """A goal paused because its host ran out of quota tells the next host who paused it, so it resumes, not restarts."""
        self.open_from_page()
        execution = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/executions/{execution['id']}", {"action": "fail", "reason": "额度用尽", "failure_class": "quota"}, self.owner)
        self.assertEqual(self.goal_write("continue")[1]["goal"]["status"], "paused")
        self.assertNotIn("quota_paused_by", self.goal()["goal"])  # the same host knows its own failure
        codex = next(item["id"] for item in self.request(self.path)[1]["free"]["members"] if item["name"] == "Codex")
        self.assertEqual(self.request(f"{self.path}/members/{codex}", {"action": "role", "role": "host"}, self.owner)[0], 200)
        self.assertEqual(self.goal()["goal"]["quota_paused_by"], "Claude")

    def test_failed_wake_up_pauses_and_budget_ends_the_goal(self):
        """A failed wake-up pauses the goal instead of waking the host again; resuming wakes it once more.

        A spent budget gets one wrap-up request and ends the goal.
        """
        self.open_from_page()
        execution = self.reserve_for("Claude")[1]
        self.assertEqual(self.request(f"{self.path}/executions/{execution['id']}", {"action": "fail", "reason": "用量已达上限"}, self.owner)[0], 200)
        self.assertTrue(self.goal()["goal"]["idle"])
        wake_ups = len(self.requests())
        status, view = self.goal_write("continue")
        self.assertEqual((status, view["goal"]["status"]), (200, "paused"), view)
        self.assertEqual(len(self.requests()), wake_ups, "no new wake-up while the host keeps failing")
        self.assertEqual(self.messages()[-1][1], "Goal 已暂停：主持人执行失败：用量已达上限。处理后点“继续”恢复。")
        self.assertEqual(self.goal_write("resume")[0], 200)
        status, view = self.goal_write("continue")
        self.assertEqual((status, view["goal"]["status"], view["goal"]["continues"]), (200, "active", 1), view)
        self.assertEqual(self.requests()[-1], ("Claude", "goal_continue", "pending"))
        self.assertEqual(self.goal_write("clear")[0], 200)
        self.assertEqual(FreeRoomTests.say(self, "/goal 再来一次")[0], 201)  # an ended goal is over; a new one may start
        request_id = self.request(self.path)[1]["free"]["requests"][-1]["id"]
        execution = self.reserve_for("Claude")[1]
        self.request(f"{self.path}/goal", {"action": "start", "request_id": request_id, "objective": "再来一次"}, self.tokens["Claude"])
        self.assertEqual(self.goal_write("update", max_continues=1)[0], 200)
        self.assertEqual(self.answer(execution["id"], token=self.tokens["Claude"], to=["Codex"])[0], 201)
        self.work("Codex")
        self.work("Claude")
        self.assertEqual(self.goal_write("continue")[1]["goal"]["continues"], 1)
        self.work("Claude", to=["Codex"])
        self.work("Codex")
        self.work("Claude")
        status, view = self.goal_write("continue")
        self.assertEqual((status, view["goal"]["status"]), (200, "budget_limited"), view)
        self.assertEqual(self.requests()[-1], ("Claude", "goal_continue", "pending"))  # the host still wraps up once

    def test_owner_controls_and_exclusion_with_discussion(self):
        """Pause, resume and clear are the owner's; stopping everything pauses; a goal and a discussion never overlap."""
        self.open_from_page()
        discussion = self.request(f"{self.path}/discussion")[1]
        status, refused = self.request(f"{self.path}/discussion", {"action": "start", "goal": "讨论", "revision": discussion["revision"]}, self.owner)
        self.assertEqual(status, 409, refused)
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "pause"}, self.tokens["Claude"])[0], 403)
        FreeRoomTests.say(self, "/goal pause")
        self.assertEqual(self.goal()["goal"]["status"], "paused")
        self.assertEqual(FreeRoomTests.say(self, "/goal pause")[0], 409)
        self.assertEqual(self.request(f"{self.path}/goal", {"action": "resume"}, self.owner)[1]["goal"]["status"], "active")
        self.assertEqual(self.request(f"{self.path}/stop", {}, self.owner)[0], 200)
        self.assertEqual(self.goal()["goal"]["status"], "paused")
        FreeRoomTests.say(self, "/goal edit 改成只修登录按钮")
        self.assertEqual(self.goal()["goal"]["objective"], "改成只修登录按钮")
        FreeRoomTests.say(self, "/goal clear")
        self.assertEqual(self.goal()["goal"]["status"], "cleared")


class ModeCommandTests(HostRoomTests):
    """`/discuss` follows `/goal`: the owner's command authorizes, the host fills in the goal; `mode` reads and completes either."""

    def host_request(self, purpose):
        """The newest request of the given purpose."""
        return [item for item in self.request(self.path)[1]["free"]["requests"] if item["purpose"] == purpose][-1]

    def test_discuss_command_lets_the_host_open_a_discussion_with_room_limits(self):
        """Only the owner's `/discuss` opens one; the host's start carries the goal, never limits, and retries return it."""
        FreeRoomTests.say(self, "/discuss 比较方案 A 和 B 的上线成本")
        request = self.host_request("discuss_start")
        self.assertEqual((request["member"], request["status"]), ("Claude", "pending"))
        start = {"action": "start", "request_id": request["id"], "goal": "比较方案 A 和 B 的上线成本", "limits": {"max_rounds": 99}}
        self.assertEqual(self.request(f"{self.path}/discussion", start, self.codex)[0], 403)
        self.reserve_for("Claude")
        status, view = self.request(f"{self.path}/discussion", start, self.tokens["Claude"])
        self.assertEqual((status, view["session"]["status"], view["session"]["goal"]), (200, "active", "比较方案 A 和 B 的上线成本"), view)
        self.assertNotEqual(view["session"]["limits"]["max_rounds"], 99)
        self.assertTrue(self.request(f"{self.path}/discussion", start, self.tokens["Claude"])[1]["duplicate"])
        self.assertEqual(FreeRoomTests.say(self, "/goal 另起一个目标")[0], 409)
        self.assertEqual(FreeRoomTests.say(self, "/discuss 再开一场")[0], 409)
        FreeRoomTests.say(self, "/discuss pause")
        self.assertEqual(self.request(f"{self.path}/discussion")[1]["session"]["status"], "paused")
        FreeRoomTests.say(self, "/discuss resume")
        self.assertEqual(self.request(f"{self.path}/discussion")[1]["session"]["status"], "active")
        FreeRoomTests.say(self, "/discuss stop")
        self.assertIsNone(self.request(f"{self.path}/discussion")[1]["session"])
        self.assertEqual(FreeRoomTests.say(self, "/discuss stop")[0], 409)

    def test_a_mode_start_queues_for_the_busy_host_and_subcommands_act_at_once(self):
        """2026-11-28 #16666: `/goal` wakes the host, so it waits for the host as `@主持人` would; members at work do not hold it."""
        queued = lambda: [item["text"] for item in self.request(self.path)[1]["free"]["queued_messages"]["items"]]
        FreeRoomTests.say(self, "先看看")
        execution = self.reserve_for("Claude")[1]
        self.assertTrue(FreeRoomTests.say(self, "/goal 修完登录页", queue=True)[1].get("queued"))
        self.assertNotIn(("Claude", "goal_start", "pending"), self.requests())
        self.request(f"{self.path}/messages", {"author": "Claude", "text": "派活", "source": "cli", "to": ["Codex"],
                                               "submission_id": uuid.uuid4().hex, "execution_id": execution["id"]}, self.tokens["Claude"])
        self.assertEqual(queued(), [], "the host is free while Codex still works")
        self.assertIn(("Claude", "goal_start", "pending"), self.requests())
        self.reserve_for("Claude")
        self.request(f"{self.path}/goal", {"action": "start", "request_id": self.host_request("goal_start")["id"], "objective": "修完登录页"},
                     self.tokens["Claude"])
        status, paused = FreeRoomTests.say(self, "/goal pause", queue=True)
        self.assertEqual((status, "queued" in paused), (201, False), paused)
        self.assertEqual(self.request(f"{self.path}/goal")[1]["goal"]["status"], "paused")

    def test_mode_view_and_done_follow_the_open_mode(self):
        """`mode` reports the open mode with its completion revision; done is the host's and needs that revision."""
        self.assertEqual(self.request(f"{self.path}/mode")[1]["mode"], None)
        self.assertEqual(self.request(f"{self.path}/mode", {"action": "done", "revision": "x"}, self.tokens["Claude"])[0], 409)
        revision = self.request(f"{self.path}/goal")[1]["revision"]
        self.request(f"{self.path}/goal", {"action": "start", "revision": revision, "objective": "补上 CSV 导出"}, self.owner)
        self.work("Claude")
        view = self.request(f"{self.path}/mode")[1]
        self.assertEqual((view["mode"], view["goal"]["objective"]), ("goal", "补上 CSV 导出"))
        self.assertEqual(self.request(f"{self.path}/mode", {"action": "done", "revision": view["revision"]}, self.codex)[0], 403)
        status, done = self.request(f"{self.path}/mode", {"action": "done", "revision": view["revision"], "note": "已实现"}, self.tokens["Claude"])
        self.assertEqual((status, done["goal"]["status"]), (200, "complete"), done)
        current = self.request(f"{self.path}/discussion")[1]
        self.request(f"{self.path}/discussion", {"action": "start", "goal": "讨论", "revision": current["revision"]}, self.owner)
        view = self.request(f"{self.path}/mode")[1]
        self.assertEqual(view["mode"], "discussion")
        self.assertEqual(self.request(f"{self.path}/mode", {"action": "done", "revision": "stale"}, self.tokens["Claude"])[0], 409)


class RetiredWebMemberTests(FreeRoomTests):
    """Web chatbots no longer join; nobody answers on a member's behalf."""

    def test_online_members_and_relayed_answers_are_rejected(self):
        """The legacy online access is refused, and the owner credential speaks only as the user."""
        status, body = self.request(f"{self.path}/members", {"name": "DeepSeek", "token": uuid.uuid4().hex, "access": "online"}, self.owner)
        self.assertEqual(status, 400, body)
        self.request(f"{self.path}/members", {"name": "Codex", "token": uuid.uuid4().hex, "access": "manual"}, self.owner)
        relayed = {"author": "Codex", "text": "替成员回答", "submission_id": uuid.uuid4().hex}
        self.assertEqual(self.request(f"{self.path}/messages", relayed, self.owner)[0], 403)

class InstanceTests(FreeRoomTests):
    """Two instances of one platform are separate members with their own credentials and requests."""

    def test_two_claude_instances_are_distinct_members(self):
        """Claude and Claude-review receive separate requests and answer only with their own credential."""
        reviewer = uuid.uuid4().hex
        self.assertEqual(self.request(f"{self.path}/members", {"name": "Claude-review", "adapter": "claude", "token": reviewer}, self.owner)[0], 200)
        for name in ("Claudex", "Claude-", "Foo-1", "Claude-a b"):
            self.assertEqual(self.request(f"{self.path}/members", {"name": name, "token": uuid.uuid4().hex}, self.owner)[0], 400, name)
        self.say("请评审", to=["Claude-review"])
        requests = self.request(self.path)[1]["free"]["requests"]
        self.assertEqual([item["member"] for item in requests], ["Claude-review"])
        member_id = next(member["id"] for member in self.request(self.path)[1]["free"]["members"] if member["name"] == "Claude-review")
        execution = self.request(f"{self.path}/executions", {"member_id": member_id, "client_id": uuid.uuid4().hex}, self.owner)[1]
        self.assertEqual(self.answer(execution["id"], token=reviewer)[0], 403)
        payload = {"author": "Claude-review", "text": "评审意见", "source": "cli", "submission_id": uuid.uuid4().hex, "execution_id": execution["id"]}
        self.assertEqual(self.request(f"{self.path}/messages", payload, self.member)[0], 403)
        status, saved = self.request(f"{self.path}/messages", payload, reviewer)
        self.assertEqual((status, saved["message"]["author"]), (201, "Claude-review"))

    def test_room_sites_read_write_boundaries_and_expiry(self):
        """Room sites and stages are written only by owner credentials, reject device_token, and reflect expiry on read."""
        stage_payload = {
            "action": "stage", "stage_id": "stage1234567", "execution_id": 12, "member": "Gemini",
            "title": "Demo Site", "directory": "dist", "kind": "directory", "file_count": 2, "bytes": 1024,
            "files": [{"path": "index.html", "bytes": 512, "content_type": "text/html; charset=utf-8"}],
            "spots": [], "rejected_files": [], "ready": True,
        }
        status, _ = self.request(f"{self.path}/sites", stage_payload, self.member)
        self.assertEqual(status, 403)

        status, _ = self.request(f"{self.path}/sites", {**stage_payload, "device_token": "secret"}, self.owner)
        self.assertEqual(status, 400)

        status, staged = self.request(f"{self.path}/sites", stage_payload, self.owner)
        self.assertEqual(status, 200, staged)
        self.assertEqual(staged["stage"]["stage_id"], "stage1234567")

        site_payload = {
            "action": "upsert", "site_id": "abcdefgh23", "url": "https://abcdefgh23.bimcanvas.com",
            "title": "Demo Site", "directory": "dist", "member": "Gemini", "current_version": 1,
            "previous_version": 0, "file_count": 2, "bytes": 1024, "status": "active",
            "expires_at": "2099-01-01T00:00:00.000Z", "stage_id": "stage1234567",
            "versions": [{"version": 1, "file_count": 2, "bytes": 1024}],
            "files": [{"path": "index.html", "bytes": 512, "content_type": "text/html; charset=utf-8"}],
        }
        status, saved = self.request(f"{self.path}/sites", site_payload, self.owner)
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["site"]["site_id"], "abcdefgh23")
        self.assertNotIn("device_token", saved["site"])

        status, room_sites = self.request(f"{self.path}/sites", token=self.owner)
        self.assertEqual(status, 200, room_sites)
        self.assertEqual(len(room_sites["sites"]), 1)
        self.assertEqual(room_sites["stages"][0]["site_id"], "abcdefgh23")

        status, all_sites = self.request("/api/sites", token=self.owner)
        self.assertEqual(status, 200, all_sites)
        self.assertEqual(all_sites["sites"][0]["room_title"], "自由单聊")

        status, updated = self.request(f"{self.path}/sites", {
            "action": "update_status", "site_id": "abcdefgh23", "status": "active",
            "expires_at": "2020-01-01T00:00:00.000Z",
        }, self.owner)
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["site"]["status"], "expired")

class MigrationTests(unittest.TestCase):
    """Databases from earlier builds are upgraded in place."""

    def test_early_free_tables_gain_later_columns(self):
        """A database created before the member columns existed is upgraded in place."""
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "early.db"
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.execute("CREATE TABLE room_members (id INTEGER PRIMARY KEY, room_id TEXT, name TEXT, adapter TEXT, "
                                   "role TEXT, status TEXT, token_hash TEXT, read_until INTEGER, created_at TEXT)")
                connection.execute("CREATE TABLE member_executions (id INTEGER PRIMARY KEY, room_id TEXT, member_id INTEGER, "
                                   "client_id TEXT, status TEXT, session_id TEXT, lease_until INTEGER, created_at INTEGER, "
                                   "finished_at INTEGER, result TEXT)")
                connection.executemany("INSERT INTO member_executions (id) VALUES (?)", [(1,), (2,)])
                connection.execute("CREATE TABLE room_rewinds (id INTEGER PRIMARY KEY, room_id TEXT, message_id INTEGER, "
                                   "cuts TEXT, created_at INTEGER)")
                connection.execute("INSERT INTO room_rewinds VALUES (1,'old-room',2,'{}',3)")
            init_database(database, seed=False)
            with closing(sqlite3.connect(database)) as connection, connection:
                self.assertIsNone(connection.execute("SELECT delivered_files FROM member_executions WHERE id=1").fetchone()[0])
                self.assertEqual(connection.execute(
                    "SELECT restore_files,restore_executions,restore_result FROM room_rewinds WHERE id=1").fetchone(), (0, "[]", None))
                connection.execute("UPDATE member_executions SET delivered_files='[]' WHERE id=2")
            init_database(database, seed=False)
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(connection.execute("SELECT delivered_files FROM member_executions ORDER BY id").fetchall(),
                                 [(None,), ("[]",)])
            with closing(sqlite3.connect(database)) as connection:
                members = {row[1] for row in connection.execute("PRAGMA table_info(room_members)")}
                executions = {row[1] for row in connection.execute("PRAGMA table_info(member_executions)")}
            self.assertTrue({"access", "session_mode"} <= members)
            self.assertTrue({"changes", "cwd", "delivered_files"} <= executions)

    def test_failure_classes_widen_and_keep_recorded_quota_failures(self):
        """Older constraints retain every row, accept new classes, and still reject unknown ones."""
        for legacy in ("'quota'", "'quota','auth','output_truncated'",
                       "'quota','auth','output_truncated','compaction_failed','policy_blocked'"):
            with self.subTest(legacy=legacy), tempfile.TemporaryDirectory() as directory:
                database = Path(directory) / "quota_only.db"
                init_database(database, seed=False)
                with closing(sqlite3.connect(database)) as connection, connection:
                    # Rebuild the table as that build created it, with one recorded failure.
                    connection.execute("PRAGMA foreign_keys=OFF")
                    connection.execute("DROP TABLE execution_failures")
                    connection.execute(f"""CREATE TABLE execution_failures (execution_id INTEGER PRIMARY KEY, room_id TEXT NOT NULL,
                        failure_class TEXT NOT NULL CHECK(failure_class IN ({legacy})), resets TEXT NOT NULL DEFAULT '',
                        failed_at INTEGER NOT NULL, reset_at INTEGER NOT NULL DEFAULT 0)""")
                    connection.execute("INSERT INTO execution_failures VALUES (7,'room','quota','3pm',100,200)")
                init_database(database, seed=False)
                init_database(database, seed=False)
                with closing(sqlite3.connect(database)) as connection, connection:
                    connection.execute("PRAGMA foreign_keys=OFF")
                    self.assertEqual(connection.execute("SELECT * FROM execution_failures").fetchall(), [(7, 'room', 'quota', '3pm', 100, 200)])
                    connection.execute("INSERT INTO execution_failures (execution_id,room_id,failure_class,failed_at) VALUES (8,'room','auth',1)")
                    for execution_id, kind in enumerate(("compaction_failed", "policy_blocked", "region_blocked"), 9):
                        connection.execute("INSERT INTO execution_failures (execution_id,room_id,failure_class,failed_at) VALUES (?,'room',?,1)", (execution_id, kind))
                    with self.assertRaises(sqlite3.IntegrityError):
                        connection.execute("INSERT INTO execution_failures (execution_id,room_id,failure_class,failed_at) VALUES (12,'room','unknown',1)")


if __name__ == "__main__":
    unittest.main()
