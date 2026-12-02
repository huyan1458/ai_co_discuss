"""Verify CLI contracts against isolated real HTTP storage and failure transports."""

import errno
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from backend.server import DiscussionServer, init_database, without_empty_fields
from runner import attachment_cache, discuss

# shutdown() waits for the server loop to notice; the default 0.5 s poll made every test end half a second late.
SERVER_POLL_SECONDS = 0.02

ROOT = Path(__file__).resolve().parent.parent


class CliTests(unittest.TestCase):
    """Use real CLI processes and a private database, or a loopback test Worker."""

    @classmethod
    def setUpClass(cls):
        """Start one isolated service for the suite without touching real rooms."""
        cls.directory = tempfile.TemporaryDirectory()
        cls.base = os.getenv("DISCUSS_CLI_TEST_URL", "")
        cls.external = bool(cls.base)
        if cls.external:
            if not cls.base.startswith(("http://127.0.0.1:", "http://localhost:")):
                raise ValueError("CLI 写入测试只能指向隔离的本机服务")
            return
        database = Path(cls.directory.name) / "cli.sqlite3"
        init_database(database, seed=False)
        cls.server = DiscussionServer(("127.0.0.1", 0), database)
        cls.server.daemon_threads = False
        cls.thread = threading.Thread(target=cls.server.serve_forever, kwargs={"poll_interval": SERVER_POLL_SECONDS}, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        """Close only the private test process and temporary storage."""
        if not cls.external:
            cls.server.shutdown()
            cls.thread.join()
            cls.server.server_close()
        cls.directory.cleanup()

    def setUp(self):
        """Create a fresh room through the CLI for each case."""
        self.room_access = {}
        self.session_room = None
        result = self.cli("room", "create", "--title", "CLI 测试", "--goal", "验证真实行为",
                          "--background", "按需背景正文", "--boundaries", "按需边界正文", "--as", "Codex",
                          "--submission-id", str(uuid.uuid4()))
        self.room = result["id"]

    def create_discussion_room(self):
        """Create a free room with a runner host and member credentials, then open a real session."""
        names = ("Codex", "Claude", "Antigravity", "DeepSeek", "Qwen", "Grok")
        owner = uuid.uuid4().hex
        tokens = {name: uuid.uuid4().hex for name in names}
        adapters = {"Codex": "codex_cli", "Claude": "claude", "Antigravity": "antigravity_cli",
                    "DeepSeek": "api", "Qwen": "api", "Grok": "api"}
        members = [{"name": name, "token": tokens[name], "adapter": adapters[name], "access": "runner"} for name in names]
        payload = {"title": "CLI 讨论会话", "goal": "验证讨论回答绑定", "mode": "free", "host": "Codex",
                   "members": members, "submission_id": uuid.uuid4().hex}
        request = Request(self.base + "/api/rooms", data=json.dumps(payload).encode(),
                          headers={"Content-Type": "application/json", "X-Discussion-Token": owner})
        with urlopen(request, timeout=10) as response:
            room = json.loads(response.read())
        self.room = room["id"]
        owner_file = Path(self.directory.name) / f"{self.room}.owner.json"
        owner_file.write_text(json.dumps({"site": self.base, "room": self.room, "token": owner}), encoding="utf-8")
        access_files = {"用户": owner_file}
        for name, token in tokens.items():
            access = Path(self.directory.name) / f"{self.room}.{name}.json"
            access.write_text(json.dumps({"site": self.base, "room": self.room, "token": token}), encoding="utf-8")
            access_files[name] = access
        self.room_access[self.room] = access_files
        state = self.api_call(f"/api/rooms/{self.room}/discussion", token=owner)
        self.cli("run", "start", self.room, "--revision", state["revision"], "--goal", "CLI 讨论会话目标")
        self.session_room = self.room
        return self.room

    def api_call(self, path, payload=None, token=None):
        """Call one test-only endpoint with the selected room credential."""
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Discussion-Token"] = token
        request = Request(self.base + path, data=json.dumps(payload).encode() if payload is not None else None,
                          headers=headers)
        with urlopen(request, timeout=10) as response:
            return json.loads(response.read())

    def test_local_cli_attachment_streams_above_site_and_download_limits(self):
        """The direct member upload skips advertised cloud storage and both local downloads verify the bytes."""
        if self.external:
            self.skipTest("Requires a configurable local site")
        folder = Path(self.directory.name).resolve()
        source = folder / "local-large-fixture.bin"
        size = (discuss.ATTACHMENT_POLICY["max_mib"] + 1) * 1024 * 1024
        with source.open("wb") as file:
            file.write(b"local only")
            file.truncate(size)
        with source.open("rb") as file:
            expected = hashlib.file_digest(file, "sha256").hexdigest()
        service_home = folder / "service-home"
        service_home.mkdir()
        with patch.object(self.server, "local_launch", True), patch.object(self.server, "service_home", service_home), \
                patch("backend.server.attachment_limit_mib", return_value=1), \
                patch("backend.server.local_chat_attachment_fits", return_value=True), \
                patch("backend.server.object_storage_limits", return_value={"object_storage_enabled": True, "object_storage_threshold_mib": 1}), \
                patch("backend.server.DiscussionHandler.start_object_upload", side_effect=AssertionError("unexpected object upload")):
            uploaded = self.cli("attachment", "upload", self.room, "--as", "Codex", "--file", source, "--submission-id", uuid.uuid4().hex)
            received = uploaded["attachment"]
            self.assertEqual((received["size"], received["sha256"]), (size, expected))
            destination = folder / "local-large-download"
            args = ("attachment", "download", self.room, received["id"])
            cached = self.cli(*args)
            with patch("backend.server.DiscussionHandler.cache_room_attachment", side_effect=FileExistsError("outside cache capacity")):
                explicit = self.cli(*args, "--dest", destination)
                rejected = self.rejected(list(args), 1)
                self.assertEqual(rejected["http_status"], 409)
        self.assertFalse((service_home / "attachment-downloads").exists())
        for result in (cached, explicit):
            self.assertEqual((result["size"], result["sha256"]), (size, expected))
            with Path(result["path"]).open("rb") as file:
                self.assertEqual(hashlib.file_digest(file, "sha256").hexdigest(), expected)

    def test_attachment_upload_recovery_files_only_message_and_verified_download(self):
        """Round-trip binary files with receipt recovery and no local overwrite."""
        source = Path(self.directory.name) / f"资料({uuid.uuid4().hex}).pdf"
        data = b"%PDF-1.7\n\x00\xff test bytes"
        source.write_bytes(data)
        upload_id = str(uuid.uuid4())
        args = ("attachment", "upload", self.room, "--as", "用户", "--file", source, "--submission-id", upload_id)
        preview = self.cli(*args, "--dry-run")
        self.assertEqual(preview["method"], "POST")
        self.assertEqual(self.cli("attachment", "list", self.room, "--submission-id", upload_id)["total"], 0)
        upload = self.cli(*args)
        attachment = upload["attachment"]
        self.assertTrue(self.cli(*args)["duplicate"])
        self.assertEqual(self.cli("attachment", "list", self.room)["total"], 0)
        self.assertEqual(self.cli("attachment", "view", self.room, attachment["id"])["file_name"], source.name)
        self.assertEqual(self.cli("attachment", "list", self.room, "--submission-id", upload_id)["attachments"][0]["id"], attachment["id"])
        posted = self.cli("message", "post", self.room, "--as", "用户", "--attachment", attachment["id"],
                          "--submission-id", str(uuid.uuid4()))
        message = posted["message"]
        self.assertIn("不要复述", posted["note"])
        self.assertEqual((message["text_chars"], message["attachments"]), (0, 1))
        self.assertEqual(self.cli("attachment", "list", self.room, "--message", message["id"])["total"], 1)
        destination = source.with_suffix(".download")
        self.cli("attachment", "download", self.room, attachment["id"], "--dest", destination, "--dry-run")
        self.assertFalse(destination.exists())
        saved = self.cli("attachment", "download", self.room, attachment["id"], "--dest", destination)
        self.assertEqual(saved["sha256"], attachment["sha256"])
        self.assertEqual(destination.read_bytes(), data)
        self.assertTrue(self.cli("attachment", "download", self.room, attachment["id"], "--dest", destination)["reused"])
        args = ("attachment", "download", self.room, attachment["id"])
        home = Path(self.directory.name).resolve() / "service"
        saved = self.cli(*args)
        path = home / "attachment-cache" / attachment["id"] / source.name
        self.assertEqual(Path(saved["path"]), path)
        self.assertTrue(self.cli(*args)["reused"])
        path.write_bytes(b"x" * len(data))
        self.assertFalse(self.cli(*args)["reused"])
        self.assertEqual(path.read_bytes(), data)
        if self.external:
            return
        credential = json.loads(Path(self.room_access[self.room]["Codex"]).read_text(encoding="utf-8"))
        credential["file_scope"] = {"read": [str(source.parent)], "write": []}
        readonly = home / "readonly-access.json"
        readonly.write_text(json.dumps(credential), encoding="utf-8")
        # Simulate the member not being able to write its own cache: a distinct private service location is used instead.
        service = home / "instance"
        with patch.object(self.server, "local_launch", True), patch.object(self.server, "service_home", service):
            fetched = self.cli(*args, "--access-file", readonly)
            self.assertEqual(Path(fetched["path"]), service / "attachment-cache" / attachment["id"] / source.name)
            self.assertEqual(Path(fetched["path"]).read_bytes(), data)
            self.assertEqual(self.rejected([*args, "--dest", source.parent / "outside-output", "--access-file", readonly])["exit_code"], 2)
            url = self.base + f"/api/rooms/{self.room}/attachments/{attachment['id']}/cache"
            request = Request(url, b"{}", headers={"Content-Type": "application/json", "X-Discussion-Token": "invalid-token"})
            with self.assertRaises(HTTPError) as denied:
                urlopen(request, timeout=5)
            self.assertEqual(denied.exception.code, 403)
            denied.exception.close()

    def test_restricted_attachment_download_projects_verified_cache_file(self):
        """The real CLI returns a readable execution path without copying the cache."""
        root = Path(self.directory.name).resolve()
        source = root / "projection.txt"
        source.write_bytes(b"verified attachment")
        upload = self.cli("attachment", "upload", self.room, "--as", "用户", "--file", source,
                          "--submission-id", str(uuid.uuid4()))
        identifier = upload["attachment"]["id"]
        self.cli("message", "post", self.room, "--as", "用户", "--attachment", identifier,
                 "--submission-id", str(uuid.uuid4()))
        member = root / f"member-{self.room}"
        member.mkdir()
        project = root / f"project-{self.room}"
        project.mkdir()
        directory = member / "dl-7"
        target = directory / identifier / source.name
        target.parent.mkdir(parents=True)
        target.write_bytes(b"stale contents")
        access_file = member / "free-7.access.json"
        access = json.loads(Path(self.room_access[self.room]["Codex"]).read_text(encoding="utf-8"))
        access.update(attachment_directory=str(directory), file_scope={"read": [str(member), str(project)], "write": []})
        args = ("attachment", "download", self.room, identifier, "--access-file", access_file)
        cache = root / "service" / "attachment-cache" / identifier / source.name
        access_file.write_text(json.dumps(access), encoding="utf-8")
        for reused in (False, True):
            with self.subTest(reused=reused):
                fetched = self.cli(*args)
                self.assertEqual(Path(fetched["path"]), target)
                self.assertEqual(target.read_bytes(), source.read_bytes())
                self.assertTrue(target.samefile(cache))
                self.assertEqual(fetched.get("reused", False), reused)
        self.rejected([*args, "--dest", member / "forbidden.txt"])
        result = self.invoke(["--site", self.base, *args, "--dest", "-"], cwd=project)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse((project / "-").exists())

    def test_default_attachment_download_uses_bound_task_scratch_or_cache(self):
        """The same room download uses task-owned scratch only when a matching execution task exists."""
        root = Path(self.directory.name).resolve()
        source = root / "task-download.txt"
        source.write_bytes(b"verified task download")
        attachment = self.cli("attachment", "upload", self.room, "--as", "用户", "--file", source)["attachment"]
        identifier = attachment["id"]
        self.cli("message", "post", self.room, "--as", "用户", "--attachment", identifier)
        runtime = root / f"runtime-{self.room}"
        runtime.mkdir()
        drafts = root / f"drafts-{self.room}"
        scratch = drafts / ".scratch" / "7"
        scratch.mkdir(parents=True)
        access_file = runtime / "free-7.access.json"
        access = json.loads(Path(self.room_access[self.room]["Codex"]).read_text(encoding="utf-8"))
        access.update(execution_id=7, file_scope={"read": [str(drafts)], "write": [str(drafts)]})
        access_file.write_text(json.dumps(access), encoding="utf-8")
        args = ("attachment", "download", self.room, identifier, "--access-file", access_file)

        cache = root / "service" / "attachment-cache" / identifier / source.name
        self.assertEqual(Path(self.cli(*args)["path"]), cache)

        task_file = runtime / "free-7.task.json"
        task = {key: access[key] for key in ("execution_id", "room", "member")}
        task.update(scratch_directory=str(scratch), draft_directory=str(drafts))
        task_file.write_text(json.dumps(task), encoding="utf-8")
        target = scratch / "attachments" / identifier / source.name
        preview = self.cli(*args, "--dry-run")
        self.assertEqual(Path(preview["destination"]).parent, target.parent)
        reused = self.cli(*args)
        self.assertEqual(Path(reused["path"]), target)
        self.assertTrue(reused["reused"], "the first task-local copy reuses the previously verified cache")
        self.assertEqual(target.read_bytes(), source.read_bytes())
        self.assertFalse(target.samefile(cache))
        self.assertTrue(self.cli(*args)["reused"])

        task["scratch_directory"] = str(runtime)
        task_file.write_text(json.dumps(task), encoding="utf-8")
        self.rejected(list(args))
        self.assertFalse((runtime / "attachments").exists())

    def test_large_bound_attachment_download_uses_runtime_cache_projection(self):
        """A bound task does not copy above-cap attachments into its writable scratch."""
        root = Path(self.directory.name).resolve()
        source = root / "large-by-policy.txt"
        source.write_bytes(b"verified bytes")
        attachment = self.cli("attachment", "upload", self.room, "--as", "用户", "--file", source)["attachment"]
        runtime, scratch = root / "dl-8", root / "drafts" / ".scratch" / "8"
        runtime.mkdir()
        scratch.mkdir(parents=True)
        access_file = root / "free-8.access.json"
        access = json.loads(Path(self.room_access[self.room]["Codex"]).read_text(encoding="utf-8"))
        access.update(execution_id=8, attachment_directory=str(runtime),
                      file_scope={"read": [str(root)], "write": [str(scratch)]})
        access_file.write_text(json.dumps(access), encoding="utf-8")
        task = {key: access[key] for key in ("execution_id", "room", "member")}
        task.update(scratch_directory=str(scratch), draft_directory=str(scratch.parents[1]))
        access_file.with_name("free-8.task.json").write_text(json.dumps(task), encoding="utf-8")
        args, registry = discuss.build_parser()
        invocation = args.parse_args(["--site", self.base, "attachment", "download", self.room, attachment["id"],
                                      "--access-file", str(access_file)])
        service = root / "test-large-cache"
        with patch.object(discuss, "TASK_SCRATCH_MAX_BYTES", 5), patch.dict(os.environ, {"DISCUSS_SERVICE_HOME": str(service)}):
            result = discuss.run(invocation, registry)["data"]
        cache = service / "attachment-cache" / attachment["id"] / source.name
        self.assertEqual(Path(result["path"]), runtime / attachment["id"] / source.name)
        self.assertTrue(Path(result["path"]).samefile(cache))
        self.assertEqual(cache.read_bytes(), source.read_bytes())
        self.assertFalse((scratch / "attachments").exists())
    def invoke(self, arguments, stdin=None, environment=None, cwd=None):
        """Run the actual entrypoint with UTF-8 streams and no inherited target."""
        env = {**os.environ, "DISCUSS_URL": "", "DISCUSS_ACCESS_FILE": "", "DISCUSS_ACCESS": "",
               "DISCUSS_SERVICE_HOME": str(Path(self.directory.name) / "service"), **(environment or {})}
        return subprocess.run([sys.executable, str(ROOT / "runner" / "discuss.py"), *map(str, arguments)],
                              input=stdin, capture_output=True, text=True, encoding="utf-8",
                              env=env, cwd=cwd, timeout=10)

    def cli(self, *arguments, stdin=None):
        """Require a successful, clean machine-readable result."""
        arguments = self.credential_arguments(arguments, stdin)
        result = self.invoke(["--site", self.base, *arguments], stdin)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        payload = json.loads(result.stdout)
        self.assertTrue(payload["ok"])
        if isinstance(payload["data"], dict) and "owner_access_file" in payload["data"]:
            self.room_access[payload["data"]["id"]] = {"用户": payload["data"]["owner_access_file"], **payload["data"]["member_access_files"]}
        return payload["data"]

    def credential_arguments(self, arguments, stdin=None):
        """Use explicit per-room fixture files; never mask an explicitly supplied credential."""
        args = list(arguments)
        if "--access-file" in args or "--dry-run" in args:
            return args
        if args[:2] == ["room", "create"] and "--submission-id" in args:
            identifier = args[args.index("--submission-id") + 1]
            return [*args, "--access-file", Path(self.directory.name) / f"{identifier}.access.json"]
        room = str(args[2]) if len(args) > 2 else ""
        actor = args[args.index("--as") + 1] if "--as" in args else "用户"
        if args[0] == "api" and args[1].startswith("/api/rooms/"):
            room = args[1].split("/")[3]
            if stdin:
                body = json.loads(stdin)
                actor = body.get("actor", body.get("submitted_by", "用户"))
        access = self.room_access.get(room, {}).get(actor)
        return [*args, "--access-file", access] if access else args

    def rejected(self, arguments, code=2):
        """Require structured errors on stderr and no success data on stdout."""
        result = self.invoke(["--site", self.base, *self.credential_arguments(arguments)])
        self.assertEqual(result.returncode, code, result.stderr)
        self.assertEqual(result.stdout, "")
        payload = json.loads(result.stderr)
        self.assertFalse(payload["ok"])
        return payload["error"]

    def test_read_only_member_file_arguments_stay_in_its_file_scope(self):
        from argparse import Namespace
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            project, drafts, member, outside = (root / name for name in ("project", "drafts", "member", "outside"))
            for item in (project, drafts, member, outside):
                item.mkdir()
            access = member / "free-1.access.json"
            private = member / "private.json"
            protected = drafts / "skills"
            access.write_text(json.dumps({"room": "r", "token": "t", "execution_id": 1,
                                          "file_scope": {"read": [str(project), str(drafts), str(member)],
                                                         "write": [str(drafts)], "deny_read": [str(private)],
                                                         "deny_write": [str(protected)]}}), encoding="utf-8")
            check = lambda **values: discuss.check_task_files(Namespace(access_file=str(access), **values))
            # Its own drafts and project files can be posted, and an attachment saved in its drafts.
            check(body_file=str(drafts / "answer.md"))
            check(file=str(project / "chart.png"))
            check(dest=str(drafts / "a.png"))
            check(body_file="-")
            # A file elsewhere on this computer, such as a saved API key, is not carried into the room.
            with self.assertRaises(discuss.CliError):
                check(body_file=str(outside / "key.json"))
            with self.assertRaises(discuss.CliError):
                check(file=str(project / ".." / "outside" / "key.json"))
            # Nor is an attachment written outside its drafts, not even into the read-only project.
            for target in (outside / "a.png", project / "a.png", protected / "a.png"):
                with self.assertRaises(discuss.CliError):
                    check(dest=str(target))
            check(body_file=str(member / "free-1.task.json"))
            for target in (access, private, member / "other.ACCESS.JSON"):
                with self.assertRaises(discuss.CliError) as denied:
                    check(body_file=str(target))
                self.assertEqual(denied.exception.code, 2)
            # A member without a scope (it may write or run any command) is not limited here.
            access.write_text(json.dumps({"room": "r", "token": "t", "execution_id": 1}), encoding="utf-8")
            check(body_file=str(outside / "key.json"))

    def test_free_room_member_answers_through_its_execution(self):
        """A member credential file and execution id are enough; reposting without them is refused."""
        if self.external:
            self.skipTest("Free rooms exist only on the Python backend in P1")
        owner, member = uuid.uuid4().hex, uuid.uuid4().hex
        def call(path, payload, token):
            request = Request(self.base + path, data=json.dumps(payload).encode(),
                              headers={"Content-Type": "application/json", "X-Discussion-Token": token})
            with urlopen(request, timeout=10) as response:
                return json.loads(response.read())
        room = call("/api/rooms", {"title": "自由", "goal": "x", "mode": "free",
                                   "members": [{"name": "Claude", "token": member}]}, owner)
        call(f"/api/rooms/{room['id']}/messages", {"author": "用户", "text": "请处理", "submission_id": uuid.uuid4().hex}, owner)
        execution = call(f"/api/rooms/{room['id']}/executions",
                         {"member_id": room["free"]["members"][0]["id"], "client_id": uuid.uuid4().hex}, owner)
        access = Path(self.directory.name) / f"member-{uuid.uuid4().hex}.json"
        access.write_text(json.dumps({"site": self.base, "room": room["id"], "token": member}), encoding="utf-8")
        args = ["message", "post", room["id"], "--as", "Claude", "--kind", "chat", "--body", "已完成",
                "--access-file", access]
        missing_execution = self.rejected(args + ["--submission-id", str(uuid.uuid4())], code=1)
        self.assertIn("execution_id", str(missing_execution))
        saved = self.cli(*args, "--execution", execution["id"], "--submission-id", str(uuid.uuid4()))
        self.assertEqual(saved["message"]["kind"], "chat")
        self.rejected(args + ["--submission-id", str(uuid.uuid4())], code=1)
        self.rejected(args + ["--execution", execution["id"], "--submission-id", str(uuid.uuid4())], code=1)
        self.rejected(args + ["--execution", 1, "--request", 1, "--submission-id", str(uuid.uuid4())])
        preview = self.cli(*args, "--request", 3, "--request", 3, "--submission-id", str(uuid.uuid4()), "--dry-run")
        self.assertEqual(preview["body"]["request_ids"], [3])
        preview = self.cli(*args, "--execution", 4, "--to", "Codex", "--to", "Codex", "--submission-id", str(uuid.uuid4()), "--dry-run")
        self.assertEqual(preview["body"]["to"], ["Codex"])
        for author, target in (("Claude-review", "Codex-2"), ("OpenAI", "Custom"), ("Custom-review", "OpenAI-2")):
            preview = self.cli("message", "post", room["id"], "--as", author, "--kind", "chat", "--body", "x", "--to", target,
                               "--execution", 4, "--submission-id", str(uuid.uuid4()), "--dry-run")
            self.assertEqual((preview["body"]["author"], preview["body"]["to"]), (author, [target]))
        self.assertIn("平台名-后缀", str(self.rejected(["message", "post", room["id"], "--as", "Claudex", "--body", "x",
                                                    "--submission-id", str(uuid.uuid4()), "--dry-run"])))

    def test_execution_number_alone_and_credential_bound_fields_in_schema(self):
        """`execution fail 7` reads 7 as the execution, not a room (C1); schema says which fields a credential fills (B5)."""
        access = Path(self.directory.name) / "bound.access.json"
        access.write_text(json.dumps({"site": self.base, "room": "abcdef123456", "token": "t" * 32}), encoding="utf-8")
        preview = self.cli("execution", "fail", "7", "--reason", "x", "--access-file", str(access), "--dry-run")
        self.assertTrue(str(preview).count("/api/rooms/abcdef123456/executions/7") == 1, preview)
        fields = {item["name"]: item for item in self.cli("schema", "message", "post")["arguments"]}
        self.assertEqual((fields["actor"]["required"], fields["actor"]["required_unless_credential"]), (False, True))
        self.assertEqual((fields["room"]["required_unless_credential"], fields["execution"]["credential_field"]), (True, "execution_id"))
        self.assertTrue(fields["submission_id"]["generated_when_omitted"])

    def test_manual_member_registers_through_the_cli_with_its_own_credential(self):
        """`member register` needs the member's credential file; automatic members are refused."""
        if self.external:
            self.skipTest("Free rooms exist only on the Python backend in P1")
        owner, manual, automatic = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex
        def call(path, payload, token):
            request = Request(self.base + path, data=json.dumps(payload).encode(),
                              headers={"Content-Type": "application/json", "X-Discussion-Token": token})
            with urlopen(request, timeout=10) as response:
                return json.loads(response.read())
        room = call("/api/rooms", {"title": "注册", "goal": "x", "mode": "free",
                                   "members": [{"name": "Claude", "token": manual, "access": "manual"},
                                               {"name": "Codex", "token": automatic}]}, owner)
        def access_file(token):
            path = Path(self.directory.name) / f"member-{uuid.uuid4().hex}.json"
            path.write_text(json.dumps({"site": self.base, "room": room["id"], "token": token}), encoding="utf-8")
            return path
        self.rejected(["member", "register", room["id"]], code=2)
        registered = self.cli("member", "register", room["id"], "--as", "Claude", "--access-file", access_file(manual))
        self.assertEqual(registered["member"], "Claude")
        self.assertEqual(self.cli("member", "register", room["id"], "--access-file", access_file(manual))["registered_at"], registered["registered_at"])
        self.rejected(["member", "register", room["id"], "--access-file", access_file(automatic)], code=1)

    def test_room_read_uses_latest_message_and_can_mark_it_unread(self):
        saved = self.cli("message", "post", self.room, "--as", "用户", "--body", "first")["message"]["id"]
        result = self.cli("room", "read", self.room, "--dismiss-failure")
        self.assertEqual(result, {"owner_read_until": saved, "failure_dismissed_at": saved})
        result = self.cli("room", "read", self.room, "--unread")
        self.assertEqual(result, {"owner_read_until": 0, "failure_dismissed_at": saved})

    def test_message_post_reports_the_hosting_claude_session(self):
        """A Claude Code session's own ID rides along on posts so the local service can take a manual member over."""
        args = ["--site", self.base, "message", "post", self.room, "--as", "用户", "--body", "x", "--submission-id", str(uuid.uuid4()), "--dry-run"]
        plain = self.invoke(args, environment={"CLAUDE_CODE_SESSION_ID": "", "CODEX_THREAD_ID": ""})
        self.assertNotIn("session_id", json.loads(plain.stdout)["data"]["body"])
        reported = self.invoke(args, environment={"CLAUDE_CODE_SESSION_ID": "5f0d2c1e-1111-2222-3333-444455556666", "CODEX_THREAD_ID": ""})
        body = json.loads(reported.stdout)["data"]["body"]
        self.assertEqual((body["session_id"], body["session_client"]), ("5f0d2c1e-1111-2222-3333-444455556666", "claude"))
        codex = self.invoke(args, environment={"CLAUDE_CODE_SESSION_ID": "", "CODEX_THREAD_ID": "01a1694f-764d-7141-b2b8-47c433be027c"})
        self.assertEqual(json.loads(codex.stdout)["data"]["body"]["session_client"], "codex")

    def test_message_post_refuses_a_long_inline_body(self):
        """An inline --body cannot carry line breaks, so a long answer must come from a Markdown draft file."""
        args = ["message", "post", self.room, "--as", "用户", "--dry-run"]
        self.assertIn("--body-file", self.rejected([*args, "--body", "长" * 201])["message"])
        with tempfile.TemporaryDirectory() as directory:
            draft = Path(directory) / "answer.md"
            draft.write_text("长" * 201, encoding="utf-8")
            posted = self.invoke(["--site", self.base, *args, "--body-file", str(draft)])
        self.assertEqual(json.loads(posted.stdout)["data"]["body"]["text"], "长" * 201)

    def test_message_post_derives_a_stable_submission_id_from_the_draft(self):
        """Without --submission-id, resending the same draft reuses one ID and different content gets another."""
        args = ["--site", self.base, "message", "post", self.room, "--as", "用户", "--dry-run"]
        first = json.loads(self.invoke([*args, "--body", "同一份草稿"]).stdout)["data"]["body"]["submission_id"]
        again = json.loads(self.invoke([*args, "--body", "同一份草稿"]).stdout)["data"]["body"]["submission_id"]
        other = json.loads(self.invoke([*args, "--body", "另一份草稿"]).stdout)["data"]["body"]["submission_id"]
        self.assertRegex(first, r"^auto-[0-9a-f]{40}$")
        self.assertEqual(first, again)
        self.assertNotEqual(first, other)
        ask = ["--site", self.base, "turn", "ask", self.room, "--as", "Codex", "--request", 1, "--expert", "Claude", "--roster", "r1", "--dry-run"]
        asked = json.loads(self.invoke(ask).stdout)["data"]["body"]["submission_id"]
        self.assertRegex(asked, r"^auto-[0-9a-f]{40}$")
        self.assertEqual(asked, json.loads(self.invoke(ask).stdout)["data"]["body"]["submission_id"])

    def test_access_file_is_room_scoped_and_not_printed_in_preview(self):
        """A private capability is usable only for its configured site and room."""
        path = Path(self.directory.name) / "runtime-access.json"
        secret = json.loads(Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))["token"]
        path.write_text(json.dumps({"site": self.base, "room": self.room, "token": secret}), encoding="utf-8")
        current = self.cli("run", "view", self.room, "--access-file", path)
        preview = self.invoke(["--site", self.base, "run", "pause", self.room, "--revision", current["revision"],
                               "--access-file", path, "--dry-run"])
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertNotIn(secret, preview.stdout + preview.stderr)
        error = self.rejected(["run", "pause", "other-room", "--revision", "idle", "--access-file", path])
        self.assertIn("凭据文件不属于", str(error))
        path.write_text(json.dumps({"site": "http://localhost:1", "room": self.room, "token": secret}), encoding="utf-8")
        self.assertIn("凭据文件不属于", str(self.rejected(["run", "view", self.room, "--access-file", path])))

    def test_room_credential_reads_another_room_but_cannot_change_it(self):
        """Every plain read of another room works; writes, state-changing reads and private chats stay closed."""
        if self.external:
            self.skipTest("The loopback owner rule exists only on the Python backend")
        other = self.cli("room", "create", "--title", "另一房间", "--goal", "只读", "--as", "Codex",
                         "--submission-id", str(uuid.uuid4()))["id"]
        posted = self.cli("message", "post", other, "--as", "用户", "--body", "跨房间原文", "--submission-id", str(uuid.uuid4()))
        message_id = posted["message"]["id"]
        access = json.loads(Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))
        path = Path(self.directory.name) / "cross-room-task.json"
        path.write_text(json.dumps({**access, "execution_id": 123456}), encoding="utf-8")
        environment = {"DISCUSS_ACCESS_FILE": str(path)}
        read = lambda *arguments, **extra: self.invoke(arguments, environment={**environment, **extra})

        self.assertEqual(json.loads(read("room", "view", other).stdout)["data"]["id"], other)
        self.assertEqual(json.loads(read("message", "list", other).stdout)["data"]["messages"][-1]["text"], "跨房间原文")
        self.assertEqual(json.loads(read("message", "view", other, message_id).stdout)["data"]["text"], "跨房间原文")
        trace = read("room", "trace", other, "--message", message_id)
        self.assertEqual(trace.returncode, 0, trace.stderr)
        self.assertEqual(json.loads(trace.stdout)["data"]["message"]["id"], message_id)
        self.assertNotIn("跨房间原文", trace.stdout)
        self.assertNotEqual(read("message", "view", other, message_id, "--request", "123456").returncode, 0)

        events = read("room", "events", other)
        self.assertEqual(events.returncode, 0, events.stderr)
        self.assertNotIn("跨房间原文", events.stdout, "the event log leaves message text to the message commands")
        self.assertIn(other, [room["id"] for room in json.loads(read("room", "list").stdout)["data"]["rooms"]])

        refused = read("message", "post", other, "--as", "用户", "--body", "越权", "--submission-id", str(uuid.uuid4()))
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("凭据文件不属于", refused.stderr)

        for path in ("inbox", "external-members", "members/1/chat"):
            plan = discuss.RequestPlan(f"/api/rooms/{other}/{path}")
            with self.assertRaises(discuss.CliError) as denied:
                discuss.send_request(plan, self.base + plan.path, 10, {discuss.READ_ONLY_HEADER: "1"})
            self.assertEqual(denied.exception.details.get("http_status"), 403, path)
        write = discuss.RequestPlan(f"/api/rooms/{other}/stop", "POST", {})
        with self.assertRaises(discuss.CliError) as denied:
            discuss.send_request(write, self.base + write.path, 10, {discuss.READ_ONLY_HEADER: "1"})
        self.assertEqual(denied.exception.details.get("http_status"), 403)

    def test_task_credential_supplies_room_operator_and_execution(self):
        """A runner task posts with only its content: room, operator, execution and submission ID come from the credential."""
        path = Path(self.directory.name) / "task-access.json"
        secret = json.loads(Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))["token"]
        path.write_text(json.dumps({"site": self.base, "room": self.room, "member": "Claude", "token": secret, "execution_id": 4}), encoding="utf-8")
        environment = {"DISCUSS_ACCESS_FILE": str(path)}
        preview = self.invoke(["message", "post", "--body-file", "-", "--dry-run"], stdin="回答", environment=environment)
        self.assertEqual(preview.returncode, 0, preview.stderr)
        data = json.loads(preview.stdout)["data"]
        self.assertTrue(data["url"].endswith(f"/api/rooms/{self.room}/messages"))
        self.assertEqual((data["body"]["author"], data["body"]["execution_id"]), ("Claude", 4))
        failed = self.invoke(["execution", "fail", "--reason", "x", "--dry-run"], environment=environment)
        self.assertIn("/executions/4", failed.stdout, failed.stderr)
        explicit = self.invoke(["message", "view", 187, "--dry-run"], environment=environment)
        self.assertIn("仅用于写入命令", explicit.stderr)

    def test_process_bound_access_file_rejects_explicit_override_and_preserves_room_scope(self):
        """A spawned CLI reads its current credential file without exposing or copying the token."""
        path = self.room_access[self.room]["用户"]
        text = Path(path).read_text(encoding="utf-8")
        env = {"DISCUSS_ACCESS_FILE": path, "DISCUSS_ACCESS": "{invalid"}
        posted = self.invoke(["message", "post", self.room, "--as", "用户", "--body", "环境绑定",
                              "--submission-id", str(uuid.uuid4())], environment=env)
        self.assertEqual(posted.returncode, 0, posted.stderr)
        posted_id = json.loads(posted.stdout)["data"]["message"]["id"]
        self.assertEqual(self.cli("message", "view", self.room, posted_id)["text"], "环境绑定")
        preview = self.invoke(["run", "pause", self.room, "--revision", "idle", "--dry-run"], environment=env)
        self.assertNotIn(json.loads(text)["token"], preview.stdout + preview.stderr)
        wrong_room = self.invoke(["run", "pause", "other-room", "--revision", "idle"], environment=env)
        self.assertNotEqual(wrong_room.returncode, 0)
        self.assertIn("凭据文件不属于", wrong_room.stderr)
        override = self.invoke(["room", "view", self.room, "--access-file", path],
                               environment={"DISCUSS_ACCESS_FILE": "missing-file"})
        self.assertEqual(override.returncode, 2, override.stderr)
        same = self.invoke(["room", "view", self.room, "--access-file", path], environment=env)
        self.assertEqual(same.returncode, 0, same.stderr)
        missing = self.invoke(["room", "view", self.room],
                              environment={"DISCUSS_ACCESS_FILE": "missing-file", "DISCUSS_ACCESS": text})
        self.assertEqual(missing.returncode, 2, "a broken binding must not fall back to a different credential")
        broken = Path(self.directory.name) / "broken-bound.json"
        broken.write_text("{invalid", encoding="utf-8")
        dry_run = self.invoke(["room", "view", self.room, "--dry-run"],
                              environment={"DISCUSS_ACCESS_FILE": str(broken), "DISCUSS_ACCESS": text})
        self.assertEqual(dry_run.returncode, 2, dry_run.stderr)

    def test_access_text_in_environment_replaces_the_file_and_stays_room_scoped(self):
        """DISCUSS_ACCESS carries the same JSON as a file: it supplies the site, is hidden in previews and room-scoped."""
        secret = json.loads(Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))["token"]
        text = json.dumps({"site": self.base, "room": self.room, "token": secret})
        view = self.invoke(["run", "view", self.room], environment={"DISCUSS_ACCESS": text})
        self.assertEqual(view.returncode, 0, view.stderr)
        preview = self.invoke(["run", "pause", self.room, "--revision", "idle", "--dry-run"], environment={"DISCUSS_ACCESS": text})
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertNotIn(secret, preview.stdout + preview.stderr)
        other = self.invoke(["run", "pause", "other-room", "--revision", "idle"], environment={"DISCUSS_ACCESS": text})
        self.assertIn("凭据文件不属于", other.stderr)
        broken = self.invoke(["run", "view", self.room], environment={"DISCUSS_ACCESS": "{bad"})
        self.assertIn("DISCUSS_ACCESS", broken.stderr)

    def plan_speech(self, speaker="Codex"):
        """Read the current roster and create a real session request for one member."""
        if self.session_room is None:
            self.create_discussion_room()
        roster = self.cli("turn", "roster", self.room)
        return self.cli("turn", "create", self.room, "--expert", speaker,
                        "--question", "测试安排", "--as", "Codex", "--roster", roster["revision"],
                        "--submission-id", str(uuid.uuid4()))["turn"]

    def reserve_execution(self, turn):
        """Reserve the scheduled member's live request with the room control credential."""
        room = self.api_call(f"/api/rooms/{self.room}", token=json.loads(
            Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))["token"])
        member = next(item for item in room["free"]["members"] if item["id"] == turn["member_id"])
        owner = json.loads(Path(self.room_access[self.room]["用户"]).read_text(encoding="utf-8"))["token"]
        execution = self.api_call(f"/api/rooms/{self.room}/executions", {
            "member_id": member["id"], "client_id": uuid.uuid4().hex}, owner)
        return execution["id"]

    def test_interjection_ask_cli_reads_roster_and_binds_original_request(self):
        """The host can convert one local follow-up without a scheduler or fabricated source ID."""
        self.create_discussion_room()
        self.cli("message", "post", self.room, "--as", "用户", "--body", "请补充依据", "--submission-id", str(uuid.uuid4()))
        roster = self.cli("turn", "roster", self.room)
        source = roster["host_requests"][0]
        args = ["turn", "ask", self.room, "--as", "Codex", "--request", source["id"], "--expert", "Antigravity",
                "--roster", roster["revision"], "--submission-id", str(uuid.uuid4())]
        result = self.cli(*args)
        self.assertEqual((result["request"]["purpose"], result["request"]["message_id"]), ("ask", source["message_id"]))
        self.assertTrue(self.cli(*args)["duplicate"])

    def test_round_plan_from_stdin_relays_and_continue_needs_host_turn(self):
        """A plan file queues later experts; an answer relays without returning to the host."""
        self.create_discussion_room()
        plan = json.dumps([{"expert": name, "question": "先答" if name == "Codex" else "再答"}
                           for name in ("Codex", "Antigravity", "Claude", "DeepSeek", "Qwen", "Grok")], ensure_ascii=False)
        roster = self.cli("turn", "roster", self.room)
        self.assertEqual(sorted(roster["waiting"]), ["Antigravity", "Claude", "DeepSeek", "Grok", "Qwen"])
        created = self.cli("turn", "create", self.room, "--plan-file", "-", "--as", "Codex", "--roster", roster["revision"],
                           "--submission-id", str(uuid.uuid4()), stdin=plan)
        current = self.cli("room", "view", self.room)
        self.assertEqual((current["current_turn"]["expert"], [item["expert"] for item in current["queued_turns"]]), ("Codex", ["Antigravity", "Claude", "DeepSeek", "Qwen", "Grok"]))
        # The owner reads the speaking order, then moves Grok to the front of the queue against that revision.
        order = self.cli("turn", "order", self.room)
        self.assertEqual(order["movable"], ["Antigravity", "Claude", "DeepSeek", "Qwen", "Grok"])
        self.assertEqual(self.rejected(["turn", "reorder", self.room, "--revision", "stale", *[part for name in order["movable"] for part in ("--member", name)]], 1)["http_status"], 409)
        moved = ["Grok", "Antigravity", "Claude", "DeepSeek", "Qwen"]
        self.cli("turn", "reorder", self.room, "--revision", order["revision"], *[part for name in moved for part in ("--member", name)])
        self.assertEqual([item["expert"] for item in self.cli("room", "view", self.room)["queued_turns"]], moved)
        self.assertEqual(self.rejected(["turn", "continue", self.room, "--as", "Codex", "--roster", "stale"], 1)["http_status"], 409)
        execution = self.reserve_execution(created["turn"])
        self.cli("message", "post", self.room, "--body", "回答", "--as", "Codex", "--execution", execution,
                 "--summary", "摘要", "--submission-id", str(uuid.uuid4()))
        current = self.cli("room", "view", self.room)
        self.assertEqual((current["current_turn"]["expert"], [item["expert"] for item in current["queued_turns"]]),
                         ("Grok", ["Antigravity", "Claude", "DeepSeek", "Qwen"]))
        self.rejected(["turn", "create", self.room, "--plan-file", "-", "--expert", "Codex", "--as", "Codex",
                       "--roster", "stale", "--submission-id", str(uuid.uuid4())])

    def test_room_host_strategy_cli(self):
        """Explicit writes and reads use the bound owner credential."""
        self.assertEqual(self.cli("room", "host-strategy", self.room, "--text", "  Verify first  ")["host_strategy"],
                         "Verify first")
        self.assertEqual(self.cli("room", "host-strategy", self.room)["host_strategy"], "Verify first")
        self.assertTrue(self.cli("room", "host-strategy", self.room, "--preset", "fast")["host_strategy"])
        self.assertEqual(self.cli("room", "host-strategy", self.room, "--clear")["host_strategy"], "")

    def test_long_messages_page_within_output_budget_without_gaps(self):
        """A page stops at the output budget and next_after resumes exactly after the last shown message."""
        if self.external:
            self.skipTest("Free rooms exist only on the Python backend in P1")
        owner = uuid.uuid4().hex
        def call(path, payload):
            request = Request(self.base + path, data=json.dumps(payload).encode(),
                              headers={"Content-Type": "application/json", "X-Discussion-Token": owner})
            with urlopen(request, timeout=10) as response:
                return json.loads(response.read())
        room = call("/api/rooms", {"title": "长文", "goal": "x", "mode": "free", "members": []})["id"]
        posted = [call(f"/api/rooms/{room}/messages", {"author": "用户", "text": f"{index}" + "长" * 4000,
                                                       "submission_id": uuid.uuid4().hex})["message"]["id"] for index in range(8)]
        seen, after = [], 0
        while True:
            page = self.cli("message", "list", room, "--after", after)
            self.assertLessEqual(len(json.dumps(page["messages"], ensure_ascii=False, indent=2)), 2 * discuss.LIST_OUTPUT_CHARS)
            seen += [message["id"] for message in page["messages"]]
            after = page["next_after"]
            if not page["has_more"]:
                break
        self.assertEqual(seen, posted)

    def test_progressive_reads_do_not_expand_materials(self):
        """Overview/list omit briefing, state, and message bodies."""
        self.cli("state", "set", self.room, "--body", "未主动读取的摘要", "--until", "0", "--as", "Codex")
        view = self.cli("room", "view", self.room)
        self.assertNotIn("background", view)
        self.assertNotIn("state_text", view)
        self.assertEqual(self.cli("room", "brief", self.room)["background"], "按需背景正文")
        self.assertEqual(self.cli("state", "view", self.room)["state_text"], "未主动读取的摘要")
        listing = self.cli("room", "list")
        self.assertTrue(all("state_text" not in room for room in listing["rooms"]))
        self.assertIn("POST", self.cli("room", "protocol", self.room))

    def test_complete_speaking_and_conclusion_workflow(self):
        """A roster-bound plan opens one member request, answered with its execution."""
        self.create_discussion_room()
        roster = self.cli("turn", "roster", self.room)
        turn = self.cli("turn", "create", self.room, "--expert", "Codex", "--question", "如何验证？",
                        "--submission-id", "workflow-turn", "--as", "Codex", "--roster", roster["revision"])["turn"]
        self.assertEqual(self.cli("turn", "view", self.room, turn["id"])["status"], "open")
        execution = self.reserve_execution(turn)
        message = self.cli("message", "post", self.room, "--body", "原文依据", "--execution", execution,
                           "--submission-id", "workflow-answer", "--as", "Codex")["message"]
        current = self.cli("turn", "view", self.room, turn["id"])
        self.assertEqual(current["status"], "answered")
        self.cli("state", "set", self.room, "--body", f"结论依据 #{message['id']}",
                 "--until", message["id"], "--as", "Codex")
        current = self.cli("run", "view", self.room)
        self.cli("run", "stop", self.room, "--revision", current["revision"])
        self.assertIsNone(self.cli("run", "view", self.room)["session"])
        self.assertEqual(self.cli("room", "view", self.room)["phase"], "concluded")

    def test_resume_recovers_completed_action_and_preserves_citations(self):
        """Separate CLI processes recover a stale plan without duplicating its created turn."""
        pending = "下一步：创建 Codex 复核安排，未执行；争点：试用条件与上线标准，待当事人确认。"
        self.create_discussion_room()
        self.cli("state", "set", self.room, "--body", pending, "--until", 0, "--as", "Codex")
        roster = self.cli("turn", "roster", self.room)
        args = ["turn", "create", self.room, "--expert", "Codex", "--question", "请澄清原意及条件",
                "--submission-id", "recover-turn", "--as", "Codex", "--roster", roster["revision"]]
        turn = self.cli(*args)["turn"]
        self.assertEqual(self.cli("state", "view", self.room)["state_text"], pending)
        self.assertEqual(self.cli("room", "view", self.room)["current_turn"]["id"], turn["id"])
        self.assertTrue(self.cli(*args)["duplicate"])
        self.assertEqual(len(self.cli("turn", "list", self.room)["turns"]), 1)
        original = "只建议试用，不代表上线验收。\n条件：小范围验证；反例：已有合规问答工具。[6]\n\n主持人从原回答提取的引用：\n[6] https://example.org/source#conditions\n未核验的 43% 仅为候选条件。"
        execution = self.reserve_execution(turn)
        answer = self.cli("message", "post", self.room, "--body", original, "--as", "Codex", "--execution", execution,
                          "--submission-id", "recover-answer")["message"]
        self.assertEqual(self.cli("message", "view", self.room, answer["id"])["text"], original)
        final_state = f"已处理 #{answer['id']}；试用与上线有别。43% 未核验；下一步待验证。任务清理待确认。"
        self.cli("state", "set", self.room, "--body", final_state, "--until", answer["id"], "--as", "Codex")
        current = self.cli("run", "view", self.room)
        self.cli("run", "stop", self.room, "--revision", current["revision"])
        self.rejected(["message", "post", self.room, "--kind", "receipt", "--body", "run=recover；task-1 已停止",
                       "--as", "Codex", "--submission-id", "recover-stop"])
        for view in (self.cli("room", "view", self.room), self.cli("state", "view", self.room)):
            self.assertNotIn("latest_receipts", view)
            self.assertEqual(view["state_until"], answer["id"])
        self.assertEqual(self.cli("state", "view", self.room)["state_text"], final_state)

    def test_execution_status_answers_where_am_i(self):
        """B8 / review M7: one compact read says whether the execution is live, what to answer, and whether it landed."""
        execution = self.reserve_execution(self.plan_speech())
        before = self.cli("execution", "status", self.room, execution, "--as", "Codex")
        self.assertEqual((before["view"], before["execution"]["id"], before["execution"]["can_answer"]), ("current", execution, True))
        self.assertTrue(before["requests"] and all("read_scope" in item for item in before["requests"]))
        self.assertEqual(before["delivery"]["outcome"], "unknown")
        self.assertNotIn("rewound_executions", before)
        self.cli("message", "post", self.room, "--body", "状态测试回答", "--as", "Codex", "--execution", str(execution))
        after = self.cli("execution", "status", self.room, execution, "--as", "Codex")
        self.assertEqual((after["execution"]["can_answer"], after["delivery"]["outcome"]), (False, "accepted"))

    def test_message_retry_conflict_and_exact_original(self):
        """Same identifier replays, changed content conflicts, and reads remain exact."""
        turn = self.plan_speech()
        execution = self.reserve_execution(turn)
        args = ["message", "post", self.room, "--body", "@Antigravity 成本 &= #1\n原文", "--as", "Codex",
                "--submission-id", "retry-original", "--execution", str(execution)]
        first = self.cli(*args)
        repeated = self.cli(*args)
        self.assertTrue(repeated["duplicate"])
        self.assertEqual({**first["message"], "duplicate": True}, repeated["message"])
        original = self.cli("message", "view", self.room, first["message"]["id"])
        self.assertEqual(original["text"], "@Antigravity 成本 &= #1\n原文")
        found = self.cli("message", "list", self.room, "--submission-id", "retry-original")
        # The list leaves out empty fields to save the agent's output budget; everything else matches the exact read.
        self.assertEqual(found["messages"], [without_empty_fields(original)])
        self.assertEqual(self.cli("message", "list", self.room, "--submission-id", "unknown-result")["messages"], [])
        args[4] = "换了内容"
        self.assertEqual(self.rejected(args, 1)["http_status"], 409)

    def test_message_post_submits_only_as_the_caller(self):
        """There is no option to post under another author; a moderation note keeps its execution binding."""
        self.create_discussion_room()
        self.rejected(["message", "post", self.room, "--body", "替他人回答", "--as", "用户", "--author", "Claude",
                       "--submission-id", "no-relay"])
        note = self.cli("message", "post", self.room, "--body", "主持说明", "--kind", "moderation",
                        "--execution", 1, "--as", "Codex", "--submission-id", "moderator-note", "--dry-run")
        self.assertEqual((note["body"]["kind"], note["body"]["execution_id"]), ("moderation", 1))

    def test_files_stdin_unicode_and_quote_roundtrip(self):
        """BOM files and stdin preserve interior whitespace, quotes, and Unicode."""
        original = '中文 "引号" & <tag> $() `特殊字符`\n第二行🙂'
        file = Path(self.directory.name) / "正文 文件.txt"
        file.write_text(original, encoding="utf-8-sig")
        message = self.cli("message", "post", self.room, "--body-file", file, "--as", "用户",
                           "--submission-id", "utf8-file-01")["message"]
        self.assertNotIn("text", message)
        self.assertEqual(self.cli("message", "view", self.room, message["id"])["text"], original)
        reply = self.cli("message", "post", self.room, "--body-file", "-", "--as", "用户",
                         "--reply-to", message["id"], "--submission-id", "utf8-stdin-01", stdin=original)["message"]
        self.assertEqual(reply["reply_to"], message["id"])
        self.assertEqual(self.cli("message", "view", self.room, reply["id"])["text"], original)

    def test_body_file_header_carries_the_summary(self):
        """One draft holds summary and body; the header is removed from the body, and a second summary is refused."""
        draft = Path(self.directory.name) / "带摘要.md"
        draft.write_text("---\nsummary: 一句话结论\n---\n\n正文第一行\n---\n正文继续", encoding="utf-8")
        posted = self.cli("message", "post", self.room, "--body-file", draft, "--as", "用户",
                          "--submission-id", "header-summary-01")["message"]
        self.assertEqual(posted["summary"], "一句话结论")
        self.assertEqual(self.cli("message", "view", self.room, posted["id"])["text"], "正文第一行\n---\n正文继续")
        self.rejected(["message", "post", self.room, "--body-file", draft, "--summary", "另一句", "--as", "用户",
                       "--submission-id", "header-summary-02"])

    def test_draft_dispatch_reason_is_independent_of_summary(self):
        args = ["message", "post", self.room, "--body-file", "-", "--as", "用户", "--dry-run"]
        for header in ("dispatch_reason: 依据", "summary: 摘要\ndispatch_reason: 依据", "dispatch_reason: 依据\nsummary: 摘要"):
            with self.subTest(header=header):
                payload = self.cli(*args, stdin=f"---\n{header}\n---\n正文")["body"]
                self.assertEqual((payload["text"], payload["dispatch_reason"]), ("正文", "依据"))
                self.assertEqual(payload.get("summary"), "摘要" if "summary:" in header else None)
        draft = Path(self.directory.name) / "reason-length.md"
        draft.write_text("---\ndispatch_reason: " + "🧪" * 1001 + "\n---\n正文", encoding="utf-8")
        error = self.rejected(["message", "post", self.room, "--body-file", draft, "--as", "用户", "--dry-run"])
        self.assertIn("1000", error["message"])

    def test_explicit_site_overrides_environment_and_room_is_required(self):
        """No global current room or environment identity can redirect a write."""
        env = {"DISCUSS_URL": "http://127.0.0.1:1"}
        result = self.invoke(["room", "view", self.room, "--site", self.base], environment=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.invoke(["health"], environment={"DISCUSS_URL": self.base})
        self.assertEqual(result.returncode, 0, result.stderr)
        missing = self.invoke(["room", "view"])
        self.assertEqual(missing.returncode, 2)
        self.rejected(["message", "post", self.room, "--body", "不能猜身份", "--submission-id", "no-actor-01"])
        self.assertEqual(self.invoke(["health"]).returncode, 2)

    def test_access_file_supplies_its_own_site(self):
        """A delivered task's access file is enough to reach its site, so the AI need not guess --site."""
        access = self.room_access[self.room]["用户"]
        result = self.invoke(["room", "view", self.room, "--access-file", access])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["meta"]["site"], self.base)

    def test_cross_room_references_and_wrong_host_are_rejected(self):
        """The CLI retains server room and role checks rather than bypassing them."""
        message = self.cli("message", "post", self.room, "--body", "房间甲", "--as", "用户",
                           "--submission-id", "room-a-message")["message"]
        other = self.cli("room", "create", "--title", "房间乙", "--as", "Codex",
                         "--submission-id", str(uuid.uuid4()))["id"]
        self.rejected(["message", "view", other, message["id"]], 1)
        self.assertEqual(self.cli("message", "list", other, "--submission-id", "room-a-message")["messages"], [])
        self.rejected(["message", "post", other, "--body", "跨房间引用", "--reply-to", message["id"],
                       "--as", "Codex", "--submission-id", "bad-reference"], 1)
        self.rejected(["room", "update", self.room, "--focus", "错误操作者", "--as", "Antigravity"], 1)

    def test_creation_response_loss_recovers_without_overwriting_later_edits(self):
        """A committed but unacknowledged creation is found and replayed exactly once."""
        identifier = str(uuid.uuid4())
        arguments = ["room", "create", "--title", "首次建房", "--as", "Codex", "--submission-id", identifier,
                     "--access-file", str(Path(self.directory.name) / f"{identifier}.access.json")]
        parser, registry = discuss.build_parser()
        args = parser.parse_args(["--site", self.base, *arguments])
        original_send = discuss.send_request

        def lose_acknowledgement(plan, url, timeout, headers=None):
            original_send(plan, url, timeout, headers)
            raise discuss.CliError("响应丢失", 3, outcome="unknown")

        with patch.object(discuss, "send_request", side_effect=lose_acknowledgement) as sender:
            with self.assertRaises(discuss.CliError) as failure:
                discuss.run(args, registry)
        sender.assert_called_once()
        self.assertEqual(failure.exception.details["submission_id"], identifier)
        found = self.cli("room", "list", "--submission-id", identifier)["rooms"]
        self.assertEqual(len(found), 1)
        room = found[0]["id"]
        # Retry confirms the room and materializes member files before normal member operations.
        self.cli(*arguments)
        self.cli("room", "update", room, "--title", "后来修改", "--as", "Codex")
        replay = self.cli(*arguments)
        self.assertEqual((replay["id"], replay["title"], replay["duplicate"]),
                         (room, "后来修改", True))
        self.assertEqual(self.rejected([*arguments, "--goal", "不同建房请求"], 1)["http_status"], 409)
        self.assertEqual(self.cli("room", "list", "--submission-id", "unknown-room-request")["rooms"], [])

class AttachmentCacheTests(unittest.TestCase):
    def test_attachment_cache_copy_uses_a_short_stage_name(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, target = root / "source", root / ("x" * 255)
            source.write_bytes(b"room bytes")
            attachment_cache.cache_local_attachment(source, target, {
                "size": 10, "sha256": hashlib.sha256(b"room bytes").hexdigest(),
            })
            self.assertEqual(target.read_bytes(), b"room bytes")
            self.assertFalse(list(root.glob("*.part")))

    def test_task_download_falls_back_when_cache_is_unavailable(self):
        """Unavailable cache storage must not prevent a normal authorized download."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier = "a" * 32
            metadata = {"file_name": "file.txt", "size": 6, "sha256": hashlib.sha256(b"source").hexdigest()}
            content = f"/api/rooms/r/attachments/{identifier}/content"
            plan = discuss.RequestPlan(content, download_file="", task_attachment_directory=root)
            expected = {"path": str(root / identifier / "file.txt"), "size": 6}
            with (patch.object(discuss, "attachment_request", return_value=metadata),
                  patch.object(discuss, "room_attachment_cache", side_effect=discuss.CacheError("cache unavailable")),
                  patch.object(discuss, "send_prepared_request", return_value=expected) as download):
                result = discuss.send_request(plan, "http://127.0.0.1" + content, 1)
            self.assertEqual(result, expected)
            download.assert_called_once()
            self.assertEqual(plan.download_file, expected["path"])
            self.assertEqual(plan.download_metadata, metadata)

    def test_attachment_cache_disk_reserve_evicts_idle_and_charges_pending_remainders(self):
        """Disk pressure may evict below the LRU limit but must count unfinished concurrent writes."""
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder).resolve()
            root = home / "attachment-cache"
            root.mkdir()
            idle, active, incoming = ("a" * 32, "b" * 32, "c" * 32)
            for identifier in (idle, active):
                (root / identifier).mkdir()
            old = root / idle / "old"
            old.write_bytes(bytes(4))
            (root / active / "pending.part").write_bytes(bytes(5))
            with closing(attachment_cache.open_index(root)) as db, db:
                db.executemany("INSERT INTO entries VALUES (?,?,?,?,?,?)", [
                    (idle, "room", "old", 4, 1, 1),
                    (active, "room", "pending", 10, 2, 0),
                ])
            reserve = attachment_cache.DISK_RESERVE_MIN
            def disk(_root):
                return SimpleNamespace(total=reserve * 2, free=reserve + (5 if old.exists() else 9))
            with patch.object(attachment_cache.shutil, "disk_usage", side_effect=disk), attachment_cache.slot(root, active, 0):
                with self.assertRaises(attachment_cache.CacheError):
                    attachment_cache.get_cached_attachment(home, (incoming, "room"), {"file_name": "new", "size": 5},
                                                           lambda _path: self.fail("must not write below the disk reserve"))
                self.assertFalse(old.exists())
                self.assertTrue((root / active / "pending.part").exists())
                result = attachment_cache.get_cached_attachment(home, (incoming, "room"), {"file_name": "new", "size": 4},
                                                                lambda path: path.write_bytes(bytes(4)))
                self.assertEqual(Path(result["path"]).read_bytes(), bytes(4))

    def test_attachment_cache_reuse_hash_does_not_block_another_writer(self):
        """Attachment B finishes while attachment A is still hashing its cached bytes."""
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(2) as workers:
            home = Path(folder).resolve()
            metadata = {"file_name": "item", "size": 4, "sha256": hashlib.sha256(b"body").hexdigest()}
            hashing, resume = threading.Event(), threading.Event()
            verify = attachment_cache.cache_matches

            def put(identifier):
                return attachment_cache.get_cached_attachment(home, (identifier, "room"), metadata,
                                                                lambda path: path.write_bytes(b"body"))

            def slow_verify(path, size, digest):
                hashing.set()
                if not resume.wait(5):
                    raise TimeoutError("hash not resumed")
                return verify(path, size, digest)

            put("a" * 32)
            with patch.object(attachment_cache, "cache_matches", side_effect=slow_verify):
                first = workers.submit(put, "a" * 32)
                try:
                    self.assertTrue(hashing.wait(3))
                    self.assertTrue(Path(workers.submit(put, "b" * 32).result(timeout=2)["path"]).is_file())
                finally:
                    resume.set()
                self.assertTrue(first.result(timeout=2)["reused"])

    def test_attachment_projection_edits_do_not_modify_room_original(self):
        """A writable projection can dirty its cache inode, but not the room source."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier, lease = "a" * 32, "b" * 32
            original = root / "room-original"
            original.write_bytes(b"source")
            metadata = {"file_name": "file.txt", "size": 6, "sha256": hashlib.sha256(b"source").hexdigest()}
            marker = root / "attachment-cache" / ".leases" / lease
            marker.parent.mkdir(parents=True)
            marker.touch()
            def cache():
                return attachment_cache.get_cached_attachment(
                    root, (identifier, "room"), metadata,
                    lambda destination: attachment_cache.cache_local_attachment(original, destination, metadata),
                    lease=lease, original=original)
            plan = discuss.RequestPlan(f"/api/rooms/room/attachments/{identifier}/content",
                                       attachment_directory=str(root / "runtime"))
            projection = Path(discuss.project_cached_attachment(plan, metadata, cache())["path"])
            with projection.open("r+b") as member:
                member.write(b"edited")
            self.assertEqual(original.read_bytes(), b"source")
            recovered = cache()
            self.assertFalse(recovered["reused"])
            clean = Path(discuss.project_cached_attachment(plan, metadata, recovered)["path"])
            self.assertEqual(clean.read_bytes(), b"source")
            self.assertFalse(clean.samefile(original))

    def test_attachment_projection_falls_back_when_link_is_unavailable(self):
        """A denied or cross-volume hard link leaves the verified result usable."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier = "a" * 32
            source = root / "cached.txt"
            source.write_bytes(b"verified")
            plan = discuss.RequestPlan(f"/api/rooms/room/attachments/{identifier}/content",
                                       attachment_directory=str(root / "dl-7"))
            result = {"path": str(source), "cached": True}
            for error in (PermissionError(errno.EACCES, "denied"), OSError(errno.EXDEV, "cross-volume")):
                with self.subTest(error=error), patch.object(discuss.os, "link", side_effect=error):
                    for scope, warned in ((None, True), ({"read": [str(root)]}, False), ({"read": []}, True)):
                        plan.attachment_read_scope = scope
                        fallback = discuss.project_cached_attachment(plan, {"file_name": "file.txt"}, result)
                        self.assertEqual(fallback["path"], result["path"])
                        self.assertEqual("--dest" in fallback.get("note", ""), warned)
                    plan.attachment_read_scope = None
            self.assertFalse((root / "dl-7" / identifier / "file.txt").exists())

    def test_attachment_projection_reuses_a_concurrent_link(self):
        """If another download wins the creation race, use its verified link."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier = "a" * 32
            source = root / "cached.txt"
            source.write_bytes(b"verified")
            plan = discuss.RequestPlan(f"/api/rooms/room/attachments/{identifier}/content",
                                       attachment_directory=str(root / "dl-7"))
            link = os.link

            def concurrent_link(origin, destination):
                link(origin, destination)
                raise FileExistsError(errno.EEXIST, "already linked")

            with patch.object(discuss.os, "link", side_effect=concurrent_link):
                result = discuss.project_cached_attachment(plan, {"file_name": "file.txt"}, {"path": str(source)})
            self.assertEqual(Path(result["path"]), root / "dl-7" / identifier / "file.txt")
            self.assertTrue(Path(result["path"]).samefile(source))
            self.assertTrue(result["reused"])

    def test_attachment_projection_keeps_stale_link_if_atomic_replacement_fails(self):
        """A failed replacement does not remove the old path or leak a temporary link."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier = "a" * 32
            source = root / "cached.txt"
            source.write_bytes(b"verified")
            plan = discuss.RequestPlan(f"/api/rooms/room/attachments/{identifier}/content",
                                       attachment_directory=str(root / "dl-7"))
            target = root / "dl-7" / identifier / "file.txt"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"stale")

            def deny_replace(temporary, destination):
                self.assertEqual(destination.read_bytes(), b"stale")
                self.assertTrue(temporary.samefile(source))
                raise PermissionError(errno.EACCES, "destination busy")

            with patch.object(discuss.os, "replace", side_effect=deny_replace) as replace:
                result = discuss.project_cached_attachment(plan, {"file_name": "file.txt"}, {"path": str(source)})
            replace.assert_called_once()
            self.assertEqual(result["path"], str(source))
            self.assertEqual(target.read_bytes(), b"stale")
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_attachment_projection_does_not_follow_redirected_paths(self):
        """Neither a redirected projection root nor its attachment subfolder can receive a link."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier = "a" * 32
            outside = root / "outside"
            outside.mkdir()
            source = root / "cached.txt"
            source.write_bytes(b"verified")
            result = {"path": str(source), "cached": True}
            for path in (root / "dl-7", root / "dl-8" / identifier):
                path.parent.mkdir(exist_ok=True)
                try:
                    path.symlink_to(outside, target_is_directory=True)
                except OSError as error:
                    if getattr(error, "winerror", None) != 1314:
                        raise
                    subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(path), str(outside)],
                                   check=True, capture_output=True)
                projection = path if path.parent == root else path.parent
                plan = discuss.RequestPlan(f"/api/rooms/room/attachments/{identifier}/content",
                                           attachment_directory=str(projection))
                fallback = discuss.project_cached_attachment(plan, {"file_name": "file.txt"}, result)
                self.assertEqual(fallback["path"], result["path"])
                self.assertIn("--dest", fallback.get("note", ""))
                self.assertEqual(list(outside.iterdir()), [])

    def test_attachment_cache_reloads_a_stale_site_address_or_port(self):
        """An ID is no longer reusable when the authorized source changes, but can be downloaded again."""
        with tempfile.TemporaryDirectory() as folder:
            identifier = "a" * 32
            metadata = {"file_name": "sample.bin", "size": 4, "storage": "object"}

            def fetch(site, content):
                source = attachment_cache.source_key(site, "room", metadata)
                return attachment_cache.get_cached_attachment(folder, (identifier, source), metadata,
                                                               lambda path: path.write_bytes(content))

            first = fetch("http://127.0.0.1:8765", b"old1")
            newer = fetch("http://127.0.0.1:8766", b"new2")
            self.assertFalse(newer["reused"])
            self.assertEqual(newer["path"], first["path"])
            self.assertEqual(Path(newer["path"]).read_bytes(), b"new2")
            self.assertTrue(fetch("http://localhost:8766", b"bad!").get("reused"))

    def test_attachment_cache_clear_skips_active_tasks_and_in_progress_parts(self):
        """Clear only owned cache entries that are not in use, accounting for bytes actually present."""
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder).resolve()
            root = home / "attachment-cache"
            marker = root / ".leases" / ("f" * 32)
            marker.parent.mkdir(parents=True)
            marker.touch()
            metadata = {"file_name": "data.bin", "size": 4, "storage": "object"}
            pinned = attachment_cache.get_cached_attachment(home, ("a" * 32, "site"), metadata,
                                                           lambda path: path.write_bytes(b"hold"), lease=marker.name)
            unpinned = attachment_cache.get_cached_attachment(home, ("b" * 32, "site"), metadata,
                                                             lambda path: path.write_bytes(b"free"))
            active = "c" * 32
            with attachment_cache.slot(root, active, 0):
                staged = root / active / "data.bin.part"
                staged.parent.mkdir()
                staged.write_bytes(b"in")
                self.assertEqual(attachment_cache.cache_inventory(home)["bytes"], 10)
                result = attachment_cache.cache_inventory(home, clear=True)
                self.assertEqual((result["bytes"], result["freed_bytes"], result["cleared"], result["skipped"]), (6, 4, 1, 2))
                self.assertTrue(staged.exists())
            self.assertTrue(Path(pinned["path"]).exists())
            self.assertFalse(Path(unpinned["path"]).exists())
            marker.unlink()
            self.assertEqual(attachment_cache.cache_inventory(home, clear=True)["freed_bytes"], 6)
            self.assertEqual(attachment_cache.cache_inventory(home)["files"], 0)

    def test_attachment_cache_evicts_least_recent_unpinned_attachment(self):
        """Reserve within the limit, preserving a live task's exact cache entry."""
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder).resolve()
            marker = home / "attachment-cache" / ".leases" / ("f" * 32)
            marker.parent.mkdir(parents=True)
            marker.touch()
            metadata = {"file_name": "资料.dat", "size": 4, "storage": "object"}

            def put(identifier, lease=None, site="site"):
                return attachment_cache.get_cached_attachment(home, (identifier * 32, site), metadata,
                                                            lambda path: path.write_bytes(b"data"), lease=lease, limit=8)

            first = put("a", marker.name)
            second = put("b")
            third = put("c")
            self.assertTrue(Path(first["path"]).exists())
            self.assertFalse(Path(second["path"]).exists())
            self.assertTrue(put("c")["reused"])
            with self.assertRaises(attachment_cache.CacheError):
                put("a", site="different site")
            marker.unlink()
            put("d")
            self.assertFalse(Path(first["path"]).exists())
            self.assertTrue(Path(third["path"]).exists())

    def test_attachment_cache_recovers_from_interrupted_transfer(self):
        """Do not expose an interrupted object as an existing attachment."""
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder).resolve()
            identity = ("a" * 32, "site")
            metadata = {"file_name": "资料.dat", "size": 4, "storage": "object"}
            destination = home / "attachment-cache" / identity[0] / metadata["file_name"]

            def interrupted(path):
                path.with_suffix(".dat.part").write_bytes(b"da")
                raise KeyboardInterrupt

            with self.assertRaises(KeyboardInterrupt):
                attachment_cache.get_cached_attachment(home, identity, metadata, interrupted)
            self.assertFalse(destination.exists())
            with patch.object(discuss, "build_opener") as opener:
                response = opener.return_value.open.return_value.__enter__.return_value
                response.read.side_effect = [b"data", b""]
                download = lambda path: discuss.download_object_attachment(path, {"url": "https://cos.invalid/object", "size": 4}, 1)
                recovered = attachment_cache.get_cached_attachment(home, identity, metadata, download)
            self.assertFalse(recovered["reused"])
            self.assertEqual(destination.read_bytes(), b"data")
            self.assertFalse(destination.with_suffix(".dat.part").exists())


class ProactiveAccessTests(unittest.TestCase):
    def test_a_taken_over_member_is_pointed_at_its_proactive_credential(self):
        """The refusal of an old manual credential names the local file the service wrote for proactive messages."""
        with tempfile.TemporaryDirectory() as home:
            config = Path(home, "launches", "a", "config.json")
            folder = Path(home, "launches", "a", "runtime", "members", discuss.hashlib.sha256("Claude-2".encode()).hexdigest()[:16])
            folder.mkdir(parents=True)
            Path(folder, "proactive.access.json").write_text("{}", encoding="utf-8")
            config.write_text(json.dumps({"site": "http://127.0.0.1:8765", "room": "r1", "data_directory": str(config.parent / "runtime")}), encoding="utf-8")
            Path(home, "rooms.json").write_text(json.dumps({"configs": [str(config)]}), encoding="utf-8")
            with patch.dict(os.environ, {"DISCUSS_SERVICE_HOME": home}):
                hint = discuss.proactive_hint("http://127.0.0.1:8765/api/rooms/r1/messages", "/api/rooms/r1/messages", "Claude-2")
                self.assertIn(f"--access-file {Path(folder, 'proactive.access.json').resolve()}", hint)
                self.assertIn("找不到", discuss.proactive_hint("http://127.0.0.1:8765/api/rooms/r2/messages", "/api/rooms/r2/messages", "Claude-2"))


class CliContractTests(unittest.TestCase):
    """Prove offline behavior, no implicit retries, and deterministic failure output."""

    def parse(self, arguments):
        """Return parsed arguments and the live command registry."""
        parser, registry = discuss.build_parser()
        return parser.parse_args(arguments), registry

    def test_steward_dispatches_sends_only_its_own_sites_member_credential(self):
        """Keep the exception narrow: the selected record filter is not the credential's room."""
        site = "http://127.0.0.1:9876"
        credential = {"site": site, "room": "steward", "member": "Codex", "token": "m" * 32, "steward": True}
        args, registry = self.parse(["--site", site, "room", "dispatches", "--room", "project", "--view", "chains"])
        with patch.dict(os.environ, {"DISCUSS_ACCESS": json.dumps(credential)}, clear=True):
            with patch.object(discuss, "send_request", return_value={"records": [], "next_after": None}) as send:
                self.assertTrue(discuss.run(args, registry)["ok"])
                plan, url, _, headers = send.call_args.args
                self.assertEqual((plan.method, plan.path), ("GET", "/api/dispatches"))
                self.assertIn("room=project", url)
                self.assertEqual(headers["X-Discussion-Token"], credential["token"])
                with self.assertRaises(discuss.CliError):
                    discuss.access_headers(args, "https://other.example", plan.path)
                with self.assertRaises(discuss.CliError):
                    discuss.access_headers(args, site, plan.path, "POST")
        credential.pop("steward")
        with patch.dict(os.environ, {"DISCUSS_ACCESS": json.dumps(credential)}, clear=True):
            with self.assertRaises(discuss.CliError):
                discuss.run(args, registry)

    def test_external_attachment_download_is_rejected_before_relaying(self):
        """An external member receives a localized refusal without asking the host for a link."""
        plan = discuss.RequestPlan("/api/rooms/abcdef123456/attachments/" + "a" * 32 + "/content",
                                   download_file="large.zip")
        with patch.dict(os.environ, {"CODISCUSS_LANG": "en"}), patch("runner.discuss.subprocess.run") as proxy:
            with self.assertRaisesRegex(discuss.CliError, "External members cannot upload or download attachments"):
                discuss.external_send(plan, {}, 1)
        proxy.assert_not_called()

    def test_object_attachment_long_name_uses_an_independent_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(discuss, "build_opener") as opener:
            destination = Path(directory) / ("x" * 255)
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.side_effect = [b"download", b""]
            result = discuss.download_object_attachment(destination, {"url": "https://cos.invalid/file", "size": 8}, 3)
            self.assertEqual(result["size"], 8)
            self.assertEqual(destination.read_bytes(), b"download")
            self.assertEqual(list(destination.parent.iterdir()), [destination])

    def test_object_attachment_interruption_never_exposes_the_destination(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(discuss, "build_opener") as opener:
            dest = Path(directory) / "attachment.txt"
            response = opener.return_value.open.return_value.__enter__.return_value

            def interrupted(_size):
                self.assertEqual(len(list(dest.parent.glob(".*.part"))), 1)
                self.assertFalse(dest.exists())
                if response.read.call_count == 1:
                    return b"first chunk"
                raise KeyboardInterrupt

            response.read.side_effect = interrupted
            with self.assertRaises(KeyboardInterrupt):
                discuss.download_object_attachment(dest, {"url": "https://cos.invalid/file", "size": 20}, 3)
            self.assertFalse(dest.exists())
            self.assertFalse(list(dest.parent.glob(".*.part")))

    def test_object_attachment_transfers_stream_to_cos_without_room_credentials(self):
        """Reserve/complete with the room credential, but send bytes only to the supplied COS endpoint."""
        identifier = "a" * 32
        path = "/api/rooms/abcdef123456/attachments"
        content = b"a" * (1024 * 1024 + 9)
        calls = []

        class StorageStub(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def reply(self, value, status=200):
                body = json.dumps(value).encode() if isinstance(value, dict) else value
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                calls.append((self.path, self.headers.get("X-Discussion-Token"), None))
                routes = {
                    "/api/attachment-limit": {"limit_mib": 2, "object_storage_enabled": True, "object_storage_threshold_mib": 1},
                    f"{path}/{identifier}": {"id": identifier, "storage": "object"},
                    f"{path}/{identifier}/content?link=1": {"url": base + "/cos?signature=stub", "size": len(content)},
                    "/cos?signature=stub": content,
                    "/short": content[:1024],
                }
                self.reply(routes[self.path])

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                calls.append((self.path, self.headers.get("X-Discussion-Token"), body))
                if self.path == path + "/object":
                    self.reply({"attachment": {"id": identifier, "stored": False}, "upload": {
                        "url": base + "/cos", "fields": {"key": "stub-key", "policy": "stub-policy", "Content-Type": "text/plain"},
                    }})
                else:
                    self.reply({"attachment": {"id": identifier, "stored": True}})

        with ExitStack() as cleanup:
            server = ThreadingHTTPServer(("127.0.0.1", 0), StorageStub)
            server.daemon_threads = False
            folder = tempfile.TemporaryDirectory()
            cleanup.callback(folder.cleanup)
            cleanup.callback(server.server_close)
            base = f"http://127.0.0.1:{server.server_port}"
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": SERVER_POLL_SECONDS}, daemon=True)
            thread.start()
            cleanup.callback(thread.join)
            cleanup.callback(server.shutdown)
            source, dest = Path(folder.name) / "source.txt", Path(folder.name) / "dest.txt"
            source.write_bytes(content)
            stale = dest.with_name(dest.name + ".part")
            stale.write_bytes(b"interrupted download")
            headers = {"X-Discussion-Token": "fixture-token"}
            upload = discuss.RequestPlan(path, "POST", params={"actor": "用户", "file_name": source.name,
                "submission_id": "test-object"}, upload_file=str(source))
            download = discuss.RequestPlan(f"{path}/{identifier}/content", download_file=str(dest))
            self.assertTrue(discuss.send_request(upload, base + path, 3, headers)["attachment"]["stored"])
            self.assertEqual(discuss.send_request(download, base + download.path, 3, headers)["sha256"], "")
            self.assertEqual(dest.read_bytes(), content)
            self.assertEqual(stale.read_bytes(), b"interrupted download")
            partial = dest.with_suffix(".partial")
            with self.assertRaises(discuss.CliError):
                discuss.download_object_attachment(partial, {"url": base + "/short", "size": len(content)}, 3)
            self.assertFalse(partial.exists())
            self.assertFalse(list(dest.parent.glob(".*.part")))
        self.assertEqual([token for _, token, _ in calls], [
            "fixture-token", "fixture-token", None, "fixture-token", "fixture-token", "fixture-token", None, None])
        self.assertEqual(json.loads(calls[1][2]), {"actor": "用户", "file_name": "source.txt",
            "submission_id": "test-object", "size": len(content), "content_type": "text/plain"})
        self.assertRegex(calls[2][2][:400], rb'(?s)name="key".+stub-key.+name="policy".+stub-policy.+name="file"')
        self.assertIn(content, calls[2][2])
        self.assertEqual(calls[3][0], f"{path}/{identifier}/complete")

    def test_an_ordinary_download_works_after_lowering_the_upload_limit(self):
        """A previously accepted local file remains downloadable under a lower upload cap."""
        identifier = "a" * 32
        path = f"/api/rooms/abcdef123456/attachments/{identifier}"
        content = b"x" * (1024 * 1024 + 1)
        metadata = io.BytesIO(b'{"storage":null}')
        original = io.BytesIO(content)
        for response in (metadata, original):
            response.headers = {}
        with tempfile.TemporaryDirectory() as folder, patch.object(discuss, "build_opener") as opener:
            opener.return_value.open.side_effect = [metadata, original]
            dest = Path(folder) / "previously-accepted.bin"
            plan = discuss.RequestPlan(path + "/content", params={"download": "1"}, download_file=str(dest))
            with patch.dict(discuss.ATTACHMENT_POLICY, {"default_mib": 1}):
                self.assertEqual(discuss.send_request(plan, "https://room.test" + plan.path, 3)["size"], len(content))
            self.assertEqual(dest.read_bytes(), content)

    def test_cleared_object_attachment_is_reported_before_requesting_a_link(self):
        """Show the localized deletion error without contacting COS or writing a file."""
        path = f"/api/rooms/abcdef123456/attachments/{'a' * 32}/content"
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder) / "expired.bin"
            plan = discuss.RequestPlan(path, download_file=str(dest))
            for language, expected in (("zh-CN", "已删除"), ("en", "Deleted")):
                with self.subTest(language=language), patch.dict(os.environ, {"CODISCUSS_LANG": language}), \
                        patch.object(discuss, "attachment_request", return_value={
                            "storage": "object", "expires_at": "2000-11-28T00:00:00Z", "cleared_at": "2000-11-27T00:00:00Z",
                        }) as request:
                    with self.assertRaises(discuss.CliError) as caught:
                        discuss.send_request(plan, "https://room.test" + path, 3)
                    self.assertEqual(str(caught.exception), expected)
                    self.assertEqual(caught.exception.details["http_status"], 410)
                    self.assertEqual(request.call_args.args[0].path, path.removesuffix("/content"))
                    request.assert_called_once()
            self.assertFalse(dest.exists())

    def test_expired_object_attachment_stops_cached_and_explicit_downloads(self):
        """Show expiry before requesting bytes or reusing an existing copy."""
        path = f"/api/rooms/abcdef123456/attachments/{'a' * 32}/content"
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder) / "expired.bin"
            dest.write_bytes(b"existing")
            for cleared_at in (None, "2000-11-29T00:00:00Z"):
                meta = {"storage": "object", "expires_at": "2000-11-28T00:00:00+00:00", "cleared_at": cleared_at, "size": 8}
                for target, language, expected in (("", "zh-CN", "临时文件已过期"), (str(dest), "en", "The temporary file has expired")):
                    with self.subTest(cleared_at=cleared_at, target=target), patch.dict(os.environ, {"CODISCUSS_LANG": language}), \
                            patch.object(discuss, "attachment_request", return_value=meta) as request:
                        plan = discuss.RequestPlan(path, download_file=target)
                        with self.assertRaises(discuss.CliError) as caught:
                            discuss.send_request(plan, "https://room.test" + path, 3)
                        self.assertEqual(str(caught.exception), expected)
                        self.assertEqual(caught.exception.details["http_status"], 410)
                        self.assertEqual(request.call_args.args[0].path, path.removesuffix("/content"))
                        request.assert_called_once()
            self.assertEqual(dest.read_bytes(), b"existing")

    def test_room_and_state_reads_keep_the_reason_a_field_was_withheld(self):
        """必 4: `field_notes` from the service survives the CLI projection, so hidden is not shown as empty."""
        notes = {"state_text": {"reason": "reading_boundary", "request_read_until": 3}}
        value = {"id": "r1", "phase": "initial", "state_text": "", "state_until": 9, "field_notes": notes}
        for view in ("overview", "state"):
            plan = discuss.RequestPlan("/api/rooms/r1", view=view)
            self.assertEqual(discuss.project_result(value, plan, "http://x")["field_notes"], notes)

    def test_message_post_help_shows_a_member_only_what_it_can_use(self):
        """B6 / coverage item 7: plain --help folds the host's dispatch options; --help-host and schema keep them."""
        member = subprocess.run([sys.executable, str(ROOT / "runner" / "discuss.py"), "message", "post", "--help"],
                                capture_output=True, text=True, encoding="utf-8", timeout=20)
        host = subprocess.run([sys.executable, str(ROOT / "runner" / "discuss.py"), "message", "post", "--help-host"],
                              capture_output=True, text=True, encoding="utf-8", timeout=20)
        self.assertEqual((member.returncode, host.returncode), (0, 0))
        for option in ("--sequential", "--next-review", "--keep-working", "--with"):
            self.assertNotIn(option, member.stdout)
            self.assertIn(option, host.stdout)
        self.assertIn("--help-host", member.stdout)
        self.assertIn("--body-file", member.stdout)
        args, registry = self.parse(["schema", "message", "post"])
        fields = {item["flags"][0]: item for item in discuss.run(args, registry)["data"]["arguments"] if item["flags"]}
        self.assertEqual((fields["--sequential"]["role"], "role" in fields["--to"]), ("host", False))
        self.assertTrue(fields["--sequential"]["help"])

    def test_help_and_schema_work_without_network(self):
        """Schema is generated from real flags, including required operator and body alternatives."""
        args, registry = self.parse(["schema", "message", "post"])
        with patch.object(discuss, "build_opener") as opener:
            schema = discuss.run(args, registry)["data"]
        opener.assert_not_called()
        # `--as` is required only without a bound credential, and schema says exactly that.
        actor = next(item for item in schema["arguments"] if item["name"] == "actor")
        self.assertEqual((actor["required"], actor["required_unless_credential"]), (False, True))
        self.assertEqual(schema["exclusive_groups"][0]["one_of"], ["body", "body_file"])
        args, _ = self.parse(["message", "group-plan", "room", "12"])
        plan = discuss.plan_message(args)
        self.assertEqual(plan.path, "/api/rooms/room/recommendations/12")
        args, _ = self.parse(["state", "decision", "room", "15"])
        self.assertEqual(discuss.plan_state(args).path, "/api/rooms/room/scheduler-decisions/15")
        args, _ = self.parse(["review", "roster", "room"])
        self.assertEqual(discuss.plan_review(args).path, "/api/rooms/room/reviews/roster")
        args, _ = self.parse(["message", "post", "room", "--as", "Claude", "--body", "实现", "--submission-id", "review-test-123",
                              "--to", "Antigravity", "--next-review", "Codex", "--review-scope", "功能", "--review-roster", "revision"])
        plan = discuss.plan_message(args)
        self.assertEqual((plan.body["next_review"], plan.body["review_scope"], plan.body["review_roster"]), ("Codex", "功能", "revision"))
        args, _ = self.parse(["message", "post", "room", "--as", "Claude", "--body", "接力", "--submission-id", "relay-test-123",
                              "--to", "写手", "--to", "人物", "--with", "设定", "--sequential", "--loop"])
        plan = discuss.plan_message(args)
        self.assertEqual((plan.body["to"], plan.body["parallel"]), (["写手", "人物", "设定"], [["人物", "设定"]]))
        args, _ = self.parse(["message", "post", "room", "--as", "Claude", "--body", "派活", "--submission-id", "detach-test-123",
                              "--to", "人物", "--to", "设定", "--detach", "记录员"])
        self.assertEqual(discuss.plan_message(args).body["detach"], ["记录员"])
        args, _ = self.parse(["member", "review-capability", "room", "7"])
        self.assertEqual(discuss.plan_member(args).path, "/api/rooms/room/members/7/review-capability")

    def test_dry_run_never_requests_even_for_unknown_rooms(self):
        """Previews are entirely offline and make no claim of server validation."""
        args, registry = self.parse(["message", "post", "unknown", "--as", "Codex", "--body", "预览",
                                     "--submission-id", "preview-001", "--site", "https://example.org", "--dry-run"])
        with patch.object(discuss, "build_opener") as opener:
            result = discuss.run(args, registry)
        opener.assert_not_called()
        self.assertTrue(result["meta"]["dry_run"])
        self.assertEqual(result["data"]["body"]["submission_id"], "preview-001")

    def test_write_network_failure_does_not_retry_and_keeps_replay_id(self):
        """Ambiguous failures report the original request ID and exactly one attempt."""
        args, registry = self.parse(["message", "post", "room", "--as", "Codex", "--body", "原文",
                                     "--submission-id", "uncertain-001", "--site", "https://example.org"])
        with patch.object(discuss, "build_opener") as opener:
            opener.return_value.open.side_effect = URLError("connection dropped")
            with self.assertRaises(discuss.CliError) as failure:
                discuss.run(args, registry)
        opener.return_value.open.assert_called_once()
        self.assertEqual(failure.exception.code, 3)
        self.assertEqual(failure.exception.details["outcome"], "unknown")
        self.assertEqual(failure.exception.details["submission_id"], "uncertain-001")

    def test_refused_connection_is_retried_until_the_site_answers(self):
        """Nothing reached the site while it restarts, so the same write is sent again within the window."""
        plan = discuss.RequestPlan("/api/rooms/x/messages", "POST", {"submission_id": "refused-001"})
        accepted = io.BytesIO(b'{"ok": true, "data": {"id": 1}}')
        accepted.headers = {"Content-Type": "application/json"}
        with patch.object(discuss, "build_opener") as opener, patch.object(discuss.time, "sleep") as sleep:
            opener.return_value.open.side_effect = [URLError(ConnectionRefusedError(111, "refused")), ConnectionRefusedError(111, "refused"), accepted]
            result = discuss.send_request(plan, "https://example.org/api", 1)
        self.assertEqual(opener.return_value.open.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(result["data"]["id"], 1)

    def test_refused_connection_gives_up_after_the_window(self):
        """A site that stays down is reported once the window passes, not retried forever."""
        plan = discuss.RequestPlan("/api/rooms/x/messages", "POST", {"submission_id": "refused-002"})
        clock = iter([0, 0, 20])
        with patch.object(discuss, "build_opener") as opener, patch.object(discuss.time, "sleep"), \
                patch.object(discuss.time, "monotonic", side_effect=lambda: next(clock)):
            opener.return_value.open.side_effect = URLError(ConnectionRefusedError(111, "refused"))
            with self.assertRaises(discuss.CliError) as failure:
                discuss.send_request(plan, "https://example.org/api", 1)
        self.assertEqual(opener.return_value.open.call_count, 2)
        self.assertEqual(failure.exception.code, 3)

    def test_http_server_failure_is_uncertain_and_not_replayed(self):
        """A server error after POST cannot be advertised as definitely not saved."""
        plan = discuss.RequestPlan("/api/rooms/x/messages", "POST", {"submission_id": "server-001"})
        error = HTTPError("https://example.org/api", 502, "bad gateway", {}, io.BytesIO(b"bad gateway"))
        with patch.object(discuss, "build_opener") as opener:
            opener.return_value.open.side_effect = error
            with self.assertRaises(discuss.CliError) as failure:
                discuss.send_request(plan, error.url, 1)
        opener.return_value.open.assert_called_once()
        self.assertEqual(failure.exception.details["outcome"], "unknown")

    def test_redirects_are_not_followed(self):
        """A redirect must not send the body elsewhere or downgrade POST to GET."""
        self.assertIsNone(discuss.NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.org"))

    def test_malformed_success_response_is_not_success(self):
        """HTML challenge pages and unexpected JSON are not treated as accepted writes."""
        for body in (b"<html>challenge</html>", b"[]"):
            response = io.BytesIO(body)
            with self.assertRaises(discuss.CliError) as failure:
                discuss.decode_response(response, discuss.RequestPlan("/api/rooms", "POST", {}))
            self.assertEqual(failure.exception.details["outcome"], "unknown")

    def test_invalid_inputs_fail_before_network(self):
        """Invalid targets, ambiguous stdin, raw GET bodies, and empty updates fail locally."""
        commands = [
            ["api", "https://other.org/api/rooms"], ["api", "/api/../private"],
            ["api", "/api/rooms", "--input", "-"], ["api", "/api/rooms", "--method", "POST"],
            ["room", "update", "room", "--as", "Codex"],
            ["room", "create", "--title-file", "-", "--goal-file", "-", "--as", "Codex", "--submission-id", "invalid-stdin"],
            ["room", "create", "--title", "缺少提交编号", "--as", "Codex"],
            ["health", "--dry-run"], ["health", "--timeout", "nan"],
        ]
        with patch.object(discuss, "build_opener") as opener:
            for command in commands:
                with self.subTest(command=command), self.assertRaises(discuss.CliError):
                    args, registry = self.parse(["--site", "https://example.org", *command])
                    discuss.run(args, registry)
        opener.assert_not_called()


if __name__ == "__main__":
    unittest.main()
