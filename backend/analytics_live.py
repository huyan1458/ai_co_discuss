"""The statistics page's “实时” view: what the AI is doing now, what it did in the last hour, and what waits for the owner.

2026-11-27, #14994, reworked after #15198. Unlike the periods, nothing here is compared or cached: it is read fresh on
each refresh. Only what blocks work until the owner acts is listed (#15793): a marked answer, a Goal waiting for
confirmation, a member's question to the owner, and a chain held at its round limit. Failed runs and permission denials
are left to the period's issues: a run that ended is not a wait. A held chain stops waiting once the owner has written
in that room again (they moved on) or after a day, and repeats by one member in one room are one item with a count.
System rooms (the platform steward) and archived rooms are left out, as everywhere on the statistics page.
"""
import re
from collections import defaultdict

from .analytics_issues import bucket_rooms, concurrency_series, not_finished, unfinished_series

WINDOW = 3600
MINUTE = 60
STALE_WAIT = 86400
RECENT_LIMIT = 40
TASK_LIMIT = 80

ROOMS = "JOIN room_directory d ON d.room_id={0}.room_id AND d.system_kind='' AND d.archived=0"
# The owner wrote in the room after `{0}`: whatever was waiting there before has been looked at.
ROUND_WAITS_SQL = f"""
    SELECT c.room_id, anchor.id AS message_id, COALESCE(h.asked_rounds,0) AS rounds,
        unixepoch(anchor.created_at) AS since
    FROM free_chains c
    LEFT JOIN free_chain_holds h ON h.room_id=c.room_id AND h.chain_id=c.chain_id
    JOIN messages anchor ON anchor.room_id=c.room_id AND anchor.id=
        CASE WHEN COALESCE(h.message_id,0)>0 THEN h.message_id ELSE COALESCE(
            (SELECT MAX(w.message_id) FROM free_host_wakes w WHERE w.room_id=c.room_id
                AND w.chain_id=c.chain_id AND w.key LIKE 'checkin:idle:%'), c.chain_id) END
    WHERE c.reason='budget' AND unixepoch(anchor.created_at)>=:now-{STALE_WAIT}
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=anchor.id)
        AND NOT EXISTS(SELECT 1 FROM dispatch_withdrawals w WHERE w.message_id=anchor.id)
        AND NOT EXISTS(SELECT 1 FROM messages later WHERE later.room_id=c.room_id AND later.author='用户'
            AND later.source NOT IN ('system','notice')
            AND NOT EXISTS(SELECT 1 FROM message_relays relay WHERE relay.message_id=later.id)
            AND NOT EXISTS(SELECT 1 FROM guest_message_sources guest WHERE guest.message_id=later.id)
            AND later.id>c.chain_id AND later.id>anchor.id)
"""
FIRST_MESSAGE = "(SELECT min(q.message_id) FROM member_requests q WHERE q.execution_id=e.id)"

EXECUTION = f"""SELECT e.id,e.room_id,e.member_id,e.created_at,e.finished_at,e.status,e.result,e.paused_at,e.model,e.effort,
    m.name,m.adapter,coalesce(l.label,m.name) AS label,{FIRST_MESSAGE} AS message_id,
    (SELECT f.name FROM room_folder_assignments a JOIN topic_folders f ON f.id=a.folder_id WHERE a.room_id=e.room_id) AS folder
    FROM member_executions e {ROOMS.format('e')} JOIN room_members m ON m.id=e.member_id
    LEFT JOIN member_labels l ON l.room_id=e.room_id AND l.name=m.name"""
RUNNING = EXECUTION + " WHERE e.status IN ('dispatched','started') AND e.lease_until>? ORDER BY e.created_at"
RECENT = EXECUTION + """ WHERE e.created_at<=? AND (e.finished_at>=? OR e.finished_at=0 AND e.status IN ('dispatched','started'))"""


def task_text(connection, message_id):
    """The first line of the message a run works on, without Markdown marks: what the run is about at a glance."""
    row = connection.execute("SELECT text FROM messages WHERE id=?", (message_id,)).fetchone() if message_id else None
    for line in (row["text"] if row else "").splitlines():
        line = re.sub(r"^[#>*\-\s]+|[*`_]", "", line).strip()
        if line and not line.startswith("---"):
            return line[:TASK_LIMIT]
    return ""


def run_item(connection, row, now):
    """One run as the page lists it: who, which model, where, on what, and for how long."""
    end = row["finished_at"] or now
    return {"execution_id": row["id"], "room_id": row["room_id"], "folder": row["folder"], "member": row["name"],
            "label": row["label"], "adapter": row["adapter"], "model": row["model"], "effort": row["effort"],
            "message_id": row["message_id"], "task": task_text(connection, row["message_id"]), "status": row["status"],
            "started_at": row["created_at"], "finished_at": row["finished_at"], "seconds": max(0, end - row["created_at"]),
            "paused": bool(row["paused_at"]), "error": not_finished(row)}


def queue(connection):
    """Requests not yet picked up and user messages queued behind busy rooms."""
    pending = connection.execute(f"""SELECT count(*) FROM member_requests r {ROOMS.format('r')} WHERE r.status='pending'""").fetchone()[0]
    queued = connection.execute(f"""SELECT count(*) FROM queued_messages q {ROOMS.format('q')}""").fetchone()[0]
    return {"requests": pending, "messages": queued}


def merged(items):
    """One item per kind, room and member: the earliest wait, the latest message to jump to, and how many there were."""
    groups = {}
    for item in items:
        key = (item["kind"], item["room_id"], item.get("member"))
        if key not in groups:
            groups[key] = {**item, "count": 1}
            continue
        group = groups[key]
        group["count"] += 1
        group["since"] = min(filter(None, (group["since"], item["since"])), default=None)
        group["message_id"] = max(filter(None, (group["message_id"], item["message_id"])), default=None)
    return list(groups.values())


def waiting_for_owner(connection, now):
    """Everything that stalls until the owner acts, oldest first."""
    items = [{"kind": "goal", "room_id": r["room_id"], "since": r["phase_since"] or r["started_at"],
              "message_id": r["started_message_id"] or None}
             for r in connection.execute(f"""SELECT g.* FROM room_goals g {ROOMS.format('g')}
                 WHERE g.status='active' AND g.phase='pending'""")]
    items += [{"kind": "question", "room_id": r["room_id"], "since": r["waiting_since"], "message_id": r["message_id"] or None,
               "member": r["asker"]}
              for r in connection.execute(f"""SELECT q.* FROM room_questions q {ROOMS.format('q')}
                  WHERE q.status='waiting_user' AND (q.expires_at=0 OR q.expires_at>?)""", (now,))]
    items += [{"kind": "awaiting", "room_id": row["room_id"], "since": row["created_at"],
               "message_id": row["message_id"], "member": row["label"]}
              for row in connection.execute(f"""SELECT w.room_id,w.created_at,w.message_id,coalesce(l.label,m.name) AS label
                  FROM room_waits w {ROOMS.format('w')} JOIN room_members m ON m.id=w.member_id
                  LEFT JOIN member_labels l ON l.room_id=w.room_id AND l.name=m.name WHERE w.ended_at=0""")]
    items += [{"kind": "rounds", **dict(r)} for r in connection.execute(
        f"SELECT w.* FROM ({ROUND_WAITS_SQL}) w {ROOMS.format('w')}", {"now": now})]
    return sorted(merged(items), key=lambda item: (item["since"] is None, item["since"] or 0))


def active_rooms(connection, rows, running, start):
    """Rooms with anything in the last hour, busiest first: who runs now, runs and errors this hour, messages, last activity.

    Added for #15931 (the live view said who was working but not which rooms were busy)."""
    rooms = defaultdict(lambda: {"running": 0, "runs": 0, "errors": 0, "messages": 0, "last_at": 0, "members": set()})
    for run in running:
        room = rooms[run["room_id"]]
        room["running"] += 1
        room["members"].add(run["member"])
        room["last_at"] = max(room["last_at"], run["started_at"])
    for row in rows:
        if row["created_at"] < start and not (row["finished_at"] and row["finished_at"] >= start):
            continue
        room = rooms[row["room_id"]]
        room["runs"] += 1
        room["errors"] += int(not_finished(row))
        room["members"].add(row["name"])
        room["last_at"] = max(room["last_at"], row["finished_at"] or row["created_at"])
    for row in connection.execute(f"""SELECT m.room_id,count(*) AS count,max(CAST(strftime('%s',m.created_at) AS INTEGER)) AS last_at
            FROM messages m {ROOMS.format('m')} WHERE CAST(strftime('%s',m.created_at) AS INTEGER)>=? GROUP BY m.room_id""", (start,)):
        room = rooms[row["room_id"]]
        room["messages"] = row["count"]
        room["last_at"] = max(room["last_at"], row["last_at"] or 0)
    folders = dict(connection.execute("""SELECT a.room_id,f.name FROM room_folder_assignments a
        JOIN topic_folders f ON f.id=a.folder_id"""))
    result = [{"room_id": room_id, "folder": folders.get(room_id), **{k: v for k, v in values.items() if k != "members"},
               "members": len(values["members"])} for room_id, values in rooms.items()]
    return sorted(result, key=lambda room: (-room["running"], -room["last_at"]))


def live_snapshot(connection, now):
    """The live view: running members, the last hour's finished runs and timeline, the queue, and what waits."""
    connection.execute("BEGIN")
    start = now - WINDOW
    rows = connection.execute(RECENT, (now, start)).fetchall()
    spans, shown, room_spans = defaultdict(list), defaultdict(list), defaultdict(list)
    for row in rows:
        left, right = max(start, row["created_at"]), min(now, row["finished_at"] or now)
        if left < right:
            spans[(row["room_id"], row["name"])].append((left, right))
            shown[(row["room_id"], row["label"] or row["name"])].append((left, right))
            room_spans[row["room_id"]].append((left, right))
    timeline = concurrency_series(spans, start, now, MINUTE)
    timeline["room_points"] = concurrency_series(room_spans, start, now, MINUTE)["points"]
    timeline["rooms"] = bucket_rooms(shown, start, now, MINUTE)
    timeline["unfinished"] = unfinished_series(rows, start, now, MINUTE)
    timeline["start"] = start
    finished = sorted((row for row in rows if row["finished_at"] and row["finished_at"] >= start),
                      key=lambda row: row["finished_at"], reverse=True)
    hour = {"completed": sum(1 for row in finished if row["status"] == "completed"),
            "errors": sum(1 for row in rows if not_finished(row) and row["created_at"] >= start),
            # Only the runs that went wrong are listed (#15953): a finished good run asks nothing of the owner, and the
            # rooms above already say where the hour's work went.
            "runs": [run_item(connection, row, now) for row in finished if not_finished(row)][:RECENT_LIMIT], "total": len(finished)}
    running = [run_item(connection, row, now) for row in connection.execute(RUNNING, (now,))]
    return {"live": {"at": now, "running": running, "rooms": active_rooms(connection, rows, running, start),
                     "queue": queue(connection), "waiting": waiting_for_owner(connection, now), "hour": hour,
                     "errors": hour["errors"], "timeline": timeline}}
