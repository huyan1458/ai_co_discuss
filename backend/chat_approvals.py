"""Owner decisions for tool requests made during a single private turn."""
import json
import time

from .runtime import begin_write, require_owner
from .runner_room_revision import bump_sql
from .texts import Text

RESOLVED = ("allowed", "denied", "expired", "closed")
MAX_ID_LENGTH = 256
MAX_COMMAND_LENGTH = 16000
MAX_TOOL_LENGTH = 256


def invalidate_approvals(connection, room_id):
    """Notify both the room UI and the runner after an approval changes."""
    connection.execute("""UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions)
        WHERE room_id=?""", (room_id,))
    connection.execute(bump_sql("?"), (room_id,))


def now_ms():
    """Return the current Unix timestamp in milliseconds."""
    return time.time_ns() // 1_000_000


def approvals_for(connection, room_id, member_id, first_chat_id):
    """Return the owner's private approval cards, including timed-out requests."""
    rows = connection.execute("""SELECT a.*,c.status AS chat_status FROM private_chat_approvals a
        JOIN private_chats c ON c.id=a.chat_id WHERE c.room_id=? AND c.member_id=? AND c.id>=?
        ORDER BY a.rowid""", (room_id, member_id, first_chat_id))
    cards = []
    now = now_ms()
    for row in rows:
        card = dict(row)
        running = card.pop("chat_status") == "running"
        if card["status"] in ("pending", "queued"):
            if card["expires_at"] <= now:
                card["status"] = "expired"
            elif not running:
                card["status"] = "closed"
        cards.append(card)
    return cards


def approval_decisions(connection, room_id):
    """Read still-actionable decisions for the owner-authenticated runner inbox."""
    return [dict(row) for row in connection.execute("""
        SELECT a.chat_id,a.request_id,a.decision,a.expires_at
        FROM private_chat_approvals a JOIN private_chats c ON c.id=a.chat_id
        WHERE c.room_id=? AND c.status='running' AND a.status='queued' AND a.expires_at>?
        ORDER BY a.rowid
    """, (room_id, now_ms()))]


def close_chat_approvals(connection, chat_id):
    """Freeze any unresolved approvals when their private turn ends."""
    now = now_ms()
    rows = connection.execute("""UPDATE private_chat_approvals SET
        status=CASE WHEN expires_at<=? THEN 'expired' ELSE 'closed' END
        WHERE chat_id=? AND status IN ('pending','queued')
        RETURNING chat_id,request_id,decision,status""", (now, chat_id)).fetchall()
    for row in rows:
        record_approval_end(connection, row, row["status"], now)


def record_approval_end(connection, row, status, now):
    """Record a terminal denial or closure separately from the owner's intent."""
    data = {key: row[key] for key in ("chat_id", "request_id", "decision")}
    data["status"] = status
    connection.execute("""INSERT INTO room_events(room_id,at,kind,data)
        SELECT room_id,?,'private_chat.approval_ended',? FROM private_chats WHERE id=?""",
                       (now, json.dumps(data), row["chat_id"]))


def approval_action(connection, room_id, chat_id, token, payload):
    """Bind adapter evidence or accept the owner's decision on a pending request."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    chat = connection.execute(
        "SELECT kind,status FROM private_chats WHERE room_id=? AND id=?", (room_id, chat_id)).fetchone()
    if not chat:
        raise LookupError(Text("私聊不存在"))
    action, request_id = payload.get("action"), payload.get("request_id")
    if not isinstance(request_id, str) or not 0 < len(request_id) <= MAX_ID_LENGTH:
        raise ValueError(Text("审批请求编号无效"))
    now = now_ms()
    if action == "request":
        if register_approval(connection, chat_id, chat, payload, now):
            invalidate_approvals(connection, room_id)
        return {"request_id": request_id}
    row = connection.execute("SELECT * FROM private_chat_approvals WHERE chat_id=? AND request_id=?",
                             (chat_id, request_id)).fetchone()
    if action == "decide":
        decision = payload.get("decision")
        if decision not in ("allow", "deny") or set(payload) != {"action", "request_id", "decision"}:
            raise ValueError(Text("审批决定只能提交放行或拒绝"))
        if not row or chat["status"] != "running" or row["status"] != "pending" or row["expires_at"] <= now:
            raise FileExistsError(Text("审批已过期、已处理或不属于当前执行"))
        connection.execute("UPDATE private_chat_approvals SET decision=?,status='queued' WHERE chat_id=? AND request_id=?",
                           (decision, chat_id, request_id))
        connection.execute("""INSERT INTO room_events(room_id,at,kind,data)
            VALUES (?,?,'private_chat.approval_decided',?)""",
                           (room_id, now, json.dumps({"chat_id": chat_id, "request_id": request_id, "decision": decision})))
        invalidate_approvals(connection, room_id)
    elif action == "resolve":
        status = payload.get("status")
        if status not in RESOLVED:
            raise ValueError(Text("审批结果无效"))
        if not row:
            raise LookupError(Text("审批请求不存在"))
        if status in ("allowed", "denied") and row["decision"] != ("allow" if status == "allowed" else "deny"):
            raise FileExistsError(Text("审批结果与房主的决定不符"))
        if connection.execute("""UPDATE private_chat_approvals SET status=? WHERE chat_id=? AND request_id=?
            AND status IN ('pending','queued')""", (status, chat_id, request_id)).rowcount:
            if status in ("expired", "closed"):
                record_approval_end(connection, row, status, now)
            invalidate_approvals(connection, room_id)
    else:
        raise ValueError(Text("私聊审批操作无效"))
    return {"request_id": request_id}


def register_approval(connection, chat_id, chat, payload, now):
    """Save one adapter request. Retries never replace its original tool or deadline."""
    request_id = payload["request_id"]
    if connection.execute("SELECT 1 FROM private_chat_approvals WHERE chat_id=? AND request_id=?",
                          (chat_id, request_id)).fetchone():
        return False
    if chat["kind"] != "message" or chat["status"] != "running":
        raise FileExistsError(Text("审批已过期、已处理或不属于当前执行"))
    tool, command, expires_at = payload.get("tool"), payload.get("command", ""), payload.get("expires_at")
    if (not isinstance(tool, str) or not 0 < len(tool) <= MAX_TOOL_LENGTH
            or not isinstance(command, str) or len(command) > MAX_COMMAND_LENGTH
            or type(expires_at) is not int or not now < expires_at < 2**53):
        raise ValueError(Text("审批请求无效或已过期"))
    connection.execute("""INSERT INTO private_chat_approvals (chat_id,request_id,tool,command,expires_at)
        VALUES (?,?,?,?,?)""", (chat_id, request_id, tool, command, expires_at))
    return True
