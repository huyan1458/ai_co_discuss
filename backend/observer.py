"""Room-owned observer seat, consultation material and silent completion."""

import hashlib
import json
import time

from .identity import default_label
from .runtime import begin_write, require_owner
from .texts import Text


def seat_id(connection, room_id):
    """Return the current observer's member ID, or None."""
    row = connection.execute("SELECT member_id FROM room_observer_seats WHERE room_id=?", (room_id,)).fetchone()
    return row[0] if row else None


def eligible_members(connection, room_id):
    """Return the active non-host members whose read-only access the runner attested."""
    rows = connection.execute("""SELECT m.id AS member_id,m.name,COALESCE(l.label,'') AS label
        FROM room_observer_eligible o JOIN room_members m ON m.id=o.member_id
        LEFT JOIN member_labels l ON l.room_id=m.room_id AND l.name=m.name
        WHERE m.room_id=? AND m.status='active' AND m.role='member' AND m.access='runner' ORDER BY m.id""",
                              (room_id,)).fetchall()
    return [{**row, "label": row["label"] or default_label(row["name"])} for row in rows]


def seat_view(connection, room_id):
    """Return the seat and the current, runner-attested read-only candidates."""
    selected = seat_id(connection, room_id)
    candidates = eligible_members(connection, room_id)
    seat = next((row for row in candidates if row["member_id"] == selected), None)
    generation = connection.execute("SELECT generation FROM room_observer_seats WHERE room_id=?", (room_id,)).fetchone()
    stamp = json.dumps([generation[0] if generation else 0, selected, candidates], sort_keys=True)
    return {"seat": seat, "candidates": candidates, "revision": hashlib.sha256(stamp.encode()).hexdigest()}


def change_seat(connection, room_id, token, payload):
    """Replace or clear the seat against an exact latest candidate snapshot."""
    from .free_room import bump_room_revision, member_handles
    begin_write(connection)
    require_owner(connection, room_id, token)
    current = seat_view(connection, room_id)
    if not payload.get("revision") or "member" not in payload:
        raise ValueError(Text("请先读取旁观席，再带 revision 提交"))
    if current["revision"] != payload["revision"]:
        raise FileExistsError(Text("旁观席状态已变化，请重新读取"))
    target = payload["member"]
    name = member_handles(connection, room_id).get(target.strip(), target) if isinstance(target, str) else None
    member = next((row for row in current["candidates"] if row["name"] == name), None)
    if target is not None and member is None:
        raise ValueError(Text("只有能强制只读的有效非主持成员可以坐旁观席"))
    old_id = seat_id(connection, room_id)
    next_id = member["member_id"] if member else None
    if next_id != old_id:
        if next_id and member_busy(connection, next_id):
            raise FileExistsError(Text("请等成员完成现有请求后再指定旁观席"))
        if old_id:
            clear_work(connection, old_id)
        connection.execute("""INSERT INTO room_observer_seats(room_id,member_id) VALUES(?,?)
            ON CONFLICT(room_id) DO UPDATE SET member_id=excluded.member_id,generation=generation+1""", (room_id, next_id))
        bump_room_revision(connection, room_id)
    return seat_view(connection, room_id)


def member_busy(connection, member_id):
    """Do not reclassify an implementation task already assigned to a candidate."""
    return connection.execute("""SELECT 1 FROM member_requests WHERE member_id=? AND status IN ('pending','delivering')
        UNION ALL SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')
        UNION ALL SELECT 1 FROM free_queue_waiting WHERE member_id=?
        UNION ALL SELECT 1 FROM private_chats WHERE member_id=? AND status IN ('pending','running') LIMIT 1""",
                              (member_id, member_id, member_id, member_id)).fetchone()


def clear_work(connection, member_id):
    """Invalidate outstanding observer work before returning a member to normal work."""
    from .free_room import stop_member_work
    stop_member_work(connection, member_id, Text("已撤下旁观席"), "observer_cleared")
    connection.execute("DELETE FROM observer_handoffs WHERE member_id=? AND request_id IS NULL", (member_id,))


def update_eligibility(connection, room_id, token, payload):
    """Accept only room-owner reports of enforceable project read access."""
    from .free_room import bump_room_revision
    begin_write(connection)
    require_owner(connection, room_id, token)
    ids = payload.get("members")
    if not isinstance(ids, list) or any(type(member_id) is not int or member_id < 1 for member_id in ids):
        raise ValueError(Text("members 须为旁观席候选成员编号列表"))
    old_ids = {row[0] for row in connection.execute("SELECT member_id FROM room_observer_eligible WHERE room_id=?", (room_id,))}
    new_ids = {row[0] for row in connection.execute("""SELECT id FROM room_members WHERE room_id=?
        AND id IN (SELECT value FROM json_each(?)) AND role='member' AND access='runner' AND status='active'""",
                                                   (room_id, json.dumps(ids)))}
    selected = seat_id(connection, room_id)
    if selected and selected not in new_ids:
        clear_work(connection, selected)
        connection.execute("UPDATE room_observer_seats SET member_id=NULL,generation=generation+1 WHERE room_id=?", (room_id,))
    for member_id in old_ids - new_ids:
        connection.execute("DELETE FROM room_observer_eligible WHERE member_id=?", (member_id,))
    connection.executemany("INSERT INTO room_observer_eligible(room_id,member_id) VALUES(?,?)",
                           [(room_id, member_id) for member_id in new_ids - old_ids])
    if old_ids != new_ids:
        connection.execute("""INSERT INTO room_observer_seats(room_id) VALUES(?)
            ON CONFLICT(room_id) DO UPDATE SET generation=generation+1""", (room_id,))
        bump_room_revision(connection, room_id)
    return seat_view(connection, room_id)


def reject_host_control(connection, room_id, member_id, acting_host):
    """Only the owner, not a host operating through its delegated credential, may control the seat."""
    if acting_host and member_id == seat_id(connection, room_id):
        raise PermissionError(Text("主持人不能控制旁观席成员"))


def record_handoff(connection, room_id, batch_id, message_id):
    """Record an actual handoff even when the runner has not reported its file changes yet."""
    member_id = seat_id(connection, room_id)
    if member_id:
        connection.execute("""INSERT OR IGNORE INTO observer_handoffs(room_id,batch_id,handoff_message_id,member_id)
            VALUES(?,?,?,?)""", (room_id, batch_id, message_id, member_id))
        enqueue_observation(connection, room_id, batch_id)


def notice_handoff(connection, room_id, batch_id, key):
    """Link a handoff sent through the host's notice mechanism."""
    notice = connection.execute("SELECT message_id FROM free_host_wakes WHERE room_id=? AND key=?", (room_id, key)).fetchone()
    if notice:
        record_handoff(connection, room_id, batch_id, notice[0])


def enqueue_observation(connection, room_id, batch_id):
    """Merge one qualifying batch into the single pending automatic request."""
    source = connection.execute("""SELECT h.member_id,h.handoff_message_id FROM observer_handoffs h
        JOIN room_observer_seats s ON s.room_id=h.room_id AND s.member_id=h.member_id
        WHERE h.room_id=? AND h.batch_id=? AND h.request_id IS NULL
        AND EXISTS(SELECT 1 FROM member_requests r JOIN member_executions e ON e.id=r.execution_id
                   WHERE r.room_id=h.room_id AND r.batch_id=h.batch_id AND json_array_length(NULLIF(e.changes,''))>0)
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=h.handoff_message_id)""",
                                (room_id, batch_id)).fetchone()
    if not source:
        return
    request = connection.execute("""SELECT id FROM member_requests WHERE member_id=? AND purpose='observe'
        AND created_by='system' AND status='pending'""", (source["member_id"],)).fetchone()
    if request:
        request_id = request[0]
    else:
        anchor = connection.execute("""SELECT candidates.id FROM (
            SELECT ? AS id UNION SELECT answer_id FROM member_requests WHERE room_id=? AND batch_id=?
            UNION SELECT ?) candidates WHERE candidates.id IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM member_requests r WHERE r.member_id=? AND r.message_id=candidates.id)
            ORDER BY candidates.id DESC LIMIT 1""", (source["handoff_message_id"], room_id, batch_id, batch_id, source["member_id"])).fetchone()
        if not anchor:
            return
        chain = connection.execute("SELECT chain_id FROM free_batches WHERE room_id=? AND batch_id=?", (room_id, batch_id)).fetchone()
        request_id = connection.execute("""INSERT INTO member_requests(room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
            VALUES(?,?,?,?,'observe','system',?)""", (room_id, source["member_id"], anchor[0], chain[0], int(time.time()))).lastrowid
    connection.execute("UPDATE observer_handoffs SET request_id=? WHERE room_id=? AND batch_id=?", (request_id, room_id, batch_id))


def report_changes(connection, room_id, execution_id):
    """Revisit handoffs that settled before this execution reported its changes."""
    for row in connection.execute("SELECT DISTINCT batch_id FROM member_requests WHERE room_id=? AND execution_id=? AND batch_id>0",
                                  (room_id, execution_id)).fetchall():
        enqueue_observation(connection, room_id, row[0])


def merge_requeued(connection, execution_id):
    """Preserve both batches of material when an interrupted observation is requeued."""
    rows = connection.execute("""SELECT r.id,p.id AS pending FROM member_requests r JOIN member_requests p ON p.member_id=r.member_id
        WHERE r.execution_id=? AND r.status='delivering' AND r.purpose='observe' AND r.created_by='system'
        AND p.status='pending' AND p.purpose='observe' AND p.created_by='system'""", (execution_id,)).fetchall()
    for row in rows:
        connection.execute("UPDATE observer_handoffs SET request_id=? WHERE request_id=?", (row["pending"], row["id"]))
        connection.execute("UPDATE member_requests SET status='cancelled' WHERE id=?", (row["id"],))


def request_context(connection, request):
    """Expose automatic observation materials without embedding the project or conversation."""
    if request["purpose"] != "observe":
        return {}
    sources = [dict(row) for row in connection.execute("""SELECT batch_id,handoff_message_id,room_id FROM observer_handoffs
        WHERE request_id=? ORDER BY batch_id""", (request["id"],))]
    for source in sources:
        source["execution_ids"] = [row[0] for row in connection.execute("""SELECT DISTINCT execution_id FROM member_requests
            WHERE room_id=? AND batch_id=? AND execution_id IS NOT NULL ORDER BY execution_id""",
                                                                      (source.pop("room_id"), source["batch_id"]))]
    return {"observation_sources": sources} if sources else {}


def is_observation_answer(connection, execution_id):
    """Read the request provenance, not the current seat, to label a submitted answer."""
    return connection.execute("SELECT 1 FROM member_requests WHERE execution_id=? AND purpose='observe'",
                              (execution_id,)).fetchone() is not None


def finish_silently(connection, room_id, actor, payload):
    """Complete an exclusively automatic observer execution without posting a message."""
    from .free_room import finish_execution, lease_expired
    execution_id = payload.get("execution_id")
    if type(execution_id) is not int or execution_id < 1:
        raise ValueError(Text("无发现须关联当前执行编号"))
    execution = connection.execute("SELECT member_id,status,result,lease_until FROM member_executions WHERE id=? AND room_id=?",
                                   (execution_id, room_id)).fetchone()
    if actor == "用户" or not execution or execution["member_id"] != actor["id"]:
        raise PermissionError(Text("只能结束自己的自动旁观执行"))
    duplicate = execution["status"] == "completed" and execution["result"] == "no_finding"
    if not duplicate:
        requests = connection.execute("SELECT purpose,created_by,status FROM member_requests WHERE execution_id=?",
                                      (execution_id,)).fetchall()
        automatic = requests and all((row["purpose"], row["created_by"], row["status"]) == ("observe", "system", "delivering")
                                     for row in requests)
        if (execution["status"] not in ("dispatched", "started") or lease_expired(execution["lease_until"], int(time.time()))
                or actor["id"] != seat_id(connection, room_id) or not automatic):
            raise FileExistsError(Text("只有进行中的自动旁观请求可以无声结束；被点名时须回答"))
        finish_execution(connection, execution_id, "completed", "no_finding", "completed")
    return {"execution_id": execution_id, "result": "no_finding", "duplicate": duplicate}
