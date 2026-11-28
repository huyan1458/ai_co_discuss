"""Behavioral tests for replacing a MOSS conversation window."""

import json
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.server import DiscussionServer, init_database


class MossWindowClearTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.database = Path(directory.name) / "rooms.sqlite3"
        init_database(self.database, seed=False)
        server = DiscussionServer(("127.0.0.1", 0), self.database)
        server.daemon_threads = False
        self.addCleanup(server.server_close)
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"

    def request(self, path, body=None, token="", *, new_token="", headers=None):
        data = json.dumps(body).encode() if body is not None else None
        request_headers = dict(headers or {})
        if data is not None:
            request_headers.setdefault("Content-Type", "application/json")
        if token:
            request_headers["X-Discussion-Token"] = token
        if new_token:
            request_headers["X-Discussion-New-Token"] = new_token
        try:
            response = urlopen(Request(self.base + path, data=data, headers=request_headers), timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def create_window(self, system_kind, *, window=None):
        owner_token, member_token = uuid.uuid4().hex, uuid.uuid4().hex
        payload = {
            "title": f"原始 {system_kind}",
            "host": "Codex",
            "system_kind": system_kind,
            "members": [{"name": "Codex", "adapter": "codex_cli", "token": member_token,
                         "access": "runner", "session_mode": "new"}],
            "submission_id": uuid.uuid4().hex,
        }
        if window is not None:
            payload["window"] = window
        status, room = self.request("/api/rooms", payload, owner_token)
        self.assertEqual(status, 201, room)
        return room, owner_token, member_token

    def clear_payload(self, *, submission_id=None, member_token=None):
        return {
            "submission_id": submission_id or uuid.uuid4().hex,
            "members": [{"name": "Codex", "token": member_token or uuid.uuid4().hex,
                         "access": "runner", "session_mode": "new"}],
        }

    def assert_old_room_preserved(self, old_room, owner_token, message_text):
        old_id = old_room["id"]
        status, old_view = self.request(f"/api/rooms/{old_id}", token=owner_token)
        self.assertEqual(status, 200, old_view)
        self.assertTrue(old_view["archived"])
        status, messages = self.request(f"/api/rooms/{old_id}/messages", token=owner_token)
        self.assertEqual(status, 200, messages)
        self.assertIn(message_text, [message["text"] for message in messages["messages"]])
        listed = self.request("/api/rooms")[1]["rooms"]
        self.assertIn(old_id, [room["id"] for room in listed])

    def test_steward_and_private_windows_are_archived_with_history(self):
        for system_kind in ("steward", "steward_private"):
            with self.subTest(system_kind=system_kind):
                old_room, owner_token, member_token = self.create_window(system_kind)
                message_text = f"保留 {system_kind} 历史"
                status, posted = self.request(f"/api/rooms/{old_room['id']}/messages", {
                    "author": "用户", "text": message_text, "submission_id": uuid.uuid4().hex,
                }, owner_token)
                self.assertEqual(status, 201, posted)

                new_token = uuid.uuid4().hex
                payload = self.clear_payload()
                path = f"/api/rooms/{old_room['id']}/window-clear"
                self.assertEqual(self.request(path, payload, member_token, new_token=new_token)[0], 403)
                trusted = "" if system_kind == "steward_private" else owner_token
                status, new_room = self.request(path, payload, trusted, new_token=new_token)
                self.assertEqual(status, 201, new_room)
                self.assertEqual(new_room["previous_room_id"], old_room["id"])
                self.assertFalse(new_room["duplicate"])
                self.assertEqual(new_room["system_kind"], system_kind)
                self.assertEqual(new_room["title"], old_room["title"])
                self.assertNotEqual(new_room["id"], old_room["id"])
                self.assert_old_room_preserved(old_room, owner_token, message_text)

                status, posted_new = self.request(f"/api/rooms/{new_room['id']}/messages", {
                    "author": "用户", "text": "新窗口正常发言", "submission_id": uuid.uuid4().hex,
                }, new_token)
                self.assertEqual(status, 201, posted_new)

    def test_group_window_clear_preserves_window_auth_and_idempotency(self):
        window = {"channel": "telegram", "chat_id": f"group-{uuid.uuid4().hex}"}
        old_room, owner_token, member_token = self.create_window("steward_group", window=window)
        external = {"sender_id": "sender-1", "sender_name": "访客",
                    "message_id": uuid.uuid4().hex, "mentioned": True, "owner": False}
        status, posted = self.request(f"/api/rooms/{old_room['id']}/messages", {
            "author": "用户", "text": "旧群消息", "external": external,
            "submission_id": uuid.uuid4().hex,
        }, owner_token)
        self.assertEqual(status, 201, posted)

        payload = self.clear_payload()
        new_token = uuid.uuid4().hex
        path = f"/api/rooms/{old_room['id']}/window-clear"
        self.assertEqual(self.request(path, payload, member_token,
                                      new_token=new_token)[0], 403)
        self.assertEqual(self.request(path, payload, uuid.uuid4().hex,
                                      new_token=new_token)[0], 403)

        status, new_room = self.request(path, payload, owner_token, new_token=new_token)
        self.assertEqual(status, 201, new_room)
        self.assertEqual(new_room["system_kind"], "steward_group")
        self.assertEqual(new_room["window"], window)
        self.assert_old_room_preserved(old_room, owner_token, "旧群消息")
        status, old_view = self.request(f"/api/rooms/{old_room['id']}", token=owner_token)
        self.assertEqual(status, 200, old_view)
        self.assertEqual(old_view["window"], window)

        status, new_external = self.request(f"/api/rooms/{new_room['id']}/messages", {
            "author": "用户", "text": "新群消息", "external": {
                **external, "message_id": uuid.uuid4().hex,
            }, "submission_id": uuid.uuid4().hex,
        }, new_token)
        self.assertEqual(status, 201, new_external)
        status, wake = self.request(f"/api/rooms/{new_room['id']}/window-wake", {
            "message_id": new_external["message"]["id"],
        }, new_token)
        self.assertEqual(status, 200, wake)

        status, duplicate = self.request(path, payload, owner_token, new_token=new_token)
        self.assertEqual(status, 200, duplicate)
        self.assertTrue(duplicate["duplicate"])
        self.assertEqual(duplicate["id"], new_room["id"])
        listed = self.request("/api/rooms")[1]["rooms"]
        group_rooms = [room for room in listed if room["system_kind"] == "steward_group"]
        self.assertEqual({room["id"] for room in group_rooms}, {old_room["id"], new_room["id"]})
        self.assertEqual({room["window"]["chat_id"] for room in group_rooms}, {window["chat_id"]})
        self.assertEqual([room["id"] for room in group_rooms if not room["archived"]], [new_room["id"]])
        hidden_list = self.request("/api/rooms", headers={"Sec-Fetch-Site": "cross-site"})[1]["rooms"]
        self.assertNotIn(old_room["id"], [room["id"] for room in hidden_list])
        self.assertNotIn(new_room["id"], [room["id"] for room in hidden_list])

        mismatched_retry = {**payload, "members": [{**payload["members"][0], "token": uuid.uuid4().hex}]}
        self.assertEqual(self.request(path, mismatched_retry, owner_token,
                                      new_token=uuid.uuid4().hex)[0], 409)

        changed_submission = {**payload, "submission_id": uuid.uuid4().hex}
        status, conflict = self.request(path, changed_submission, owner_token,
                                        new_token=uuid.uuid4().hex)
        self.assertEqual(status, 409, conflict)
        self.assertEqual(self.request(f"/api/rooms/{old_room['id']}/restore", {
            "actor": "用户",
        }, owner_token)[0], 409)
        self.assertEqual(self.request(f"/api/rooms/{old_room['id']}/delete", {
            "actor": "用户", "archived_steward_only": True,
        }, owner_token)[0], 200)
        current = self.request(f"/api/rooms/{new_room['id']}", token=new_token)[1]
        self.assertEqual(current["window"], window)


if __name__ == "__main__":
    unittest.main()
