"""
Private chat: the owner talks to one room member directly, in the member's own session, outside the room's messages.

Each row of `private_chats` is one thing the owner said and the member's reply. While the member works on a room
execution that takes interjections (mid-turn, or by pausing and resuming its turn), a new line goes in as an
interjection of that execution; otherwise it waits until
the member is idle and the runner runs it as a turn of its own, taking the reply from the software's output. Only the
owner reads or writes chats; the runner, which holds the owner credential, reports their progress.
"""
import time

from .chat_approvals import approvals_for, close_chat_approvals

from .execution_diagnostics import stored_diagnostics
from .free_room import ACTIVE, add_interjection
from .runtime import begin_write, require_owner
from .texts import Text, incoming_text, load_texts, save_text

MAX_CHAT_LENGTH = 4000
MAX_REPLY_LENGTH = 20000
MAX_REASON_LENGTH = 500
SHOWN_CHATS = 200
# Interjections made from a chat line carry its submission id under this prefix, so the two are found together.
INTERJECTION_PREFIX = "chat-"
# Runner reports and the owner's stop, each with the states it may leave.
TRANSITIONS = {"start": ("pending", "running"), "steered": ("pending", "interjected"), "reply": ("running", "answered"),
               "fail": (("pending", "running"), "failed"), "stop": (("pending", "running"), "stopped")}


def chat_member(connection, room_id, member_id):
    """The active member the runner wakes; a manual member is reached only in its own window."""
    member = connection.execute("SELECT * FROM room_members WHERE room_id=? AND id=? AND status='active'", (room_id, member_id)).fetchone()
    if not member:
        raise LookupError(Text('成员不存在或已离开'))
    if member["access"] != "runner":
        raise FileExistsError(Text('这位成员是手动接入的，只能在它自己的窗口里对话'))
    return member


def public_chat(connection, row):
    """One chat line as the page shows it; a line passed in as an interjection shows how that went."""
    chat = {key: row[key] for key in ("id", "member_id", "text", "status", "reply", "reason", "execution_id", "created_at", "updated_at")}
    if row["kind"] != "message":
        chat["kind"] = row["kind"]
    chat["texts"] = load_texts(connection, "private_chat", row["id"])
    files = chat_files(connection, row["id"])
    if files:
        chat["attachments"] = files
    if row["status"] == "interjected":
        chat["confirmed"] = bool(connection.execute("SELECT 1 FROM private_chat_receipts WHERE chat_id=?", (row["id"],)).fetchone())
        interjection = connection.execute("""SELECT i.id AS interjection_id,i.status,i.reason,e.status AS execution_status FROM execution_interjections i
            JOIN member_executions e ON e.id=i.execution_id WHERE i.room_id=? AND i.submission_id=?""",
                                          (row["room_id"], INTERJECTION_PREFIX + row["submission_id"])).fetchone()
        if interjection:
            receipt = stored_diagnostics(connection, row["execution_id"]).get("interjections", {}).get(str(interjection["interjection_id"]), {})
            chat["confirmed"] = bool(receipt.get("confirmed_at"))
            ended = interjection["status"] == "pending" and interjection["execution_status"] not in ACTIVE
            chat["interjection"] = "failed" if ended else interjection["status"]
            if ended:
                reason = Text("送达前那次执行已结束")
                chat["reason"] = str(reason)
                chat["texts"]["reason"] = {"template": reason.template, "params": reason.params}
            else:
                chat["reason"] = interjection["reason"]
                reason_text = load_texts(connection, "execution", row["execution_id"]).get(
                    f"interjection_reason:{interjection['interjection_id']}")
                if reason_text:
                    chat["texts"]["reason"] = reason_text
    return chat


def chat_files(connection, chat_id):
    """Return ordered file metadata for an already authorized private chat."""
    from .server import attachment_view

    rows = connection.execute("SELECT * FROM attachments WHERE private_chat_id=? ORDER BY position,id", (chat_id,))
    return [attachment_view(connection, row) for row in rows]


def link_chat_files(connection, room_id, chat_id, identifiers):
    """Reserve ready private uploads for this chat, atomically with the chat insert."""
    for position, identifier in enumerate(identifiers):
        updated = connection.execute("""UPDATE attachments SET private_chat_id=?,position=?
            WHERE room_id=? AND id=? AND private_scope=1 AND private_chat_id IS NULL
            AND message_id IS NULL AND cleared_at IS NULL AND (storage IS NULL OR stored_at IS NOT NULL)""",
                                     (chat_id, position, room_id, identifier))
        if not updated.rowcount:
            raise LookupError(Text("私聊附件不存在、尚未上传完成或已经发送"))


def stop_departing_member_chats(connection, member_id, reason):
    """Cancel queued lines and stop the live turn without dropping their attachment records."""
    rows = connection.execute("""UPDATE private_chats SET status='stopped',reason=?,updated_at=?
        WHERE member_id=? AND status IN ('pending','running') RETURNING id""",
                              (reason, int(time.time()), member_id)).fetchall()
    for row in rows:
        save_text(connection, "private_chat", row["id"], "reason", reason)
        close_chat_approvals(connection, row["id"])


def member_chat(connection, room_id, member_id, token, payload=None):
    """Read one member's private chat, or add the owner's next line to it."""
    require_owner(connection, room_id, token)
    if payload is None:
        chat_member(connection, room_id, member_id)
        rows = connection.execute("SELECT * FROM (SELECT * FROM private_chats WHERE room_id=? AND member_id=? ORDER BY id DESC LIMIT ?) ORDER BY id",
                                  (room_id, member_id, SHOWN_CHATS)).fetchall()
        running = connection.execute("SELECT DISTINCT member_id FROM private_chats WHERE room_id=? AND status=\'running\'", (room_id,))
        return {"member_id": member_id, "running_members": [item[0] for item in running],
                "chats": [public_chat(connection, row) for row in rows],
                "approvals": approvals_for(connection, room_id, member_id, rows[0]["id"]) if rows else []}
    begin_write(connection)
    member = chat_member(connection, room_id, member_id)
    from .server import attachment_ids

    identifiers = attachment_ids(payload)
    text, submission_id = payload.get("text"), payload.get("submission_id")
    kind = payload.get("kind", "message")
    if kind not in ("message", "compact"):
        raise ValueError(Text("私聊操作无效"))
    if identifiers and kind != "message":
        raise ValueError(Text("私聊操作无效"))
    if not isinstance(text, str) or len(text.strip()) > MAX_CHAT_LENGTH or not (text.strip() or identifiers):
        raise ValueError(Text('私聊内容须为 1–{value1} 字', value1=MAX_CHAT_LENGTH))
    if not isinstance(submission_id, str) or not 0 < len(submission_id) <= 100:
        raise ValueError(Text('私聊须带 submission_id；重试沿用原编号'))
    earlier = connection.execute("SELECT * FROM private_chats WHERE room_id=? AND submission_id=?", (room_id, submission_id)).fetchone()
    if earlier:
        if (earlier["member_id"] != member_id or earlier["text"] != text or earlier["kind"] != kind
                or [file["id"] for file in chat_files(connection, earlier["id"])] != identifiers):
            raise FileExistsError(Text('submission_id 已用于另一句私聊'))
        return public_chat(connection, earlier)
    now = int(time.time())
    # A room execution that takes interjections (mid-turn, or by a pause and resume) hears it now; one that cannot
    # waits, like a turn already running.
    # A MOSS group's public execution must never receive the owner's private line as an interjection.
    execution = connection.execute("""SELECT e.* FROM member_executions e JOIN execution_capabilities c ON c.execution_id=e.id
        WHERE e.member_id=? AND e.status IN ('dispatched','started') AND (c.steer=1 OR c.resume=1)
        AND NOT EXISTS(SELECT 1 FROM room_directory d WHERE d.room_id=e.room_id AND d.system_kind='steward_group')
        ORDER BY e.id DESC LIMIT 1""",
                                   (member["id"],)).fetchone()
    status, execution_id = "pending", None
    if execution and kind == "message" and not identifiers:
        add_interjection(connection, room_id, execution, {"text": text, "submission_id": INTERJECTION_PREFIX + submission_id}, now)
        status, execution_id = "interjected", execution["id"]
    cursor = connection.execute("""INSERT INTO private_chats (room_id,member_id,submission_id,kind,text,status,execution_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)""", (room_id, member_id, submission_id, kind, text, status, execution_id, now, now))
    link_chat_files(connection, room_id, cursor.lastrowid, identifiers)
    return public_chat(connection, connection.execute("SELECT * FROM private_chats WHERE id=?", (cursor.lastrowid,)).fetchone())


def chat_action(connection, room_id, chat_id, token, payload):
    """The runner's progress on one chat line (start, steered, reply, fail), or the owner's stop."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    action = payload.get("action")
    if action != "confirmed" and action not in TRANSITIONS:
        raise ValueError(Text('action 须为 {value1}', value1='、'.join(TRANSITIONS)))
    row = connection.execute("SELECT * FROM private_chats WHERE room_id=? AND id=?", (room_id, chat_id)).fetchone()
    if not row:
        raise LookupError(Text('私聊不存在'))
    if action in ("start", "confirmed", "steered") and chat_files(connection, chat_id):
        busy = connection.execute("""SELECT 1 FROM member_executions
            WHERE member_id=? AND status IN ('dispatched','started')""", (row["member_id"],)).fetchone()
        if action != "start" or busy:
            raise FileExistsError(Text("带附件的私聊须等成员空闲后单独发送"))
    if action == "confirmed":
        if row["kind"] != "message" or row["execution_id"] is not None or row["status"] not in ("pending", "interjected"):
            raise FileExistsError(Text("这句私聊当前为 {value1}，不能 {value2}", value1=row["status"], value2=action))
        connection.execute("INSERT OR IGNORE INTO private_chat_receipts(chat_id) VALUES(?)", (chat_id,))
        return public_chat(connection, row)
    allowed, target = TRANSITIONS[action]
    if row["status"] == target:
        return public_chat(connection, row)
    if row["status"] not in (allowed if isinstance(allowed, tuple) else (allowed,)):
        raise FileExistsError(Text('这句私聊当前为 {value1}，不能 {value2}', value1=row['status'], value2=action))
    reply = payload.get("text", "")
    reason = incoming_text(payload.get("reason", ""), payload.get("reason_text"))
    if not isinstance(reply, str) or len(reply) > MAX_REPLY_LENGTH or not isinstance(reason, str) or len(reason) > MAX_REASON_LENGTH:
        raise ValueError(Text('text 最多 {value1} 字，reason 最多 {value2} 字', value1=MAX_REPLY_LENGTH, value2=MAX_REASON_LENGTH))
    connection.execute("UPDATE private_chats SET status=?,reply=?,reason=?,updated_at=? WHERE id=?",
                       (target, reply if action == "reply" else row["reply"], reason, int(time.time()), chat_id))
    if target != "running":
        close_chat_approvals(connection, chat_id)
    save_text(connection, "private_chat", chat_id, "reason", reason)
    return public_chat(connection, connection.execute("SELECT * FROM private_chats WHERE id=?", (chat_id,)).fetchone())


def open_chats(connection, member_id):
    """The lines the runner still has to run or is running for one member, in order."""
    return [dict(row) for row in connection.execute(
        "SELECT id,text,status FROM private_chats WHERE member_id=? AND status IN ('pending','running') ORDER BY id", (member_id,))]
