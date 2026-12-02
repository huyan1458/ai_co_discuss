"""External proposal persistence, permissions, and the delayed apply/rewind contract."""

import hashlib
import json
import re
import sqlite3
import time
import unittest
import uuid
from contextlib import closing
from unittest.mock import patch

from backend import external_members, free_room, server
from tests import test_external_members as fixture


def patch_proposal(root_id, path="app.py", patch=None, *, root=0, after="b" * 64):
    """Build the wire format with a canonical patch hash."""
    files = [{"path": path, "op": "modify", "base_sha256": "a" * 64, "after_sha256": after,
              "patch": patch or f"--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-\ufeff旧\r\n+新\n\\ No newline at end of file\n",
              "added": 1, "removed": 1}]
    compact = json.dumps([[file[key] for key in ("path", "op", "base_sha256", "after_sha256", "patch")]
                          for file in files], ensure_ascii=False, separators=(",", ":"))
    return {"version": 1, "root": root, "root_id": root_id, "files": files,
            "patch_sha256": hashlib.sha256(compact.encode("utf-8")).hexdigest()}


class ProposalTests(fixture.ExternalMemberTests):
    def claim(self, member=fixture.EXTERNAL):
        """Post and claim one request and return the triggering message and answer body."""
        message = self.say("请提出补丁", to=[member])[1]["message"]["id"]
        status, execution = self.ext("claim", {"client_id": uuid.uuid4().hex})
        self.assertEqual(status, 200, execution)
        return message, {"execution_id": execution["id"], "submission_id": uuid.uuid4().hex, "text": "补丁已整理"}

    def submit(self):
        """Submit a valid proposal through the external HTTP answer route."""
        seat = self.create()
        message, answer = self.claim()
        answer["proposal"] = patch_proposal(seat["directory_ids"][0])
        status, result = self.ext("answer", answer)
        self.assertEqual(status, 201, result)
        endpoint = f"{self.path}/executions/{answer['execution_id']}/proposal"
        return message, answer, endpoint

    def apply(self, endpoint):
        """Apply through both owner-authorized protocol transitions."""
        status, begun = self.request(endpoint, {"action": "begin_apply", "proposal_revision": 1}, self.owner)
        self.assertEqual(status, 200, begun)
        status, done = self.request(endpoint, {"action": "complete_apply",
                                    "proposal_revision": begun["proposal_revision"]}, self.owner)
        self.assertEqual((status, done.get("status")), (200, "applied"), done)

    def test_answer_summary_diff_acl_and_duplicate_patch(self):
        _, answer, endpoint = self.submit()
        owner = self.request(endpoint, token=self.owner)[1]
        self.assertEqual(owner["target_directory"], "D:/work/app")
        self.assertEqual(owner["status"], "proposed")
        self.assertEqual(self.request(endpoint)[0], 403)
        external_path = f"executions/{answer['execution_id']}/proposal"
        self.assertNotIn("target_directory", self.ext(external_path)[1])
        other = uuid.uuid4().hex
        self.create(name="Claude-ext2", token=other)
        self.assertEqual(self.ext(external_path, token=other)[0], 403)
        self.assertNotIn("target_directory", self.request(endpoint, token=self.member)[1])
        status, diff = self.request(endpoint + "/diff?path=app.py", token=self.member)
        self.assertEqual((status, diff["diffs"][0]["patch"]), (200, answer["proposal"]["files"][0]["patch"]))
        post = {"action": "begin_apply", "proposal_revision": 1}
        self.assertEqual(self.request(endpoint, post, self.member)[0], 403)
        self.assertEqual(self.request(endpoint, post)[0], 403)
        self.assertEqual(self.call(endpoint, post, self.owner, headers={"X-CoDiscuss-Acting-Member": self.member})[0], 403)
        self.assertEqual(self.call(endpoint, post, self.owner, headers={server.ACTING_MEMBER_HEADER: self.member})[0], 403)
        self.assertEqual(self.request(endpoint, {"action": "begin_apply"}, self.owner)[0], 400)
        self.assertEqual(self.request(endpoint, {**post, "proposal_revision": 2}, self.owner)[0], 409)
        self.assertTrue(self.ext("answer", answer)[1]["duplicate"])
        changed = patch_proposal(owner["root_id"], after="c" * 64)
        self.assertEqual(self.ext("answer", {**answer, "proposal": changed})[0], 409)
        card = next(item for item in self.request(self.path, token=self.owner)[1]["free"]["executions"]
                    if item["id"] == answer["execution_id"])
        self.assertEqual(card["proposal"]["count"], 1)
        _, plain = self.claim()
        self.assertEqual(self.ext("answer", {**plain, "summary": "简报"})[1]["receipt"]["summary"], "简报")

    def test_local_patch_bridge_checks_owner_before_runner(self):
        self.server.local_launch = True
        path = "/api/local/room-patch"
        headers = {"X-CoDiscuss-Local": "1"}
        payload = {"room_id": self.room_id, "execution_id": 1, "op": "check", "site": "https://example.invalid"}
        with patch.object(server.DiscussionHandler, "local_command_result", return_value=(200, {"ok": True})) as run:
            self.assertEqual(self.call(path, {**payload, "token": self.member}, headers=headers)[0], 403)
            self.assertEqual(self.call(path, {**payload, "token": self.owner},
                                      headers={**headers, server.ACTING_MEMBER_HEADER: self.member})[0], 403)
            run.assert_not_called()
            self.assertEqual(self.call(path, {**payload, "token": self.owner}, headers=headers)[0], 200)
            self.assertEqual(run.call_args.args[0], "room-patch")
            self.assertEqual(run.call_args.args[1]["site"], self.base)

    def test_root_drift_and_cancelled_answer_do_not_create_proposal(self):
        seat = self.create(directories=["D:/work/app", "D:/work/other"])
        _, answer = self.claim()
        answer["proposal"] = patch_proposal(seat["directory_ids"][1])
        status, error = self.ext("answer", answer)
        self.assertEqual((status, error["code"]), (409, "root_changed"), error)
        execution_id = answer["execution_id"]
        with closing(self.db()) as connection, connection:
            connection.execute("UPDATE member_executions SET status='cancelled' WHERE id=?", (execution_id,))
        answer["proposal"] = patch_proposal(seat["directory_ids"][0])
        self.assertEqual(self.ext("answer", answer)[0], 409)
        self.assertEqual(self.request(f"{self.path}/executions/{execution_id}/proposal", token=self.owner)[0], 404)

    def test_revived_answer_supersedes_earlier_proposal_in_same_chain(self):
        _, old, endpoint = self.submit()
        _, new = self.claim()
        with closing(self.db()) as connection, connection:
            chain = connection.execute("SELECT chain_id FROM execution_proposals WHERE execution_id=?", (old["execution_id"],)).fetchone()[0]
            connection.execute("UPDATE member_requests SET chain_id=? WHERE execution_id=?", (chain, new["execution_id"]))
        status, result = self.ext(f"executions/{new['execution_id']}", {"action": "fail", "reason": "temporary"})
        self.assertEqual(status, 200, result)
        status, result = self.ext("answer", {**new, "proposal": old["proposal"]})
        self.assertEqual(status, 201, result)
        proposal = self.request(endpoint, token=self.owner)[1]
        self.assertEqual((proposal["status"], proposal["superseded_by"]), ("superseded", new["execution_id"]))
        self.assertEqual(self.request(endpoint, {"action": "begin_apply",
                                    "proposal_revision": proposal["proposal_revision"]}, self.owner)[0], 409)

    def test_rewind_keeps_external_history_but_only_restores_applied_proposals(self):
        message, old, endpoint = self.submit()
        _, applied = self.claim()
        with closing(self.db()) as connection, connection:
            chain = connection.execute("SELECT chain_id FROM execution_proposals WHERE execution_id=?",
                                       (old["execution_id"],)).fetchone()[0]
            connection.execute("UPDATE member_requests SET chain_id=? WHERE execution_id=?",
                               (chain, applied["execution_id"]))
        self.assertEqual(self.ext("answer", {**applied, "proposal": old["proposal"]})[0], 201)
        self.assertEqual(self.request(endpoint, token=self.owner)[1]["status"], "superseded")
        self.apply(f"{self.path}/executions/{applied['execution_id']}/proposal")
        _, plain = self.claim()
        self.assertEqual(self.ext("answer", plain)[0], 201)
        path = f"{self.path}/rewind"
        status, plan = self.request(f"{path}?message_id={message}", token=self.owner)
        self.assertEqual(status, 200, plan)
        history = {run for member in plan["members"] for run in member["executions"]}
        self.assertTrue({old["execution_id"], applied["execution_id"], plain["execution_id"]} <= history)
        status, result = self.request(path, {"message_id": message, "revision": plan["revision"],
                                             "restore_files": True}, self.owner)
        self.assertEqual(status, 200, result)
        job = self.request(f"{self.path}/inbox", token=self.owner)[1]["file_rewinds"][0]
        self.assertEqual(job["execution_ids"], [applied["execution_id"]])
        self.assertEqual([entry["execution_id"] for entry in job["proposals"]], job["execution_ids"])

    def test_rewind_cannot_overtake_reserved_revert(self):
        message, _, endpoint = self.submit()
        self.apply(endpoint)
        path = f"{self.path}/rewind"
        before = self.request(f"{path}?message_id={message}", token=self.owner)[1]
        begin = self.request(endpoint, {"action": "begin_revert", "proposal_revision": 3}, self.owner)
        self.assertEqual(begin[0], 200, begin[1])
        self.assertEqual(begin[1]["status"], "reverting")
        during = self.request(f"{path}?message_id={message}", token=self.owner)[1]
        for revision in (before["revision"], during["revision"]):
            blocked = self.request(path, {"message_id": message, "revision": revision,
                                          "restore_files": True}, self.owner)
            self.assertEqual(blocked[0], 409, blocked[1])
        complete = self.request(endpoint, {"action": "complete_revert",
                                "proposal_revision": begin[1]["proposal_revision"]}, self.owner)
        self.assertEqual(complete[0], 200, complete[1])

    def test_late_apply_is_unseen_by_completed_host_and_sent_to_file_rewind(self):
        message, answer, endpoint = self.submit()
        patch_id = answer["execution_id"]
        with closing(self.db()) as connection, connection:
            host_id = connection.execute("SELECT id FROM room_members WHERE room_id=? AND name='Claude'", (self.room_id,)).fetchone()[0]
            connection.execute("UPDATE room_members SET role='host' WHERE id=?", (host_id,))
            before = self.host_execution(connection, host_id, completed=True)
        self.apply(endpoint)
        with closing(self.db()) as connection, connection:
            current = self.host_execution(connection, host_id, completed=False)
            conflicts = free_room.unseen_host_conflicts(connection, current)
        self.assertEqual(conflicts[0]["executions"], [patch_id, before["id"]])
        self.assertGreater(conflicts[0]["applied_seq"], 0)
        plan = self.request(f"{self.path}/rewind?message_id={message}", token=self.owner)[1]
        status, rewind = self.request(f"{self.path}/rewind", {"message_id": message, "revision": plan["revision"],
                                      "restore_files": True}, self.owner)
        self.assertEqual(status, 200, rewind)
        pending = self.request(f"{self.path}/inbox", token=self.owner)[1]["file_rewinds"][0]
        self.assertEqual(pending["proposals"][0]["execution_id"], patch_id)
        self.assertEqual(pending["proposals"][0]["applied_seq"], conflicts[0]["applied_seq"])
        self.assertEqual(self.request(endpoint, {"action": "complete_revert", "proposal_revision": 3}, self.owner)[0], 409)
        result = {key: [] for key in ("restored", "skipped_modified", "skipped_untracked")}
        result["counts"] = {key: 0 for key in result}
        self.assertEqual(self.request(f"{self.path}/rewind/{rewind['rewind_id']}/files",
                                      {"restore_result": result}, self.owner)[0], 200)
        self.assertEqual(self.request(endpoint, token=self.owner)[1]["status"], "reverted")
        with closing(self.db()) as connection:
            event_kinds = [row["kind"] for row in connection.execute("""SELECT kind,data FROM room_events
                WHERE room_id=? AND kind LIKE 'proposal.%' ORDER BY id""", (self.room_id,)) if "D:/work" not in row["data"]]
        self.assertEqual(event_kinds, ["proposal.submitted", "proposal.applied", "proposal.reverted"])

    def host_execution(self, connection, member_id, *, completed):
        """Create an overlapping write and let the schema take its application watermark."""
        now = int(time.time())
        cursor = connection.execute("""INSERT INTO member_executions
            (room_id,member_id,client_id,created_at,finished_at,status,result,cwd,changes,edited)
            VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (self.room_id, member_id, uuid.uuid4().hex, now - 60, now + 60 if completed else 0,
             "completed" if completed else "started", "message:1" if completed else "",
             "D:/work/app", '["app.py"]' if completed else "", '["app.py"]' if completed else ""))
        return connection.execute("SELECT * FROM member_executions WHERE id=?", (cursor.lastrowid,)).fetchone()

    def test_pull_audits_once_and_stat_keeps_all_paths(self):
        seat = self.create()
        path = f"{self.owner_path}/{seat['member_id']}/reads"
        pull = {"op": "pull", "root": 0, "path": "app.py", "bytes": 524288, "outcome": "ok"}
        head = self.request(path, pull, self.owner)[1]
        continuation = {**pull, "offset": 262144, "read_id": head["read_id"], "bytes": 0}
        self.assertFalse(self.request(path, continuation, self.owner)[1]["recorded"])
        status, denied = self.request(path, {**continuation, "path": "other.py"}, self.owner)
        self.assertEqual((status, denied["code"]), (403, "missing_pull_head"))
        paths = [".env", "app.py"]
        self.assertEqual(self.request(path, {**pull, "op": "stat", "paths": paths}, self.owner)[0], 200)
        reads = self.request(path, token=self.owner)[1]["reads"]
        self.assertEqual([(item["op"], item["allowed"]) for item in reads], [("pull", True), ("pull", False), ("stat", True)])
        self.assertEqual((reads[0]["bytes"], reads[2]["paths"]), (524288, paths))


class ProposalStaticTests(unittest.TestCase):
    def test_rejects_excluded_paths_and_unsupported_patch_headers(self):
        root_id = "1" * 16
        for path in (".env", ".git/config", ".codiscuss/file", "../file", "D:/x", "a:ads", "COM1.py", "dir./x"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                external_members.checked_proposal(patch_proposal(root_id, path))
        for header in ("new mode 100755", "rename from other", "GIT binary patch", "similarity index 99%"):
            with self.subTest(header=header), self.assertRaises(ValueError):
                external_members.checked_proposal(patch_proposal(root_id, patch=header + "\n"))

    def test_old_audit_table_migrates_without_losing_ids(self):
        definition = re.search(r"CREATE TABLE IF NOT EXISTS external_reads \([\s\S]*?\n\);", server.SCHEMA)[0]
        old = definition.replace(",'pull','stat'", "").split("    paths TEXT")[0].rstrip().rstrip(",") + "\n)"
        with closing(sqlite3.connect(":memory:")) as connection, connection:
            connection.execute(old)
            connection.execute("""INSERT INTO external_reads(id,member_id,room_id,at,op,root,directory,path,bytes,allowed,code)
                VALUES (42,1,'room',10,'read',0,'dir','file',10,1,'ok')""")
            server.migrate_external_reads(connection)
            server.migrate_external_reads(connection)
            self.assertEqual(connection.execute("SELECT id,paths FROM external_reads").fetchone(), (42, "[]"))
            connection.execute("UPDATE external_reads SET op='pull' WHERE id=42")


class ProposalFollowupTests(fixture.ExternalMemberTests):
    claim = ProposalTests.claim
    submit = ProposalTests.submit
    apply = ProposalTests.apply

    def propose(self, seat, root):
        """Submit a fresh proposal against one of the member's opened directories."""
        _, answer = self.claim()
        answer["proposal"] = patch_proposal(seat["directory_ids"][root], root=root)
        status, result = self.ext("answer", answer)
        self.assertEqual(status, 201, result)
        return answer, f"{self.path}/executions/{answer['execution_id']}/proposal"

    def test_cross_chain_resubmission_only_supersedes_pending_same_directory(self):
        seat = self.create(directories=["D:/work/app", "D:/work/other"])
        _, applied_path = self.propose(seat, 0)
        self.apply(applied_path)
        _, other_path = self.propose(seat, 1)
        _, previous_path = self.propose(seat, 0)
        new, _ = self.propose(seat, 0)
        previous = self.request(previous_path, token=self.owner)[1]
        self.assertEqual((previous["status"], previous["superseded_by"]), ("superseded", new["execution_id"]))
        self.assertEqual(self.request(applied_path, token=self.owner)[1]["status"], "applied")
        self.assertEqual(self.request(other_path, token=self.owner)[1]["status"], "proposed")

    def test_high_sensitivity_includes_codex_and_nested_instruction_files(self):
        sensitive = (".codex/config.toml", "AGENTS.md", "CLAUDE.md", "docs/AGENTS.md", "docs/nested/claude.md",
                     ".agents/skills/example", ".github/workflows/example", "scripts/check.py", "package.json")
        ordinary = ("docs/package.json", "docs/CLAUDE.md.txt", "docs/.codex/example", ".codex-not/config")
        for path in sensitive + ordinary:
            with self.subTest(path=path):
                proposal = external_members.checked_proposal(patch_proposal("1" * 16, path))
                self.assertEqual(proposal["files"][0]["high_sensitivity"], path in sensitive)

    def test_external_recovery_filters_by_submission_id(self):
        _, answer, _ = self.submit()
        self.say("noise after the accepted answer")
        status, found = self.ext(f"messages?submission_id={answer['submission_id']}")
        self.assertEqual(status, 200, found)
        self.assertEqual([item["submission_id"] for item in found["messages"]], [answer["submission_id"]])
        status, missing = self.ext(f"messages?submission_id={uuid.uuid4().hex}")
        self.assertEqual((status, missing["messages"]), (200, []))

    def test_import_history_retires_external_seat_without_changing_source(self):
        _, answer, _ = self.submit()
        _, backup = self.request(f"{self.path}/backup", token=self.owner)
        copied = json.loads(json.dumps(backup).replace(self.room_id, "proposal-copy"))
        status, result = self.request("/api/rooms/import", copied, uuid.uuid4().hex)
        self.assertEqual(status, 201, result)
        with closing(self.db()) as connection:
            seats = dict(connection.execute("SELECT room_id,status FROM room_members WHERE name=?", (fixture.EXTERNAL,)))
            authors = list(connection.execute("SELECT author,text FROM messages WHERE room_id=? AND author=?",
                                              ("proposal-copy", fixture.EXTERNAL)))
        self.assertEqual(seats, {self.room_id: "active", "proposal-copy": "removed"})
        self.assertEqual([tuple(item) for item in authors], [(fixture.EXTERNAL, answer["text"])])
        self.assertEqual(self.ext("view")[0], 200)

    def test_proposal_writes_change_both_room_revisions_after_database_upgrade(self):
        _, answer, _ = self.submit()
        execution_id = answer["execution_id"]
        with closing(self.db()) as connection, connection:
            for action in ("insert", "update", "delete"):
                connection.execute(f"DROP TRIGGER IF EXISTS revision_proposal_{action}")
                connection.execute(f"DROP TRIGGER IF EXISTS runner_revision_execution_proposals_{action}")
        server.init_database(self.database, seed=False)
        with closing(self.db()) as connection, connection:
            fields = tuple(row[1] for row in connection.execute("PRAGMA table_info(execution_proposals)"))
            original = connection.execute("SELECT * FROM execution_proposals WHERE execution_id=?", (execution_id,)).fetchone()
            changes = [
                ("UPDATE execution_proposals SET status='applying' WHERE execution_id=?", (execution_id,)),
                ("DELETE FROM execution_proposals WHERE execution_id=?", (execution_id,)),
                (f"INSERT INTO execution_proposals ({','.join(fields)}) VALUES ({','.join('?' for _ in fields)})",
                 tuple(original)),
            ]
            for statement, values in changes:
                before = self.revisions(connection)
                connection.execute(statement, values)
                after = self.revisions(connection)
                self.assertGreater(after[0], before[0])
                self.assertNotEqual(after[1], before[1])

    def revisions(self, connection):
        """Return the values used by the page and runner for cache validation."""
        page = connection.execute("SELECT revision FROM room_revisions WHERE room_id=?", (self.room_id,)).fetchone()[0]
        return page, server.runner_room_fingerprint(connection, self.room_id)

    def test_abort_revert_restores_prior_state_without_changing_apply_order(self):
        for state in ("applied", "applying"):
            with self.subTest(state=state):
                if state == "applied":
                    seat = self.create()
                    _, endpoint = self.propose(seat, 0)
                    self.apply(endpoint)
                else:
                    _, endpoint = self.propose(seat, 0)
                    status, begun = self.request(endpoint, {"action": "begin_apply", "proposal_revision": 1}, self.owner)
                    self.assertEqual((status, begun["status"]), (200, state))
                prior = self.request(endpoint, token=self.owner)[1]
                status, reservation = self.request(endpoint, {"action": "begin_revert",
                                                  "proposal_revision": prior["proposal_revision"]}, self.owner)
                self.assertEqual((status, reservation["status"]), (200, "reverting"), reservation)
                status, aborted = self.request(endpoint, {"action": "abort_revert",
                                               "proposal_revision": reservation["proposal_revision"]}, self.owner)
                self.assertEqual((status, aborted["status"]), (200, state), aborted)
                restored = self.request(endpoint, token=self.owner)[1]
                self.assertEqual(restored["applied_seq"], prior["applied_seq"])
                self.assertEqual(restored["applied_at"], prior["applied_at"])
