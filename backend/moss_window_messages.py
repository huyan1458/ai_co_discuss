"""Store and deliver group chat with verified attribution, separate from room identities."""

import json
import time
import unicodedata

from .free_room import MAX_INTERJECTIONS, MAX_INTERJECTION_LENGTH, add_interjection, public_interjection
from .texts import Text


GROUP_KIND = "steward_group"
EXTERNAL_SOURCE = "external"
EXTERNAL_FIELDS = ("sender_id", "sender_name", "message_id", "mentioned", "owner")
MAX_PACK_CANDIDATES = 100
MAX_PACK_MESSAGE_LENGTH = 500
MAX_PACK_LABEL_LENGTH = 40
MAX_GUEST_PACKS_PER_EXECUTION = 12


def missing_group_sources(ids):
    """Identify only the requested source IDs that are no longer eligible."""
    error = LookupError(Text("本房间不存在可唤醒的外部消息"))
    error.details = {"code": "group_sources_unavailable", "message_ids": ids}
    return error


def group_interjection_conflict(code, message, **details):
    """Keep the conflict reason machine readable for safe recovery."""
    error = FileExistsError(message)
    error.details = {"code": code, **details}
    return error


def validate_message_flags(room, payload, actor):
    """Accept special group fields only on the role that may supply them."""
    group = room["system_kind"] == GROUP_KIND
    if "external" in payload and not group:
        raise ValueError(Text("external 只用于群窗口"))
    if "silent" in payload:
        raise ValueError(Text("请用两步发送向群发言，窗口回答无需 silent"))
    if not group:
        return
    if actor != "用户" and "external" in payload:
        raise PermissionError(Text("只有本房间的控制凭据能提交外部消息"))
    if payload.get("proactive") is True or payload.get("steward_proactive") is True:
        raise PermissionError(Text("群窗口不能提交主动发言"))


def external_fields(payload):
    """Validate the channel identity without treating a display name as authority."""
    origin = payload["external"]
    if not isinstance(origin, dict) or any(
        not isinstance(origin.get(name), str) or not origin[name].strip() or len(origin[name]) > 256
        for name in EXTERNAL_FIELDS[:3]
    ) or any(type(origin.get(name)) is not bool for name in EXTERNAL_FIELDS[3:]):
        raise ValueError(Text("external 须包含发言人编号、显示名、渠道消息编号以及两个布尔值"))
    return tuple(origin[name] for name in EXTERNAL_FIELDS)


def external_origin(connection, message_id):
    """Project the original group event without confusing its channel ID with the local ID."""
    origin = connection.execute("""SELECT sender_id,sender_name,platform_message_id AS message_id,mentioned,owner
        FROM external_message_sources WHERE message_id=?""", (message_id,)).fetchone()
    return {**origin, "mentioned": bool(origin["mentioned"]), "owner": bool(origin["owner"])} if origin else None


def pack_identifiers(payload):
    """Sort and validate the exact group interjection request."""
    execution, ids, submission = (payload.get(key) for key in ("execution_id", "message_ids", "submission_id"))
    if set(payload) != {"execution_id", "message_ids", "submission_id"} or not (
            type(execution) is int and 0 < execution < 2**63 and isinstance(submission, str) and 0 < len(submission) <= 100
            and isinstance(ids, list) and 0 < len(ids) <= MAX_PACK_CANDIDATES
            and all(type(value) is int and 0 < value < 2**63 for value in ids) and len(set(ids)) == len(ids)):
        raise ValueError(Text("群插话须提供 execution_id、submission_id 和 1–{limit} 个不同的消息编号", limit=MAX_PACK_CANDIDATES))
    return execution, sorted(ids), submission


def packed_messages(connection, room_id, ids):
    """Read only fresh external messages of this group, with attachment counts from storage."""
    rows = connection.execute("""SELECT m.id,m.text,s.owner,s.sender_id,s.sender_name,
        (SELECT COUNT(*) FROM attachments a WHERE a.room_id=m.room_id AND a.message_id=m.id AND a.private_scope=0) AS files,
        EXISTS(SELECT 1 FROM member_requests r WHERE r.room_id=m.room_id AND r.message_id=m.id) OR
        EXISTS(SELECT 1 FROM interjection_messages i JOIN execution_interjections x ON x.id=i.interjection_id
               JOIN member_executions e ON e.id=x.execution_id
               WHERE i.message_id=m.id AND i.accepted=1 AND (x.status='delivered' OR
                   (x.status='pending' AND e.status IN ('dispatched','started')) OR
                   EXISTS(SELECT 1 FROM group_interjection_transports g WHERE g.interjection_id=i.interjection_id))) AS claimed
        FROM json_each(?) selected JOIN messages m ON m.id=selected.value AND m.room_id=?
        JOIN external_message_sources s ON s.message_id=m.id AND s.room_id=m.room_id
        WHERE NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)
        ORDER BY m.id""", (json.dumps(ids), room_id)).fetchall()
    if len(rows) != len(ids):
        raise missing_group_sources(sorted(set(ids) - {row["id"] for row in rows}))
    if any(row["claimed"] for row in rows):
        raise group_interjection_conflict("group_sources_claimed", Text("群消息已有请求或已进入另一条插话"))
    return rows


def pack_field(text, limit):
    """Keep untrusted text on a single, visibly quoted line, including non-ASCII line separators."""
    flat = " ".join(text.splitlines())
    flat = "".join(char for char in flat if unicodedata.category(char) not in ("Cc", "Cf"))
    return json.dumps(flat[:limit] + ("…" if len(flat) > limit else ""), ensure_ascii=False)


def interjection_pack(rows, initiators):
    """Render a bounded prefix of the package in message order, without letting content impersonate a header."""
    lines, selected, size = [], [], 0
    for row in rows:
        role = "房主 / Owner" if row["owner"] else f"群友 / Group member {pack_field(row['sender_id'][-4:], 4)}"
        label = pack_field(row["sender_name"], MAX_PACK_LABEL_LENGTH)
        files = f" [附件 / Attachments: {row['files']}]" if row["files"] else ""
        can_redirect = row["owner"] or row["sender_id"] in initiators
        authority = "可调整当前任务 / May redirect" if can_redirect else "新情况 / New information"
        prefix = f"#{row['id']} {role} ({label}) [{authority}]{files}\n"
        line = prefix + pack_field(row["text"], MAX_PACK_MESSAGE_LENGTH)
        if size + len(line) > MAX_INTERJECTION_LENGTH:
            break
        lines.append(line)
        selected.append(row["id"])
        size += len(line) + 1
    return "\n".join(lines), selected


def replay_interjection(connection, room_id, execution, ids, submission):
    """Return the original receipt, including the exact same accepted IDs even after its execution ends."""
    prior = connection.execute("""SELECT i.*,e.status AS execution_status,
        EXISTS(SELECT 1 FROM group_interjection_transports g WHERE g.interjection_id=i.id) AS transport_claimed
        FROM execution_interjections i
        JOIN member_executions e ON e.id=i.execution_id WHERE i.room_id=? AND i.submission_id=?""",
                               (room_id, submission)).fetchone()
    if not prior:
        return None
    requested = connection.execute("""SELECT message_id,accepted FROM interjection_messages
        WHERE interjection_id=? ORDER BY message_id""", (prior["id"],)).fetchall()
    if prior["execution_id"] != execution or [item["message_id"] for item in requested] != ids:
        raise group_interjection_conflict("group_submission_conflict", Text("submission_id 已用于另一条插话"))
    return {**public_interjection(prior, prior["execution_status"]),
            "message_ids": [item["message_id"] for item in requested if item["accepted"]]}


def save_interjection_pack(connection, room_id, execution, ids, submission):
    """Store live-only delivery and all source links in the caller's write transaction."""
    initiator = group_task_initiator(connection, room_id, execution["id"])
    rows = packed_messages(connection, room_id, ids)
    guest_ids = [row["id"] for row in rows if not row["owner"]]
    if guest_ids and group_owner_context(connection, execution["id"]):
        raise group_interjection_conflict("group_owner_context",
            Text("群友消息留待独立执行"), message_ids=guest_ids)
    if guest_ids and execution_guest_packs(connection, execution["id"]) >= MAX_GUEST_PACKS_PER_EXECUTION:
        raise group_interjection_conflict("group_guest_execution_limit",
            Text("本次执行已达到群友插话上限 {limit}，余下消息留待下一轮", limit=MAX_GUEST_PACKS_PER_EXECUTION),
            message_ids=guest_ids)
    if connection.execute("SELECT COUNT(*) FROM execution_interjections WHERE execution_id=?", (execution["id"],)).fetchone()[0] >= MAX_INTERJECTIONS:
        raise group_interjection_conflict("group_execution_limit",
            Text("一次执行最多插话 {max_interjections} 条", max_interjections=MAX_INTERJECTIONS))
    text, selected = interjection_pack(rows, {initiator} if initiator else set())
    item = add_interjection(connection, room_id, execution, {
        "text": text, "submission_id": submission, "live_only": True,
    }, int(time.time()))
    accepted = set(selected)
    connection.executemany("INSERT INTO interjection_messages VALUES (?,?,?)",
                           [(item["id"], message, message in accepted) for message in ids])
    return {**item, "message_ids": selected}


def group_owner_context(connection, execution_id):
    """Whether a started group process has the owner's workspace and session."""
    return connection.execute("""SELECT 1 FROM execution_capabilities
        WHERE execution_id=? AND group_owner_context=1""", (execution_id,)).fetchone() is not None


def execution_guest_packs(connection, execution_id):
    """Reserve remaining execution slots for verified owner messages."""
    return connection.execute("""SELECT COUNT(*) FROM execution_interjections i WHERE i.execution_id=? AND EXISTS (
        SELECT 1 FROM interjection_messages m JOIN external_message_sources s ON s.message_id=m.message_id
        WHERE m.interjection_id=i.id AND m.accepted=1 AND s.owner=0)""", (execution_id,)).fetchone()[0]


def group_task_initiator(connection, room_id, execution_id):
    """A guest can redirect only work rooted in an all-guest batch that they initiated."""
    roots = connection.execute("""SELECT s.sender_id,s.owner FROM member_requests r
        LEFT JOIN external_message_sources s ON s.room_id=r.room_id AND s.message_id=r.chain_id
        WHERE r.room_id=? AND r.execution_id=? AND r.status='delivering' ORDER BY r.id""", (room_id, execution_id)).fetchall()
    return roots[0]["sender_id"] if roots and all(root["owner"] == 0 for root in roots) else None


def tag_waking_messages(connection, room_id, execution_id, requests):
    """Project the verified per-message authority used when the initial pack wakes the host."""
    initiator = group_task_initiator(connection, room_id, execution_id)
    for request in requests:
        source = external_origin(connection, request["message_id"])
        if source:
            request["group_authority"] = "redirect" if source["owner"] or source["sender_id"] == initiator else "information"
