"""Validate the room, request, and workspace behind a MOSS group delegation."""

import hashlib
import json
import time
from pathlib import Path

from .free_room import lease_expired, relay_execution_roots, relay_provenance, require_member
from .runtime import require_owner
from .texts import Text


WINDOW_TOKEN_HEADER = "X-Discussion-Window-Token"


def delegation_directory(home, window, submission, requested):
    """Rebuild the per-room sandbox using the runner account's own workspace setting."""
    if home is None:
        raise PermissionError(Text("该站点没有可校验的群委托工作区"))
    settings_file = home / "local-settings.json"
    settings = json.loads(settings_file.read_text(encoding="utf-8-sig")) if settings_file.exists() else {}
    configured = settings.get("workspace")
    workspace = Path(configured) if isinstance(configured, str) and Path(configured).is_absolute() else Path(f"{home.resolve()}-workspace")
    window_key = hashlib.sha256(f"{window['channel']}:{window['chat_id']}".encode()).hexdigest()
    root = workspace.resolve() / "steward-windows" / window_key / "work" / submission
    if requested is not None and (not isinstance(requested, str) or not Path(requested).is_absolute()):
        raise ValueError(Text("群委托工作目录须在本任务的专用目录内"))
    path = Path(requested) if requested is not None else root
    try:
        resolved = path.resolve()
        if root.resolve() == root and resolved.is_relative_to(root):
            return str(resolved)
    except (OSError, RuntimeError, ValueError):
        pass
    raise PermissionError(Text("群委托工作目录须在本任务的专用目录内"))


def execution_roots(connection, room_id, member_id, execution_id, *, request_ids=None):
    """Resolve each execution request to verified roots, following question answers back to the work they resume."""
    roots = []
    for row in relay_execution_roots(connection, room_id, member_id, execution_id, request_ids=request_ids):
        owner = row["external_owner"]
        if owner is None and row["relay_kind"] in ("steward", "steward_private"):
            owner = int(row["origin"] == "owner")
        if (owner is None and row["origin"] is None and row["author"] == "用户"
                and row["source"] not in ("guest", "system", "external")
                and row["template"] not in ("steward_scheduled", "steward_proactive")):
            owner = 1
        if row["withdrawn"]:
            owner = None
        elif owner is not None and row["report"]:
            owner = 0
        roots.append({**row, "owner": owner})
    return sorted(roots, key=lambda item: (item["root"], item["message_id"]), reverse=True)


def tag_requests(connection, room_id, requests):
    """Project the current instruction and the verified delegation roots independently."""
    grouped = {}
    for root in execution_roots(connection, room_id, None, None, request_ids=[item["id"] for item in requests]):
        grouped.setdefault(root["request_id"], []).append(root)
    for request in requests:
        roots = grouped.get(request["id"], [])
        request["owner_instruction"] = bool(roots) and all(
            root["root"] == request["message_id"] and root["owner"] == 1 and root["external_owner"] is None
            and root["source"] == "user" and root["origin"] is None and not root["question_message"]
            and root["purpose"] not in ("notice", "followup", "keep_working") for root in roots)
        eligible = [root for root in roots if root["owner"] is not None]
        external = [root for root in eligible if root["external_owner"] is not None]
        guests = [root for root in external if root["external_owner"] == 0]
        request["group_source"] = ({
            "owner": owner_execution(connection, room_id, None, None, roots),
            "guest": bool(guests),
            "external_message_id": (guests or external)[0]["root"] if external else None,
        } if eligible and all(root["purpose"] != "notice" for root in roots) else None)


def channel_pending(connection, room_id):
    """Route each pending answer by its whole batch, preferring a real group message."""
    pending = [dict(row) for row in connection.execute("""SELECT o.message_id,o.channel
        FROM moss_channel_out o JOIN messages m ON m.id=o.message_id WHERE m.room_id=? AND o.state='pending'
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals WHERE message_id=m.id) ORDER BY m.id""", (room_id,))]
    if not pending:
        return []
    requests = [dict(row) for row in connection.execute("""SELECT id,message_id,answer_id FROM member_requests
        WHERE room_id=? AND answer_id IN (SELECT value FROM json_each(?)) ORDER BY message_id""",
        (room_id, json.dumps([item["message_id"] for item in pending])))]
    tag_requests(connection, room_id, requests)
    for item in pending:
        batch = [request for request in requests if request["answer_id"] == item["message_id"]]
        external = [request["group_source"]["external_message_id"] for request in batch
                    if request["group_source"] and request["group_source"]["external_message_id"]]
        item["request_id"] = min(external) if external else batch[0]["message_id"] if batch else None
        item["owner_instruction"] = int(bool(batch) and all(request["owner_instruction"] for request in batch))
    return pending


def owner_execution(connection, room_id, member_id, execution_id, roots):
    """Require every source to be verified owner work, and exclude mixed chains or returned notices."""
    return bool(roots and all(root["owner"] == 1 for root in roots)
                and relay_provenance(connection, room_id, member_id, execution_id, roots)[1] == "owner")


def question_owner_origin(connection, room_id, question):
    """A group question reply inherits ownership from the execution that asked, not the account that answered."""
    if not question["execution_id"]:
        return False
    asker, execution = question["asker_id"], question["execution_id"]
    return owner_execution(connection, room_id, asker, execution, execution_roots(connection, room_id, asker, execution))


def delegation_source(connection, payload, owner, acting):
    """Bind the child to a group host and a verified source message in its execution."""
    room_id, execution = payload.get("source_window_id"), payload.get("execution_id")
    message = payload.get("source_message_id")
    if not isinstance(room_id, str) or type(execution) is not int or not 0 < execution <= 2**63 - 1:
        raise ValueError(Text("群委托须指定来源窗口和执行编号"))
    if message is not None and (type(message) is not int or not 0 < message <= 2**63 - 1):
        raise ValueError(Text("群委托来源须为本次执行中的群消息"))
    require_owner(connection, room_id, owner)
    host = require_member(connection, room_id, acting)
    window = connection.execute("""SELECT w.channel,w.chat_id FROM moss_windows w JOIN room_directory d ON d.room_id=w.room_id
        WHERE w.room_id=? AND d.system_kind='steward_group' AND d.archived=0""", (room_id,)).fetchone()
    if not window or host["role"] != "host":
        raise PermissionError(Text("只有活动群窗口的主持人可以委托"))
    roots = execution_roots(connection, room_id, host["id"], execution) if active_execution(connection, host, execution) else []
    origin = next((root for root in roots if root["status"] == "delivering" and root["owner"] is not None
                   and (message is None or message in (root["root"], root["message_id"]))), None)
    if not origin:
        raise PermissionError(Text("群委托来源须为本次执行中的群消息"))
    return {"source_window_id": room_id, "source_message_id": message or origin["root"], **dict(window),
            "host": host["name"], "owner": origin["owner"] == 1 and owner_execution(connection, room_id, host["id"], execution, roots)}


def active_execution(connection, host, execution):
    """Confirm that the execution still belongs to this host and can act."""
    if type(execution) is not int or not 0 < execution <= 2**63 - 1:
        return False
    row = connection.execute("""SELECT e.lease_until FROM member_executions e WHERE e.id=? AND e.room_id=? AND e.member_id=?
        AND e.status IN ('dispatched','started') AND EXISTS (SELECT 1 FROM member_requests r
            WHERE r.execution_id=e.id AND r.member_id=e.member_id AND r.status='delivering')""",
        (execution, host["room_id"], host["id"])).fetchone()
    return bool(row and not lease_expired(row["lease_until"], int(time.time())))


def task_access(connection, source, target):
    """Read the immutable delegation binding and the access approved at creation."""
    if not isinstance(target, str):
        return None
    return connection.execute("""SELECT t.project_access FROM moss_task_rooms t JOIN room_directory d ON d.room_id=t.room_id
        WHERE t.room_id=? AND t.source_window_id=? AND d.system_kind='' AND d.archived=0""", (target, source)).fetchone()


def may_post_to(connection, source, target):
    """Whether the target is an active child of this group (used for metadata operations)."""
    return task_access(connection, source, target) is not None


def check_group_relay(connection, host, target, execution, interrupt):
    """Authorize the delivery before it can write or enter the target's queue."""
    room_id, member_id = host["room_id"], host["id"]
    task = task_access(connection, room_id, target)
    if interrupt or not task:
        raise PermissionError(Text("群窗口只能给自己创建的委托房间传话，不能打断执行"))
    if task["project_access"] == "write":
        return
    if (not active_execution(connection, host, execution)
            or not owner_execution(connection, room_id, member_id, execution,
                                   execution_roots(connection, room_id, member_id, execution))):
        raise PermissionError(Text("只有房主本人发起且仍在执行的任务可以向全放开档的群委托房间传话"))
