"""Transactional authorization and receipts for MOSS channel replies."""
import json
import secrets
import time

from .free_room import lease_expired, require_member
from .runtime import begin_write, require_owner
from .texts import Text


def check_channel_execution(connection, room, member, execution, group):
    """Read live inputs and recheck that a group has permission to speak."""
    row = connection.execute("SELECT status,lease_until FROM member_executions WHERE id=? AND room_id=? AND member_id=?",
                             (execution, room, member["id"])).fetchone()
    if not row or row["status"] not in ("started", "dispatched") or lease_expired(row["lease_until"], int(time.time())):
        raise FileExistsError(Text("本次执行已失效"))
    if not group:
        return
    internal = connection.execute("""SELECT 1 FROM member_requests q JOIN message_relays r ON r.message_id IN (q.chain_id,q.message_id)
        WHERE q.execution_id=? AND (r.speak=0 OR r.origin!='owner') LIMIT 1""", (execution,)).fetchone()
    if internal:
        raise PermissionError(Text("群窗口的内部指令不能发往渠道"))


def prepare(connection, room, member, body, is_ticket, group, read_message):
    """Verify a trusted runner's current destination inside the write transaction."""
    execution, target = body.get("execution_id"), body.get("target")
    if type(execution) is not int or not isinstance(target, dict) or set(target) != {"channel", "chat_id"} or not all(isinstance(value, str) and 0 < len(value) <= 256 for value in target.values()):
        raise ValueError(Text("渠道发送参数无效"))
    if group:
        bound = connection.execute("SELECT channel,chat_id FROM moss_windows WHERE room_id=?", (room,)).fetchone()
        if not bound or dict(bound) != target:
            raise PermissionError(Text("渠道发送目标不匹配"))
    encoded = json.dumps(target, sort_keys=True)
    current = connection.execute("SELECT * FROM moss_send_tickets WHERE execution_id=?", (execution,)).fetchone()
    if not is_ticket and current and current["used"] and current["ticket"] == body.get("ticket") and current["target"] == encoded:
        saved = connection.execute("""SELECT m.id FROM messages m JOIN moss_channel_out o ON o.message_id=m.id
            JOIN member_requests q ON q.answer_id=m.id WHERE m.room_id=? AND m.submission_id=?
            AND q.execution_id=? AND q.member_id=? LIMIT 1""", (room, body.get("submission_id"), execution, member["id"])).fetchone()
        if saved:
            return {"message": read_message(connection, room, saved["id"]), "duplicate": True}, 200
    check_channel_execution(connection, room, member, execution, group)
    if not is_ticket and not body.get("ticket"):
        raise ValueError(Text("缺少渠道发送凭据"))
    if not is_ticket and current and current["ticket"] == body["ticket"] and not current["used"] and current["target"] == encoded:
        return None, 200
    ticket = secrets.token_urlsafe(32)
    connection.execute("INSERT OR REPLACE INTO moss_send_tickets(execution_id,ticket,target) VALUES(?,?,?)", (execution, ticket, encoded))
    result = {"ticket": ticket, "target": target}
    if not is_ticket:
        result["error"] = Text("渠道发送凭据无效，请核对目标后再次发送")
    return result, 200 if is_ticket else 409


def validate_content(connection, room, body):
    """Check the final text and attachments before consuming a valid ticket."""
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ValueError(Text("渠道发送正文不能为空"))
    caps = body.get("limits", {})
    if not isinstance(caps, dict):
        raise ValueError(Text("渠道发送参数无效"))
    if room["system_kind"] == "steward_group" and type(caps.get("text_limit")) is int and len(text) > 3 * caps["text_limit"]:
        raise ValueError(Text("群消息超过三段，请概述后发送"))
    attachments = body.get("attachments", [])
    if not isinstance(attachments, list) or len(attachments) > 10:
        raise ValueError(Text("渠道发送参数无效"))
    if attachments and room["system_kind"] != "steward_group":
        raise ValueError(Text("此渠道不支持发送该类型的附件。"))
    for identifier in attachments:
        if not isinstance(identifier, str):
            raise ValueError(Text("渠道发送参数无效"))
        row = connection.execute("SELECT content_type,size FROM attachments WHERE room_id=? AND id=?", (room["id"], identifier)).fetchone()
        media = caps.get("media") or {}
        if not row or not media.get("images" if row["content_type"].startswith("image/") else "files"):
            raise ValueError(Text("此渠道不支持发送该类型的附件。"))
        if row["size"] > media.get("max_bytes", 0):
            raise ValueError(Text("附件超出渠道大小限制"))


def channel_action(connection, room, route, body, credentials, append_answer, read_message):
    """Record a channel-bound answer or a terminal transport acknowledgment."""
    begin_write(connection)
    owner, acting = credentials
    require_owner(connection, room["id"], owner)
    if len(route) == 2 and route[1] == "result" and route[0].isdigit():
        state = body.get("state")
        ids = body.get("platform_ids", [])
        if acting or state not in ("sent", "failed", "dropped") or not isinstance(ids, list) or any(not isinstance(item, str) for item in ids):
            raise PermissionError(Text("渠道发送回执无效"))
        row = connection.execute("""SELECT o.state FROM moss_channel_out o JOIN messages m ON m.id=o.message_id
            WHERE m.room_id=? AND o.message_id=?""", (room["id"], int(route[0]))).fetchone()
        if not row:
            raise LookupError(Text("消息不存在"))
        if row["state"] not in ("pending", state):
            raise FileExistsError(Text("渠道发送回执无效"))
        connection.execute("UPDATE moss_channel_out SET state=?,platform_ids=? WHERE message_id=? AND state='pending'",
                           (state, json.dumps(ids), int(route[0])))
        return {"state": state}, 200
    member = require_member(connection, room["id"], acting)
    if member["role"] != "host" or room["system_kind"] not in ("steward", "steward_private", "steward_group"):
        raise PermissionError(Text("渠道发送目标不匹配"))
    if route not in ([], ["ticket"]):
        raise LookupError(Text("地址不存在"))
    result, status = prepare(connection, room["id"], member, body, bool(route), room["system_kind"] == "steward_group", read_message)
    if result:
        return result, status
    validate_content(connection, room, body)
    answer = append_answer(connection, room, {"author": member["name"], "execution_id": body["execution_id"],
        "text": body["text"], "submission_id": body.get("submission_id"), "attachment_ids": body.get("attachments", [])}, member)
    connection.execute("INSERT INTO moss_channel_out(message_id,channel) VALUES(?,?)", (answer["message"]["id"], body["target"]["channel"]))
    connection.execute("UPDATE moss_send_tickets SET used=1 WHERE execution_id=?", (body["execution_id"],))
    answer["message"].pop("silent", None)
    answer["message"]["channel_out"] = {"channel": body["target"]["channel"], "state": "pending"}
    return answer, 201
