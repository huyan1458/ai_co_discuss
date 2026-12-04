"""Free collaboration rooms: member credentials, durable requests and per-member executions.

A free room has no floor, turns or rounds. The user (holding the room control credential)
names members; each named member gets one durable request per message. The local runner
delivers a runner member's open requests as one execution, and the member's answer completes
them. A manual member finds its own requests and answers by request id. The user is the client, never the host: one member that
answers by itself always hosts, routes unnamed messages, names members in its answers, and is
woken once when everything it dispatched has finished. No software is launched here.
"""

import hashlib
import hmac
import json
import os
import re
import time
import uuid
from contextlib import contextmanager

from .analytics_live import ROUND_WAITS_SQL
from .chat_approvals import approval_decisions
from .execution_diagnostics import diagnostic_detail, record_diagnostics
from .identity import MAX_ROOM_AGENTS, default_label, is_ai, platform_of
from . import message_queue, observer
from .message_queue import BACKGROUND_SQL as REQUEST_BACKGROUND_SQL, DETACHED_SQL, pause as pause_queue, queue_view
from .runner_room_revision import fingerprint as runner_room_fingerprint
from .texts import BoundaryError, Text, incoming_text, load_texts, save_text, text_payload
from .runtime import (LEASE_SECONDS, MAX_EXECUTION_SEGMENTS, begin_write, enforce_session_limits,
                      require_owner, save_segments, session_limits_view, token_hash)

# Adapter and client values are named by the runner's adapter layer; the site only checks their shape (AGENTS.md red line 9).
ADAPTER_VALUE = re.compile(r"[a-z][a-z0-9_]{1,31}")
STEWARD_SESSION_TEMPLATE = "steward_session"
MAX_REVIEW_SCOPE = 2000
MAX_REVIEW_INPUT = 60000
REVIEW_STATE_SQL = """SELECT json_object(
 'room',json_array(id,title,goal,(SELECT archived FROM room_directory WHERE room_id=rooms.id)),
 'latest',(SELECT COALESCE(MAX(id),0) FROM messages WHERE room_id=rooms.id),
 'members',(SELECT json_group_array(json_array(id,name,role,status,access,session_mode,adapter,token_hash)) FROM (SELECT * FROM room_members WHERE room_id=rooms.id ORDER BY id)),
 'observer',(SELECT member_id FROM room_observer_seats WHERE room_id=rooms.id),
 'caps',(SELECT json_group_array(json_array(c.member_id,c.member_revision,c.config_version,c.generation)) FROM member_review_capabilities c JOIN room_members m ON m.id=c.member_id WHERE m.room_id=rooms.id),
 'requests',(SELECT json_group_array(json_array(id,member_id,message_id,status,execution_id,answer_id,chain_id,batch_id,purpose)) FROM (SELECT * FROM member_requests WHERE room_id=rooms.id ORDER BY id)),
 'executions',(SELECT json_group_array(json_array(id,status,result,changes)) FROM (SELECT * FROM member_executions WHERE room_id=rooms.id ORDER BY id)),
 'batches',(SELECT json_group_array(json_array(batch_id,settled,host_id,chain_id)) FROM free_batches WHERE room_id=rooms.id),
 'plans',(SELECT json_group_array(json_array(batch_id,status,reviewer_id,config_version,member_revision,scope,review_batch_id)) FROM review_plans WHERE room_id=rooms.id),
 'limit',COALESCE((SELECT max_rounds FROM free_round_limits WHERE room_id=rooms.id),10),
 'holds',(SELECT json_group_array(json_array(chain_id,extra_rounds,message_id)) FROM free_chain_holds WHERE room_id=rooms.id),
 'stopped',(SELECT json_group_array(json_array(chain_id,reason)) FROM free_chains WHERE room_id=rooms.id),
 'withdrawn',(SELECT json_group_array(message_id) FROM message_withdrawals WHERE message_id IN (SELECT id FROM messages WHERE room_id=rooms.id))
) AS state FROM rooms WHERE id=?"""
RECENT_REQUESTS = 100
# When the website or the local service stalls, every lease lapses together though no member failed: a lapsed lease
# fails its execution only once renewals have been reaching this site again for this long (a gap this long is a stall).
STALL_GRACE_SECONDS = 60
# With no renewal reaching the site at all for this long, the runner is taken as gone and lapsed leases fail anyway.
STALL_CAP_SECONDS = 600
# When this process last took a renewal, and when renewals resumed after a gap; process start counts as both.
renewal_clock = {"last": int(time.time()), "resumed": int(time.time())}
ADOPT_REASON_LIMIT = 500
RECENT_EXECUTIONS = 100
# Upper bound for an open-ended message id range.
MAX_MESSAGE_ID = 2 ** 63 - 1
# The timeline page reads this many recent executions per call; with `after` (?3) only those running or ended since, with
# `before` (?4) the page of executions older than that id, so the page can reach back to the room's first execution.
# Parameters: ?1 room, ?2 limit, ?3 after (0 reads all), ?4 before (0 reads the latest).
TIMELINE_EXECUTIONS = 100
# The event log page reads at most this many room events per call, newest first when paging back.
ROOM_EVENT_PAGE = 500
# Where the cards of a request (aliased `r`) sit: the room's latest message when it was made (`request_layout`). The
# notice telling the host its own execution failed (`host_failed:<execution>`) stays under the same anchor message as
# the failed execution, while ordering chronologically below it by its own start time.
HOST_FAILED_SQL = """(SELECT CAST(substr(w.key,13) AS INTEGER) FROM free_host_wakes w WHERE r.purpose='notice'
    AND w.room_id=r.room_id AND w.message_id=r.message_id AND w.key LIKE 'host_failed:%' LIMIT 1)"""
LAYOUT_AFTER_SQL = f"""COALESCE((SELECT MAX(l.after_message_id) FROM member_requests f JOIN request_layout l ON l.request_id=f.id
    WHERE f.execution_id={HOST_FAILED_SQL} OR f.id IN (SELECT request_id FROM retried_requests WHERE execution_id={HOST_FAILED_SQL})),
    (SELECT after_message_id FROM request_layout WHERE request_id=r.id),r.message_id)"""


# When the work behind a request (aliased `r`) started, ordering cards under the same message: its execution's own start
# time (including `host_failed:<id>` wake-ups, so the failed card stays visible and the wake-up follows below it).
LAYOUT_AT_SQL = "(SELECT created_at FROM member_executions WHERE id=r.execution_id)"
# Rounds used and the owner's additions in the room's recent chains, for "第 2/3 轮"; parameter: the room.
# A round is a host dispatch, a host-requested continue or an idle check-in. A relay's later steps in the same pass
# (`free_relay_steps`) ride on its first, so a whole pass is one round.
CHAIN_PROGRESS_SQL = """SELECT b.chain_id,COUNT(*) AS used,COALESCE((SELECT h.extra_rounds FROM free_chain_holds h
    WHERE h.room_id=b.room_id AND h.chain_id=b.chain_id),0) AS extra
    FROM (SELECT room_id,chain_id FROM free_batches f WHERE NOT EXISTS(SELECT 1 FROM free_relay_steps s
        WHERE s.room_id=f.room_id AND s.batch_id=f.batch_id)
        UNION ALL SELECT room_id,chain_id FROM free_host_wakes WHERE key LIKE 'continue:%' OR key LIKE 'checkin:idle:%') b
    WHERE b.room_id=?
    GROUP BY b.chain_id ORDER BY b.chain_id DESC LIMIT 10"""
CHAIN_USED_SQL = """SELECT (SELECT COUNT(*) FROM free_batches f WHERE f.room_id=?1 AND f.chain_id=?2 AND NOT EXISTS(
        SELECT 1 FROM free_relay_steps s WHERE s.room_id=f.room_id AND s.batch_id=f.batch_id))
    + (SELECT COUNT(*) FROM free_host_wakes WHERE room_id=?1 AND chain_id=?2
        AND (key LIKE 'continue:%' OR key LIKE 'checkin:idle:%'))"""
TIMELINE_STATES = {"completed": "done", "failed": "failed", "cancelled": "cancelled"}
TIMELINE_FREE_IDS = """SELECT id FROM member_executions WHERE room_id=?1 AND (?3=0 OR finished_at=0 OR finished_at>=?3)
    AND (?4=0 OR id<?4) ORDER BY id DESC LIMIT ?2"""
# Besides times: the task an execution took on (its request message), its result (the answer's summary, else the
# answer's opening), its latest progress note, how many files it changed (NULL when unobserved) and its last output time.
TIMELINE_SQL = f"""SELECT x.*,(SELECT COALESCE(NULLIF(s.text,''),substr(a.text,1,200)) FROM messages a
        LEFT JOIN message_summaries s ON s.message_id=a.id WHERE a.id=x.answer_id) AS result FROM (
    SELECT 'free' AS source,e.id,m.name AS member,m.role,e.status,
        COALESCE((SELECT MIN(r.created_at) FROM member_requests r WHERE r.execution_id=e.id),e.created_at) AS queued_at,
        e.created_at AS dispatched_at,0 AS started_at,e.finished_at,
        CASE WHEN e.status='failed' THEN e.result ELSE '' END AS reason,
        (SELECT parent.execution_id FROM member_requests r JOIN member_requests parent ON parent.answer_id=r.message_id
            WHERE r.execution_id=e.id AND parent.execution_id IS NOT NULL ORDER BY r.id LIMIT 1) AS parent_id,
        (SELECT q.author FROM messages q WHERE q.id=(SELECT MIN(r.message_id) FROM member_requests r WHERE r.execution_id=e.id)) AS task_author,
        e.activity_at,(SELECT MIN(r.message_id) FROM member_requests r WHERE r.execution_id=e.id) AS task_id,
        (SELECT substr(q.text,1,160) FROM messages q WHERE q.id=(SELECT MIN(r.message_id) FROM member_requests r WHERE r.execution_id=e.id)) AS task,
        (SELECT MAX(r.answer_id) FROM member_requests r WHERE r.execution_id=e.id) AS answer_id,
        (SELECT n.text FROM execution_notes n WHERE n.execution_id=e.id ORDER BY n.seq DESC LIMIT 1) AS last_note,
        json_array_length(NULLIF(e.edited,'')) AS changes,e.model,e.effort
    FROM member_executions e JOIN room_members m ON m.id=e.member_id WHERE e.id IN ({TIMELINE_FREE_IDS})) x"""
TIMELINE_SEGMENTS_SQL = f"""SELECT source,execution_id,phase,tool,start_ms,end_ms FROM execution_segments WHERE room_id=?1
    AND source='free' AND execution_id IN ({TIMELINE_FREE_IDS}) ORDER BY source,execution_id,seq"""
# Each execution's time per phase, where its first phase began and how many phases it reported: enough for the timeline's
# labels, waits and overviews while the phases themselves are read for the rows in view (#8131).
TIMELINE_PHASES_SQL = f"""SELECT execution_id,phase,SUM(MAX(0,end_ms-start_ms)) AS ms,MIN(start_ms) AS first_ms,COUNT(*) AS count
    FROM execution_segments WHERE room_id=?1 AND source='free' AND execution_id IN ({TIMELINE_FREE_IDS}) GROUP BY execution_id,phase"""
# Phases asked for by execution, at most this many executions per read.
TIMELINE_SEGMENT_IDS = 200
# Only the times of progress notes: the texts are read when the reader hovers one.
TIMELINE_NOTES_SQL = f"""SELECT execution_id,created_at FROM execution_notes
    WHERE room_id=?1 AND execution_id IN ({TIMELINE_FREE_IDS}) ORDER BY execution_id,seq"""
RECENT_CHANGES = 50
MAX_CHANGED_FILES = 200
INLINE_CHANGED_FILES = 5
EXECUTION_CHANGES_BATCH_LIMIT = 100
# What a member's software last showed it doing, as reported by the runner with each renewal.
ACTIVITY_PHASES = ("", "thinking", "command", "tool", "editing", "writing", "waiting")
# The background work one execution's software reports: kinds, states, how many items and how long a title.
BACKGROUND_KINDS = ("agent", "command", "monitor", "schedule")
BACKGROUND_STATES = ("running", "done", "failed", "stopped")
MAX_BACKGROUND_TASKS = 20
MAX_BACKGROUND_TITLE = 120
# Progress notes per execution, their length, and how many one renewal may carry.
MAX_EXECUTION_NOTES = 50
MAX_NOTE_LENGTH = 500
MAX_EXECUTION_RESULT = 500
MAX_NOTES_PER_RENEW = 10
# A member description is a short note for the scheduler and the host, keyed by the member's name.
MAX_MEMBER_DESCRIPTION = 500
# A display label replaces the member's name on screen only; the name stays the member's identity everywhere else.
MAX_MEMBER_LABEL = 32
MAX_MEMBER_NAME = 80
MAX_PATH_LENGTH = 500
MAX_DELIVERED_FILES = 6
LAST_NOTE_SQL = """COALESCE((SELECT n.text FROM execution_notes n
    WHERE n.execution_id=e.id ORDER BY n.seq DESC LIMIT 1),'')"""
# Refused operations one execution may report, and the length of each field.
MAX_DENIALS = 20
MAX_DENIAL_FIELD = 300
# A manual member's delivery is retried at most this often before the execution fails.
MAX_RETRIES = 3
# Requests one external member may claim by number at once (backend/external_members.py).
MAX_CLAIM_REQUESTS = 100
MAX_RETRY_REASON = 500
# One interjection the owner adds to a running execution, and how many one execution keeps.
MAX_INTERJECTION_LENGTH = 2000
MAX_INTERJECTIONS = 20
INTERJECTION_ENDED = Text("送达前本次执行已结束")
INTERJECTION_UNCERTAIN = Text("插话已尝试交给软件，结果未知，未重新投递")
GROUP_TRANSPORT_CONFIRM_SECONDS = 60
ACTIVE = ("dispatched", "started")
ACCESS_MODES = ("runner", "manual")
SCHEDULER_PROVIDERS = ("jev", "decisions")
RECOMMEND_SECONDS = 60
# A click sent just before the hint disappears still counts.
RECOMMEND_GRACE_SECONDS = 5
# Rounds a host may run from one owner message by default (a round: one host dispatch, its members' answers and the
# hand-back); each owner message starts a chain. Counted in rounds, so a room with more members gets no fewer of them.
CHAIN_ROUNDS = 10
# The most rounds an owner may allow per chain, or add at once when continuing a stopped chain; a limit of 0 is unlimited.
MAX_CHAIN_ROUNDS = 100
UNLIMITED_ROUNDS = 0
# What the program notices for the host (a failure, a possible conflict, its own "continue when idle") hangs on a visible
# message from this author. Only the host's own continue costs a round of its chain; an event is free, once per event.
NOTICE_AUTHOR = "系统"
# A member's execution with no new output for this long is reported to the host once per quiet spell; nothing is stopped.
STALL_SECONDS = 600
# Bounds of the host's timed check-in interval, in minutes.
CHECKIN_MINUTES = (5, 120)
MAX_CONTINUE_REASON = 300
# A host that left gives up the role; the first active runner member (else manual) then takes it.
RELEASE_HOST = "UPDATE room_members SET role='member' WHERE room_id=? AND role='host' AND status<>'active'"
ASSIGN_HOST = """UPDATE room_members SET role='host' WHERE id=(SELECT id FROM room_members WHERE room_id=? AND status='active'
    AND access<>'external' AND NOT EXISTS(SELECT 1 FROM room_observer_seats s WHERE s.member_id=room_members.id)
    ORDER BY access='runner' DESC, id LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM room_members WHERE room_id=? AND role='host' AND status='active')"""
TERMINAL = ("completed", "cancelled", "failed")
# A queued member has been asked once its request for that message exists.
QUEUE_ASKED = "EXISTS(SELECT 1 FROM member_requests r WHERE r.message_id={row}.message_id AND r.member_id={row}.member_id)"
SESSION_MODES = ("new", "borrowed")
FREE_OPERATIONS = ("messages", "attachments", "move", "folder", "detach", "pin", "rename", "archive", "restore", "delete", "auto-destroy", "auto-archive")
MEMBER_FIELDS = ("id", "name", "adapter", "role", "status", "access", "session_mode", "read_until")
EXECUTION_FIELDS = ("id", "member_id", "status", "session_id", "lease_until", "created_at", "finished_at", "result",
                    "activity", "activity_at", "paused_at", "model", "effort")
# Do not project the patch blob in list reads. Only the change summary needs its line counts.
EXECUTION_PUBLIC_COLUMNS = ",".join(f"e.{key}" for key in (*EXECUTION_FIELDS, "delivered_files"))
# Longest model ID or effort name an execution keeps; longer reports are cut.
MAX_MODEL_LENGTH = 100
# What the runner found when a voided execution's software was to stop; '' until it reports.
STOP_RESULTS = ("stopped", "unstoppable", "unconfirmed")
# How long a member voided where the runner could not stop it gets no new delivery unless its late answer shows the turn ended.
HOLD_SECONDS = 600
# A member whose last execution failed on a usage limit gets no new delivery until the reset the adapter computed, or for
# this long when it could not; retrying the execution lifts it. A reset further away than the cap is not trusted.
QUOTA_HOLD_SECONDS = 3600
MAX_QUOTA_HOLD_SECONDS = 8 * 86400
# How much of a message that @-ed the host its notice quotes.
MENTION_GIST = 120
MAX_RESETS_TEXT = 100
MODEL_TEXT_LIMIT = 100
# What a rewind does to a runner member's session, as its adapter reports.
REWIND_EFFECTS = ("cut", "fresh", "kept")
# The reported capabilities and stop result read alongside an execution aliased `e`.
CAPABILITY_COLUMNS = """(SELECT stoppable FROM execution_capabilities c WHERE c.execution_id=e.id) AS stoppable,
    (SELECT progress FROM execution_capabilities c WHERE c.execution_id=e.id) AS progress,
    (SELECT stop_result FROM execution_capabilities c WHERE c.execution_id=e.id) AS stop_result,
    (SELECT steer FROM execution_capabilities c WHERE c.execution_id=e.id) AS steer,
    (SELECT resume FROM execution_capabilities c WHERE c.execution_id=e.id) AS resume"""


def reported_capabilities(row):
    """`{stoppable, progress, steer, resume}` as the runner reported them for one execution, or None before it did (or an older runner).
    `steer`: the owner can add an interjection the running software takes without ending its turn. `resume`: the runner
    can stop the software's turn and continue the same session, so the owner may pause the execution without ending it."""
    if row["stoppable"] is None:
        return None
    return {"stoppable": bool(row["stoppable"]), "progress": bool(row["progress"]), "steer": bool(row["steer"]),
            "resume": bool(row["resume"])}
# Columns added after the first free-room tables; Python databases created by that build gain them here.
LATER_COLUMNS = {"room_members": {"access": "TEXT NOT NULL DEFAULT 'runner'", "session_mode": "TEXT NOT NULL DEFAULT 'new'"},
                 "external_members": {"platform": "TEXT NOT NULL DEFAULT ''", "model": "TEXT NOT NULL DEFAULT ''"},
                 "member_executions": {"changes": "TEXT NOT NULL DEFAULT ''", "edited": "TEXT NOT NULL DEFAULT ''", "cwd": "TEXT NOT NULL DEFAULT ''",
                                       "diffs": "TEXT NOT NULL DEFAULT ''", "changes_provisional": "INTEGER NOT NULL DEFAULT 0",
                                       "activity": "TEXT NOT NULL DEFAULT ''", "activity_at": "INTEGER NOT NULL DEFAULT 0",
                                       "paused_at": "INTEGER NOT NULL DEFAULT 0", "model": "TEXT NOT NULL DEFAULT ''",
                                       "effort": "TEXT NOT NULL DEFAULT ''"},
                 "member_requests": {"chain_id": "INTEGER NOT NULL DEFAULT 0", "batch_id": "INTEGER NOT NULL DEFAULT 0",
                                     "purpose": "TEXT NOT NULL DEFAULT 'ask'", "created_by": "TEXT NOT NULL DEFAULT 'user'"},
                 "free_chain_holds": {"asked_rounds": "INTEGER NOT NULL DEFAULT 0", "asked_reason": "TEXT NOT NULL DEFAULT ''"},
                 "free_sequences": {"gates": "TEXT NOT NULL DEFAULT '[]'"},
                 "room_rewinds": {"restore_files": "INTEGER NOT NULL DEFAULT 0 CHECK(restore_files IN (0,1))",
                                  "restore_executions": "TEXT NOT NULL DEFAULT '[]'", "restore_result": "TEXT"},
                 "execution_capabilities": {"steer": "INTEGER", "resume": "INTEGER", "group_owner_context": "INTEGER NOT NULL DEFAULT 0"},
                 "member_capabilities": {"image_model": "TEXT NOT NULL DEFAULT ''"},
                 "execution_failures": {"reset_at": "INTEGER NOT NULL DEFAULT 0"},
                 "free_host_checkins": {"idle_notice": "INTEGER NOT NULL DEFAULT 0"},
                 "retried_requests": {"retried_at": "INTEGER NOT NULL DEFAULT 0"}}


def migrate_free_tables(connection):
    """Add columns that early free-room databases lack; repeated runs change nothing."""
    for table, columns in LATER_COLUMNS.items():
        present = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
        for name, definition in columns.items():
            if name not in present:
                connection.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    present = {row[1] for row in connection.execute("PRAGMA table_info(external_members)")}
    claimed = next((row for row in connection.execute("PRAGMA table_info(external_members)") if row[1] == "claimed_at"), None)
    if claimed and str(claimed[4]) == "1":
        values = list(connection.execute("SELECT claimed_at,member_id FROM external_members"))
        connection.execute("ALTER TABLE external_members DROP COLUMN claimed_at")
        connection.execute("ALTER TABLE external_members ADD COLUMN claimed_at INTEGER NOT NULL DEFAULT 0")
        connection.executemany("UPDATE external_members SET claimed_at=? WHERE member_id=?", values)
    for name, default in (("claimed_at", 0), ("invite_version", 0)):
        if name not in present:
            connection.execute(f"ALTER TABLE external_members ADD COLUMN {name} INTEGER NOT NULL DEFAULT {default}")
            if name == "claimed_at":
                connection.execute("UPDATE external_members SET claimed_at=1")
    if "invite_duration" not in present:
        connection.execute("ALTER TABLE external_members ADD COLUMN invite_duration TEXT NOT NULL DEFAULT '1h'")
    index = connection.execute("SELECT sql FROM sqlite_master WHERE name='member_credential'").fetchone()
    if index and "WHERE" not in index[0].upper():
        connection.execute("DROP INDEX member_credential")
        connection.execute("CREATE UNIQUE INDEX member_credential ON room_members(room_id,token_hash) WHERE token_hash<>''")
    migrate_stop_results(connection)
    migrate_failure_classes(connection)


def migrate_failure_classes(connection):
    """Widen older failure constraints while preserving recorded failures and reset times."""
    row = connection.execute("SELECT sql FROM sqlite_master WHERE name='execution_failures'").fetchone()
    if not row or all(f"'{kind}'" in row[0] for kind in ("compaction_failed", "policy_blocked", "region_blocked")):
        return
    connection.execute("DROP TABLE IF EXISTS execution_failures_next")  # left over if a previous run stopped mid-migration
    definition = row[0].replace("execution_failures", "execution_failures_next", 1)
    definition = re.sub(r"CHECK\s*\(failure_class\s+IN\s*\([^)]*\)\)",
                        "CHECK(failure_class IN ('quota','auth','output_truncated','compaction_failed','policy_blocked','region_blocked'))", definition)
    connection.execute(definition)
    columns = ",".join(item[1] for item in connection.execute("PRAGMA table_info(execution_failures)"))
    connection.execute(f"INSERT INTO execution_failures_next ({columns}) SELECT {columns} FROM execution_failures")
    connection.execute("DROP TABLE execution_failures")
    connection.execute("ALTER TABLE execution_failures_next RENAME TO execution_failures")


def migrate_stop_results(connection):
    """Keep development capability records while allowing the new unconfirmed stop result."""
    row = connection.execute("SELECT sql FROM sqlite_master WHERE name='execution_capabilities'").fetchone()
    if not row or "'unconfirmed'" in row[0]:
        return
    definition = row[0].replace("execution_capabilities", "execution_capabilities_next", 1)
    connection.execute(definition.replace("'unstoppable'", "'unstoppable','unconfirmed'"))
    connection.execute("INSERT INTO execution_capabilities_next SELECT * FROM execution_capabilities")
    connection.execute("DROP TABLE execution_capabilities")
    connection.execute("ALTER TABLE execution_capabilities_next RENAME TO execution_capabilities")


def review_member_revision(member, generation=0):
    """Bind an attestation to the exact member identity and access configuration without exposing credentials."""
    state = ":".join(str(member[key]) for key in ("id", "status", "adapter", "access", "session_mode", "token_hash")) + f":{generation}"
    return hashlib.sha256(state.encode("utf-8")).hexdigest()


def review_capability(connection, room_id, member_id, token, payload=None):
    """Read or replace one owner's local read-only attestation, guarded by the member revision."""
    require_owner(connection, room_id, token)
    if payload is not None:
        begin_write(connection)
    member = connection.execute("SELECT * FROM room_members WHERE room_id=? AND id=?", (room_id, member_id)).fetchone()
    if not member:
        raise LookupError(Text("成员不存在"))
    previous = connection.execute("SELECT generation FROM member_review_capabilities WHERE member_id=?", (member_id,)).fetchone()
    revision = review_member_revision(member, previous[0] if previous else 0)
    if payload is not None:
        if not payload.get("revision"):
            raise ValueError(Text("请先读取成员 review-capability，再带 revision 提交能力事实"))
        if payload["revision"] != revision:
            raise FileExistsError(Text("成员状态已变化，请重新读取能力状态"))
        if type(payload.get("read_only")) is not bool:
            raise ValueError(Text("read_only 须为布尔值"))
        if payload["read_only"]:
            version = payload.get("config_version", "")
            if not isinstance(version, str) or not re.fullmatch(r"[a-f0-9]{64}", version):
                raise ValueError(Text("config_version 须为本机配置的 SHA-256 摘要"))
            # Whether the software can enforce a read-only project is the runner's adapter to judge; it attests only then.
            if member["status"] != "active" or member["access"] != "runner" or member["session_mode"] != "new":
                raise FileExistsError(Text("仅支持程序启动、可核验只读权限的本地 CLI 成员"))
            connection.execute("""INSERT INTO member_review_capabilities(member_id,member_revision,config_version,adapter,recorded_at) VALUES (?,?,?,?,?)
                ON CONFLICT(member_id) DO UPDATE SET member_revision=excluded.member_revision,
                config_version=excluded.config_version,adapter=excluded.adapter,recorded_at=excluded.recorded_at""",
                               (member_id, revision, version, member["adapter"], int(time.time())))
        else:
            connection.execute("UPDATE member_review_capabilities SET config_version='',member_revision='' WHERE member_id=?", (member_id,))
    capability = connection.execute("SELECT config_version,adapter FROM member_review_capabilities WHERE member_id=? AND member_revision=?",
                                    (member_id, revision)).fetchone()
    return {"member_id": member_id, "member": member["name"], "revision": revision,
            "capability": dict(capability) if capability else None}


def review_roster(connection, room_id, token):
    """Return eligible local reviewers to the owner or current host; never publish member credentials."""
    try:
        require_owner(connection, room_id, token)
    except PermissionError:
        member = require_member(connection, room_id, token)
        if member["role"] != "host":
            raise PermissionError(Text("只有房主或当前主持人可读取评审候选"))
    rows = connection.execute("""SELECT m.*,c.config_version,c.member_revision,c.generation FROM room_members m
        JOIN member_review_capabilities c ON c.member_id=m.id WHERE m.room_id=? AND m.status='active'
        AND m.access='runner' AND m.session_mode='new' ORDER BY m.id""", (room_id,)).fetchall()
    selected = observer.seat_id(connection, room_id)
    members = [{"id": row["id"], "name": row["name"], "adapter": row["adapter"], "config_version": row["config_version"]}
               for row in rows if row["id"] != selected and row["member_revision"] == review_member_revision(row, row["generation"])]
    state = connection.execute(REVIEW_STATE_SQL, (room_id,)).fetchone()["state"]
    reason = "" if members else Text("没有可核验只读的评审成员")
    return {"members": members, "revision": hashlib.sha256(state.encode("utf-8")).hexdigest(),
            "reason": reason, "reason_text": text_payload(reason)}


def checked_review_plan(connection, room_id, actor, payload):
    """Validate one preauthorized review before the host message and implementation dispatch commit."""
    if not payload.get("next_review"):
        if payload.get("review_scope") or payload.get("review_roster"):
            raise ValueError(Text("review_scope / review_roster 须与 next_review 一起提交"))
        return None
    if not isinstance(actor, dict) or actor["role"] != "host" or not payload.get("to") or payload.get("kind") == "moderation":
        raise PermissionError(Text("只有主持人派实现任务时可以声明下一步评审"))
    if not isinstance(payload["next_review"], str):
        raise ValueError(Text("next_review 须为成员名称"))
    if not payload.get("review_roster"):
        raise ValueError(Text("请先读取 review roster，再带 review_roster 声明评审"))
    state = connection.execute(REVIEW_STATE_SQL, (room_id,)).fetchone()["state"]
    if payload["review_roster"] != hashlib.sha256(state.encode("utf-8")).hexdigest():
        raise FileExistsError(Text("评审候选或任务状态已变化，请重新读取 review roster"))
    scope = payload.get("review_scope", "")
    if not isinstance(scope, str) or not 1 <= len(scope.strip()) <= MAX_REVIEW_SCOPE:
        raise ValueError(Text("评审范围须为 1–{max_review_scope} 字", max_review_scope=MAX_REVIEW_SCOPE))
    if payload["next_review"] in payload["to"]:
        raise ValueError(Text("评审者不能是该批次的实现者"))
    reviewer = connection.execute("""SELECT m.*,c.config_version,c.member_revision,c.generation FROM room_members m
        JOIN member_review_capabilities c ON c.member_id=m.id WHERE m.room_id=? AND m.name=?""", (room_id, payload["next_review"])).fetchone()
    if not reviewer or reviewer["id"] == observer.seat_id(connection, room_id) or reviewer["status"] != "active" or reviewer["member_revision"] != review_member_revision(reviewer, reviewer["generation"]) or not reviewer["config_version"]:
        raise FileExistsError(Text("没有可核验只读的评审成员：指定成员未上报有效能力或已失效"))
    chain_id = answered_chain(connection, payload, actor)
    if not chain_id or out_of_rounds(connection, room_id, chain_id):
        raise FileExistsError(Text("任务链剩余额度不足，不能保存实现批次及评审授权"))
    return {"chain_id": chain_id, "host_id": actor["id"], "reviewer_id": reviewer["id"], "reviewer_name": reviewer["name"],
            "config_version": reviewer["config_version"], "member_revision": reviewer["member_revision"], "scope": scope.strip(),
            "implementers": json.dumps(sorted(set(payload["to"])), ensure_ascii=False)}


def save_review_plan(connection, room_id, batch_id, plan):
    """Persist the next step only inside the implementation message transaction."""
    if plan:
        fields = ("chain_id", "host_id", "reviewer_id", "reviewer_name", "config_version", "member_revision", "scope", "implementers")
        connection.execute(f"INSERT INTO review_plans(room_id,batch_id,{','.join(fields)}) VALUES ({','.join('?' for _ in range(10))})",
                           (room_id, batch_id, *(plan[key] for key in fields)))


def check_review_retry(connection, room_id, message_id, payload):
    """A repeated host message cannot silently change or remove its preauthorized review."""
    plan = connection.execute("SELECT * FROM review_plans WHERE room_id=? AND batch_id=?", (room_id, message_id)).fetchone()
    if not plan and not payload.get("next_review"):
        return
    if not plan or (plan["reviewer_name"], plan["scope"], json.loads(plan["implementers"])) != (
            payload.get("next_review"), str(payload.get("review_scope", "")).strip(), sorted(set(payload.get("to", [])))):
        raise FileExistsError(Text("这个提交编号已绑定不同的评审授权，请为新内容使用新编号"))


def review_ready(connection, room_id, batch_id, token):
    """Read original delivery evidence and the exact reasons a preauthorized step cannot advance."""
    roster = review_roster(connection, room_id, token)
    plan = connection.execute("SELECT * FROM review_plans WHERE room_id=? AND batch_id=?", (room_id, batch_id)).fetchone()
    if not plan:
        raise LookupError(Text("该批次没有预授权评审"))
    plan = dict(plan)
    batch = connection.execute("SELECT * FROM free_batches WHERE room_id=? AND batch_id=?", (room_id, batch_id)).fetchone()
    requests = [dict(row) for row in connection.execute("""SELECT r.id,r.member_id,m.name AS member,r.status,r.answer_id,
        a.text AS answer,e.id AS execution_id,e.status AS execution_status,e.result,e.edited AS changes
        FROM member_requests r JOIN room_members m ON m.id=r.member_id LEFT JOIN messages a ON a.id=r.answer_id
        LEFT JOIN member_executions e ON e.id=r.execution_id WHERE r.room_id=? AND r.batch_id=? ORDER BY r.id""", (room_id, batch_id))]
    handoffs = review_handoffs(connection, room_id, batch_id, plan["host_id"])
    handoff = handoffs[-1] if handoffs else None
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    candidate = next((member for member in roster["members"] if member["id"] == plan["reviewer_id"]), None)
    capability = connection.execute("SELECT member_revision FROM member_review_capabilities WHERE member_id=?", (plan["reviewer_id"],)).fetchone()
    remaining = rounds_left(connection, room_id, plan["chain_id"])
    reason = review_block_reason(plan, requests, {
        "batch": bool(batch and batch["settled"]), "handoff": bool(handoff and handoff["status"] in ("pending", "delivering")),
        "host": bool(host and host[0] == plan["host_id"]), "remaining": remaining,
        "capability": bool(candidate and candidate["config_version"] == plan["config_version"] and capability[0] == plan["member_revision"]),
        "archived": connection.execute("SELECT archived FROM room_directory WHERE room_id=?", (room_id,)).fetchone()[0]})
    original = connection.execute("SELECT id,author,text FROM messages WHERE room_id=? AND id=?", (room_id, batch_id)).fetchone()
    if not original:
        reason = reason or Text("缺少原委派，不能自动交评审")
    elif len(json.dumps([dict(original), requests], ensure_ascii=False, separators=(",", ":"))) > MAX_REVIEW_INPUT:
        reason = reason or Text("交付原文与执行报告超过 60000 字符，请主持人处理")
    return {"plan": plan, "original": dict(original) if original else None, "deliveries": requests, "handoff": dict(handoff) if handoff else None,
            "remaining_rounds": remaining, "revision": roster["revision"], "ready": not reason,
            "reason": reason, "reason_text": text_payload(reason)}


def review_block_reason(plan, requests, facts):
    """Choose a concrete host-facing explanation without interpreting delivery prose."""
    if plan["status"] != "pending":
        return Text("评审授权已经消费或仅为导入历史")
    if facts["archived"] or not facts["host"]:
        return Text("房间已存档或主持人已改变，原评审授权不再有效")
    if not facts["batch"] or not requests or any(item["status"] != "completed" or not item["answer_id"] or item["answer"] is None for item in requests):
        return Text("实现批次尚未全部成功交付，或缺少交付原文")
    if any(item["member_id"] == plan["reviewer_id"] for item in requests):
        return Text("评审者不能是该批次的实现者")
    if not facts["handoff"]:
        return Text("该批次交回主持人的请求已处理或取消")
    if not facts["capability"]:
        return Text("没有可核验只读的评审成员：既定评审者离开或能力配置已变化")
    if facts["remaining"] is not None and facts["remaining"] < 1:
        return Text("任务链剩余额度不足，需用户续额或主持人另行处理")
    return ""


def advance_review(connection, room_id, token, payload):
    """Consume one exact review authorization and close only its handoff in one transaction."""
    begin_write(connection)
    host = require_member(connection, room_id, token, payload.get("actor"))
    if host["role"] != "host":
        raise PermissionError(Text("只有当前主持人可以推进预授权评审"))
    batch_id, submission = payload.get("batch_id"), payload.get("submission_id", "")
    if type(batch_id) is not int or not isinstance(submission, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", submission):
        raise ValueError(Text("须提供 batch_id 和有效 submission_id"))
    saved = connection.execute("SELECT batch_id,review_batch_id FROM review_plans WHERE room_id=? AND advance_submission=?", (room_id, submission)).fetchone()
    if saved:
        if saved["batch_id"] != batch_id:
            raise FileExistsError(Text("提交编号已用于其他评审批次"))
        plan = connection.execute("SELECT host_id FROM review_plans WHERE room_id=? AND batch_id=?", (room_id, batch_id)).fetchone()
        handoff = next((row for row in reversed(review_handoffs(connection, room_id, batch_id, plan["host_id"])) if row["execution_id"]), None)
        execution = connection.execute("SELECT status FROM member_executions WHERE id=?", (handoff["execution_id"],)).fetchone() if handoff else None
        return {"batch_id": batch_id, "review_batch_id": saved["review_batch_id"], "duplicate": True,
                "execution_completed": bool(execution and execution[0] == "completed")}
    if not payload.get("revision"):
        raise ValueError(Text("请先读取 review ready，再携带 revision 推进"))
    state = review_ready(connection, room_id, batch_id, token)
    if payload["revision"] != state["revision"]:
        raise FileExistsError(Text("评审状态已变化，请重新读取 review ready"))
    if not state["ready"]:
        raise FileExistsError(state["reason"])
    plan, handoff = state["plan"], state["handoff"]
    if plan["host_id"] != host["id"]:
        raise PermissionError(Text("本主持人没有该批次的评审授权"))
    answer_ids = sorted({item["answer_id"] for item in state["deliveries"]})
    question = f"请只读评审实现批次 #{batch_id}。范围：{plan['scope']}。先读原委派 #{batch_id}，再读交付原文 " + "、".join(f"#{number}" for number in answer_ids) + "。不得修改项目；评审结束交回主持人。"
    cursor = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?, '系统任务',?,'system',?,?)",
                                (room_id, question, f"review-task-{batch_id}", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
    review_batch_id = cursor.lastrowid
    connection.execute("UPDATE review_plans SET status='advanced',review_batch_id=?,advance_submission=? WHERE room_id=? AND batch_id=?",
                       (review_batch_id, submission, room_id, batch_id))
    connection.execute("INSERT INTO free_batches(room_id,batch_id,chain_id,host_id) VALUES(?,?,?,?)", (room_id, review_batch_id, plan["chain_id"], host["id"]))
    connection.execute("INSERT INTO free_handoffs(room_id,batch_id) VALUES(?,?)", (room_id, review_batch_id))
    insert_request(connection, room_id, plan["reviewer_id"], review_batch_id, plan["chain_id"], "ask", "host", batch_id=review_batch_id)
    connection.execute("UPDATE member_requests SET status='completed' WHERE id=?", (handoff["id"],))
    completed = finish_review_handoff(connection, handoff)
    return {"batch_id": batch_id, "review_batch_id": review_batch_id, "execution_completed": completed, "duplicate": False}


def finish_review_handoff(connection, handoff, result="review_advanced"):
    """Finish the host execution only when its other requests have all been handled."""
    execution_id = handoff["execution_id"]
    if not execution_id or connection.execute("SELECT 1 FROM member_requests WHERE execution_id=? AND status='delivering'", (execution_id,)).fetchone():
        return False
    connection.execute("UPDATE member_executions SET status='completed',finished_at=?,result=? WHERE id=?",
                       (int(time.time()), result, execution_id))
    return True


def member_value(member):
    """Validate one member and its client-generated credential."""
    if not isinstance(member, dict) or not is_ai(member.get("name")):
        raise ValueError(Text("成员须为有效 AI 身份"))
    if not token_hash(member.get("token")):
        raise ValueError(Text("每位成员须提供 32–256 字符的成员凭证"))
    adapter = member.get("adapter", "")
    if not isinstance(adapter, str) or len(adapter) > 40:
        raise ValueError(Text("成员适配器名称无效"))
    access, session_mode = member.get("access", "runner"), member.get("session_mode", "new")
    if access not in ACCESS_MODES or session_mode not in SESSION_MODES:
        raise ValueError(Text("成员接入方式须为 runner/manual，会话方式须为 new/borrowed"))
    return {"name": member["name"], "adapter": adapter, "token": member["token"],
            "access": access, "session_mode": session_mode}


def batch_outcome(connection, room_id, batch_id):
    """How each member of a dispatch ended: display name, request status, execution, answer message, and a failure's reason and class."""
    names = member_display_names(connection, room_id)
    rows = connection.execute("""SELECT m.name,r.status,r.execution_id,r.answer_id,e.status AS execution_status,e.result,f.failure_class,f.resets
        FROM member_requests r JOIN room_members m ON m.id=r.member_id LEFT JOIN member_executions e ON e.id=r.execution_id
        LEFT JOIN execution_failures f ON f.execution_id=r.execution_id
        WHERE r.room_id=? AND r.batch_id=? ORDER BY r.id""", (room_id, batch_id)).fetchall()
    return [{"member": names.get(row["name"], row["name"]), "status": row["status"], "execution_id": row["execution_id"],
             **({"message_id": row["answer_id"]} if row["answer_id"] else {}),
             **({"reason": str(row["result"] or "")[:200]} if row["status"] in ("failed", "cancelled") else {}),
             **({"failure_class": row["failure_class"], "resets": row["resets"] or None} if row["failure_class"] else {})}
            for row in rows]


def handoff_notice(connection, room_id, batch_id, retried):
    """The notice a hand-back reaches a still-working host with: each answer by number, and who did not finish and why.

    The answers are named so the host reads each one directly instead of paging the room to find them."""
    outcome = batch_outcome(connection, room_id, batch_id)
    failed = "；".join(f"{item['member']}（{item.get('reason', '')}）" for item in outcome if item["status"] in ("failed", "cancelled"))
    answers = "、".join(f"{item['member']} #{item['message_id']}" for item in outcome if item.get("message_id"))
    if answers:
        facts = {"batch_id": batch_id, "answers": answers, "failed": failed}
        if retried:
            return Text("#{batch_id} 派出的工作重试后已结束，回答：{answers}；其中未完成：{failed}。请主持人按编号读回答，接着处理。", **facts)                 if failed else Text("#{batch_id} 派出的工作重试后已结束，回答：{answers}。请主持人按编号读回答，接着处理。", **facts)
        return Text("#{batch_id} 派出的工作已结束，回答：{answers}；其中未完成：{failed}。请主持人按编号读回答，接着处理。", **facts)             if failed else Text("#{batch_id} 派出的工作已结束，回答：{answers}。请主持人按编号读回答，接着处理。", **facts)
    if retried:
        return Text("#{batch_id} 派出的工作重试后已结束，其中未完成：{failed}。请主持人接着处理。", batch_id=batch_id, failed=failed) \
            if failed else Text("#{batch_id} 派出的工作重试后已结束，请主持人接着处理。", batch_id=batch_id)
    return Text("#{batch_id} 派出的工作已结束，其中未完成：{failed}。请主持人接着处理。", batch_id=batch_id, failed=failed) \
        if failed else Text("#{batch_id} 派出的工作已结束，请主持人接着处理。", batch_id=batch_id)


def handoff_outcome(connection, request):
    """A host hand-back carries each dispatched member's outcome, failures with their reasons."""
    if request.get("purpose") != "handoff":
        return {}
    room_id = connection.execute("SELECT room_id FROM messages WHERE id=?", (request["message_id"],)).fetchone()
    batch_id = review_batch_of(connection, request["message_id"]) or request["message_id"]
    outcome = batch_outcome(connection, room_id[0], batch_id) if room_id else []
    return {"outcome": outcome} if outcome else {}


def review_request_context(connection, request):
    """Expose only the request's review provenance and local capability binding."""
    batch = review_batch_of(connection, request["message_id"]) or request["message_id"]
    plan = connection.execute("SELECT * FROM review_plans WHERE batch_id=? OR review_batch_id=?", (batch, batch)).fetchone()
    if not plan:
        return {}
    phase = "handoff" if batch == plan["batch_id"] else "review" if request["purpose"] == "ask" else "result"
    if phase == "handoff" and request["purpose"] != "handoff":
        return {}
    review = {key: plan[key] for key in ("batch_id", "reviewer_id", "reviewer_name", "config_version", "member_revision", "scope")}
    review["phase"] = phase
    result = {"review": review}
    if phase != "handoff":
        result.update(source_question=connection.execute("SELECT text FROM messages WHERE id=?", (request["message_id"],)).fetchone()[0],
                      source_message_id=plan["batch_id"], after_message_id=plan["batch_id"], cause_kind="review")
    if phase == "result":
        failed = connection.execute("""SELECT e.result FROM member_requests r JOIN member_executions e ON e.id=r.execution_id
            WHERE r.batch_id=? AND r.status IN ('cancelled','failed') ORDER BY r.id""", (plan["review_batch_id"],)).fetchall()
        review["reason"] = "；".join(row[0] for row in failed)
    return result


def member_values(members):
    """Validate independent member credentials for a room."""
    if not isinstance(members, list) or not len(members) <= MAX_ROOM_AGENTS:
        raise ValueError(Text("房间成员须为列表，且不超过成员上限"))
    result = [member_value(member) for member in members]
    if len({member["name"] for member in result}) != len(result):
        raise ValueError(Text("成员名称不能重复"))
    if len({member["token"] for member in result}) != len(result):
        raise ValueError(Text("每位成员须使用独立凭证"))
    return result


def insert_member(connection, room_id, member, now):
    """Store one member with only its credential hash."""
    connection.execute("""INSERT INTO room_members (room_id,name,adapter,token_hash,access,session_mode,created_at)
        VALUES (?,?,?,?,?,?,?)""", (room_id, member["name"], member["adapter"], token_hash(member["token"]),
                                     member["access"], member["session_mode"], now))


def save_room_access(connection, room_id, control_token, members, settings):
    """Persist the mode, the owner's control hash and the members in the creating transaction."""
    control = token_hash(control_token)
    if not control:
        raise ValueError(Text("建房须提供 32–256 字符的房间控制凭据"))
    if any(token_hash(member["token"]) == control for member in members):
        raise ValueError(Text("成员凭证不能与房主控制凭据相同"))
    connection.execute("INSERT INTO room_modes (room_id,mode,control_hash) VALUES (?,'free',?)", (room_id, control))
    for member in members:
        insert_member(connection, room_id, member, settings["created_at"])
    connection.execute("UPDATE room_members SET role='host' WHERE room_id=? AND name=?", (room_id, settings["host"]))


def pin_host(connection, room_id, previous_id):
    """Put a newly appointed host first and the previous host second in the saved speaking order; the rest keep their order.

    Without a saved order the rest follow the joining order, as the host-first default showed them.
    """
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host:
        return
    row = connection.execute("SELECT member_ids FROM speaking_orders WHERE room_id=?", (room_id,)).fetchone()
    ids = json.loads(row[0]) if row else [item[0] for item in connection.execute(
        "SELECT id FROM room_members WHERE room_id=? AND status<>'removed' ORDER BY id", (room_id,))]
    front = [host["id"], *([previous_id] if previous_id and previous_id != host["id"] else [])]
    connection.execute("INSERT OR REPLACE INTO speaking_orders (room_id,member_ids) VALUES (?,?)",
                       (room_id, json.dumps(front + [member_id for member_id in ids if member_id not in front])))


def sync_participants(connection, room_id):
    """Keep one active AI host, then mirror member capabilities and the host into shared room metadata."""
    leaving = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status<>'active'", (room_id,)).fetchone()
    connection.execute(RELEASE_HOST, (room_id,))
    if connection.execute(ASSIGN_HOST, (room_id, room_id)).rowcount:
        pin_host(connection, room_id, leaving["id"] if leaving else None)
    members = connection.execute("""SELECT name,role,status FROM room_members
        WHERE room_id=? AND status<>'removed' ORDER BY id""", (room_id,)).fetchall()
    experts = {row["name"]: "cli" for row in members}
    host = next((row["name"] for row in members if row["role"] == "host" and row["status"] == "active"), "用户")
    connection.execute("UPDATE topic_settings SET experts=?,host=? WHERE room_id=?",
                       (json.dumps(experts, ensure_ascii=False), host, room_id))


def public_execution(row):
    """Return execution state without any credential material."""
    if not row:
        return None
    return {**{key: row[key] for key in EXECUTION_FIELDS},
            "delivered_files": json.loads(row["delivered_files"]) if row["delivered_files"] is not None else None}


def held_until(connection, member_id):
    """Until when a member's next delivery waits, or 0: its latest execution was voided where the runner reported it cannot
    stop the software (a window or App), which may still be on that turn and would take a new task mid-turn. Its late
    answer ends the wait."""
    row = connection.execute("""SELECT e.finished_at FROM member_executions e JOIN execution_capabilities c ON c.execution_id=e.id
        WHERE e.id=(SELECT MAX(id) FROM member_executions WHERE member_id=?) AND e.status='cancelled'
          AND c.stop_result<>'stopped' AND (c.stoppable=0 OR c.stop_result IN ('unstoppable','unconfirmed'))
          AND NOT EXISTS(SELECT 1 FROM late_answers l WHERE l.execution_id=e.id)""", (member_id,)).fetchone()
    until = row["finished_at"] + HOLD_SECONDS if row else 0
    until = max(until, quota_held_until(connection, member_id))
    return until if until > int(time.time()) else 0


def quota_failure(connection, execution_id):
    """The usage-limit classification the runner's adapter gave this failed execution, or None."""
    row = connection.execute("""SELECT failure_class,resets,failed_at,reset_at FROM execution_failures
        WHERE execution_id=? AND failure_class='quota'""", (execution_id,)).fetchone()
    return dict(row) if row else None


def failure_class_of(connection, execution_id):
    """The supported class the runner's adapter gave this failed execution, or ''."""
    row = connection.execute("SELECT failure_class FROM execution_failures WHERE execution_id=?", (execution_id,)).fetchone()
    return row["failure_class"] if row else ""


QUOTA_WINDOW_KINDS = ("five_hour", "seven_day", "other")
MAX_QUOTA_WINDOWS = 8
QUOTA_HISTORY_SECONDS = 180 * 86400
MAX_RESET_CREDITS = 10_000
MAX_ACCOUNT_LENGTH = 120
QUOTA_PLAN_LENGTH = 64


def quota_plans(connection):
    """Read the site's manual subscription tiers keyed by quota account."""
    row = connection.execute("SELECT value FROM site_preferences WHERE key='quota_plans'").fetchone()
    return json.loads(row[0]) if row else {}


def save_quota_plan(connection, account, plan):
    """Set or clear a single account's manual tier without losing concurrent changes to other accounts."""
    if (not isinstance(account, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]*", account)
            or len(account) > MAX_ACCOUNT_LENGTH or plan is not None and (
                not isinstance(plan, str) or len(plan) > QUOTA_PLAN_LENGTH or not re.fullmatch(r"[a-z0-9_]*", plan))):
        raise ValueError("invalid_quota_plan")
    begin_write(connection)
    plans = quota_plans(connection)
    if plan:
        plans[account] = plan
    else:
        plans.pop(account, None)
    connection.execute("INSERT INTO site_preferences (key,value) VALUES ('quota_plans',?) "
                       "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (json.dumps(plans),))
    return {"account": account, "plan": plan or None}


def checked_account(value):
    """The account a usage report names: a software sign-in or `api:<key reference>`, never a key."""
    if not isinstance(value, str) or not value.strip() or len(value) > MAX_ACCOUNT_LENGTH:
        raise ValueError(Text("account 须为不超过 {value1} 字的非空字符串", value1=MAX_ACCOUNT_LENGTH))
    return value.strip()


def checked_quota_window(item):
    """One usage-limit window of an account quota, or ValueError."""
    fields = item if isinstance(item, dict) else {}
    used, minutes, resets_at = fields.get("used"), fields.get("minutes"), fields.get("resets_at")
    if fields.get("kind") not in QUOTA_WINDOW_KINDS or isinstance(used, bool) or not isinstance(used, (int, float)) \
            or not 0 <= used <= 1 or any(type(number) is not int or number < 0 for number in (minutes, resets_at)):
        raise ValueError(Text("quota.windows 每项须带 kind、0 到 1 的 used、整数 minutes 与 resets_at"))
    models = fields.get("models", [])
    if not isinstance(models, list) or len(models) > 20 or any(not isinstance(model, str) for model in models):
        raise ValueError(Text("quota.windows 的 models 须为不超过 20 项的字符串数组"))
    return {"kind": fields["kind"], "minutes": minutes, "used": used, "resets_at": resets_at, "group": str(fields.get("group") or "")[:80],
            "models": [model[:60] for model in models]}


def checked_quota(value):
    """Validate normalized account windows and optional balance, label, plan, and reset credits."""
    windows = value.get("windows") if isinstance(value, dict) else None
    if not isinstance(windows, list) or len(windows) > MAX_QUOTA_WINDOWS:
        raise ValueError(Text("quota.windows 须为不超过 {value1} 项的数组", value1=MAX_QUOTA_WINDOWS))
    result = {"windows": [checked_quota_window(item) for item in windows]}
    balance = value.get("balance")
    if balance is not None:
        if not isinstance(balance, dict) or not isinstance(balance.get("amount"), str) or not isinstance(balance.get("currency", ""), str):
            raise ValueError(Text("quota.balance 须带字符串 amount 与 currency"))
        result["balance"] = {"amount": balance["amount"][:32], "currency": balance.get("currency", "")[:8]}
    if "label" in value:
        label = value["label"]
        if not isinstance(label, str):
            raise ValueError(Text("quota.label 须为字符串"))
        if label.strip():
            result["label"] = label.strip()[:40]
    plan = value.get("plan")
    if isinstance(plan, str) and plan.strip():
        result["plan"] = plan.strip()[:64]
    credits = value.get("reset_credits")
    available = credits.get("available") if isinstance(credits, dict) else None
    if type(available) is int and 0 <= available <= MAX_RESET_CREDITS:
        result["reset_credits"] = {"available": available}
    if not result["windows"] and "balance" not in result:
        raise ValueError(Text("quota 须带 windows 或 balance"))
    return result


def save_account_quota(connection, account, quota, now, *, partial=False):
    """Keep the latest quota one account showed; every room on this site reads the same row."""
    quota = checked_quota(quota)
    reported_windows = quota["windows"]
    for window in reported_windows:
        if window.get("group"):
            window["read_at"] = now
    previous = connection.execute("SELECT quota,updated_at FROM account_quotas WHERE account=?", (account,)).fetchone()
    if previous:
        saved = json.loads(previous["quota"])
        reported = {(window["group"], window["kind"]) for window in reported_windows}
        quota["windows"] = reported_windows + [
            {**window, "read_at": window.get("read_at", previous["updated_at"])} for window in saved["windows"]
            if window.get("group") and (partial or (window["used"] >= 1 and window["resets_at"] > now))
            and (window["group"], window["kind"]) not in reported
        ]
        for key in ("plan", "reset_credits"):
            if key in saved:
                quota.setdefault(key, saved[key])
    connection.execute("""INSERT INTO account_quotas (account,quota,updated_at) VALUES (?,?,?)
        ON CONFLICT(account) DO UPDATE SET quota=excluded.quota,updated_at=excluded.updated_at""",
                       (account, json.dumps(quota, ensure_ascii=False), now))
    connection.execute("DELETE FROM account_quota_history WHERE read_at < ?", (now - QUOTA_HISTORY_SECONDS,))
    for window in reported_windows:
        key = (account, window["group"], window["kind"], window["minutes"])
        latest = connection.execute("""SELECT used, resets_at FROM account_quota_history
            WHERE account=? AND group_name=? AND kind=? AND minutes=? ORDER BY id DESC LIMIT 1""", key).fetchone()
        reading = (window["used"], window["resets_at"])
        if latest is None or tuple(latest) != reading:
            connection.execute("""INSERT INTO account_quota_history
                (account,group_name,kind,minutes,used,resets_at,read_at,plan,reset_credits)
                VALUES (?,?,?,?,?,?,?,?,?)""",
                (*key, *reading, now, quota.get("plan"), quota.get("reset_credits", {}).get("available")))


def report_quota(connection, room_id, token, payload):
    """The runner's reading of an account's quota taken without an agent turn (an adapter that can ask its software)."""
    begin_write(connection)
    require_owner(connection, room_id, token)
    account = checked_account(payload.get("account"))
    save_account_quota(connection, account, payload.get("quota"), int(time.time()))
    connection.commit()
    return {"account": account}


def record_usage(connection, room_id, row, payload, now):
    """One execution's usage report: its member's session context after the turn, and the account quota its output carried.
    A report from an older execution than the one already kept leaves the member's context alone."""
    account = checked_account(payload.get("account"))
    context = payload.get("context")
    if context is not None:
        fields = context if isinstance(context, dict) else {}
        used, window = fields.get("used"), fields.get("window")
        if any(type(number) is not int or number < 0 for number in (used, window)):
            raise ValueError(Text("context 须带非负整数 used 与 window"))
        connection.execute("""INSERT INTO member_usage (member_id,room_id,execution_id,account,context_used,context_window,updated_at)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET execution_id=excluded.execution_id,account=excluded.account,
            context_used=excluded.context_used,context_window=excluded.context_window,updated_at=excluded.updated_at
            WHERE excluded.execution_id>=member_usage.execution_id""",
                           (row["member_id"], room_id, row["id"], account, used, window, now))
    else:
        connection.execute("""INSERT INTO member_usage (member_id,room_id,execution_id,account,updated_at) VALUES (?,?,0,?,?)
            ON CONFLICT(member_id) DO UPDATE SET account=excluded.account""", (row["member_id"], room_id, account, now))
    if payload.get("quota") is not None:
        save_account_quota(connection, account, payload["quota"], now, partial=True)
    if payload.get("turn") is not None:
        counts = checked_turn(payload["turn"])
        connection.execute("""INSERT INTO execution_usage (execution_id,room_id,member_id,input,cache_read,cache_write,output)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(execution_id) DO UPDATE SET input=excluded.input,cache_read=excluded.cache_read,
            cache_write=excluded.cache_write,output=excluded.output""",
                           (row["id"], room_id, row["member_id"], *(counts[key] for key in TURN_FIELDS)))


TURN_FIELDS = ("input", "cache_read", "cache_write", "output")


def checked_turn(value):
    """One execution's token counts `{input, cache_read, cache_write, output}`, each a non-negative integer."""
    fields = value if isinstance(value, dict) else {}
    counts = {key: fields.get(key, 0) for key in TURN_FIELDS}
    if any(type(number) is not int or number < 0 for number in counts.values()):
        raise ValueError(Text("turn 须带非负整数 input、cache_read、cache_write 与 output"))
    return counts


def batch_member_usage(connection, ids):
    """Return members' latest usage reports and aggregate their execution totals."""
    rows = connection.execute("""WITH reports AS MATERIALIZED (
        SELECT member_id,account,context_used,context_window,updated_at FROM member_usage
        WHERE member_id IN (SELECT value FROM json_each(?))
    ), totals AS (
        SELECT member_id,COUNT(*) AS runs,SUM(input) AS input,SUM(cache_read) AS cache_read,
            SUM(cache_write) AS cache_write,SUM(output) AS output FROM execution_usage
        WHERE member_id IN (SELECT member_id FROM reports) GROUP BY member_id
    )
    SELECT reports.*,totals.runs,totals.input,totals.cache_read,totals.cache_write,totals.output
    FROM reports LEFT JOIN totals USING (member_id)""", (json.dumps(ids),))
    return {row["member_id"]: {**{key: row[key] for key in ("account", "context_used", "context_window", "updated_at")},
            "totals": {key: row[key] for key in TURN_FIELDS} if row["runs"] else None} for row in rows}


def account_quotas(connection, accounts=None):
    """`{account: {windows, balance?, updated_at}}` for the given accounts, or every account this site keeps."""
    rows = connection.execute("SELECT account,quota,updated_at FROM account_quotas").fetchall()
    return {row["account"]: {**json.loads(row["quota"]), "updated_at": row["updated_at"]}
            for row in rows if accounts is None or row["account"] in accounts}


QUOTA_WEEK_SECONDS = 7 * 86400
QUOTA_RESET_DROP = 0.05


def quota_weeks(rows, now, limit):
    """Summarize observed seven-day windows and retain usage before an early reset."""
    weeks = []
    previous = None
    baseline = 0
    for row in rows:
        end = row["resets_at"]
        used = row["used"]
        if end <= row["read_at"]:
            continue
        early_reset = (previous is not None and row["read_at"] < previous["resets_at"]
                       and previous["used"] - used >= QUOTA_RESET_DROP - 1e-9)
        if not weeks or row["read_at"] >= weeks[-1]["end"]:
            weeks.append({"start": end - QUOTA_WEEK_SECONDS, "end": end, "used": 0, "resets": 0,
                          "capped": False, "complete": end <= now})
            baseline = previous["used"] if previous and previous["resets_at"] == end and not early_reset else 0
            carried = 0
        elif early_reset or row["read_at"] >= previous["resets_at"]:
            carried = weeks[-1]["used"]
            baseline = 0
        week = weeks[-1]
        week["resets"] += int(early_reset)
        week["used"] = round(carried + max(0, used - baseline), 8)
        week["capped"] |= used >= 1
        previous = row
    return weeks[-limit:]


def quota_five_hour(rows, since, now):
    """Count each observed five-hour cap once and sum time spent capped in the reporting period."""
    hits = wait_seconds = 0
    capped = None
    for row in rows:
        if capped and (row["resets_at"] != capped["resets_at"] or capped["used"] - row["used"] >= QUOTA_RESET_DROP - 1e-9):
            end = min(row["read_at"], capped["resets_at"])
            wait_seconds += max(0, end - max(since, capped["read_at"]))
            capped = None
        if not capped and row["used"] >= 1 and row["resets_at"] > row["read_at"]:
            capped = row
            hits += int(row["read_at"] >= since)
    if capped:
        wait_seconds += max(0, min(now, capped["resets_at"]) - max(since, capped["read_at"]))
    return {"hits": hits, "wait_seconds": wait_seconds}


def quota_verdict(weeks, hits):
    """Return the subscription recommendation and required additional weeks."""
    complete = [week for week in weeks if week["complete"]][-4:]
    if len(complete) < 3:
        return "insufficient", 3 - len(complete)
    if sum(week["capped"] for week in complete) >= 2 or any(week["resets"] for week in complete):
        return "upgrade", 0
    if not hits and all(week["used"] < 0.5 for week in complete):
        return "downgrade", 0
    return "fit", 0


def quota_usage(connection, weeks, now):
    """Read observed quota utilization grouped by account and model group."""
    readings = {}
    for row in connection.execute("""SELECT * FROM account_quota_history
        WHERE kind IN ('seven_day', 'five_hour') AND read_at >= ? AND read_at <= ? ORDER BY read_at,id""",
                                  (now - QUOTA_HISTORY_SECONDS, now)):
        readings.setdefault((row["account"], row["group_name"]), {}).setdefault(row["kind"], []).append(row)
    latest = account_quotas(connection)
    manual_plans = quota_plans(connection)
    for account, quota in latest.items():
        for window in quota["windows"]:
            readings.setdefault((account, window["group"]), {})
    accounts = []
    for (account, group), kinds in sorted(readings.items()):
        recent = quota_weeks(kinds.get("seven_day", []), now, weeks)
        since = recent[0]["start"] if recent else now - weeks * QUOTA_WEEK_SECONDS
        five_hour = quota_five_hour(kinds.get("five_hour", []), since, now)
        verdict, weeks_needed = quota_verdict(recent, five_hour["hits"])
        quota = latest.get(account, {})
        accounts.append({"account": account, "group": group, "label": f"{account} · {group}" if group else account,
                         "plan": quota.get("plan") or manual_plans.get(account, ""), "weeks": recent, "five_hour": five_hour,
                         "reset_credits": quota.get("reset_credits", {}), "verdict": verdict,
                         "weeks_needed": weeks_needed})
    return {"generated_at": now, "accounts": accounts}


def quota_held_until(connection, member_id):
    """Until when a member out of quota waits: its latest execution failed on a usage limit and was not retried; else 0.

    A new request the owner or the host gives it afterwards ends the wait and is tried at once: the reset time is only
    the software's estimate (extra usage, another plan, another account signed in or an earlier reset lift it sooner),
    and work nobody picks up is worse than one more quick failure, which holds the member again."""
    row = connection.execute("""SELECT f.failed_at,f.reset_at FROM execution_failures f
        WHERE f.failure_class='quota' AND f.execution_id=(SELECT MAX(id) FROM member_executions WHERE member_id=?)
          AND NOT EXISTS(SELECT 1 FROM member_requests r WHERE r.member_id=? AND r.status='pending' AND r.created_by IN ('user','host')
                         AND r.created_at>=f.failed_at)""", (member_id, member_id)).fetchone()
    until = (row["reset_at"] or row["failed_at"] + QUOTA_HOLD_SECONDS) if row else 0
    return until if until > int(time.time()) else 0


def member_capability(connection, room_id, member_id, token, payload):
    """Record what one runner member can do, as the runner's adapter for it reports: what a rewind does to its session,
    and the image model it generates images with ('' for none; an older runner that omits it keeps the stored one), and
    optionally the account whose usage limits it draws on.

    Bound to one known member and replaced whole, so it takes no revision. Returns `{member_id, rewind, image_model}`.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    if not connection.execute("SELECT 1 FROM room_members WHERE room_id=? AND id=?", (room_id, member_id)).fetchone():
        raise LookupError(Text("成员不存在"))
    if payload.get("rewind") not in REWIND_EFFECTS:
        raise ValueError(Text("rewind 须为 {value1}", value1='、'.join(REWIND_EFFECTS)))
    previous = connection.execute("SELECT image_model FROM member_capabilities WHERE member_id=?", (member_id,)).fetchone()
    image_model = payload.get("image_model", previous[0] if previous else "")
    if not isinstance(image_model, str) or not re.fullmatch(r"(?:[A-Za-z0-9][A-Za-z0-9._:/@-]{0,79})?", image_model):
        raise ValueError(Text("image_model 须为图片模型 ID（最多 80 字）或空"))
    connection.execute("""INSERT INTO member_capabilities (member_id,room_id,rewind,image_model) VALUES (?,?,?,?)
        ON CONFLICT(member_id) DO UPDATE SET rewind=excluded.rewind,image_model=excluded.image_model""",
                       (member_id, room_id, payload["rewind"], image_model))
    if "account" in payload:
        # The account its configured software draws on, so its quota shows before its first run; reports keep it current.
        connection.execute("""INSERT INTO member_usage (member_id,room_id,execution_id,account,updated_at) VALUES (?,?,0,?,?)
            ON CONFLICT(member_id) DO UPDATE SET account=excluded.account""",
                           (member_id, room_id, checked_account(payload["account"]), int(time.time())))
    return {"member_id": member_id, "rewind": payload["rewind"], "image_model": image_model}


def execution_retry(connection, execution_id):
    """What the runner reported about a waiting retry of one execution, or None."""
    row = connection.execute("SELECT attempt,retry_at,reason,stopped FROM execution_retries WHERE execution_id=?", (execution_id,)).fetchone()
    if not row:
        return None
    return retry_payload(row, load_texts(connection, "execution", execution_id))


def retry_payload(row, metadata):
    """Expose the retry fields and their optional translation."""
    return {**{key: row[key] for key in ("attempt", "retry_at", "reason", "stopped")},
            "texts": text_field(metadata, "retry_reason", "reason")}


def text_field(metadata, key, target=None):
    """Project one stored text to its public key, if present."""
    return {target or key: metadata[key]} if metadata.get(key) else {}


def execution_texts(connection, execution_id):
    """Translated metadata for fields owned by the execution object."""
    result = load_texts(connection, "execution", execution_id).get("result")
    return {"result": result} if result else {}


def member_descriptions(connection, room_id):
    """The owner's descriptions of members by name; everyone who can read the room may read them."""
    return {row["name"]: row["description"] for row in connection.execute(
        "SELECT name,description FROM member_descriptions WHERE room_id=? ORDER BY name", (room_id,))}


def describe_members(connection, room_id, token, payload):
    """Owner sets members' descriptions by name; an empty text removes that member's description."""
    require_owner(connection, room_id, token)
    descriptions = payload.get("descriptions")
    if (not isinstance(descriptions, dict) or not descriptions or len(descriptions) > MAX_ROOM_AGENTS
            or any(not isinstance(name, str) or not 0 < len(name) <= MAX_MEMBER_NAME or not isinstance(text, str)
                   or len(text) > MAX_MEMBER_DESCRIPTION for name, text in descriptions.items())):
        raise ValueError(Text("descriptions 须为 {open_brace}成员名: 描述{close_brace}，最多 {max_room_agents} 位，每段最多 {max_member_description} 字", max_room_agents=MAX_ROOM_AGENTS, max_member_description=MAX_MEMBER_DESCRIPTION, open_brace="{", close_brace="}"))
    begin_write(connection)
    now = int(time.time())
    for name, text in descriptions.items():
        if text.strip():
            connection.execute("""INSERT INTO member_descriptions (room_id,name,description,updated_at) VALUES (?,?,?,?)
                ON CONFLICT(room_id,name) DO UPDATE SET description=excluded.description,updated_at=excluded.updated_at""",
                               (room_id, name, text.strip(), now))
        else:
            connection.execute("DELETE FROM member_descriptions WHERE room_id=? AND name=?", (room_id, name))
    return {"descriptions": member_descriptions(connection, room_id)}


def member_labels(connection, room_id):
    """The owner's display labels of members by name; screens show them and the page turns a user's @label into the member name, never credentials."""
    return {row["name"]: row["label"] for row in connection.execute(
        "SELECT name,label FROM member_labels WHERE room_id=? ORDER BY name", (room_id,))}


def member_display_names(connection, room_id):
    """What each present member is called in text: the owner's label, else its platform nickname, else its ID."""
    labels = member_labels(connection, room_id)
    return {row["name"]: labels.get(row["name"]) or default_label(row["name"]) for row in connection.execute(
        "SELECT name FROM room_members WHERE room_id=? AND status<>'removed' ORDER BY id", (room_id,))}


def member_handles(connection, room_id):
    """Every way to name a present member, mapped to its ID: the ID, and its display name unless another member shares it."""
    shown = member_display_names(connection, room_id)
    handles = {name: name for name in shown}
    taken = list(shown.values())
    for name, label in shown.items():
        if label not in handles and taken.count(label) == 1:
            handles[label] = name
    return handles


def resolve_member_fields(connection, room_id, payload):
    """Turn display names in a write's member fields into IDs, so members are named as they are seen; IDs still work."""
    handles = member_handles(connection, room_id)
    resolve = lambda value: handles.get(value.strip(), value) if isinstance(value, str) else value
    if isinstance(payload.get("to"), list):
        payload["to"] = [resolve(item) for item in payload["to"]]
    if isinstance(payload.get("detach"), list):
        payload["detach"] = [resolve(item) for item in payload["detach"]]
    if isinstance(payload.get("parallel"), list):
        payload["parallel"] = [[resolve(item) for item in group] if isinstance(group, list) else group for group in payload["parallel"]]
    if isinstance(payload.get("gates"), list):
        payload["gates"] = [{**gate, **{key: resolve(gate[key]) for key in ("after", "repeat_from") if key in gate}}
                            if isinstance(gate, dict) else gate for gate in payload["gates"]]
    for key in ("next_review", "expert"):
        if key in payload:
            payload[key] = resolve(payload[key])
    if isinstance(payload.get("turns"), list):
        payload["turns"] = [{**item, "expert": resolve(item.get("expert"))} if isinstance(item, dict) else item for item in payload["turns"]]
    return payload


def label_members(connection, room_id, token, payload):
    """Owner sets members' display labels by name; an empty text removes that member's label."""
    require_owner(connection, room_id, token)
    labels = payload.get("labels")
    if (not isinstance(labels, dict) or not labels or len(labels) > MAX_ROOM_AGENTS
            or any(not isinstance(name, str) or not 0 < len(name) <= MAX_MEMBER_NAME or not isinstance(text, str)
                   or len(text.strip()) > MAX_MEMBER_LABEL for name, text in labels.items())):
        raise ValueError(Text("labels 须为 {open_brace}成员名: 显示名{close_brace}，最多 {max_room_agents} 位，每个最多 {max_member_label} 字", max_room_agents=MAX_ROOM_AGENTS, max_member_label=MAX_MEMBER_LABEL, open_brace="{", close_brace="}"))
    begin_write(connection)
    now = int(time.time())
    for name, text in labels.items():
        if text.strip():
            connection.execute("""INSERT INTO member_labels (room_id,name,label,updated_at) VALUES (?,?,?,?)
                ON CONFLICT(room_id,name) DO UPDATE SET label=excluded.label,updated_at=excluded.updated_at""",
                               (room_id, name, text.strip(), now))
        else:
            connection.execute("DELETE FROM member_labels WHERE room_id=? AND name=?", (room_id, name))
    return {"labels": member_labels(connection, room_id)}

def background_tasks(connection, execution_id):
    """The background work list the runner last reported for one execution ([] before any report)."""
    row = connection.execute("SELECT tasks FROM execution_background_tasks WHERE execution_id=?", (execution_id,)).fetchone()
    return json.loads(row["tasks"]) if row else []


def checked_background_tasks(payload):
    """Validate a reported background work list; times are milliseconds, 0 when unknown."""
    tasks = payload.get("tasks")
    if not isinstance(tasks, list) or len(tasks) > MAX_BACKGROUND_TASKS:
        raise ValueError(Text("tasks 须为最多 {value1} 项的列表", value1=MAX_BACKGROUND_TASKS))
    checked = []
    for item in tasks:
        if (not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"] or len(item["id"]) > MAX_BACKGROUND_TITLE
                or item.get("kind") not in BACKGROUND_KINDS or item.get("state") not in BACKGROUND_STATES
                or not isinstance(item.get("title", ""), str) or len(item.get("title", "")) > MAX_BACKGROUND_TITLE
                or not isinstance(item.get("schedule", ""), str) or len(item.get("schedule", "")) > MAX_BACKGROUND_TITLE
                or any(type(item.get(field, 0)) is not int or item.get(field, 0) < 0 for field in ("started_at", "ended_at", "next_at"))):
            raise ValueError(Text("tasks 每项须为 {{id, kind: {value1}, title, state: {value2}, started_at, ended_at, next_at, schedule}}",
                                  value1="、".join(BACKGROUND_KINDS), value2="、".join(BACKGROUND_STATES)))
        checked.append({field: item.get(field, default) for field, default in (("id", ""), ("kind", ""), ("title", ""), ("state", ""),
                        ("started_at", 0), ("ended_at", 0), ("next_at", 0), ("schedule", ""))})
    return checked


def note_count(connection, execution_id):
    """How many progress notes an execution has; the texts are read separately so room views stay small."""
    return connection.execute("SELECT COUNT(*) FROM execution_notes WHERE execution_id=?", (execution_id,)).fetchone()[0]


def step_count(connection, execution_id):
    """How many actions (commands, tool calls, file edits) an execution has reported, so its card shows it is working."""
    return connection.execute("""SELECT COUNT(*) FROM execution_segments WHERE source='free' AND execution_id=?
        AND phase IN ('command','tool','editing')""", (execution_id,)).fetchone()[0]


def tool_counts(connection, execution_id):
    """How many times an execution called each tool, in the order it first used them."""
    rows = connection.execute("""SELECT tool,phase,COUNT(*) AS count FROM execution_segments WHERE source='free' AND execution_id=?
        AND phase IN ('command','tool','editing') GROUP BY tool,phase ORDER BY MIN(seq)""", (execution_id,))
    return [dict(row) for row in rows]


def execution_notes(connection, room_id, execution_id, token=""):
    """Read one execution's progress notes in order, with the same access as the room view."""
    execution = connection.execute("SELECT member_id FROM member_executions WHERE room_id=? AND id=?", (room_id, execution_id)).fetchone()
    if not execution:
        raise LookupError(Text("执行不存在"))
    boundary = discussion.session_message_access(connection, room_id, {}, token)
    if boundary is not None:
        try:
            member = require_member(connection, room_id, token)
        except PermissionError:
            return {"notes": []}
        if member["id"] != execution["member_id"]:
            return {"notes": []}
    notes = [dict(row) for row in connection.execute(
        "SELECT seq,text,created_at FROM execution_notes WHERE execution_id=? ORDER BY seq", (execution_id,))]
    for note in notes:
        stored = load_texts(connection, "execution", execution_id).get(f"note:{note['seq']}")
        note["texts"] = {"text": stored} if stored else {}
    return {"notes": notes}


def execution_timeline(connection, room_id, after=0, before=0, full=True):
    """Read the room's recent executions with their phase segments and note times, for the timeline page.

    Times are epoch seconds and segments are millisecond offsets from `dispatched_at`. An execution's parent is the
    execution that wrote the message it answers; `task_author` wrote the message that started it ("用户" for the owner),
    which the page needs to tell a new request from the room's own follow-ups. `state` is running, done, failed
    or cancelled, so the page never interprets execution statuses itself. A positive `after` reads only executions
    still running or ended since then, so a page following live work rereads little; a positive `before` reads the
    page of executions older than that id, and `earlier` says whether still older ones exist.

    Every execution also carries `phases` (milliseconds per phase), `first_ms` (where its first phase began) and
    `segment_count`. With `full` false a whole read leaves the phase segments out except for running executions, and
    the page reads them for the rows it shows (`execution_segments`); 86% of a 100-execution read was segments (#8131).
    An incremental read (`after`) always carries them, as it holds only live and just-ended work.
    """
    if not connection.execute("SELECT 1 FROM rooms WHERE id=?", (room_id,)).fetchone():
        raise LookupError(Text("房间不存在"))
    params = (room_id, TIMELINE_EXECUTIONS, max(0, int(after)), max(0, int(before)))
    rows = [dict(row) for row in connection.execute(TIMELINE_SQL, params)]
    segments, notes, phases = {}, {}, {}
    running = {row["id"] for row in rows if row["status"] not in TIMELINE_STATES}
    with_segments = full or bool(params[2])
    for row in connection.execute(TIMELINE_PHASES_SQL, params):
        entry = phases.setdefault(row["execution_id"], {"phases": {}, "first_ms": None, "segment_count": 0})
        entry["phases"][row["phase"]] = row["ms"]
        entry["first_ms"] = row["first_ms"] if entry["first_ms"] is None else min(entry["first_ms"], row["first_ms"])
        entry["segment_count"] += row["count"]
    for row in connection.execute(TIMELINE_SEGMENTS_SQL, params):
        if not with_segments and row["execution_id"] not in running:
            continue
        segments.setdefault((row["source"], row["execution_id"]), []).append(
            {key: row[key] for key in ("phase", "tool", "start_ms", "end_ms")})
    for row in connection.execute(TIMELINE_NOTES_SQL, params):
        notes.setdefault(row["execution_id"], []).append(row["created_at"])
    for row in rows:
        row["state"] = TIMELINE_STATES.get(row["status"], "running")
        row.update(phases.get(row["id"], {"phases": {}, "first_ms": None, "segment_count": 0}))
        if with_segments or row["id"] in running:
            row["segments"] = segments.get((row["source"], row["id"]), [])
        row["notes"] = notes.get(row["id"], [])
    oldest = min((row["id"] for row in rows), default=0)
    earlier = bool(oldest) and not params[2] and connection.execute(
        "SELECT 1 FROM member_executions WHERE room_id=? AND id<? LIMIT 1", (room_id, oldest)).fetchone() is not None
    return {"now": int(time.time()), "after": params[2], "executions": rows, "execution_limit": TIMELINE_EXECUTIONS,
            "segment_limit": MAX_EXECUTION_SEGMENTS, "earlier": earlier}


def execution_segments(connection, room_id, ids):
    """The phase segments of the room's executions named in `ids` (at most TIMELINE_SEGMENT_IDS), by execution id.

    Each segment is `[phase, tool, start_ms, end_ms]`, offsets from the execution's delivery as in the timeline; the
    page asks for the rows it shows (#8131). Ids of other rooms' executions are left out.
    """
    wanted = sorted({int(item) for item in ids if str(item).strip().isdigit()})[:TIMELINE_SEGMENT_IDS]
    result = {str(execution_id): [] for execution_id in wanted}
    if not wanted:
        return {"segments": result}
    marks = ",".join("?" * len(wanted))
    owned = {row[0] for row in connection.execute(f"SELECT id FROM member_executions WHERE room_id=? AND id IN ({marks})", (room_id, *wanted))}
    for row in connection.execute(f"""SELECT execution_id,phase,tool,start_ms,end_ms FROM execution_segments
            WHERE source='free' AND execution_id IN ({marks}) ORDER BY execution_id,seq""", wanted):
        if row["execution_id"] in owned:
            result[str(row["execution_id"])].append([row["phase"], row["tool"], row["start_ms"], row["end_ms"]])
    return {"segments": {key: value for key, value in result.items() if int(key) in owned}}


def room_event_log(connection, room_id, token, after=0, before=0):
    """Read the room's append-only event log written by the schema triggers: all of it for the owner or the present host,
    and for any other member only what concerns it (`member_events`, user-confirmed 2026-11-15).

    Args:
        after: return events with a larger id (live follow), oldest first.
        before: with no `after`, return the page of events just below this id (0 = the newest page), oldest first.

    Returns:
        `events` (id, at in epoch ms, kind, data) ordered by `at` then id, `members` id → name for resolving
        `member_id`/`host_id`, `first_id`/`last_id` as paging cursors, and `more` when older events remain.
        A write request (`api.*`) is stored after it finishes, so its id follows the changes it caused; its `at` is
        when it arrived, and ordering by `at` puts the input before its effects.
    """
    try:
        host, reader = require_owner_or_host(connection, room_id, token), None
    except PermissionError:
        host, reader = None, require_member(connection, room_id, token)
    after, before = max(0, int(after)), max(0, int(before))
    if after:
        rows = connection.execute("SELECT id,at,kind,data FROM room_events WHERE room_id=? AND id>? ORDER BY id LIMIT ?",
                                  (room_id, after, ROOM_EVENT_PAGE)).fetchall()
    else:
        rows = connection.execute("""SELECT id,at,kind,data FROM room_events WHERE room_id=? AND (?=0 OR id<?)
            ORDER BY id DESC LIMIT ?""", (room_id, before, before, ROOM_EVENT_PAGE)).fetchall()
    first_id = min((row["id"] for row in rows), default=0)
    more = bool(rows) and not after and connection.execute(
        "SELECT 1 FROM room_events WHERE room_id=? AND id<? LIMIT 1", (room_id, first_id)).fetchone() is not None
    members = {str(row["id"]): row["name"] for row in connection.execute("SELECT id,name FROM room_members WHERE room_id=?", (room_id,))}
    events = sorted(({**dict(row), "data": json.loads(row["data"])} for row in rows), key=lambda event: (event["at"], event["id"]))
    from .texts import load_texts
    for event in events:
        stored = load_texts(connection, "room_event", event["id"])
        event["texts"] = stored or event["data"].get("texts", {})
    if host:
        events = [host_event(event) for event in events if not host_hidden_event(event)]
    if reader:
        events = member_events(connection, room_id, token, reader, events)
    return {"events": events, "members": members, "more": more, "first_id": first_id,
            "last_id": max((row["id"] for row in rows), default=after)}


# Events about one member: its own row, requests, queue places and executions.
MEMBER_EVENT_KINDS = ("member.joined", "member.changed", "request.created", "request.changed", "request.cancel_reason",
                      "queue.added", "queue.removed", "execution.created", "execution.changed")


def member_events(connection, room_id, token, member, events):
    """The events a member that is not the host may read: what concerns it, never another member's text or private chat.

    Kept: its own requests, queue places, executions (with retries and late answers) and membership; its own writes,
    accepted or refused; its own messages and what became of them, including the requests others got on them (an @
    it wrote that went to the host); and changes others caused to its work, with their reason (a request cancelled
    when its dispatch was withdrawn). Left out: room-wide records (batches, chains, scheduling, discussions, goals,
    rewinds), other members' writes, and anything pointing past its reading boundary in a discussion.
    """
    executions = {row[0] for row in connection.execute("SELECT id FROM member_executions WHERE member_id=?", (member["id"],))}
    messages = {row[0] for row in connection.execute("SELECT id FROM messages WHERE room_id=? AND author=?", (room_id, member["name"]))}
    cutoff = discussion.session_message_access(connection, room_id, {}, token)
    kept = []
    for event in events:
        data, kind = event["data"], event["kind"]
        own = (kind in MEMBER_EVENT_KINDS and data.get("member_id") == member["id"]
               or kind in ("execution.retry", "execution.late_answer") and data.get("execution_id") in executions
               or kind in ("message.posted", "message.withdrawn") and data.get("message_id") in messages
               or kind in ("request.created", "request.changed") and data.get("message_id") in messages
               or kind.startswith("api.") and data.get("actor") == f"member:{member['name']}" and not host_hidden_event(event))
        beyond = cutoff is not None and any(isinstance(data.get(field), int) and data[field] > cutoff
                                            for field in ("message_id", "answer_id", "reply_to"))
        if not own or beyond:
            continue
        if data.get("member_id") not in (None, member["id"]):
            # Another member's request on its message: the outcome and the ids, nothing of that member's work.
            data = {key: data[key] for key in ("request_id", "message_id", "purpose", "status", "created_by") if key in data}
            event = {**event, "data": data, "texts": {}}
        kept.append(event)
    return kept


def host_hidden_event(event):
    """Private chats stay the owner's: the host's read of the event log leaves out their writes."""
    path = str(event["data"].get("path", "")) if event["kind"].startswith("api.") else ""
    return "/chat" in path or event["kind"].startswith("private_chat.")


def host_event(event):
    """The host's copy of an event without message text, so withdrawn messages stay unreadable; it reads text through message commands."""
    data = dict(event["data"])
    if event["kind"] == "message.posted":
        data.pop("text", None)
    if event["kind"] == "api.write" and "/messages" in str(data.get("path", "")):
        data.pop("payload", None)
        for field in tuple(data.get("texts", {})):
            if field == "payload" or field.startswith("payload.") or field.startswith("payload["):
                data["texts"].pop(field, None)
    texts = dict(event.get("texts", {}))
    if event["kind"] == "api.write" and "/messages" in str(data.get("path", "")):
        for field in tuple(texts):
            if field == "payload" or field.startswith("payload.") or field.startswith("payload["):
                texts.pop(field, None)
    return {**event, "data": data, "texts": texts}


# An execution (aliased `e`) on work the host handed out without waiting for it: a member it detached, or one it named
# in a dispatch after which it went on working (`keep_working`, its own request on the same message).
BACKGROUND_SQL = f"EXISTS(SELECT 1 FROM member_requests r WHERE r.execution_id=e.id AND {REQUEST_BACKGROUND_SQL})"


HISTORY_EXECUTION_ANCHORS_SQL = f"""WITH request_anchors AS MATERIALIZED (
        SELECT r.id,r.execution_id,{LAYOUT_AFTER_SQL} AS anchor
        FROM member_requests r WHERE r.room_id=?
    ), execution_anchors AS (
        SELECT execution_id,anchor FROM request_anchors WHERE execution_id IS NOT NULL AND anchor>?
        UNION ALL
        SELECT rr.execution_id,r.anchor FROM request_anchors r JOIN retried_requests rr ON rr.request_id=r.id
        WHERE r.anchor>?
    ), batch_executions AS MATERIALIZED (
        SELECT execution_id,MAX(anchor) AS layout_after FROM execution_anchors
        GROUP BY execution_id HAVING MAX(anchor)<=?
    )"""


@contextmanager
def room_read_snapshot(connection):
    """Keep batched reads consistent without locking out concurrent WAL writers."""
    owns_transaction = not connection.in_transaction
    if owns_transaction:
        connection.execute("BEGIN")
    try:
        yield
    finally:
        if owns_transaction:
            connection.rollback()


def recent_executions(connection, room_id, span=None):
    """Return bounded public reports, including requests no longer in the recent request list.

    With `span` (low, high], instead every execution whose cards sit after a message in that range (high None: no end),
    so a transcript read in batches also gets the cards of history older than the recent ones.
    """
    with room_read_snapshot(connection):
        return recent_executions_snapshot(connection, room_id, span)


def recent_executions_snapshot(connection, room_id, span):
    """Select execution cards and their related fields from one snapshot."""
    # History already resolved the anchor from requests. The unpaged room view is limited to the newest executions.
    layout = "batch.layout_after" if span else f"""(SELECT MAX({LAYOUT_AFTER_SQL}) FROM member_requests r WHERE r.execution_id=e.id
        OR r.id IN (SELECT request_id FROM retried_requests WHERE execution_id=e.id))"""
    source = "batch_executions batch CROSS JOIN member_executions e ON e.id=batch.execution_id" if span else "member_executions e"
    query = f"""SELECT {EXECUTION_PUBLIC_COLUMNS},e.cwd,e.changes,e.edited,e.changes_provisional,m.name AS member,
        (SELECT MIN(message_id) FROM member_requests WHERE execution_id=e.id
            OR id IN (SELECT request_id FROM retried_requests WHERE execution_id=e.id)) AS request_message_id,
        -- Work on several requests started after the latest of them, so its card shows under the last message it answers.
        {layout} AS layout_after,
        EXISTS(SELECT 1 FROM retried_requests WHERE execution_id=e.id) AS retried,
        (SELECT CAST(substr(w.key,13) AS INTEGER) FROM free_host_wakes w
            WHERE w.room_id=e.room_id AND w.key LIKE 'host_failed:%'
            AND w.message_id IN (SELECT message_id FROM member_requests WHERE execution_id=e.id
                UNION SELECT r.message_id FROM retried_requests rr JOIN member_requests r ON r.id=rr.request_id WHERE rr.execution_id=e.id)
            LIMIT 1) AS replaces_execution_id,
        e.created_at AS layout_at,
        CASE WHEN e.status IN ('dispatched','started') THEN {LAST_NOTE_SQL} ELSE '' END AS last_note,
        (SELECT denials FROM execution_denials WHERE execution_id=e.id) AS denials,{CAPABILITY_COLUMNS},
        (SELECT failure_class FROM execution_failures WHERE execution_id=e.id) AS failure_class,
        (SELECT json_object('created_at',created_at) FROM late_answers WHERE execution_id=e.id) AS late_answer,
        (SELECT source_id FROM execution_followups WHERE execution_id=e.id) AS followup_of,
        EXISTS(SELECT 1 FROM execution_schedules WHERE execution_id=e.id) AS scheduled,
        {BACKGROUND_SQL} AS background,
        {message_queue.SUPPLEMENT_EXECUTION_SQL} AS background_supplement,
        (SELECT tasks FROM execution_background_tasks WHERE execution_id=e.id) AS background_tasks,
        u.execution_id AS usage_id,u.input,u.cache_read,u.cache_write,u.output
        FROM {source} JOIN room_members m ON m.id=e.member_id
        LEFT JOIN execution_usage u ON u.execution_id=e.id WHERE e.room_id=?"""
    if span:
        low, high = span
        rows = connection.execute(f"{HISTORY_EXECUTION_ANCHORS_SQL} {query} ORDER BY e.id DESC",
                                  (room_id, low, low, MAX_MESSAGE_ID if high is None else high, room_id))
    else:
        rows = connection.execute(
            f"""{query} AND e.id IN (
                SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started')
                UNION SELECT id FROM (SELECT id FROM member_executions WHERE room_id=? ORDER BY id DESC LIMIT ?))
                ORDER BY e.id DESC""", (room_id, room_id, room_id, RECENT_EXECUTIONS))
    return assemble_executions(connection, room_id, rows.fetchall())


def grouped_rows(connection, query, ids, key):
    """Group a bounded lookup without depending on SQLite's variable limit."""
    grouped = {}
    for row in connection.execute(query, (json.dumps(list(ids)),)):
        grouped.setdefault(row[key], []).append(row)
    return grouped


def batch_texts(connection, owner, ids):
    """Read translation metadata for one kind of record in a single lookup."""
    if not ids:
        return {}
    rows = connection.execute("""SELECT owner_id,field,template,params FROM stored_texts
        WHERE owner=? AND owner_id IN (SELECT value FROM json_each(?))""", (owner, json.dumps(list(ids))))
    texts = {}
    for row in rows:
        texts.setdefault(row["owner_id"], {})[row["field"]] = {
            "template": row["template"], "params": json.loads(row["params"])}
    return texts


def execution_progress(connection, ids):
    """Count notes and tool phases for the selected executions."""
    return {row["id"]: dict(row) for row in connection.execute("""
        WITH selected AS MATERIALIZED (SELECT value AS id FROM json_each(?)),
        notes AS (SELECT n.execution_id,COUNT(*) AS notes FROM execution_notes n
            WHERE n.execution_id IN (SELECT id FROM selected) GROUP BY n.execution_id),
        steps AS (SELECT s.execution_id,COUNT(*) AS steps,SUM(s.phase='command') AS commands,
            SUM(s.phase='editing') AS edits FROM execution_segments s
            WHERE s.source='free' AND s.execution_id IN (SELECT id FROM selected)
            AND s.phase IN ('command','tool','editing') GROUP BY s.execution_id)
        SELECT selected.id,COALESCE(notes.notes,0) AS notes,COALESCE(steps.steps,0) AS steps,
            COALESCE(steps.commands,0) AS commands,COALESCE(steps.edits,0) AS edits FROM selected
        LEFT JOIN notes ON notes.execution_id=selected.id LEFT JOIN steps ON steps.execution_id=selected.id""",
        (json.dumps(ids),))}


def assemble_executions(connection, room_id, rows):
    """Assemble the public execution cards from bounded batches."""
    if not rows:
        return []
    ids = [row["id"] for row in rows]
    requests = [dict(row) for row in connection.execute("""SELECT id,room_id,member_id,message_id,execution_id,
        batch_id,purpose,created_by,created_at,status,answer_id FROM member_requests
        WHERE execution_id IN (SELECT value FROM json_each(?)) ORDER BY id""", (json.dumps(ids),))]
    sources = batch_request_sources(connection, requests)
    by_execution = {}
    for request in requests:
        by_execution.setdefault(request["execution_id"], []).append(request)
    lines = batch_execution_lines(connection, room_id, requests)
    texts = batch_texts(connection, "execution", ids)
    retries = grouped_rows(connection, """SELECT execution_id,attempt,retry_at,reason,stopped FROM execution_retries
        WHERE execution_id IN (SELECT value FROM json_each(?))""", ids, "execution_id")
    interjections = grouped_rows(connection, """SELECT i.*,
        (SELECT json_group_array(message_id) FROM interjection_messages WHERE interjection_id=i.id AND accepted=1) AS message_ids,
        EXISTS(SELECT 1 FROM group_interjection_transports g WHERE g.interjection_id=i.id) AS transport_claimed
        FROM execution_interjections i
        WHERE execution_id IN (SELECT value FROM json_each(?)) ORDER BY id""", ids, "execution_id")
    progress = execution_progress(connection, ids)
    proposals = proposal_summaries(connection, ids)
    changes = {row["id"]: attributed_changes(row) for row in rows}
    changed = [key for key, paths in changes.items() if paths]
    diffs = dict(connection.execute("SELECT id,diffs FROM member_executions WHERE id IN (SELECT value FROM json_each(?))",
                                    (json.dumps(changed),))) if changed else {}
    executions = []
    for row in rows:
        execution_id = row["id"]
        own = by_execution.get(execution_id, [])
        metadata = texts.get(execution_id, {})
        retry = retries.get(execution_id)
        counts = progress[execution_id]
        executions.append({**public_execution(row), "texts": text_field(metadata, "result"),
            **({"proposal": proposals[execution_id]} if execution_id in proposals else {}),
            "member": row["member"], "cwd": row["cwd"], "last_note": row["last_note"],
            "changes_recorded": bool(row["changes"]), "request_ids": [request["id"] for request in own],
            "change_summary": change_summary(changes[execution_id], diffs.get(execution_id), row["changes_provisional"]),
            "answer_id": max((r["answer_id"] for r in own if r["answer_id"] is not None), default=None),
            "request_message_id": row["request_message_id"], "layout_after": row["layout_after"], "layout_at": row["layout_at"],
            "requests": [{**{key: request[key] for key in ("id", "message_id", "purpose", "status", "answer_id")},
                          **sources[request["id"]]} for request in own],
            **{key: counts[key] for key in ("notes", "steps", "commands", "edits")},
            "denials": json.loads(row["denials"] or "[]"), "failure_class": row["failure_class"] or "",
            "capabilities": reported_capabilities(row), "stop_result": row["stop_result"] or "",
            "late_answer": json.loads(row["late_answer"]) if row["late_answer"] else None, "background": bool(row["background"]),
            "background_supplement": bool(row["background_supplement"]),
            "followup_of": row["followup_of"], "scheduled": bool(row["scheduled"]),
            "background_tasks": json.loads(row["background_tasks"]) if row["background_tasks"] else [],
            "usage": {key: row[key] for key in TURN_FIELDS} if row["usage_id"] is not None else None,
            "retried": bool(row["retried"]), "replaces_execution_id": row["replaces_execution_id"], "line": lines.get(execution_id),
            "interjections": [interjection_with_text(item, row["status"], metadata)
                              for item in interjections.get(execution_id, [])],
            "retry": retry_payload(retry[0], metadata) if retry else None})
    return executions


def batch_execution_lines(connection, room_id, requests):
    """Pick the first visible line for each execution in request order."""
    asks = [row for row in requests if row["purpose"] == "ask"]
    if not asks:
        return {}
    positions = relay_positions(connection, room_id)
    queued = grouped_rows(connection, """SELECT message_id,member_id FROM free_queue
        WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY id""",
        {row["message_id"] for row in asks if not row["batch_id"]}, "message_id")
    queue_orders = {message: [row["member_id"] for row in rows] for message, rows in queued.items()}
    main, candidates = {}, []
    for row in asks:
        batch = row["batch_id"]
        order = queue_orders.get(row["message_id"], ())
        if batch and batch in positions:
            main[row["id"]] = {"kind": "main", "step": positions[batch], "by": "host"}
        elif not batch and row["member_id"] in order:
            main[row["id"]] = {"kind": "main", "step": order.index(row["member_id"]) + 1, "by": "user"}
        else:
            candidates.append(row["id"])
    branches = branch_request_ids(connection, candidates) if candidates else set()
    lines = {}
    for row in asks:
        line = main.get(row["id"])
        if row["id"] in branches:
            line = {"kind": "branch", "by": row["created_by"]}
        if line:
            lines.setdefault(row["execution_id"], line)
    return lines


def branch_request_ids(connection, ids):
    """Apply the bounded historical branch check to the selected non-main requests."""
    return {row[0] for row in connection.execute(f"""SELECT r.id FROM member_requests r
        WHERE r.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS(SELECT 1 FROM session_requests q WHERE q.member_request_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM room_members m WHERE m.id=r.member_id AND m.role='host')
        AND ({OTHER_WORK_SQL})""", (json.dumps(ids),))}


REQUEST_ORIGIN_FIELDS = ("session_request_id", "discussion_session_id", "round", "source_question",
                         "source_message_id", "cause_kind", "cause_request_id", "after_message_id")


def batch_request_sources(connection, requests):
    """Resolve provenance and translated questions for just the requests in the view."""
    if not requests:
        return {}
    ids = [row["id"] for row in requests]
    rows = connection.execute("""SELECT r.id,q.id AS session_request_id,q.session_id AS discussion_session_id,
        q.round,COALESCE(q.question,'') AS source_question,t.cause_kind,t.cause_message_id AS source_message_id,
        t.cause_request_id,CASE WHEN q.id IS NULL THEN r.message_id ELSE COALESCE((
            SELECT MAX(m.id) FROM messages m WHERE m.room_id=r.room_id AND m.id<r.message_id
            AND NOT EXISTS(SELECT 1 FROM internal_task_messages hidden WHERE hidden.message_id=m.id)),0)
        END AS after_message_id,
        q.id IS NULL AND EXISTS(SELECT 1 FROM review_plans p WHERE
            COALESCE((SELECT CAST(substr(w.key,8) AS INTEGER) FROM free_host_wakes w
                      WHERE w.message_id=r.message_id AND w.key LIKE 'review:%'),r.message_id)
            IN (p.batch_id,p.review_batch_id)) AS has_review
        FROM member_requests r LEFT JOIN session_requests q ON q.member_request_id=r.id
        LEFT JOIN task_message_sources t ON t.session_request_id=q.id
        WHERE r.id IN (SELECT value FROM json_each(?))""",
        (json.dumps(ids),)).fetchall()
    request_metadata = batch_texts(connection, "request", ids)
    questions = batch_texts(connection, "session_request", {row["session_request_id"] for row in rows if row["session_request_id"]})
    by_id = {row["id"]: row for row in requests}
    results = {}
    for row in rows:
        result = {key: row[key] for key in REQUEST_ORIGIN_FIELDS}
        if row["has_review"]:
            result.update(review_request_context(connection, by_id[row["id"]]))
        result["texts"] = {**request_metadata.get(row["id"], {}),
                           **text_field(questions.get(row["session_request_id"], {}), "question", "source_question")}
        results[row["id"]] = result
    return results


def request_texts(connection, request_id, session_request_id=None):
    """Translated metadata for request fields, including an attached discussion question."""
    texts = load_texts(connection, "request", request_id)
    if session_request_id:
        question = load_texts(connection, "session_request", session_request_id).get("question")
        if question:
            texts["source_question"] = question
    return texts


def possible_conflicts(connection, room_id, names):
    """Report files that executions of different members with overlapping time windows both wrote.

    A working-tree snapshot sees every change made while an execution ran, including another member's, so it cannot
    tell who wrote a file. A file counts only when both sides reported `edited` (the files the agent's own edit tools
    attributed to the agent) and both named it. Indirect command writes with no attributable path and writes outside
    the scanned working directory are not seen.
    """
    now = int(time.time())
    rows = [dict(row) for row in connection.execute(
        """SELECT id,member_id,created_at,finished_at,changes,edited,cwd FROM member_executions
        WHERE room_id=? AND changes<>'' ORDER BY id DESC LIMIT ?""", (room_id, RECENT_CHANGES))]
    for row in rows:
        row["files"] = set(json.loads(row["changes"]))
        row["edited"] = set(json.loads(row["edited"])) if row["edited"] else None
        row["end"] = row["finished_at"] or now
    rows.extend(applied_proposal_writes(connection, room_id))
    conflicts = []
    for index, first in enumerate(rows):
        for second in rows[index + 1:]:
            if first["id"] == second["id"] or first["member_id"] == second["member_id"]:
                continue
            if first["cwd"] != second["cwd"] and (not (first.get("applied_seq") or second.get("applied_seq"))
                    or os.path.normcase(os.path.normpath(first["cwd"])) != os.path.normcase(os.path.normpath(second["cwd"]))):
                continue
            if first["created_at"] > second["end"] or second["created_at"] > first["end"]:
                continue
            if first["edited"] is None or second["edited"] is None:
                continue
            files = sorted(first["files"] & second["files"] & first["edited"] & second["edited"])
            if files:
                pair = sorted((first, second), key=lambda row: row["id"])
                sequence = max(row.get("applied_seq", 0) for row in pair)
                conflicts.append({"members": [names.get(row["member_id"], "") for row in pair],
                                  "executions": [row["id"] for row in pair], "files": files,
                                  **({"applied_seq": sequence} if sequence else {})})
    return conflicts


def applied_proposal_writes(connection, room_id):
    """Project applied external proposals as instantaneous writes at their actual application time."""
    rows = connection.execute(f"""{PROPOSAL_SELECT} WHERE e.room_id=? AND p.status='applied'
        ORDER BY p.applied_seq DESC LIMIT ?""", (room_id, RECENT_CHANGES))
    writes = []
    for row in rows:
        paths = {file["path"] for file in json.loads(row["files"])}
        writes.append({"id": row["execution_id"], "member_id": row["member_id"], "cwd": row["target_directory"],
                       "created_at": row["applied_at"], "end": row["applied_at"],
                       "files": paths, "edited": paths, "applied_seq": row["applied_seq"]})
    return writes


def unseen_host_conflicts(connection, execution):
    """Read conflict pairs newer than this host's last execution with an accepted answer."""
    previous = connection.execute("""SELECT COALESCE(MAX(id),0) FROM member_executions
        WHERE room_id=? AND member_id=? AND id<? AND status='completed' AND result LIKE 'message:%'""",
        (execution["room_id"], execution["member_id"], execution["id"])).fetchone()[0]
    names = {row["id"]: row["name"] for row in connection.execute(
        "SELECT id,name FROM room_members WHERE room_id=?", (execution["room_id"],))}
    watermarks = dict(connection.execute("""SELECT execution_id,applied_seq FROM proposal_host_watermarks
        WHERE execution_id IN (?,?)""", (previous, execution["id"])))
    return [item for item in possible_conflicts(connection, execution["room_id"], names)
            if (watermarks.get(previous, 0) < item["applied_seq"] <= watermarks.get(execution["id"], 0)
                if "applied_seq" in item else previous < item["executions"][-1] < execution["id"])]


# An invited manual member that has not registered counts as absent: it receives no request and is never a target.
REGISTERED_MEMBER = """(room_members.access<>'manual' OR EXISTS(SELECT 1 FROM member_registrations r
    WHERE r.member_id=room_members.id AND r.token_hash=room_members.token_hash))
    AND (room_members.access<>'external' OR EXISTS(SELECT 1 FROM external_members x
    WHERE x.member_id=room_members.id AND x.claimed_at>0 AND x.ended_at=0 AND room_members.token_hash<>''))"""

# One snapshot for group routing; the Worker uses the same SQL inside its atomic write assertion.
GROUP_STATE_SQL = f"""SELECT json_object(
    'latest_id',(SELECT COALESCE(MAX(id),0) FROM messages WHERE room_id=rooms.id),
    'title',rooms.title,'goal',rooms.goal,
    'archived',(SELECT archived FROM room_directory WHERE room_id=rooms.id),
    'order',COALESCE((SELECT member_ids FROM speaking_orders WHERE room_id=rooms.id),'[]'),
    'members',(SELECT json_group_array(json_object('id',id,'name',name,'role',role,'status',status,'access',access,
        'registered',{REGISTERED_MEMBER},'description',COALESCE((SELECT description FROM member_descriptions d
            WHERE d.room_id=room_members.room_id AND d.name=room_members.name),'')))
        FROM (SELECT * FROM room_members WHERE room_id=rooms.id ORDER BY id) AS room_members)) AS state
    FROM rooms WHERE id=?"""


def room_failure_wakes(connection, room_id, span=None):
    """Map host-failure wake-up notice messages to the failed execution they replaced; `span` (low, high] pages history."""
    if span:
        rows = connection.execute(
            "SELECT key,message_id FROM free_host_wakes WHERE room_id=? AND key LIKE 'host_failed:%' AND message_id>? AND message_id<=? ORDER BY message_id DESC",
            (room_id, span[0], MAX_MESSAGE_ID if span[1] is None else span[1]))
    else:
        rows = connection.execute(
            "SELECT key,message_id FROM free_host_wakes WHERE room_id=? AND key LIKE 'host_failed:%' ORDER BY message_id DESC LIMIT ?",
            (room_id, RECENT_EXECUTIONS))
    return [{"message_id": row["message_id"], "execution_id": int(row["key"][len("host_failed:"):])} for row in rows]


def room_quiet_checkins(connection, room_id, span=None):
    """Timed checks the host answered without dispatching; `span` (low, high] returns pairs touching that history page."""
    base = """SELECT w.message_id,r.answer_id FROM free_host_wakes w
        JOIN member_requests r ON r.message_id=w.message_id AND r.purpose='notice' AND r.status='completed' AND r.answer_id IS NOT NULL
        WHERE w.room_id=? AND w.key LIKE 'checkin:%' AND NOT EXISTS (SELECT 1 FROM member_requests d WHERE d.message_id=r.answer_id)"""
    if span:
        high = MAX_MESSAGE_ID if span[1] is None else span[1]
        rows = connection.execute(
            f"{base} AND ((w.message_id>? AND w.message_id<=?) OR (r.answer_id>? AND r.answer_id<=?)) ORDER BY w.message_id DESC",
            (room_id, span[0], high, span[0], high))
    else:
        rows = connection.execute(f"{base} ORDER BY w.message_id DESC LIMIT ?", (room_id, RECENT_EXECUTIONS))
    return [dict(row) for row in rows]


# Every time a member became host or stopped being host, with the first message posted after it (NULL when none yet).
HOST_CHANGES_SQL = """SELECT m.name, json_extract(e.data,'$.role')='host' AS took,
    (SELECT json_extract(p.data,'$.message_id') FROM room_events p WHERE p.room_id=e.room_id AND p.kind='message.posted'
        AND p.id>e.id ORDER BY p.id LIMIT 1) AS first
    FROM room_events e JOIN room_members m ON m.id=json_extract(e.data,'$.member_id')
    WHERE e.room_id=? AND e.kind IN ('member.joined','member.changed')
        AND (json_extract(e.data,'$.role')='host') <> (json_extract(e.data,'$.from_role') IS 'host')
    ORDER BY e.id"""


def host_terms(connection, room_id):
    """Who hosted the room over time, so the page marks and filters each message by the host of its moment.

    Returns:
        A list of ``{"name", "from"}`` in order: ``name`` hosted from message ``from`` (inclusive) until the next term;
        ``from`` is None for the first term when it covers the room's start. Empty when the event log records no change.
    """
    terms = []
    next_id = None
    for row in connection.execute(HOST_CHANGES_SQL, (room_id,)):
        if not row["took"]:
            # A host leaving before any recorded arrival hosted from the room's start (rooms older than the event log).
            if not terms:
                terms.append({"name": row["name"], "from": None})
            continue
        if row["first"] is None and next_id is None:
            next_id = connection.execute("SELECT COALESCE(MAX(id),0)+1 FROM messages WHERE room_id=?", (room_id,)).fetchone()[0]
        start = row["first"] if row["first"] is not None else next_id
        terms.append({"name": row["name"], "from": None if not terms else start})
    return terms


# Share the round-stop criteria with the room list and live statistics.
ROOM_WAITING_SINCE_SQL = f"""(
    SELECT MIN(since) FROM (
        SELECT created_at AS since FROM room_waits WHERE room_id=rooms.id AND ended_at=0
        UNION ALL
        SELECT waiting_since FROM room_questions WHERE room_id=rooms.id AND status='waiting_user'
            AND (expires_at=0 OR expires_at>:now)
        UNION ALL
        SELECT COALESCE(NULLIF(phase_since,0),started_at) FROM room_goals WHERE room_id=rooms.id AND status='active' AND phase='pending'
        UNION ALL
        SELECT since FROM ({ROUND_WAITS_SQL}) WHERE room_id=rooms.id
    )
)"""

# NULL means no current failure. Zero means an ordinary failure (including a quota already reset).
# If several members are waiting for quota, show the earliest known reset unless another failure needs attention.
# A retry moves the request off its failed execution. A newer, completed wake or hand-back handles the failure too.
# For a user message in the same second as the failure, event IDs break the timestamp tie in write order.
ROOM_FAILURE_RESET_SQL = """(
    SELECT MIN(CASE WHEN f.failure_class='quota' AND f.reset_at>:now THEN f.reset_at ELSE 0 END)
        FROM member_requests r
        JOIN member_executions e ON e.id=r.execution_id JOIN room_members m ON m.id=e.member_id
        LEFT JOIN execution_failures f ON f.execution_id=e.id
        WHERE r.room_id=rooms.id AND r.status='failed' AND e.status='failed' AND m.status='active'
        AND NOT EXISTS(SELECT 1 FROM member_executions newer
            WHERE newer.member_id=e.member_id AND newer.room_id=e.room_id AND newer.id>e.id)
        AND NOT EXISTS(SELECT 1 FROM messages user_message
            WHERE user_message.room_id=r.room_id AND user_message.id>r.message_id AND user_message.author='用户'
            AND user_message.source NOT IN ('system','notice')
            AND NOT EXISTS(SELECT 1 FROM message_relays relay WHERE relay.message_id=user_message.id)
            AND NOT EXISTS(SELECT 1 FROM guest_message_sources guest WHERE guest.message_id=user_message.id)
            AND (CAST(strftime('%s',user_message.created_at) AS INTEGER)>e.finished_at
                OR CAST(strftime('%s',user_message.created_at) AS INTEGER)=e.finished_at
                AND EXISTS(SELECT 1 FROM room_events sent
                    WHERE sent.room_id=e.room_id AND sent.kind='message.posted'
                    AND json_extract(sent.data,'$.message_id')=user_message.id
                    AND sent.id>(SELECT failed.id FROM room_events failed WHERE failed.room_id=e.room_id
                        AND failed.kind='execution.changed' AND json_extract(failed.data,'$.execution_id')=e.id
                        AND json_extract(failed.data,'$.status')='failed' ORDER BY failed.id DESC LIMIT 1))))
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=r.message_id)
        AND NOT EXISTS(SELECT 1 FROM free_host_wakes w JOIN member_requests handled
            ON handled.room_id=w.room_id AND handled.message_id=w.message_id
            WHERE w.room_id=r.room_id
            AND (w.key IN ('failed:' || e.id, 'host_failed:' || e.id, 'group:' || r.message_id)
                OR (r.batch_id>0 AND (w.key='handoff:' || r.batch_id
                    OR w.key LIKE 'retried:' || r.batch_id || ':%'
                    OR w.key LIKE 'sequence:%:' || r.batch_id || ':%')))
            AND handled.status='completed' AND handled.execution_id>e.id)
        AND NOT EXISTS(SELECT 1 FROM member_requests handoff WHERE r.batch_id>0 AND handoff.room_id=r.room_id
            AND handoff.message_id=r.batch_id AND handoff.purpose='handoff' AND handoff.status='completed'
            AND handoff.execution_id>e.id)
)"""


def open_room_waits(connection, room_id):
    """Return the active waits declared by members in their replies."""
    return [dict(row) for row in connection.execute("""SELECT w.id,w.message_id,m.name AS member,w.created_at
        FROM room_waits w JOIN room_members m ON m.id=w.member_id
        WHERE w.room_id=? AND w.ended_at=0 ORDER BY w.created_at,w.id""", (room_id,))]


def free_member_views(connection, room_id, now):
    """Read all room members and their latest execution summaries together."""
    rows = connection.execute("""SELECT m.*,COALESCE(reg.registered_at,'') AS registered_at,
        COALESCE(s.session_id,'') AS reported_session,COALESCE(s.client,'') AS reported_client,
        COALESCE(f.reason,'') AS adopt_error,
        (SELECT COUNT(*) FROM member_requests r WHERE r.member_id=m.id AND r.status='pending') AS pending,
        (SELECT MAX(e.id) FROM member_executions e WHERE e.member_id=m.id) AS latest_id
        FROM room_members m LEFT JOIN member_registrations reg ON reg.member_id=m.id AND reg.token_hash=m.token_hash
        LEFT JOIN member_sessions s ON s.member_id=m.id
        LEFT JOIN member_adopt_failures f ON f.member_id=m.id AND f.session_id=COALESCE(s.session_id,'') AND s.member_id IS NOT NULL
        WHERE m.room_id=? AND m.status<>'removed' ORDER BY m.id""", (room_id,)).fetchall()
    ids = [row["latest_id"] for row in rows if row["latest_id"] is not None]
    executions = {row["id"]: row for row in connection.execute(f"""SELECT {EXECUTION_PUBLIC_COLUMNS},
        {CAPABILITY_COLUMNS},{LAST_NOTE_SQL} AS last_note,b.tasks
        FROM member_executions e LEFT JOIN execution_background_tasks b ON b.execution_id=e.id
        WHERE e.id IN (SELECT value FROM json_each(?))""", (json.dumps(ids),))}
    texts = batch_texts(connection, "execution", ids)
    active = [row["id"] for row in executions.values() if row["status"] in ACTIVE]
    progress = execution_progress(connection, active) if active else {}
    retries = grouped_rows(connection, """SELECT execution_id,attempt,retry_at,reason,stopped FROM execution_retries
        WHERE execution_id IN (SELECT value FROM json_each(?))""", active, "execution_id") if active else {}
    tools = grouped_rows(connection, """SELECT execution_id,tool,phase,COUNT(*) AS count FROM execution_segments
        WHERE source='free' AND execution_id IN (SELECT value FROM json_each(?))
        AND phase IN ('command','tool','editing') GROUP BY execution_id,tool,phase ORDER BY MIN(seq)""",
        active, "execution_id") if active else {}
    usage = batch_member_usage(connection, [row["id"] for row in rows])
    selected = observer.seat_id(connection, room_id)
    eligible = {item["member_id"] for item in observer.eligible_members(connection, room_id)}
    members = []
    for row in rows:
        member = {key: row[key] for key in (*MEMBER_FIELDS, "registered_at", "reported_session", "reported_client",
                                           "adopt_error", "pending")}
        member["observer_eligible"] = row["id"] in eligible
        if row["id"] == selected:
            member["observer"] = True
        latest = executions.get(row["latest_id"])
        execution = member["execution"] = public_execution(latest)
        if latest:
            metadata = texts.get(latest["id"], {})
            execution.update(texts=text_field(metadata, "result"), capabilities=reported_capabilities(latest),
                             stop_result=latest["stop_result"] or "", background_tasks=json.loads(latest["tasks"]) if latest["tasks"] else [])
            if latest["status"] in ACTIVE:
                counts = progress[latest["id"]]
                retry = retries.get(latest["id"])
                execution.update(stale=latest["lease_until"] <= now, notes=counts["notes"], last_note=latest["last_note"],
                                 steps=counts["steps"], tools=[{key: item[key] for key in ("tool", "phase", "count")} for item in tools.get(latest["id"], [])],
                                 retry=retry_payload(retry[0], metadata) if retry else None)
        member["held_until"] = held_until(connection, row["id"])
        member["quota_until"] = quota_held_until(connection, row["id"])
        member["usage"] = usage.get(row["id"])
        if row["access"] == "external":
            member["external"] = external_members.room_view_field(connection, row["id"])
        members.append(member)
    return members


def free_view(connection, room_id):
    """Summarize members, their live execution, recent requests and possible file conflicts."""
    with room_read_snapshot(connection):
        return free_view_snapshot(connection, room_id)


def free_view_snapshot(connection, room_id):
    """Read the room summary within the caller's snapshot."""
    now = int(time.time())
    members = free_member_views(connection, room_id, now)
    names = {row["id"]: row["name"] for row in connection.execute("SELECT id,name FROM room_members WHERE room_id=?", (room_id,))}
    next_batch = next_batch_request_ids(connection, members)
    request_rows = connection.execute(
        """SELECT id,member_id,message_id,status,execution_id,answer_id,chain_id,batch_id,purpose,created_by,created_at,
        (SELECT reason FROM request_cancel_reasons c WHERE c.request_id=member_requests.id) AS cancel_reason,
        (SELECT outcome FROM external_declines x WHERE x.request_id=member_requests.id) AS external_outcome,
        (SELECT after_message_id FROM request_layout l WHERE l.request_id=member_requests.id) AS layout_after,
        COALESCE((SELECT MAX(MAX(rr.retried_at, e.finished_at, e.created_at)) FROM retried_requests rr
            JOIN member_executions e ON e.id=rr.execution_id WHERE rr.request_id=member_requests.id),
            created_at) AS layout_at,
        EXISTS(SELECT 1 FROM retried_requests rr WHERE rr.request_id=member_requests.id) AS retried FROM member_requests
        WHERE id IN (
            SELECT id FROM member_requests WHERE room_id=? AND status IN ('pending','delivering')
            UNION SELECT id FROM (SELECT id FROM member_requests WHERE room_id=? ORDER BY id DESC LIMIT ?))
        ORDER BY id DESC""", (room_id, room_id, RECENT_REQUESTS)).fetchall()
    sources = batch_request_sources(connection, request_rows)
    requests = [{**dict(row), "member": names.get(row["member_id"], ""), "retried": bool(row["retried"]),
                 "next_batch": row["id"] in next_batch, **sources[row["id"]]} for row in request_rows]
    tag_request_relays(connection, room_id, requests)
    tag_group_requests(connection, room_id, requests)
    chains = [dict(row) for row in connection.execute(
        "SELECT chain_id,reason FROM free_chains WHERE room_id=? ORDER BY chain_id DESC LIMIT 10", (room_id,))]
    max_rounds = chain_rounds(connection, room_id)
    progress = [{"chain_id": row["chain_id"], "used": row["used"],
                 "allowed": None if max_rounds == UNLIMITED_ROUNDS else max_rounds + row["extra"]}
                for row in connection.execute(CHAIN_PROGRESS_SQL, (room_id,))]
    asks = {row["chain_id"]: {"asked_rounds": row["asked_rounds"], "asked_reason": row["asked_reason"]} for row in connection.execute(
        "SELECT chain_id,asked_rounds,asked_reason FROM free_chain_holds WHERE room_id=? AND asked_rounds>0", (room_id,))}
    chains = [{**chain, **asks.get(chain["chain_id"], {})} for chain in chains]
    checkin = connection.execute("SELECT interval_seconds,due_at FROM free_host_checkins WHERE room_id=?", (room_id,)).fetchone()
    failure_wakes = room_failure_wakes(connection, room_id)
    # A timed check the host answered without dispatching folds its answer into the check's own line.
    quiet_checkins = room_quiet_checkins(connection, room_id)
    return {"failure_wakes": failure_wakes, "quiet_checkins": quiet_checkins, "host_checkin": {"minutes": checkin["interval_seconds"] // 60, "due_at": checkin["due_at"]} if checkin else None,
            "members": members, "host_terms": host_terms(connection, room_id), "ended_externals": external_members.ended_view(connection, room_id),
            "requests": requests[::-1], "executions": recent_executions(connection, room_id),
            "waits": open_room_waits(connection, room_id),
            "conflicts": possible_conflicts(connection, room_id, names), "halted_chains": chains, "max_rounds": max_rounds,
            "chain_rounds": progress, "recommendations": recent_recommendations(connection, room_id, now)[::-1],
            "queued_messages": queue_view(connection, room_id), "questions": questions.room_questions_view(connection, room_id),
            "dispatches": dispatch_modes(connection, room_id, {row["message_id"] for row in requests if row["created_by"] == "host"}),
            "quotas": account_quotas(connection, {member["usage"]["account"] for member in members if member["usage"]})}


def require_member(connection, room_id, token, name=None):
    """Resolve an active member strictly from its own credential."""
    hashed = token_hash(token)
    row = connection.execute("SELECT * FROM room_members WHERE room_id=? AND token_hash=? AND status='active'",
                             (room_id, hashed)).fetchone() if hashed else None
    if not row or (name is not None and row["name"] != name):
        # A borrowed session handed to the local service writes only with credentials the service wrote for it: each
        # task's, and one for proactive messages written when it took the session over. Say so, since the old manual
        # credential was replaced on purpose, not lost; `code` lets the CLI point at that local file.
        claimed = connection.execute("SELECT session_mode,access FROM room_members WHERE room_id=? AND name=? AND status='active'",
                                     (room_id, name)).fetchone() if name and not row else None
        if claimed and claimed["access"] == "runner" and claimed["session_mode"] == "borrowed":
            error = PermissionError(Text("{name} 已转为本机托管，原手动凭证已停用：回答房间任务用任务给出的凭证；主动发言用本机服务接管时写给你的主动发言凭据（本机 codiscuss 会在报错里给出它的路径）", name=name))
            error.details = {"code": "adopted", "member": name}
            raise error
        raise PermissionError(Text("成员凭证无效、已停用或与发言身份不符"))
    return dict(row)


def registered_at(connection, member):
    """Return when the member registered with its current credential, or '' while it has not."""
    row = connection.execute("SELECT registered_at FROM member_registrations WHERE member_id=? AND token_hash=?",
                             (member["id"], member["token_hash"])).fetchone()
    return row[0] if row else ""


def register_member(connection, room_id, token, now):
    """A manual member announces itself with its own credential; repeating it keeps the first time.

    The session ID is not part of the request: the CLI attaches it to every call and the room records it separately.
    """
    begin_write(connection)
    member = require_member(connection, room_id, token)
    if member["access"] != "manual":
        raise ValueError(Text("只有手动接入的成员需要注册"))
    previous = registered_at(connection, member)
    stamp = previous or now
    connection.execute("""INSERT INTO member_registrations (member_id,room_id,token_hash,registered_at) VALUES (?,?,?,?)
        ON CONFLICT(member_id) DO UPDATE SET token_hash=excluded.token_hash,registered_at=excluded.registered_at""",
                       (member["id"], room_id, member["token_hash"], stamp))
    if not previous:
        queue_invited_expert(connection, room_id, member["name"], now)
    reported = connection.execute("SELECT client FROM member_sessions WHERE member_id=?", (member["id"],)).fetchone()
    return {"member": member["name"], "registered_at": stamp, "session_client": reported[0] if reported else ""}


def require_owner_or_host(connection, room_id, token):
    """Allow the owner, or the room's present host reading to diagnose and steer the room; returns the host row or None."""
    try:
        require_owner(connection, room_id, token)
        return None
    except PermissionError:
        member = require_member(connection, room_id, token)
        if member["role"] != "host":
            raise PermissionError(Text("只有房主或当前主持人可以读取")) from None
        return member


def authorize_free_write(connection, room_id, token, operation, payload):
    """Decide who is writing: the owner, or one member posting its own answer.

    Returns:
        "用户" for the owner, or the member row for a member credential.
    """
    begin_write(connection)
    if operation not in FREE_OPERATIONS:
        raise ValueError(Text("自由房间不使用发言权、安排、阶段或轮次"))
    try:
        require_owner(connection, room_id, token)
        return "用户"
    except PermissionError:
        if operation not in ("messages", "attachments"):
            raise
    author = payload.get("author")
    try:
        member = require_member(connection, room_id, token)
    except PermissionError:
        if author in (None, "用户"):
            raise PermissionError(Text("此浏览器没有本房间的房主凭据：请用创建房间的浏览器，或登录管理员后再发言")) from None
        # Checked again under the claimed name, so a member taken over by the local service learns which credential to use.
        require_member(connection, room_id, token, str(author))
        raise
    if operation == "messages" and payload.get("no_finding") is True and author is None and "submitted_by" not in payload:
        return member
    if author == member["name"] and payload.get("submitted_by", author) == author:
        return member
    raise PermissionError(Text("成员只能以本人身份发言"))


def active_members(connection, room_id, registered_only=True):
    """Map active member names to their rows; unregistered manual members are left out unless a discussion start needs them pending."""
    return {row["name"]: row for row in connection.execute(
        f"SELECT * FROM room_members WHERE room_id=? AND status='active' AND ({REGISTERED_MEMBER} OR (?=0 AND access<>'external'))", (room_id, int(registered_only)))}


def named_members(active, names, exclude=None):
    """Validate a structured recipient list against the active members."""
    if not isinstance(names, list) or any(name not in active or name == exclude for name in names):
        raise ValueError(Text("点名对象须为本房间在场成员，且不能点名自己") if exclude else Text("点名对象须为本房间在场成员"))
    return [active[name]["id"] for name in dict.fromkeys(names)]


def recipients(connection, room_id, payload):
    """Resolve an owner message's recipients as (member id, purpose) pairs.

    A single active member is named by default. With several, an unnamed message goes to the
    AI host for routing; a room without one leaves it a plain note.
    Naming everyone with order auto leaves the host a group request: the runner has everyone answer
    at once or one after another; a host the runner does not wake has them all answer at once.
    """
    # Rooms created while the user could host get their AI host on the next message.
    sync_participants(connection, room_id)
    active = active_members(connection, room_id)
    if payload.get("relay"):
        host = next((row for row in active.values() if row["role"] == "host"), None)
        target = host or (next(iter(active.values())) if len(active) == 1 else None)
        return [(target["id"], "ask")] if target else []
    if payload.get("to") is not None:
        named = named_members(active, payload["to"])
        host = next((row for row in active.values() if row["role"] == "host"), None)
        if payload.get("order") == "auto" and len(named) > 1 and host and host["access"] == "runner":
            return [(host["id"], "group")]
        return [(member_id, "ask") for member_id in named]
    if len(active) == 1:
        return [(next(iter(active.values()))["id"], "ask")]
    host = next((row for row in active.values() if row["role"] == "host"), None)
    return [(host["id"], "route")] if host else []


# What a proactive post may not carry: it answers no request. Only the host's may also dispatch, as an answer does.
PROACTIVE_EXCLUDED = ("execution_id", "request_ids", "next_review", "turn_id", "keep_working")
HOST_ONLY_PROACTIVE = ("to", "handoff", "no_handoff", "continue", "sequential", "loop", "parallel", "gates", "detach", "need_rounds", "rounds_reason")


def check_need_rounds(member, payload):
    """`need_rounds` + `rounds_reason`: the host says how many rounds the work it dispatches still needs, this one included.

    More than the chain has left stops the chain before this dispatch and asks the owner to approve the difference.
    """
    rounds, reason = payload.get("need_rounds"), payload.get("rounds_reason")
    if rounds is None and reason is None:
        return
    if member["role"] != "host" or not payload.get("to"):
        raise ValueError(Text("need_rounds 只能由主持人与 to 一起使用"))
    if type(rounds) is not int or not 1 <= rounds <= MAX_CHAIN_ROUNDS:
        raise ValueError(Text("need_rounds 须为 1–{max_chain_rounds} 的整数（本任务从这次派活起还需要的轮数）", max_chain_rounds=MAX_CHAIN_ROUNDS))
    if not isinstance(reason, str) or not reason.strip() or len(reason) > MAX_CONTINUE_REASON:
        raise ValueError(Text("need_rounds 须同时用 rounds_reason 写明为什么需要这些轮，最多 {max_continue_reason} 字", max_continue_reason=MAX_CONTINUE_REASON))


def need_plan(payload):
    """The host's round request as dispatch takes it, or None."""
    if payload.get("need_rounds") is None:
        return None
    return {"rounds": payload["need_rounds"], "reason": payload["rounds_reason"].strip()}


def check_no_handoff(member, payload):
    """`no_handoff`: the host sends one member's answer straight to the user; only a plain one-member dispatch takes it."""
    if payload.get("no_handoff") in (None, False):
        return
    if (payload["no_handoff"] is not True or member["role"] != "host" or len(payload.get("to") or []) != 1
            or any(payload.get(field) for field in ("handoff", "sequential", "next_review"))):
        raise ValueError(Text("no_handoff 只能由主持人在只点名一位成员时使用，值为 true，不能与 handoff、sequential 或 next_review 同用"))


def check_proactive(connection, room_id, member, payload):
    """A member speaking on its own, e.g. its user asked in its own window, bound to no request or execution.

    The host's may dispatch and ask to continue, starting a chain of its own; other members' only speak. Refused while
    the member has a live execution (it answers through that, so the round limit holds), a discussion runs, or requests
    still wait for the member. A waiting request the post answers is named in `also_request_ids` and closed with it;
    only the host may speak past the others with `force`, and those stay pending.
    """
    if payload["proactive"] is not True:
        raise ValueError(Text("proactive 的值须为 true"))
    excluded = PROACTIVE_EXCLUDED + (() if member["role"] == "host" else HOST_ONLY_PROACTIVE)
    carried = [field for field in excluded if payload.get(field) not in (None, False, [])]
    if carried:
        raise ValueError(Text("主动发言不关联请求，不能带：{fields}", fields="、".join(carried)) if member["role"] == "host"
                         else Text("主动发言不关联请求，普通成员也不能派活，不能带：{fields}", fields="、".join(carried)))
    if connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')", (member["id"],)).fetchone():
        raise FileExistsError(Text("你有进行中的执行，请用本次执行回答，不能主动发言"))
    force, answered = payload.get("force"), payload.get("also_request_ids")
    if force not in (None, False) and (force is not True or member["role"] != "host"):
        raise ValueError(Text("force 只能由主持人使用，值为 true"))
    # Requests this post answers (`also_request_ids`, closed with it) do not hold it back; the rest do, unless the host
    # says the post is none of their answer (`force`): they may stay undelivered for long, and the room must still hear it.
    waiting = [row for row in connection.execute("SELECT id,message_id FROM member_requests WHERE member_id=? AND status='pending' ORDER BY id",
                                                 (member["id"],)) if not isinstance(answered, list) or row["id"] not in answered]
    if waiting and force is not True:
        # Otherwise the same question is answered here and again when the request is delivered.
        requests = "、".join(f"{row['id']}/#{row['message_id']}" for row in waiting)
        if member["access"] == "manual":
            raise FileExistsError(Text("你还有待处理的请求（请求编号/消息编号：{requests}），不能主动发言；用 --request 关闭它们后回答", requests=requests))
        # Name the ones this post may close, so one refusal is enough to write the right options.
        open_ids = {row["id"] for row in waiting}
        closable = "、".join(str(item["id"]) for item in queued_requests(connection, member["id"]) if item["id"] in open_ids)
        if member["role"] == "host" and closable:
            raise FileExistsError(Text("你还有待处理的请求（请求编号/消息编号：{requests}），本机服务会把它们交给你，届时一并回答；这次发言就是请求 {closable} 的回答时，用 --also-request 请求编号 一并关闭（其余是交回、接力或评审类，不能这样关闭）；与待处理请求无关而确需现在说时加 --force，没关闭的请求仍会交给你", requests=requests, closable=closable))
        if member["role"] == "host":
            raise FileExistsError(Text("你还有待处理的请求（请求编号/消息编号：{requests}），本机服务会把它们交给你，届时一并回答；它们是交回、接力或评审类，不能由主动发言关闭；确需现在说时加 --force，这些请求仍会交给你", requests=requests))
        if closable:
            raise FileExistsError(Text("你还有待处理的请求（请求编号/消息编号：{requests}），本机服务会把它们交给你，届时一并回答；这次发言就是请求 {closable} 的回答时，用 --also-request 请求编号 一并关闭", requests=requests, closable=closable))
        raise FileExistsError(Text("你还有待处理的请求（请求编号/消息编号：{requests}），不能主动发言；本机服务会把它们交给你，届时一并回答", requests=requests))
    if discussion.current_session(connection, room_id, active_only=True):
        raise FileExistsError(Text("讨论进行中，不能主动发言；按主持人的安排发言"))
    if payload.get("to"):
        named_members(active_members(connection, room_id), payload["to"], exclude=member["name"])
    check_no_handoff(member, payload)
    check_need_rounds(member, payload)
    reason = payload.get("continue")
    if reason is not None and (not isinstance(reason, str) or not reason.strip() or len(reason) > MAX_CONTINUE_REASON):
        raise ValueError(Text("continue 写明房间空闲后继续做什么，最多 {max_continue_reason} 字", max_continue_reason=MAX_CONTINUE_REASON))
    check_host_undispatched_mentions(connection, room_id, member, payload)


def after_proactive(connection, room_id, message_id, member, payload):
    """Record a proactive post; the host's dispatch or continue starts a new chain at it, under the usual round limit."""
    connection.execute("INSERT INTO proactive_messages (message_id) VALUES (?)", (message_id,))
    # The member's own waiting requests this post answers are closed with it, so they are not delivered and answered again.
    close_also_requests(connection, room_id, member, message_id, payload.get("also_request_ids"))
    if member["role"] != "host":
        settle_batches(connection, room_id)
        return
    if payload.get("to") and payload.get("sequential") is True:
        start_sequence(connection, room_id, member, message_id, payload["to"], message_id, payload.get("loop") is True,
                       need_plan(payload), payload.get("parallel"), payload.get("detach"), payload.get("gates"))
    elif payload.get("to"):
        dispatch(connection, room_id, member, message_id, payload["to"], message_id, payload.get("handoff") is True,
                 payload.get("no_handoff") is True, {"need": need_plan(payload)}, payload.get("detach"))
    elif payload.get("detach"):
        send_detached(connection, room_id, member, message_id, message_id, payload["detach"])
    remember_continue(connection, room_id, member, message_id, message_id, payload)
    settle_batches(connection, room_id)


def check_answer(connection, room_id, member, payload):
    """A runner member completes a live execution; a manual member may close its own open requests.

    Only the AI host dispatches work; other members' targets remain suggestions. A proactive post is checked apart.
    """
    if member["id"] == observer.seat_id(connection, room_id) and any(
            field in payload for field in ("to", "detach", "next_review", "proactive")):
        raise PermissionError(Text("旁观席只能回答咨询或旁观请求，不能派活"))
    if payload.get("proactive") is not None:
        check_proactive(connection, room_id, member, payload)
        return None
    if payload.get("to") is not None:
        named_members(active_members(connection, room_id), payload["to"], exclude=member["name"])
    if payload.get("handoff") not in (None, False) and (payload["handoff"] is not True or member["role"] != "host" or not payload.get("to")):
        raise ValueError(Text("handoff 只能由主持人与 to 一起使用，值为 true"))
    check_no_handoff(member, payload)
    check_keep_working(member, payload)
    check_need_rounds(member, payload)
    reason = payload.get("continue")
    if reason is not None and (member["role"] != "host" or not isinstance(reason, str) or not reason.strip()
                               or len(reason) > MAX_CONTINUE_REASON):
        raise ValueError(Text("continue 只能由主持人使用，写明房间空闲后继续做什么，最多 {max_continue_reason} 字", max_continue_reason=MAX_CONTINUE_REASON))
    if member["access"] == "manual" and not payload.get("request_ids") and payload.get("execution_id") is None:
        # Bound to nothing, it is a proactive post, so the same rules apply (a host's dispatch starts its own chain).
        payload["proactive"] = True
        check_proactive(connection, room_id, member, payload)
        return None
    if member["access"] == "manual":
        request_ids = payload.get("request_ids", [])
        if payload.get("execution_id") is not None or not isinstance(request_ids, list) or any(type(item) is not int for item in request_ids):
            raise ValueError(Text("手动接入成员用 request_ids 关联请求，不使用执行编号"))
        purposes = []
        requests = []
        for request_id in request_ids:
            row = connection.execute("SELECT * FROM member_requests WHERE room_id=? AND id=?", (room_id, request_id)).fetchone()
            if not row or row["member_id"] != member["id"] or row["status"] != "pending":
                raise FileExistsError(Text("请求 {request_id} 不属于本成员或已处理", request_id=request_id))
            purposes.append(row["purpose"])
            requests.append(row)
        discussion.validate_session_request_answer(connection, room_id, requests)
        check_dispatch(connection, room_id, member, payload, purposes)
        return None
    execution_id = payload.get("execution_id")
    if type(execution_id) is not int:
        raise ValueError(Text("成员回答须关联本次执行编号 execution_id"))
    row = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND id=?", (room_id, execution_id)).fetchone()
    if not row or row["member_id"] != member["id"]:
        raise PermissionError(Text("执行编号不属于本成员"))
    if row["status"] == "completed":
        # The host dispatched with keep_working and went on in the same turn, or background work this execution left
        # reported after it completed (a follow-up): the answer belongs to where that turn went. A continuation stopped or
        # failed since takes the answer as that one's late answer, which ends its hold.
        row = continuation_end(connection, row)
        execution_id = payload["execution_id"] = row["id"]
    revived = revive_failed(connection, room_id, row) if row["status"] == "failed" else None
    if revived:
        row = revived
    elif row["status"] not in ACTIVE or lease_expired(row["lease_until"], int(time.time())):
        if row["status"] == "cancelled":
            # Kept apart from the transcript: the page shows it folded, and it marks the end of a turn the runner could not stop.
            connection.execute("INSERT OR IGNORE INTO late_answers (execution_id,room_id,text,created_at) VALUES (?,?,?,?)",
                               (execution_id, room_id, str(payload.get("text") or ""), int(time.time())))
            connection.commit()
        raise FileExistsError(Text("本次执行已结束、被停止或已被重试，回答不能再关联它；主持人可改用 --proactive 主动发言提交结果（不关联执行，可同时派活）")
                              if member["role"] == "host" else
                              Text("本次执行已结束、被停止或已被重试，回答不能再关联它；请保留草稿，告诉用户或主持人"))
    requests = [dict(item) for item in connection.execute(
        "SELECT id,purpose FROM member_requests WHERE execution_id=? AND status='delivering'", (execution_id,))]
    discussion.validate_session_request_answer(connection, room_id, requests)
    check_dispatch(connection, room_id, member, payload, [item["purpose"] for item in requests])
    return row


HOST_MENTION_PREFIX = r"(^|[\s(（\[【*，,。；;：:、])@"
MENTION_SUFFIX = r"(?![A-Za-z0-9_\-\u4e00-\u9fff])"


def check_host_undispatched_mentions(connection, room_id, member, payload, purposes=()):
    """Reject a host reply that @-mentions active members in prose without passing `to` or `detach`."""
    if (member["role"] != "host" or payload.get("source") == "auto" or payload.get("to") or payload.get("detach")
            or purposes and (all(purpose == "all" for purpose in purposes)
                             or any(purpose in ("discuss", "discuss_host") for purpose in purposes))):
        return
    prose = mention_prose(str(payload.get("text") or ""))
    if "@" not in prose:
        return
    active = active_members(connection, room_id)
    shown = member_display_names(connection, room_id)
    mentioned = []
    for handle, name in member_handles(connection, room_id).items():
        if name in active and name != member["name"] and name not in mentioned and re.search(
                HOST_MENTION_PREFIX + re.escape(handle) + MENTION_SUFFIX, prose):
            mentioned.append(name)
    if mentioned:
        mentions = "、".join(f"@{shown.get(name, name)}" for name in mentioned)
        raise ValueError(Text(
            "正文提到了 {mentions} 但未指定 --to（或 --detach），这样不会唤醒对方；要派活请补上 --to，仅作文本提及请去掉 @ 符号",
            mentions=mentions,
        ))


def check_dispatch(connection, room_id, member, payload, purposes):
    """A host answering only its share of an everyone request answers as a member, so it may not dispatch others."""
    if member["role"] == "host" and payload.get("to") and purposes and all(purpose == "all" for purpose in purposes):
        raise ValueError(Text("这次是请全体成员各自回应，其他成员已收到请求；主持人只回答自己的部分，不能用 --to 派活"))
    if payload.get("keep_working") and any(purpose in ("discuss", "discuss_host") for purpose in purposes):
        raise ValueError(Text("讨论中的发言不能用 keep_working"))
    check_host_undispatched_mentions(connection, room_id, member, payload, purposes)


def check_keep_working(member, payload):
    """`keep_working`: the runner-delivered host dispatches and goes on in the same turn instead of ending it."""
    if payload.get("keep_working") in (None, False):
        return
    # A relay checkpoint or a review hands back on the dispatch message itself, where the host's own request now hangs.
    if (payload["keep_working"] is not True or member["role"] != "host" or member["access"] != "runner" or not payload.get("to")
            or any(payload.get(field) not in (None, False) for field in ("continue", "sequential", "next_review"))):
        raise ValueError(Text("keep_working 只能由本机接入的主持人在派活（to）时使用，值为 true，不能与 continue、sequential 或 next_review 同用"))


def continuation_end(connection, row):
    """The last execution a host's `keep_working` moved this answered execution's turn onto, or a follow-up (续报) opened
    after it completed, in whatever state it is now; the row itself when its turn did not move. The member's software
    still holds the first execution's credential, so its answer goes where the turn went."""
    while row["status"] == "completed":
        link = connection.execute("""SELECT next_id FROM execution_continuations WHERE execution_id=?
            UNION ALL SELECT execution_id FROM execution_followups WHERE source_id=?
            UNION ALL SELECT execution_id FROM execution_schedules WHERE source_id=?""", (row["id"], row["id"], row["id"])).fetchone()
        if not link:
            break
        row = connection.execute("SELECT * FROM member_executions WHERE id=?", (link[0],)).fetchone()
    return row


def keep_working(connection, room_id, host, message_id, chain_id, execution_id):
    """The host dispatched with `keep_working`: its answered execution ends with this message, and a new one, on a request
    hanging on it, carries the same software turn on, so that work shows as its own card under the dispatch."""
    now = int(time.time())
    previous = connection.execute("SELECT * FROM member_executions WHERE id=?", (execution_id,)).fetchone()
    next_id = connection.execute("""INSERT INTO member_executions (room_id,member_id,client_id,session_id,lease_until,created_at,cwd,model,effort)
        VALUES (?,?,?,?,?,?,?,?,?)""", (room_id, host["id"], f"keep-working-{execution_id}", previous["session_id"],
                                        now + LEASE_SECONDS, now, previous["cwd"], previous["model"], previous["effort"])).lastrowid
    connection.execute("""INSERT INTO execution_capabilities (execution_id,room_id,stoppable,progress,steer,resume,group_owner_context)
        SELECT ?,room_id,stoppable,progress,steer,resume,group_owner_context FROM execution_capabilities WHERE execution_id=?""", (next_id, execution_id))
    insert_request(connection, room_id, host["id"], message_id, chain_id, "keep_working", "host")
    connection.execute("UPDATE member_requests SET status='delivering',execution_id=? WHERE message_id=? AND member_id=?",
                       (next_id, message_id, host["id"]))
    connection.execute("INSERT INTO execution_continuations (execution_id,next_id) VALUES (?,?)", (execution_id, next_id))


def insert_request(connection, room_id, member_id, message_id, chain_id, purpose, created_by, batch_id=0):
    """Queue one request; every request belongs to the chain its owner message started."""
    if purpose in ("ask", "all") and member_id == observer.seat_id(connection, room_id):
        purpose, batch_id = "observe", 0
    connection.execute("""INSERT INTO member_requests (room_id,member_id,message_id,chain_id,batch_id,purpose,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?)""", (room_id, member_id, message_id, chain_id, batch_id, purpose, created_by, int(time.time())))


def mention_prose(text):
    """Remove Markdown code and quote blocks before interpreting response suggestions."""
    lines, fence, quoted = [], "", False
    for line in text.splitlines():
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if marker:
            value = marker[1]
            if not fence:
                fence = value
            elif value[0] == fence[0] and len(value) >= len(fence):
                fence = ""
            continue
        if fence or re.match(r"^( {4}|\t)", line):
            continue
        if re.match(r"^ {0,3}>", line):
            quoted = True
            continue
        if not line.strip():
            quoted = False
        if not quoted:
            lines.append(line)
    prose = re.sub(r"(`+)[\s\S]*?\1(?!`)", "", "\n".join(lines))
    # A name inside quotation marks is quoted, not called on (V13 #3177): “@甲”、「@甲」、"@甲" do not count. CJK quotes
    # come in pairs; an ASCII " also marks inches (5" 屏), so only a " that opens right on the @ counts as a quote (L6).
    return re.sub(r'“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|(?<![0-9"])"@[^"\n]*"', "", prose)


def save_suggestions(connection, room_id, message_id, member, payload):
    """Save ordinary members' explicit targets and prose mentions; only the host's is acted on, by wake_for_mentions."""
    if member == "用户" or member["role"] == "host":
        return
    active = active_members(connection, room_id)
    targets = set(named_members(active, payload["to"] if payload.get("to") is not None else [], exclude=member["name"]))
    prose = mention_prose(str(payload.get("text", "")))
    for handle, name in member_handles(connection, room_id).items():
        if name in active and name != member["name"] and re.search(
                r"(^|[\s(（，,。；;：:、])@" + re.escape(handle) + r"(?![A-Za-z0-9_\-\u4e00-\u9fff])", prose):
            targets.add(active[name]["id"])
    for target_id in targets:
        connection.execute("INSERT INTO member_suggestions (message_id,member_id) VALUES (?,?)", (message_id, target_id))


def message_suggestions(connection, message_id):
    """Expose suggested members and the durable request, including terminal conversions."""
    return [dict(row) for row in connection.execute("""SELECT s.member_id,m.name AS member,m.status,
        r.id AS request_id,r.status AS request_status FROM member_suggestions s
        JOIN room_members m ON m.id=s.member_id
        LEFT JOIN member_requests r ON r.message_id=s.message_id AND r.member_id=s.member_id
        WHERE s.message_id=? ORDER BY s.member_id""", (message_id,))]


def convert_suggestion(connection, room_id, token, payload):
    """Let the owner turn a saved suggestion into one request and a fresh user chain."""
    begin_write(connection)
    require_owner(connection, room_id, token)
    message_id, member_id = payload.get("message_id"), payload.get("member_id")
    if type(message_id) is not int or type(member_id) is not int:
        raise ValueError(Text("须提供原消息编号 message_id 与成员编号 member_id"))
    target = connection.execute("""SELECT m.name,m.status FROM member_suggestions s
        JOIN messages source ON source.id=s.message_id JOIN room_members m ON m.id=s.member_id
        WHERE source.room_id=? AND m.room_id=? AND s.message_id=? AND s.member_id=?""",
        (room_id, room_id, message_id, member_id)).fetchone()
    if not target:
        raise LookupError(Text("这条消息没有该成员的回应建议"))
    if target["status"] != "active":
        raise FileExistsError(Text("该成员已离开，不能转为请求"))
    if connection.execute("SELECT 1 FROM room_directory WHERE room_id=? AND archived=1", (room_id,)).fetchone():
        raise ValueError(Text("房间已存档；恢复后才能继续协作"))
    previous = connection.execute("SELECT * FROM member_requests WHERE message_id=? AND member_id=?", (message_id, member_id)).fetchone()
    if previous:
        return {"request": dict(previous), "duplicate": True}
    confirmation = connection.execute("""INSERT INTO messages (room_id,author,text,reply_to,source,submission_id,created_at)
        VALUES (?,'用户',?,?,'user',?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))""",
        (room_id, f"请 @{target['name']} 回应 #{message_id} 的建议。", message_id, uuid.uuid4().hex))
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,'chat','用户')", (confirmation.lastrowid,))
    insert_request(connection, room_id, member_id, message_id, confirmation.lastrowid, "ask", "user")
    request = connection.execute("SELECT * FROM member_requests WHERE message_id=? AND member_id=?", (message_id, member_id)).fetchone()
    return {"request": dict(request), "duplicate": False}


def halt_chain(connection, room_id, chain_id, reason):
    """Stop automatic progress on a chain; the user's next message starts a new one."""
    connection.execute("INSERT OR IGNORE INTO free_chains (room_id,chain_id,reason) VALUES (?,?,?)", (room_id, chain_id, reason))


def rounds_left(connection, room_id, chain_id):
    """Rounds a chain may still start: the room's limit plus what the owner added, less the rounds used; none once halted.

    None when the room's limit is unlimited (and the chain was not halted).
    """
    if connection.execute("SELECT 1 FROM free_chains WHERE room_id=? AND chain_id=?", (room_id, chain_id)).fetchone():
        return 0
    limit = chain_rounds(connection, room_id)
    if limit == UNLIMITED_ROUNDS:
        return None
    used = connection.execute(CHAIN_USED_SQL, (room_id, chain_id)).fetchone()[0]
    extra = connection.execute("SELECT extra_rounds FROM free_chain_holds WHERE room_id=? AND chain_id=?", (room_id, chain_id)).fetchone()
    return limit + (extra[0] if extra else 0) - used


def out_of_rounds(connection, room_id, chain_id, needed=1):
    """Whether a chain has fewer than `needed` rounds left; an unlimited room never runs out."""
    remaining = rounds_left(connection, room_id, chain_id)
    return remaining is not None and remaining < needed


def chain_rounds(connection, room_id):
    """Rounds a host may run from one owner message in this room; UNLIMITED_ROUNDS (0) for no limit."""
    row = connection.execute("SELECT max_rounds FROM free_round_limits WHERE room_id=?", (room_id,)).fetchone()
    return row[0] if row else CHAIN_ROUNDS


def set_chain_rounds(connection, room_id, token, payload):
    """Owner sets the room's round limit (0 for unlimited); it applies to chains still running and to later ones."""
    require_owner(connection, room_id, token)
    value = payload.get("max_rounds")
    if type(value) is not int or not (value == UNLIMITED_ROUNDS or 1 <= value <= MAX_CHAIN_ROUNDS):
        raise ValueError(Text("max_rounds 须为 1–{max_chain_rounds} 的整数，或 0 表示不限", max_chain_rounds=MAX_CHAIN_ROUNDS))
    begin_write(connection)
    connection.execute("""INSERT INTO free_round_limits (room_id,max_rounds) VALUES (?,?)
        ON CONFLICT(room_id) DO UPDATE SET max_rounds=excluded.max_rounds""", (room_id, value))
    return {"max_rounds": value}


def continue_chain(connection, room_id, token, chain_id, payload):
    """Owner adds rounds to a chain stopped by the limit and sends any dispatch it held back.

    Bound to one known chain, so it takes no revision; a chain that is not stopped by its limit is refused.
    """
    require_owner(connection, room_id, token)
    rounds = payload.get("rounds")
    if type(rounds) is not int or not 1 <= rounds <= MAX_CHAIN_ROUNDS:
        raise ValueError(Text("rounds 须为 1–{max_chain_rounds} 的整数", max_chain_rounds=MAX_CHAIN_ROUNDS))
    begin_write(connection)
    halted = connection.execute("SELECT reason FROM free_chains WHERE room_id=? AND chain_id=?", (room_id, chain_id)).fetchone()
    if not halted or halted[0] != "budget":
        raise FileExistsError(Text("这条任务链没有因轮数上限停下，无需继续"))
    host = connection.execute("SELECT * FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host:
        raise ValueError(Text("房间没有在场的主持人，无法继续"))
    connection.execute("""INSERT INTO free_chain_holds (room_id,chain_id,extra_rounds) VALUES (?,?,?)
        ON CONFLICT(room_id,chain_id) DO UPDATE SET extra_rounds=extra_rounds+excluded.extra_rounds""", (room_id, chain_id, rounds))
    connection.execute("DELETE FROM free_chains WHERE room_id=? AND chain_id=?", (room_id, chain_id))
    held = connection.execute("SELECT message_id,names,handoff FROM free_chain_holds WHERE room_id=? AND chain_id=?", (room_id, chain_id)).fetchone()
    connection.execute("""UPDATE free_chain_holds SET message_id=0,host_id=0,names='[]',handoff=0,asked_rounds=0,asked_reason=''
        WHERE room_id=? AND chain_id=?""", (room_id, chain_id))
    if held["message_id"]:
        names = json.loads(held["names"])
        names, detach = (names["to"], names["detach"]) if isinstance(names, dict) else (names, None)
        dispatch(connection, room_id, host, held["message_id"], names, chain_id, bool(held["handoff"]), detach=detach)
    return free_view(connection, room_id)


def hold_dispatch(connection, room_id, host, message_id, names, chain_id, handoff, ask=None, detach=None):
    """Stop a chain at its round limit, keeping the dispatch it held back so the owner can send it by continuing.

    `ask` is the host's request for more rounds ({"rounds": the rounds to add, "reason"}), shown to the owner to approve.
    Members sent along without being waited for (`detach`) are held with it: `names` then keeps {"to", "detach"}.
    """
    halt_chain(connection, room_id, chain_id, "budget")
    asked, reason = (ask["rounds"], ask["reason"]) if ask else (0, "")
    connection.execute("""INSERT INTO free_chain_holds (room_id,chain_id,message_id,host_id,names,handoff,asked_rounds,asked_reason)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(room_id,chain_id) DO UPDATE SET message_id=excluded.message_id,host_id=excluded.host_id,names=excluded.names,
        handoff=excluded.handoff,asked_rounds=excluded.asked_rounds,asked_reason=excluded.asked_reason""",
                       (room_id, chain_id, message_id, host["id"], json.dumps({"to": list(names), "detach": list(detach)} if detach else list(names),
                                                                              ensure_ascii=False), int(handoff), asked, reason))


def wake_host(connection, room_id, chain_id, text, key):
    """Hand something the program noticed to the host once: a visible notice with a host request (`notice`) on it.

    Nothing happens without a present host or for a key already handed over; a continue or an idle check-in needs a
    round left in its chain and costs one. When the host already has a request waiting to be delivered, the notice only
    joins the transcript: that delivery reads it as a new message, so the host is not woken twice. Returns whether a
    notice was written.
    """
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host or not chain_id or key.startswith(("continue:", "checkin:idle:", "mention:")) and out_of_rounds(connection, room_id, chain_id):
        return False
    if connection.execute("SELECT 1 FROM free_host_wakes WHERE room_id=? AND key=?", (room_id, key)).fetchone():
        return False
    message_id = write_notice(connection, room_id, key, text)
    connection.execute("INSERT INTO free_host_wakes (room_id,key,chain_id,message_id) VALUES (?,?,?,?)", (room_id, key, chain_id, message_id))
    if not connection.execute("SELECT 1 FROM member_requests WHERE member_id=? AND status='pending'", (host["id"],)).fetchone():
        insert_request(connection, room_id, host["id"], message_id, chain_id, "notice", "system")
    return True


def write_notice(connection, room_id, key, text):
    """Save a system notice without itself waking any member."""
    created_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "notice", f"notice-{key}", created_at)).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    return message_id


def wake_after_failure(connection, execution_id, requests, reason):
    """A member's execution failed on requests outside a host batch (a user's direct question): tell the host.

    The host's own failure wakes it once too, so the room does not stall until the owner looks; a failure while handling
    that very notice wakes nobody, so a host that cannot run (e.g. out of quota) is not woken in a loop. Discussion turns
    are left out: they have their own hand-back. A batch's failure reaches the host through settle_batches.
    """
    room_id = connection.execute("SELECT room_id FROM member_executions WHERE id=?", (execution_id,)).fetchone()[0]
    if wake_background_result(connection, room_id, execution_id, reason=reason):
        return
    requests = [item for item in requests if not item["batch_id"]
                and not connection.execute("SELECT 1 FROM session_requests WHERE member_request_id=?", (item["id"],)).fetchone()]
    if not requests:
        return
    member = connection.execute("SELECT * FROM room_members WHERE id=?", (requests[0]["member_id"],)).fetchone()
    if member["role"] == "host":
        wake_after_own_failure(connection, member, execution_id, requests, reason)
        return
    name = member_display_names(connection, member["room_id"]).get(member["name"], member["name"])
    messages = "、".join(f"#{item['message_id']}" for item in requests)
    quota = quota_failure(connection, execution_id)
    facts = {"name": name, "messages": messages, "execution_id": execution_id, "reason": str(reason)[:200]}
    if quota and quota["resets"]:
        text = Text("{name} 额度已用尽，处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。重置时间：{resets}；在此之前它长期不可用，程序暂停给它投递；请主持人改派其他成员或告知用户，不要重试。",
                    resets=quota["resets"], **facts)
    elif quota:
        text = Text("{name} 额度已用尽，处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。重置时间未知，它暂时长期不可用，程序暂停给它投递；请主持人改派其他成员或告知用户，不要重试。", **facts)
    elif failure_class_of(connection, execution_id) == "auth":
        text = Text("{name} 的登录已失效，处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。需要用户在本机重新登录该软件后才能再用它；程序不自动重试，请主持人改派其他成员或告知用户。", **facts)
    elif failure_class_of(connection, execution_id) == "compaction_failed":
        text = Text("{name} 的上下文压缩失败，处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。请缩短输入或拆分任务后再决定是否重试；程序不自动重试。", **facts)
    elif failure_class_of(connection, execution_id) == "policy_blocked":
        text = Text("{name} 因安全策略拒绝，处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。请核对请求内容与服务许可要求，不要原样重试；程序不自动重试。", **facts)
    elif failure_class_of(connection, execution_id) == "region_blocked":
        text = Text("{name} 处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。当前网络出口地区不被支持，请检查代理；程序不自动重试，请主持人改派其他成员或告知用户。", **facts)
    else:
        text = Text("{name} 处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。请主持人决定重试、改派还是告知用户。",
             name=name, messages=messages, execution_id=execution_id, reason=str(reason)[:200])
    wake_host(connection, member["room_id"], max(item["chain_id"] for item in requests), text, f"failed:{execution_id}")


def wake_background_result(connection, room_id, execution_id, *, message_id=None, reason=None):
    """Tell the host about a supplement without handing its earlier batch back again."""
    requests = message_queue.background_requests(connection, room_id, execution_id)
    if not requests:
        return False
    text = (Text("后台补充 #{message_id} 已收到（执行 #{execution_id}）。请判断是否需要补充或修正。", message_id=message_id, execution_id=execution_id)
            if message_id else Text("后台执行 #{execution_id} 失败：{reason}。无需重试。", execution_id=execution_id, reason=str(reason)[:200]))
    key = f"background:answer:{execution_id}" if message_id else f"failed:{execution_id}"
    wake_host(connection, room_id, max(item["chain_id"] for item in requests), text, key)
    return True


def wake_after_own_failure(connection, host, execution_id, requests, reason):
    """Tell the host its own execution failed, unless it failed on such a notice: it retries, resubmits or tells the user.

    A failed Goal wake-up is left to the Goal, which wakes again and counts failures in a row on its own.
    """
    marks = ",".join("?" * len(requests))
    if connection.execute(f"SELECT 1 FROM member_requests WHERE id IN ({marks}) AND purpose='goal_continue'",
                          [item["id"] for item in requests]).fetchone():
        return
    if connection.execute(f"SELECT 1 FROM free_host_wakes WHERE room_id=? AND key LIKE 'host_failed:%' AND message_id IN ({marks})",
                          (host["room_id"], *[item["message_id"] for item in requests])).fetchone():
        return
    messages = "、".join(f"#{item['message_id']}" for item in requests)
    if quota_failure(connection, execution_id):
        # A host out of quota cannot act on a reminder to retry itself: the owner is told instead, with the way out.
        tell_owner(connection, host["room_id"], host_quota_text(connection, host, execution_id, messages), f"host_failed:{execution_id}",
                   max(item["chain_id"] for item in requests))
        return
    if failure_class_of(connection, execution_id) == "region_blocked":
        # Region blocks can be brief proxy blips: post the proxy notice for the owner and still wake the host once
        # without asking it to check its session; if that wake fails too, line 2586 stops any further wake.
        name = member_display_names(connection, host["room_id"]).get(host["name"], host["name"])
        wake_host(connection, host["room_id"], max(item["chain_id"] for item in requests),
                  Text("主持人 {name} 处理 {messages} 的执行 #{execution_id} 失败：{reason}。当前网络出口地区不被支持，请检查代理。程序已自动唤醒主持人再试一次：若网络已恢复，主持人可用 host-control retry --execution {execution_id} 重试或用 --execution {execution_id} 补交原回答（这条提醒本身不用回复，没有需要处理的就直接结束本次执行，不发消息）；若这次唤醒仍失败，请检查代理后重试，或在另一位成员卡片上点“设为主持人”换人。",
                       name=name, messages=messages, execution_id=execution_id, reason=str(reason)[:200]),
                  f"host_failed:{execution_id}")
        return
    wake_host(connection, host["room_id"], max(item["chain_id"] for item in requests),
              Text("主持人处理 {messages} 的执行失败（执行 #{execution_id}）：{reason}。主持人请核对自己的会话：已有结果就用 --execution {execution_id} 补交原回答，未做完就接着做完再这样补交（或 host-control retry --execution {execution_id} 重试），做不了时告知用户；这条提醒本身不用回复，没有需要处理的就直接结束本次执行，不发消息。",
                   messages=messages, execution_id=execution_id, reason=str(reason)[:200]), f"host_failed:{execution_id}")


def host_quota_text(connection, host, execution_id, messages):
    """What the owner reads when the host itself ran out of quota: the reset when known, and how to carry on."""
    quota = quota_failure(connection, execution_id)
    name = member_display_names(connection, host["room_id"]).get(host["name"], host["name"])
    if quota["resets"]:
        return Text("主持人 {name} 额度已用尽，处理 {messages} 的执行 #{execution_id} 失败，重置时间：{resets}。房间暂停推进：可等重置后重试这次执行，或在另一位成员卡片上点“设为主持人”换人。",
                    name=name, messages=messages, execution_id=execution_id, resets=quota["resets"])
    return Text("主持人 {name} 额度已用尽，处理 {messages} 的执行 #{execution_id} 失败，重置时间未知。房间暂停推进：可等额度恢复后重试这次执行，或在另一位成员卡片上点“设为主持人”换人。",
                name=name, messages=messages, execution_id=execution_id)


def tell_owner(connection, room_id, text, key, chain_id):
    """A visible system message for the owner alone: no member is woken, and a key already used writes nothing."""
    if connection.execute("SELECT 1 FROM free_host_wakes WHERE room_id=? AND key=?", (room_id, key)).fetchone():
        return
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "notice", f"notice-{key}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    connection.execute("INSERT INTO free_host_wakes (room_id,key,chain_id,message_id) VALUES (?,?,?,?)", (room_id, key, chain_id, message_id))


def remember_continue(connection, room_id, host, message_id, chain_id, payload):
    """The host's latest answer decides whether it continues once the room is idle: `continue` keeps its reason, none clears it."""
    if not payload.get("continue"):
        connection.execute("DELETE FROM free_host_continues WHERE room_id=?", (room_id,))
        return
    newest = connection.execute("SELECT COALESCE(MAX(id),0) FROM member_requests WHERE room_id=?", (room_id,)).fetchone()[0]
    connection.execute("""INSERT INTO free_host_continues (room_id,host_id,message_id,chain_id,reason,after_request) VALUES (?,?,?,?,?,?)
        ON CONFLICT(room_id) DO UPDATE SET host_id=excluded.host_id,message_id=excluded.message_id,chain_id=excluded.chain_id,
        reason=excluded.reason,after_request=excluded.after_request""",
                       (room_id, host["id"], message_id, chain_id, payload["continue"].strip(), newest))


def resume_host(connection, room_id):
    """Wake the host that asked to continue once nothing else is open; a later request for it already woke it."""
    row = connection.execute("SELECT * FROM free_host_continues WHERE room_id=?", (room_id,)).fetchone()
    if not row:
        return
    if connection.execute("SELECT 1 FROM member_requests WHERE room_id=? AND member_id=? AND id>?",
                          (room_id, row["host_id"], row["after_request"])).fetchone():
        connection.execute("DELETE FROM free_host_continues WHERE room_id=?", (room_id,))
        return
    if connection.execute(f"""SELECT 1 FROM member_requests r WHERE r.room_id=? AND r.status IN ('pending','delivering')
        AND NOT {REQUEST_BACKGROUND_SQL}""", (room_id,)).fetchone():
        return
    connection.execute("DELETE FROM free_host_continues WHERE room_id=?", (room_id,))
    wake_host(connection, room_id, row["chain_id"], Text("主持人续跑（接 #{message_id}）：{reason}", message_id=row["message_id"], reason=row["reason"]), f"continue:{row['message_id']}")


def mention_gist(connection, message_id):
    """What a message that @-ed the host is about: its author's summary, else its first prose line, kept short."""
    row = connection.execute("""SELECT m.text,s.text AS summary FROM messages m LEFT JOIN message_summaries s ON s.message_id=m.id
        WHERE m.id=?""", (message_id,)).fetchone()
    text = (row["summary"] if row and row["summary"] else next((line.strip() for line in mention_prose(row["text"] if row else "").splitlines()
                                                               if line.strip()), "")) or ""
    return text if len(text) <= MENTION_GIST else text[:MENTION_GIST] + "…"


def mention_outcomes(connection, member_id, execution_id):
    """What became of the @s in this member's previous answer, for its next task (COVERAGE 5).

    `quoted`: an ordinary member was named, which only quotes; `waiting`: the host is reminded once the room is idle;
    `queued`: a reminder (#`notice_id`) waits for the host; `picked_up`: the host took it up with request message #`by`.
    """
    previous = connection.execute("SELECT MAX(id) FROM member_executions WHERE member_id=? AND id<?", (member_id, execution_id)).fetchone()[0]
    answer = connection.execute("SELECT MAX(answer_id) FROM member_requests WHERE execution_id=?", (previous,)).fetchone()[0] if previous else None
    if not answer:
        return []
    outcomes = []
    for row in connection.execute("""SELECT s.member_id,m.name,m.role FROM member_suggestions s JOIN room_members m ON m.id=s.member_id
        WHERE s.message_id=? ORDER BY s.member_id""", (answer,)).fetchall():
        entry = {"message_id": answer, "member": row["name"]}
        wake = connection.execute("SELECT message_id FROM free_host_wakes WHERE key=?", (f"mention:{answer}",)).fetchone()
        if row["role"] != "host":
            entry["outcome"] = "quoted"
        elif not wake:
            entry["outcome"] = "waiting"
        elif wake["message_id"] == answer:
            later = connection.execute("""SELECT r.message_id FROM member_requests r JOIN messages m ON m.id=? WHERE r.member_id=?
                AND r.created_at>=CAST(strftime('%s',m.created_at) AS INTEGER) ORDER BY r.id LIMIT 1""", (answer, row["member_id"])).fetchone()
            entry.update(outcome="picked_up", by=later["message_id"] if later else None)
        else:
            notice = connection.execute("SELECT status FROM member_requests WHERE message_id=? AND member_id=?",
                                        (wake["message_id"], row["member_id"])).fetchone()
            entry.update(outcome="picked_up" if notice and notice["status"] == "completed" else "queued",
                         **({"by": wake["message_id"]} if notice and notice["status"] == "completed" else {"notice_id": wake["message_id"]}))
        outcomes.append(entry)
    return outcomes


def wake_for_mentions(connection, room_id):
    """A member's @ of the host wakes it at low priority: only once nothing else is open in the room.

    Skipped when the host got any request since that message (a batch hand-back, a newer owner message, a notice): it
    reads the message then. The wake belongs to the chain the member was answering (a proactive post starts its own) and
    needs a round left in it, so a member cannot keep the host going past the owner's limit.
    """
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host or connection.execute("""SELECT 1 FROM member_requests WHERE room_id=? AND status IN ('pending','delivering')
                                      AND NOT (purpose='observe' AND created_by='system')""",
                                      (room_id,)).fetchone():
        return
    for row in connection.execute("""SELECT s.message_id,m.author,m.created_at,
        COALESCE((SELECT MAX(r.chain_id) FROM member_requests r WHERE r.answer_id=s.message_id),s.message_id) AS chain_id
        FROM member_suggestions s JOIN messages m ON m.id=s.message_id
        WHERE m.room_id=? AND s.member_id=? AND NOT EXISTS(
            SELECT 1 FROM free_host_wakes w WHERE w.room_id=m.room_id AND w.key='mention:'||s.message_id)
        ORDER BY s.message_id""", (room_id, host["id"])).fetchall():
        key = f"mention:{row['message_id']}"
        later = connection.execute("""SELECT id,message_id FROM member_requests WHERE member_id=? AND created_at>=CAST(strftime('%s',?) AS INTEGER)
            ORDER BY id LIMIT 1""", (host["id"], row["created_at"])).fetchone()
        if later:
            connection.execute("INSERT INTO free_host_wakes (room_id,key,chain_id,message_id) VALUES (?,?,?,?)",
                               (room_id, key, row["chain_id"], row["message_id"]))
            # Not woken on its own: the host reads it with a later request. Recorded so the skip can be traced (COVERAGE 5).
            connection.execute("""INSERT INTO room_events (room_id,at,kind,data) VALUES (?,?,'mention.merged',?)""",
                               (room_id, int(time.time() * 1000), json.dumps({"message_id": row["message_id"], "author": row["author"],
                                                                               "request_id": later["id"], "request_message_id": later["message_id"]})))
            continue
        name = member_display_names(connection, room_id).get(row["author"], row["author"])
        wake_host(connection, room_id, row["chain_id"], Text("{name} 在 #{message_id} 中 @ 了主持人：{gist}。请查看原文并处理。", name=name,
                                                             message_id=row["message_id"], gist=mention_gist(connection, row["message_id"])), key)


def dispatch(connection, room_id, host, message_id, names, chain_id, handoff=False, direct=False, plan=None, detach=None):
    """Queue the host's named members as one batch, one round; it hands back to the host when it ends.

    `direct` (the host's `no_handoff`) lets a one-member batch that completed reach the user without coming back; a
    failure still comes back. `plan` carries either `relay` (a relay's later step in the same pass: free, never held)
    or `need` (the host's `need_rounds`: {"rounds", "reason"}); a need above the rounds left stops the chain right away
    and asks the owner for the difference. Members in `detach` start with the batch but stay outside it: nothing waits for
    them, and a failure of theirs reaches the host like any request outside a batch.
    """
    plan = plan or {}
    active = active_members(connection, room_id)
    member_ids = named_members(active, names, exclude=host["name"])
    selected = observer.seat_id(connection, room_id)
    consult = selected in member_ids
    if consult:
        insert_request(connection, room_id, selected, message_id, chain_id, "observe", "host")
        member_ids.remove(selected)
        names = [name for name in names if active[name]["id"] != selected]
    if not member_ids or not chain_id:
        if consult:
            send_detached(connection, room_id, host, message_id, chain_id, detach)
        return
    need = plan.get("need")
    remaining = None if plan.get("relay") else rounds_left(connection, room_id, chain_id)
    if remaining is not None and (remaining < 1 or need and remaining < need["rounds"]):
        ask = {"rounds": need["rounds"] - max(remaining, 0), "reason": need["reason"]} if need else None
        hold_dispatch(connection, room_id, host, message_id, names, chain_id, handoff, ask, detach)
        return
    for member_id in member_ids:
        insert_request(connection, room_id, member_id, message_id, chain_id, "ask", "host", batch_id=message_id)
    send_detached(connection, room_id, host, message_id, chain_id, detach)
    connection.execute("INSERT INTO free_batches (room_id,batch_id,chain_id,host_id) VALUES (?,?,?,?)",
                       (room_id, message_id, chain_id, host["id"]))
    if plan.get("relay"):
        connection.execute("INSERT OR IGNORE INTO free_relay_steps (room_id,batch_id) VALUES (?,?)", (room_id, message_id))
    # Work handed out under a goal: when it ends and the room is idle, the host is woken to carry on.
    connection.execute("UPDATE room_goals SET armed=1 WHERE room_id=? AND status='active'", (room_id,))
    if handoff:
        connection.execute("INSERT INTO free_handoffs (room_id,batch_id) VALUES (?,?)", (room_id, message_id))
    if direct:
        connection.execute("INSERT INTO free_direct_batches (room_id,batch_id) VALUES (?,?)", (room_id, message_id))


def send_detached(connection, room_id, host, message_id, chain_id, detach):
    """Start background members (`detach`): outside any batch, so nothing waits for them, the room does not count them as
    busy and their answer stays in the room; a failure reaches the host like any request outside a batch. Sent alone
    (without `to`) they use no round: they never hand back, so they cannot carry the chain on."""
    for member_id in named_members(active_members(connection, room_id), detach or [], exclude=host["name"]):
        insert_request(connection, room_id, member_id, message_id, chain_id, "ask", "host")


def settle_batches(connection, room_id):
    """Hand each finished batch back to its host once, a failed one included; a batch that was only stopped halts its chain.

    Ends by waking a host that asked to continue once the room is idle.
    """
    for batch in connection.execute("SELECT * FROM free_batches WHERE room_id=? AND settled=0", (room_id,)).fetchall():
        statuses = [row[0] for row in connection.execute(f"""SELECT CASE WHEN {DETACHED_SQL} THEN 'completed' ELSE r.status END
                                                          FROM member_requests r WHERE r.room_id=? AND r.batch_id=?""",
                                                          (room_id, batch["batch_id"]))]
        if any(status not in TERMINAL for status in statuses):
            continue
        connection.execute("UPDATE free_batches SET settled=1 WHERE room_id=? AND batch_id=?", (room_id, batch["batch_id"]))
        host = connection.execute("SELECT * FROM room_members WHERE id=? AND status='active' AND role='host'", (batch["host_id"],)).fetchone()
        sequence = connection.execute("SELECT * FROM free_sequences WHERE room_id=? AND batch_id=? AND status='running'",
                                      (room_id, batch["batch_id"])).fetchone()
        if sequence:
            advance_sequence(connection, room_id, sequence, host, "completed" in statuses, "failed" in statuses)
            continue
        review =connection.execute("SELECT 1 FROM review_plans WHERE room_id=? AND (batch_id=? OR review_batch_id=?)", (room_id, batch["batch_id"], batch["batch_id"])).fetchone()
        if not host or "completed" not in statuses and "failed" not in statuses:
            # Without a host nobody carries on; a batch that was only stopped (or whose members left) respects that stop.
            if "completed" not in statuses:
                halt_chain(connection, room_id, batch["chain_id"], "all_failed")
                if review and host:
                    insert_request(connection, room_id, host["id"], batch["batch_id"], batch["chain_id"], "handoff", "host")
            continue
        if "failed" not in statuses and connection.execute(
                "SELECT 1 FROM free_direct_batches WHERE room_id=? AND batch_id=?", (room_id, batch["batch_id"])).fetchone():
            # The host said this answer goes straight to the user.
            continue
        # Every other answer and every failure comes back to the host, so it can carry on, retry, reassign or tell the user.
        # The hand-back closes the round it belongs to, so it is never held back: the last round still gets its summary.
        own = connection.execute("SELECT purpose FROM member_requests WHERE message_id=? AND member_id=?", (batch["batch_id"], host["id"])).fetchone()
        if not own:
            insert_request(connection, room_id, host["id"], batch["batch_id"], batch["chain_id"], "handoff", "host")
            observer.record_handoff(connection, room_id, batch["batch_id"], batch["batch_id"])
        elif own["purpose"] == "keep_working":
            # The host went on working after this dispatch, on a request of its own on the same message: the hand-back
            # reaches it as a notice, delivered once that work ends.
            key = f"handoff:{batch['batch_id']}"
            if wake_host(connection, room_id, batch["chain_id"], handoff_notice(connection, room_id, batch["batch_id"], False), key):
                observer.notice_handoff(connection, room_id, batch["batch_id"], key)
        elif "failed" not in statuses and reopen_review_handoff(connection, room_id, batch["batch_id"], host["id"]):
            # A preauthorized review waits on this hand-back: the failure's hand-back was handled, so it opens once more
            # now that every delivery succeeded, and the host can advance the review from it (K22).
            observer.record_handoff(connection, room_id, batch["batch_id"], batch["batch_id"])
            continue
        else:
            # The batch already came back once (it had failed) and the owner retried it: its new answers reach the host as a notice.
            retried = connection.execute("SELECT MAX(id) FROM member_requests WHERE room_id=? AND batch_id=?", (room_id, batch["batch_id"])).fetchone()[0]
            key = f"retried:{batch['batch_id']}:{retried}"
            if wake_host(connection, room_id, batch["chain_id"], handoff_notice(connection, room_id, batch["batch_id"], True), key):
                observer.notice_handoff(connection, room_id, batch["batch_id"], key)
    summarize_groups(connection, room_id)
    advance_queues(connection, room_id)
    resume_host(connection, room_id)
    wake_for_mentions(connection, room_id)


def summarize_groups(connection, room_id):
    """Hand each @everyone message whose answers all ended to the host once, to sum them up and arrange what comes next.

    Nothing is handed over when no one completed (all stopped or failed: failures already reach the host one by one) or
    when the chain was halted; a room without a present host just drops the row.
    """
    for row in connection.execute("SELECT * FROM group_summaries WHERE room_id=?", (room_id,)).fetchall():
        answers = connection.execute(f"""SELECT m.name,CASE WHEN {DETACHED_SQL} THEN 'completed' ELSE r.status END AS status,r.answer_id
            FROM member_requests r JOIN room_members m ON m.id=r.member_id
            WHERE r.message_id=? AND r.purpose='all' ORDER BY r.id""", (row["message_id"],)).fetchall()
        if any(answer["status"] not in TERMINAL for answer in answers):
            continue
        connection.execute("DELETE FROM group_summaries WHERE message_id=?", (row["message_id"],))
        if not any(answer["status"] == "completed" for answer in answers) or connection.execute(
                "SELECT 1 FROM free_chains WHERE room_id=? AND chain_id=?", (room_id, row["chain_id"])).fetchone():
            continue
        names = member_display_names(connection, room_id)
        unfinished = "、".join(names.get(answer["name"], answer["name"]) for answer in answers if answer["status"] != "completed")
        # The answers are named by number, so the host reads each one directly instead of paging the room to find them.
        answered = "、".join(f"{names.get(answer['name'], answer['name'])} #{answer['answer_id']}"
                            for answer in answers if answer["status"] == "completed" and answer["answer_id"])
        facts = {"message_id": row["message_id"], "unfinished": unfinished, "answers": answered}
        text = Text("#{message_id} 全体成员已回答完毕，回答：{answers}；其中未完成：{unfinished}。请主持人按编号读各成员的回答，汇总共识与分歧，需要时安排后续工作。", **facts) \
            if unfinished else Text("#{message_id} 全体成员已回答完毕，回答：{answers}。请主持人按编号读各成员的回答，汇总共识与分歧，需要时安排后续工作。", **facts)
        wake_host(connection, room_id, row["chain_id"], text, f"group:{row['message_id']}")


def reopen_review_handoff(connection, room_id, batch_id, host_id):
    """Hand a batch with a review still to dispatch back to its host once more; returns whether it did.

    The failure's hand-back was already handled, and its row keeps the host's answer and execution as they were (L2): a
    new hand-back goes on a notice of its own, found through `free_host_wakes` key `review:<batch>:<n>`. Only a plan
    still pending gets one, and never while another hand-back of the batch is waiting: no review is dispatched twice.
    """
    plan = connection.execute("SELECT * FROM review_plans WHERE room_id=? AND batch_id=? AND status='pending' AND host_id=?",
                              (room_id, batch_id, host_id)).fetchone()
    if not plan:
        return False
    handoffs = review_handoffs(connection, room_id, batch_id, host_id)
    if not handoffs or any(row["status"] in ("pending", "delivering") for row in handoffs):
        return False
    key = f"review:{batch_id}:{len(handoffs)}"
    text = Text("#{batch_id} 派出的工作重试后已全部完成，可以推进预先指定的评审。", batch_id=batch_id)
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "notice", f"notice-{key}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    connection.execute("INSERT INTO free_host_wakes (room_id,key,chain_id,message_id) VALUES (?,?,?,?)", (room_id, key, plan["chain_id"], message_id))
    insert_request(connection, room_id, host_id, message_id, plan["chain_id"], "handoff", "host")
    return True


def review_handoffs(connection, room_id, batch_id, host_id):
    """Every hand-back of a batch to its host, oldest first: the one on the batch message, then any reopened on notices."""
    return connection.execute("""SELECT * FROM member_requests WHERE room_id=? AND member_id=? AND purpose='handoff' AND (message_id=?
        OR message_id IN (SELECT message_id FROM free_host_wakes WHERE room_id=? AND key LIKE ?)) ORDER BY id""",
                              (room_id, host_id, batch_id, room_id, f"review:{batch_id}:%")).fetchall()


def review_batch_of(connection, message_id):
    """The implementation batch a reopened review hand-back's notice belongs to, or None."""
    row = connection.execute("SELECT key FROM free_host_wakes WHERE message_id=? AND key LIKE 'review:%'", (message_id,)).fetchone()
    return int(row["key"].split(":")[1]) if row else None


def queue_in_turn(connection, room_id, message_id, member_ids):
    """Line the named members up for one owner message in the room's speaking order; only the first is asked now."""
    chosen = set(member_ids)
    selected = observer.seat_id(connection, room_id)
    if selected in chosen:
        insert_request(connection, room_id, selected, message_id, message_id, "observe", "user")
        chosen.remove(selected)
    members = [dict(row) for row in connection.execute("SELECT id,name,role FROM room_members WHERE room_id=?", (room_id,))]
    for member in default_order(connection, room_id, [member for member in members if member["id"] in chosen]):
        connection.execute("INSERT INTO free_queue (room_id,message_id,member_id) VALUES (?,?,?)", (room_id, message_id, member["id"]))
    advance_queues(connection, room_id)


def advance_queues(connection, room_id):
    """Ask the next queued member of each message whose previous request ended; members no longer present are skipped.

    Asked rows stay, so the speaking order can still show who already answered.
    """
    connection.execute("""DELETE FROM free_queue WHERE id IN (SELECT q.id FROM free_queue_waiting q WHERE q.room_id=?
        AND NOT EXISTS(SELECT 1 FROM room_members m WHERE m.id=q.member_id AND m.status='active'))""", (room_id,))
    connection.execute(f"""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,batch_id,purpose,created_by,created_at)
        SELECT q.room_id,q.member_id,q.message_id,q.message_id,0,'ask','user',? FROM free_queue_waiting q
        WHERE q.id IN (SELECT MIN(id) FROM free_queue_waiting WHERE room_id=? GROUP BY message_id)
        AND NOT EXISTS(SELECT 1 FROM member_requests r WHERE r.message_id=q.message_id AND r.status IN ('pending','delivering')
            AND r.purpose<>'observe' AND NOT {DETACHED_SQL})""",
                       (int(time.time()), room_id))


# The longest note a host may give a relay's next pass when it continues it from a checkpoint.
MAX_SEQUENCE_NOTE = 4000


def checked_sequence(actor, payload):
    """Validate a host's one-after-another dispatch (optionally a loop) before its message is saved."""
    checked_detach(actor, payload)
    sequential, loop = payload.get("sequential", False), payload.get("loop", False)
    if payload.get("parallel") is not None and sequential is not True:
        raise ValueError(Text("parallel 只与 sequential 一起使用"))
    if payload.get("gates") is not None and sequential is not True:
        raise ValueError(Text("gates 只与 sequential 一起使用"))
    if not isinstance(actor, dict) or (sequential is False and loop is False):
        return
    if sequential is not True or type(loop) is not bool:
        raise ValueError(Text("sequential 须为 true；loop 须为布尔值，且只与 sequential 一起使用"))
    if actor["role"] != "host" or payload.get("kind") == "moderation":
        raise PermissionError(Text("只有主持人派活时可以安排依次接力"))
    names = payload.get("to") or []
    if len(names) < 2 or len(set(names)) != len(names):
        raise ValueError(Text("依次接力须用 to 按顺序点名至少两位不同成员，每位只出现一次"))
    if payload.get("next_review"):
        raise ValueError(Text("依次接力不能同时声明预授权评审；评审者直接排进顺序即可"))
    relay_gates(relay_order(names, payload.get("parallel")), payload.get("gates"), loop)


def checked_detach(actor, payload):
    """`detach`: members the host sends to work in the background, alone or along with a dispatch; never among those in `to`."""
    detach = payload.get("detach")
    if detach is None:
        return
    if not isinstance(actor, dict) or actor["role"] != "host":
        raise PermissionError(Text("只有主持人派活时可以带上不等待的成员"))
    names = payload.get("to") or []
    if (not isinstance(detach, list) or not detach or any(not isinstance(name, str) for name in detach)
            or len(set(detach)) != len(detach)):
        raise ValueError(Text("detach 须为不重复的成员名列表"))
    if set(detach) & set(names):
        raise ValueError(Text("detach 不能包含 to 中的成员"))


def relay_order(names, parallel):
    """The relay's steps from `to` and `parallel`: each step a list of names; a group named in `parallel` is one step.

    Each group lists at least two members who stand next to each other in `to`; a member belongs to at most one group.
    """
    if parallel is None:
        return [[name] for name in names]
    groups = parallel if isinstance(parallel, list) else None
    if not groups or any(not isinstance(group, list) or len(group) < 2 or len(set(group)) != len(group)
                         or any(name not in names for name in group) for group in groups):
        raise ValueError(Text("parallel 须为若干组成员名，每组至少两位不同成员，且都在 to 中"))
    grouped = [name for group in groups for name in group]
    if len(set(grouped)) != len(grouped):
        raise ValueError(Text("parallel 中每位成员只能属于一组"))
    steps, index = [], 0
    while index < len(names):
        group = next((group for group in groups if names[index] in group), None)
        if group is None:
            steps.append([names[index]])
            index += 1
            continue
        if set(names[index:index + len(group)]) != set(group):
            raise ValueError(Text("parallel 的同一组成员须在 to 中相邻"))
        steps.append(names[index:index + len(group)])
        index += len(group)
    return steps


def relay_gates(order, gates, loop=False):
    """`gates` by member name turned into step indexes: [{after, repeat_from, user?}], sorted by `after`.

    A gate hands back to the host after the step holding `after`; with `repeat_from` it is a loop's checkpoint whose next
    pass starts at the step holding that member, which may not reach back past the gate before it. `loop` already is a
    gate after the last step, so a gate there is refused alongside it. A `user` gate waits for the owner instead of the
    host: the owner's next unaddressed message carries the relay on (see `resume_user_gate`), so it needs somewhere to go.
    """
    if gates is None:
        return []
    if not isinstance(gates, list) or not gates or any(not isinstance(gate, dict) for gate in gates):
        raise ValueError(Text("gates 须为检查点列表，每项为 {after, repeat_from?, user?}"))
    step_of = {name: index for index, step in enumerate(order) for name in step}
    checked = []
    for gate in gates:
        after, repeat_from, user = gate.get("after"), gate.get("repeat_from"), gate.get("user", False)
        if after not in step_of or repeat_from is not None and repeat_from not in step_of:
            raise ValueError(Text("gates 的 after 与 repeat_from 须是 to 中的成员"))
        if type(user) is not bool:
            raise ValueError(Text("gates 的 user 须为布尔值"))
        if user and repeat_from is None and step_of[after] == len(order) - 1:
            raise ValueError(Text("等用户的检查点在最后一棒之后须带 repeat_from，否则用户发言后没有下一棒"))
        checked.append({"after": step_of[after], "repeat_from": None if repeat_from is None else step_of[repeat_from],
                        **({"user": True} if user else {})})
    checked.sort(key=lambda gate: gate["after"])
    afters = [gate["after"] for gate in checked]
    if len(set(afters)) != len(afters):
        raise ValueError(Text("同一棒之后只能有一个检查点"))
    if loop and afters[-1] == len(order) - 1:
        raise ValueError(Text("loop 已在最后一棒之后设了检查点，gates 不能再设在最后一棒"))
    for index, gate in enumerate(checked):
        start = checked[index - 1]["after"] + 1 if index else 0
        if gate["repeat_from"] is not None and not start <= gate["repeat_from"] <= gate["after"]:
            raise ValueError(Text("循环检查点的 repeat_from 须在本段内：不早于前一个检查点之后的第一棒，不晚于 after"))
    return checked


def sequence_gates(sequence):
    """The relay's gates by step index, the loop's checkpoint after the last step included."""
    gates = json.loads(sequence["gates"] or "[]")
    last = len(relay_steps(sequence)) - 1
    if sequence["loop"] and not any(gate["after"] == last for gate in gates):
        gates = gates + [{"after": last, "repeat_from": 0}]
    return gates


def current_gate(sequence):
    """The gate the relay stands at or heads for: the first one at or after its current step."""
    return next((gate for gate in sequence_gates(sequence) if gate["after"] >= sequence["position"]), None)


def relay_steps(sequence):
    """The relay's steps as lists of member ids; a step stored as one id (single member) reads as a one-member list."""
    return [step if isinstance(step, list) else [step] for step in json.loads(sequence["member_ids"])]


def stored_step(member_ids):
    """How a step is kept in `member_ids` and `steps`: one member as its id, as before groups existed; a group as a list."""
    return member_ids[0] if len(member_ids) == 1 else member_ids


def start_sequence(connection, room_id, host, message_id, names, chain_id, loop, need=None, parallel=None, detach=None, gates=None):
    """Start a host's one-after-another dispatch with its first step; the rest follow as each step ends.

    A step named in `parallel` is a group: its members work at once and the relay goes on only after all of them end.
    `gates` hand back to the host after the steps they name (see `relay_gates`).
    """
    active = active_members(connection, room_id)
    named_members(active, names, exclude=host["name"])
    if not chain_id:
        return
    order = relay_order(names, parallel)
    steps = [stored_step([active[name]["id"] for name in step]) for step in order]
    connection.execute("""INSERT INTO free_sequences (room_id,message_id,chain_id,host_id,member_ids,loop,batch_id,steps,gates)
        VALUES (?,?,?,?,?,?,?,?,?)""", (room_id, message_id, chain_id, host["id"], json.dumps(steps), int(loop), message_id,
                                        json.dumps([[1, steps[0], message_id, 0]]), json.dumps(relay_gates(order, gates, loop))))
    dispatch(connection, room_id, host, message_id, order[0], chain_id, plan={"need": need}, detach=detach)


def sequence_step(connection, room_id, sequence, host, position, pass_number, message_id, new_round=None):
    """Ask the members still here of the step at `position`, hung on `message_id`; one step is one batch.

    A pass's first step, or the first after the host lets a gate go on (`new_round`), costs one round (or waits at the
    limit); later steps ride on it.
    """
    present = {row["id"]: name for name, row in active_members(connection, room_id).items()}
    present.pop(observer.seat_id(connection, room_id), None)
    member_ids = [member_id for member_id in relay_steps(sequence)[position] if member_id in present]
    steps = json.loads(sequence["steps"]) + [[pass_number, stored_step(member_ids), message_id, position]]
    connection.execute("UPDATE free_sequences SET status='running',pass=?,position=?,batch_id=?,steps=? WHERE id=?",
                       (pass_number, position, message_id, json.dumps(steps), sequence["id"]))
    dispatch(connection, room_id, host, message_id, [present[member_id] for member_id in member_ids], sequence["chain_id"],
             plan={"relay": not (pass_number != sequence["pass"] if new_round is None else new_round)})


def next_present(connection, room_id, sequence, start):
    """The first position from `start` with a member still here who can be asked; steps whose members all left are skipped."""
    present = {row["id"] for row in active_members(connection, room_id).values()}
    present.discard(observer.seat_id(connection, room_id))
    return next((index for index, step in enumerate(relay_steps(sequence)) if index >= start and present.intersection(step)), None)


def advance_sequence(connection, room_id, sequence, host, completed, failed=False):
    """Pass a finished step on to the next one; after the last one hand back to the host, as a checkpoint for a loop.

    A step nobody completed ends the sequence. A failed step, a group step with one member failed included, is told to
    the present host, which decides what follows (retrying the failure carries the relay on); a stopped one (or one whose
    members left) halts the chain like any stopped batch.
    """
    if not completed or failed or not host or host["id"] != sequence["host_id"]:
        if failed and host:
            # Keyed by the failed execution: a retried step that fails again is told to the host again.
            execution_id = connection.execute("""SELECT MAX(execution_id) FROM member_requests WHERE room_id=? AND batch_id=?
                AND status='failed'""", (room_id, sequence["batch_id"])).fetchone()[0]
            wake_host(connection, room_id, sequence["chain_id"], Text("依次派活 #{message_id} 在第 {position} 棒失败，接力已停下。请主持人决定重试、改派还是告知用户。",
                      message_id=sequence["message_id"], position=sequence["position"] + 1),
                      f"sequence:{sequence['id']}:{sequence['batch_id']}:{execution_id}")
        elif not completed:
            halt_chain(connection, room_id, sequence["chain_id"], "all_failed")
        connection.execute("UPDATE free_sequences SET status='stopped' WHERE id=?", (sequence["id"],))
        return
    answer_id = connection.execute("""SELECT MAX(answer_id) FROM member_requests WHERE room_id=? AND batch_id=? AND purpose='ask'
        AND status='completed'""", (room_id, sequence["batch_id"])).fetchone()[0]
    if answer_id is None:
        batch_id = sequence["batch_id"]
        answer_id = write_notice(connection, room_id, f"detach-relay:{batch_id}",
                                 Text("接力 #{batch_id} 的执行已转到后台，接力继续。", batch_id=batch_id))
    position = next_present(connection, room_id, sequence, sequence["position"] + 1)
    end = len(relay_steps(sequence)) if position is None else position
    # A gate after this step, or after steps skipped because their members left, stops the relay there for the host.
    gate = next((gate for gate in sequence_gates(sequence) if sequence["position"] <= gate["after"] < end), None)
    if position is not None and not gate:
        sequence_step(connection, room_id, sequence, host, position, sequence["pass"], answer_id)
        return
    if gate and gate.get("user"):
        # Waiting for the owner: a checkpoint without a hand-back request. Only the answer to the question bound to it
        # carries it on (backend/questions.py); without one the host is asked once to supply it.
        connection.execute("UPDATE free_sequences SET status='checkpoint',answer_id=?,handoff_request=0,position=? WHERE id=?",
                           (answer_id, gate["after"], sequence["id"]))
        questions.gate_reached(connection, room_id, sequence)
        return
    insert_request(connection, room_id, host["id"], sequence["batch_id"], sequence["chain_id"], "handoff", "host")
    request_id = connection.execute("SELECT last_insert_rowid()").fetchone()[0]
    connection.execute("UPDATE free_sequences SET status=?,answer_id=?,handoff_request=?,position=? WHERE id=?",
                       ("checkpoint" if gate else "done", answer_id, request_id, gate["after"] if gate else sequence["position"],
                        sequence["id"]))
    observer.record_handoff(connection, room_id, sequence["batch_id"], sequence["batch_id"])


def sequence_view(connection, room_id, sequence_id, token):
    """The loop's plan and this pass's answers in full; it dispatches nothing.

    The owner and the host read it to decide at a checkpoint; any member may read it to place its own step (the answers
    are room messages it could read anyway).
    """
    try:
        require_owner(connection, room_id, token)
    except PermissionError:
        require_member(connection, room_id, token)
    row = connection.execute("SELECT * FROM free_sequences WHERE room_id=? AND id=?", (room_id, sequence_id)).fetchone()
    if not row:
        raise LookupError(Text("依次接力不存在"))
    names = {item["id"]: item["name"] for item in connection.execute("SELECT id,name FROM room_members WHERE room_id=?", (room_id,))}
    origin = connection.execute("SELECT id,author,text FROM messages WHERE id=?", (row["message_id"],)).fetchone()
    answers = []
    # This pass of the stretch the relay is in: steps after the gate before it; older rows lack the step's position.
    start = max((gate["after"] + 1 for gate in sequence_gates(row) if gate["after"] < row["position"]), default=0)
    steps_of_pass = [(entry[3] + 1 if len(entry) > 3 else None, entry[1], entry[2]) for entry in json.loads(row["steps"])
                     if entry[0] == row["pass"] and (len(entry) < 4 or entry[3] >= start)]
    for counted, (position, member_ids, batch_id) in enumerate(steps_of_pass, 1):
        step_number = position or counted
        for member_id in member_ids if isinstance(member_ids, list) else [member_ids]:
            answer = connection.execute("""SELECT r.status,m.id,m.text FROM member_requests r LEFT JOIN messages m ON m.id=r.answer_id
                WHERE r.room_id=? AND r.batch_id=? AND r.member_id=? AND r.purpose='ask'""", (room_id, batch_id, member_id)).fetchone()
            answers.append({"member": names.get(member_id), "step": step_number, "status": answer["status"] if answer else "waiting",
                            "message_id": answer["id"] if answer else None, "text": answer["text"] if answer else None})
    handoff = connection.execute("SELECT status FROM member_requests WHERE id=?", (row["handoff_request"],)).fetchone()
    return {"id": row["id"], "message_id": row["message_id"], "order": order_names(row, names),
            "loop": bool(row["loop"]), "pass": row["pass"], "position": row["position"], "status": row["status"],
            "gates": sequence_gates(row), "gate": gate_view(row) if row["status"] == "checkpoint" else None,
            "chain_id": row["chain_id"], "remaining_rounds": rounds_left(connection, room_id, row["chain_id"]),
            "handoff_request": row["handoff_request"] or None, "handoff_status": handoff[0] if handoff else None,
            "origin": dict(origin) if origin else None, "answers": answers}


def gate_view(sequence):
    """The gate the relay stands at, as the host decides on it: where another pass starts and whether it may go on."""
    gate = current_gate(sequence)
    if not gate:
        return None
    return {"after": gate["after"] + 1, "repeat_from": None if gate["repeat_from"] is None else gate["repeat_from"] + 1,
            "can_proceed": gate["after"] < len(relay_steps(sequence)) - 1, "revision": questions.gate_revision(sequence),
            **({"user": True} if gate.get("user") else {})}


def order_names(sequence, names):
    """The relay's order by name: a one-member step as the name, a group step as the list of its members' names."""
    return [names.get(step[0]) if len(step) == 1 else [names.get(item) for item in step] for step in relay_steps(sequence)]


def continue_sequence(connection, room_id, token, payload):
    """Run a loop's next pass from its checkpoint, closing only that hand-back; bound to the one checkpoint request.

    The host calls it (smart scheduling with the host's credential when it judges the loop should go on); the first
    member present starts the pass on the last answer, and the round limit still holds it back like any dispatch.
    """
    begin_write(connection)
    host = require_member(connection, room_id, token, payload.get("actor"))
    if host["role"] != "host":
        raise PermissionError(Text("只有当前主持人可以继续循环"))
    request_id = payload.get("request_id")
    if type(request_id) is not int:
        raise ValueError(Text("须提供检查点交接请求 request_id"))
    proceed = payload.get("proceed", False)
    if type(proceed) is not bool:
        raise ValueError(Text("proceed 须为布尔值"))
    note = payload.get("note")
    if note is not None and (not isinstance(note, str) or not note.strip() or len(note) > MAX_SEQUENCE_NOTE):
        raise ValueError(Text("note 须为 1–{limit} 字的说明", limit=MAX_SEQUENCE_NOTE))
    sequence = connection.execute("SELECT * FROM free_sequences WHERE room_id=? AND handoff_request=?", (room_id, request_id)).fetchone()
    if not sequence or sequence["status"] == "done" or not sequence_gates(sequence):
        raise LookupError(Text("该请求不是依次接力的检查点"))
    request = connection.execute("SELECT * FROM member_requests WHERE id=?", (request_id,)).fetchone()
    if sequence["status"] == "running" and request["status"] == "completed":
        execution = connection.execute("SELECT status FROM member_executions WHERE id=?", (request["execution_id"],)).fetchone()
        return {"sequence_id": sequence["id"], "pass": sequence["pass"], "duplicate": True,
                "execution_completed": bool(execution and execution[0] == "completed")}
    if sequence["status"] != "checkpoint" or request["status"] not in ("pending", "delivering") or request["member_id"] != host["id"]:
        raise FileExistsError(Text("这个检查点已处理、循环已结束，或主持人已更换"))
    gate = current_gate(sequence)
    repeat = gate["repeat_from"] is not None and not proceed
    if not repeat and gate["after"] >= len(relay_steps(sequence)) - 1:
        raise ValueError(Text("这是最后一棒之后的检查点，没有下一棒；直接回答即结束接力"))
    position = next_present(connection, room_id, sequence, gate["repeat_from"] if repeat else gate["after"] + 1)
    if position is None:
        raise FileExistsError(Text("后面的成员都已离开，无法继续"))
    connection.execute("UPDATE member_requests SET status='completed' WHERE id=?", (request_id,))
    completed = finish_review_handoff(connection, request, "sequence_continued")
    # Another pass counts on; going on past a gate starts the next stretch at its first pass. Either costs one round.
    pass_number = sequence["pass"] + 1 if repeat else 1
    # The host's note for this pass (an exemption, what to fix) is what the next step reads first; the answer it
    # follows stays at `sequence.answer_id`, so no new relay (and no second count) is needed to say it (W4, W8, W11).
    start = questions.insert_message(connection, room_id, host["name"], note, "cli", f"sequence-note-{request_id}") if note else sequence["answer_id"]
    sequence_step(connection, room_id, sequence, host, position, pass_number, start, new_round=True)
    return {"sequence_id": sequence["id"], "pass": pass_number, "proceeded": not repeat, "duplicate": False, "execution_completed": completed}


def resume_user_gate(connection, room_id, message_id, payload):
    """Plain chat no longer carries a relay past a user gate (spec #3329 item 5): only the answer to its question does.

    A gate still waiting without a question (one reached before questions existed) gets the host asked once to supply
    one; the owner's message is routed as usual. Always False.
    """
    sequence = connection.execute("SELECT * FROM free_sequences WHERE room_id=? AND status='checkpoint' AND handoff_request=0 ORDER BY id DESC", (room_id,)).fetchone()
    if sequence:
        questions.gate_reached(connection, room_id, sequence)
    return False


def pass_user_gate(connection, room_id, sequence, message_id):
    """Carry on the relay waiting at a user gate with the answer to its question; True when it did.

    The answer message becomes the next step's message, so that member reads it first, and starts a new chain like any
    owner message: the step costs a round of it. A gate with `repeat_from` runs its stretch again (the pass counts up
    once), one without goes on with the pass back at 1. A relay whose host changed, or whose remaining members all left,
    stops.
    """
    if not sequence:
        return False
    host = connection.execute("SELECT * FROM room_members WHERE id=? AND status='active' AND role='host'", (sequence["host_id"],)).fetchone()
    gate = current_gate(sequence)
    repeat = bool(gate) and gate["repeat_from"] is not None
    position = next_present(connection, room_id, sequence, gate["repeat_from"] if repeat else gate["after"] + 1) if gate and host else None
    if position is None:
        connection.execute("UPDATE free_sequences SET status='stopped' WHERE id=?", (sequence["id"],))
        return False
    connection.execute("UPDATE free_sequences SET chain_id=? WHERE id=?", (message_id, sequence["id"]))
    sequence = connection.execute("SELECT * FROM free_sequences WHERE id=?", (sequence["id"],)).fetchone()
    sequence_step(connection, room_id, sequence, host, position, sequence["pass"] + 1 if repeat else 1, message_id, new_round=True)
    return True


def sequence_request_context(connection, request):
    """Where a request sits in a host's one-after-another dispatch: a step, the hand-back after the last one, or a loop's checkpoint.

    Members are named as the room shows them, steps count from 1, and every field is always there (null when it does
    not apply yet), so readers on any channel read it the same way: `step` of `steps`; `after_this` says what follows
    this step (`next_step`, `user_gate`, `host_checkpoint` or `host`), `next` who takes it when that is a step;
    `previous` is the message this step reads first and who wrote it (the owner after a user gate); `answer_id` is the
    answer the relay last stopped on, null before its first stop.
    """
    row = connection.execute("SELECT room_id,member_id,batch_id,purpose,message_id FROM member_requests WHERE id=?", (request["id"],)).fetchone()
    if not row:
        return {}
    if row["purpose"] == "handoff":
        sequence = connection.execute("SELECT * FROM free_sequences WHERE handoff_request=?", (request["id"],)).fetchone()
    elif row["purpose"] == "ask" and row["batch_id"]:
        sequence = connection.execute("SELECT * FROM free_sequences WHERE room_id=? AND batch_id=?", (row["room_id"], row["batch_id"])).fetchone()
    else:
        return {}
    if not sequence:
        return {}
    labels = member_display_names(connection, row["room_id"])
    names = {item["id"]: labels.get(item["name"], item["name"]) for item in connection.execute(
        "SELECT id,name FROM room_members WHERE room_id=?", (row["room_id"],))}
    steps = relay_steps(sequence)
    order = order_names(sequence, names)
    gate = current_gate(sequence) if row["purpose"] == "handoff" and sequence["status"] == "checkpoint" else None
    phase = "step" if row["purpose"] == "ask" else "end" if not gate else "checkpoint" if gate["repeat_from"] is not None else "gate"
    position = next((index for index, step in enumerate(steps) if row["member_id"] in step), None) if phase == "step" \
        else gate["after"] if gate else len(order) - 1
    if position is None:
        return {}
    context = {"id": sequence["id"], "message_id": sequence["message_id"], "order": order, "loop": bool(sequence["loop"]),
               "pass": sequence["pass"], "step": position + 1, "steps": len(order), "phase": phase,
               "next": None, "after_this": None, "answer_id": sequence["answer_id"] or None}
    if phase == "step":
        after = next((item for item in sequence_gates(sequence) if item["after"] == position), None)
        context["after_this"] = ("user_gate" if after and after.get("user") else "host_checkpoint" if after
                                 else "next_step" if position + 1 < len(order) else "host")
        if context["after_this"] == "next_step":
            context["next"] = order[position + 1]
        together = [names.get(item) for item in steps[position] if item != row["member_id"]]
        if together:
            context["together"] = together
        author = connection.execute("SELECT author FROM messages WHERE id=?", (row["message_id"],)).fetchone()
        author = author[0] if author else ""
        host = connection.execute("SELECT name FROM room_members WHERE id=?", (sequence["host_id"],)).fetchone()
        context["previous"] = {"message_id": row["message_id"],
                               "kind": "user" if author == "用户" else "host" if host and author == host[0] else "member",
                               "author": labels.get(author, author)}
    if phase == "step" and sequence["pass"] > 1:
        # What the pass before said, by message number, so a step on a later pass need not rely on its own memory (W10).
        context["previous_pass"] = {"pass": sequence["pass"] - 1, "answer_ids": pass_answers(connection, sequence, sequence["pass"] - 1)}
    if gate:
        context["gate"] = gate_view(sequence)
    # A relay step carries no discussion question: point at the arrangement it follows instead of leaving it empty.
    source = Text("依次接力第 {step}/{steps} 棒：按主持人 #{message_id} 的安排完成你这一棒", step=position + 1, steps=len(order),
                  message_id=sequence["message_id"]) if phase == "step" else ""
    return {"sequence": context, **({"source_question": source} if source else {})}


def pass_answers(connection, sequence, pass_number):
    """The answers given on one pass of a relay, in step order."""
    batches = [entry[2] for entry in json.loads(sequence["steps"]) if entry[0] == pass_number]
    return [row[0] for batch in batches for row in connection.execute(
        "SELECT answer_id FROM member_requests WHERE room_id=? AND batch_id=? AND purpose='ask' AND answer_id IS NOT NULL ORDER BY id",
        (sequence["room_id"], batch))]


def default_order(connection, room_id, members):
    """Members in the room's saved speaking order; without one (or for members it lacks), the host first, then by joining order."""
    row = connection.execute("SELECT member_ids FROM speaking_orders WHERE room_id=?", (room_id,)).fetchone()
    rank = {member_id: index for index, member_id in enumerate(json.loads(row[0]) if row else [])}
    return sorted(members, key=lambda member: (member["id"] not in rank, rank.get(member["id"], 0), member["role"] != "host", member["id"]))


def speaking_order(connection, room):
    """Who spoke, who speaks now and who is next; only the not-yet-spoken part may be reordered.

    Without an open discussion the room shows its latest unfinished one-after-another queue, else every member in the room's
    default order; an open discussion shows its open round: speakers so far, the current speaker, then this round's queued
    speakers; a plan reaching into later rounds lists them apart in `later` (one name list per round), read-only. The
    revision changes with any of it.
    """
    # The display includes reserved seats; dispatch uses active_members separately.
    active = [member for member in room["members"] if member["status"] == "active"]
    by_id = {member["id"]: member for member in active}
    ordered = [member["name"] for member in default_order(connection, room["id"], active)]
    items, kind, target, later = [], "default", 0, []
    session_plan_state = []
    session = discussion.current_session(connection, room["id"], active_only=True)
    if session:
        kind = "turns"
        target = session["id"]
        items, later, session_plan_state = discussion.session_speaking_order(connection, session)
    sequence = None if session else open_sequence(connection, room["id"])
    if sequence:
        # A host's one-after-another dispatch shows like a queue: this pass's members, done up to the one asked now.
        kind, target = "queue", sequence["message_id"]
        for index, step in enumerate(relay_steps(sequence)):
            at_gate = sequence["status"] == "checkpoint" and index == sequence["position"]
            state = "done" if at_gate or index < sequence["position"] else "speaking" if index == sequence["position"] else "queued"
            for member_id in step:
                if member_id in by_id:
                    # Members of a group step share its number: they work at once.
                    items.append({"name": by_id[member_id]["name"], "state": state, **({"step": index + 1} if len(step) > 1 else {})})
    elif not session:
        target = connection.execute("""SELECT MAX(message_id) FROM (
            SELECT MAX(message_id) AS message_id FROM free_queue_waiting WHERE room_id=?
            UNION ALL SELECT MAX(r.message_id) FROM member_requests r WHERE r.room_id=? AND r.status IN ('pending','delivering')
            AND EXISTS(SELECT 1 FROM free_queue q WHERE q.message_id=r.message_id AND q.member_id=r.member_id))""",
            (room["id"], room["id"])).fetchone()[0] or 0
        if target:
            kind = "queue"
            for row in connection.execute("""SELECT q.member_id,r.status FROM free_queue q LEFT JOIN member_requests r
                ON r.message_id=q.message_id AND r.member_id=q.member_id WHERE q.message_id=? ORDER BY q.id""", (target,)):
                if row["member_id"] in by_id:
                    state = "queued" if row["status"] is None else "speaking" if row["status"] in ("pending", "delivering") else "done"
                    items.append({"name": by_id[row["member_id"]]["name"], "state": state})
    listed = {item["name"] for item in items}
    items += [{"name": name, "state": "idle"} for name in dict.fromkeys(ordered) if name not in listed]
    # A relay with gates in it keeps its order: moving members would shift where the gates stand.
    movable = "none" if sequence and json.loads(sequence["gates"] or "[]") else "queued" if kind != "default" else "idle"
    relay = {"id": sequence["id"], "loop": any(gate["repeat_from"] is not None for gate in sequence_gates(sequence)),
             "pass": sequence["pass"], **({"waiting_user": True} if sequence["status"] == "checkpoint" and not sequence["handoff_request"] else {})} if sequence else None
    state = json.dumps([kind, target, [[item["name"], item["state"], item.get("step")] for item in items], later, session_plan_state, relay],
                       ensure_ascii=False)
    return {"kind": kind, "message_id": target, "items": items, "later": later, "movable": [item["name"] for item in items if item["state"] == movable],
            "default": [member["name"] for member in default_order(connection, room["id"], active)],
            **({"sequence": relay} if relay else {}),
            "revision": hashlib.sha256(state.encode("utf-8")).hexdigest()[:12]}


def open_sequence(connection, room_id):
    """The room's latest one-after-another dispatch still running, or waiting at its checkpoint for the host or the owner."""
    return connection.execute("""SELECT s.* FROM free_sequences s WHERE s.room_id=? AND (s.status='running' OR s.status='checkpoint' AND s.handoff_request=0
        OR s.status='checkpoint' AND EXISTS(SELECT 1 FROM member_requests r WHERE r.id=s.handoff_request AND r.status IN ('pending','delivering')))
        ORDER BY s.id DESC""", (room_id,)).fetchone()


def reorder_speakers(connection, room, token, payload):
    """Owner reorders the not-yet-spoken part of the speaking order; who already spoke or speaks now stays put.

    Read the speaking order first and send its revision: a missing revision is refused, a changed one conflicts,
    and the new order must list exactly the movable members.
    """
    require_owner(connection, room["id"], token)
    current = room["speaking_order"]
    if payload.get("revision") is None:
        raise ValueError(Text("调整发言顺序前须先读取最新顺序（speaking-order），并带上其 revision"))
    if payload["revision"] != current["revision"]:
        raise FileExistsError(Text("发言顺序已变化，请重新读取后再调整"))
    order = payload.get("order")
    movable = current["movable"]
    if not isinstance(order, list) or sorted(map(str, order)) != sorted(movable):
        given = [str(name) for name in order] if isinstance(order, list) else []
        missing = [name for name in dict.fromkeys(movable) if given.count(name) < movable.count(name)]
        extra = [name for name in dict.fromkeys(given) if movable.count(name) < given.count(name)]
        errors = {
            (False, False): Text("新顺序须恰好包含尚未发言的成员"),
            (True, False): Text("新顺序须恰好包含尚未发言的成员；缺少：{missing}", missing="、".join(missing)),
            (False, True): Text("新顺序须恰好包含尚未发言的成员；多出：{extra}", extra="、".join(extra)),
            (True, True): Text("新顺序须恰好包含尚未发言的成员；缺少：{missing}；多出：{extra}", missing="、".join(missing), extra="、".join(extra)),
        }
        raise ValueError(errors[bool(missing), bool(extra)])
    names = {member["name"]: member["id"] for member in room["members"] if member["status"] == "active"}
    if current.get("sequence"):
        # Later passes of a loop keep the new order too; a group moves as one step, placed where its first member is
        # named; steps whose members all left stay in place at the end.
        sequence = connection.execute("SELECT * FROM free_sequences WHERE id=?", (current["sequence"]["id"],)).fetchone()
        steps = relay_steps(sequence)
        kept, rest, moved = steps[:sequence["position"] + 1], steps[sequence["position"] + 1:], []
        for name in order:
            step = next(step for step in rest if names[name] in step)
            if step not in moved:
                moved.append(step)
        steps = kept + moved + [step for step in rest if step not in moved]
        connection.execute("UPDATE free_sequences SET member_ids=? WHERE id=?",
                           (json.dumps([stored_step(step) for step in steps]), sequence["id"]))
    elif current["kind"] == "queue":
        connection.execute(f"DELETE FROM free_queue WHERE message_id=? AND NOT {QUEUE_ASKED.format(row='free_queue')}", (current["message_id"],))
        for name in order:
            connection.execute("INSERT INTO free_queue (room_id,message_id,member_id) VALUES (?,?,?)", (room["id"], current["message_id"], names[name]))
    elif current["kind"] == "turns":
        discussion.reorder_session_turns(connection, discussion.current_session(connection, room["id"], active_only=True), order, names)
    else:
        connection.execute("INSERT OR REPLACE INTO speaking_orders (room_id,member_ids) VALUES (?,?)",
                           (room["id"], json.dumps([names[name] for name in order])))


# A request from an owner message that named the host alone: a side question, which must not move the chain of work it lands beside.
SIDE_QUESTION = """(member_requests.purpose='ask' AND member_requests.created_by='user'
    AND member_requests.member_id IN (SELECT id FROM room_members WHERE role='host')
    AND NOT EXISTS (SELECT 1 FROM member_requests other WHERE other.message_id=member_requests.message_id AND other.id<>member_requests.id))"""
ANSWERED_CHAIN = f"COALESCE(MAX(CASE WHEN NOT {SIDE_QUESTION} THEN chain_id END),MAX(chain_id))"


def answered_chain(connection, payload, actor):
    """The chain an answer continues: the newest chain among the requests it completes, side questions only when alone."""
    if actor["access"] == "manual":
        ids = payload.get("request_ids") or [0]
        marks = ",".join("?" * len(ids))
        row = connection.execute(f"SELECT {ANSWERED_CHAIN} FROM member_requests WHERE id IN ({marks})", ids).fetchone()
    else:
        row = connection.execute(f"SELECT {ANSWERED_CHAIN} FROM member_requests WHERE execution_id=?", (payload["execution_id"],)).fetchone()
    return row[0] or 0


def reaches_host(connection, room_id, payload):
    """An owner message the host takes: unnamed, for everyone, in turn, or naming the host."""
    named = payload.get("to")
    if named is None or payload.get("order") == "auto" or payload.get("sequential") is True:
        return True
    host = connection.execute("SELECT name FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    return bool(host) and host[0] in named


def relay_positions(connection, room_id):
    """Every relay step batch of the room with its step number, read once per view."""
    positions = {}
    for sequence in connection.execute("SELECT steps FROM free_sequences WHERE room_id=?", (room_id,)):
        counted = {}
        for entry in json.loads(sequence["steps"]):
            counted[entry[0]] = counted.get(entry[0], 0) + 1
            positions[entry[2]] = entry[3] + 1 if len(entry) > 3 else counted[entry[0]]
    return positions


# How many of the room's requests before a named one are checked for work that was under way when it was named.
BRANCH_LOOKBACK = 50


OTHER_WORK_SQL = f"""EXISTS(SELECT 1 FROM (SELECT * FROM member_requests WHERE room_id=r.room_id AND id<r.id ORDER BY id DESC LIMIT {BRANCH_LOOKBACK}) o
        LEFT JOIN member_executions e ON e.id=o.execution_id
        WHERE o.member_id<>r.member_id AND o.message_id<>r.message_id AND o.purpose<>'group'
        AND (o.status IN ('pending','delivering') OR o.answer_id>r.message_id OR (o.answer_id IS NULL AND e.finished_at>r.created_at))
        UNION ALL SELECT 1 FROM member_requests o WHERE o.room_id=r.room_id AND o.status IN ('pending','delivering') AND o.id<r.id
        AND o.member_id<>r.member_id AND o.message_id<>r.message_id AND o.purpose<>'group' LIMIT 1)"""


def dispatch_modes(connection, room_id, message_ids):
    """What becomes of each host dispatch once its members end (user 2026-11-20): `relay` (step by step, the last hands
    back), `handoff` (back to the host, the default), `direct` (`no_handoff`: straight to the owner, a failure still back)
    or `detach` (background only: nothing waits, nothing comes back); `detached` names background members sent beside it.
    A relay's later steps hang on members' answers and are not the host's dispatch messages, so they are left out."""
    if not message_ids:
        return []
    ids = json.dumps(sorted(message_ids))
    detached = {}
    for row in connection.execute("""SELECT r.message_id,m.name FROM member_requests r JOIN room_members m ON m.id=r.member_id
        WHERE r.room_id=? AND r.message_id IN (SELECT value FROM json_each(?))
        AND r.created_by='host' AND r.purpose='ask' AND r.batch_id=0 ORDER BY r.id""", (room_id, ids)):
        detached.setdefault(row["message_id"], []).append(row["name"])
    rows = connection.execute("""SELECT value AS message_id,
        EXISTS(SELECT 1 FROM free_sequences WHERE room_id=?1 AND message_id=value) AS relay,
        EXISTS(SELECT 1 FROM free_relay_steps WHERE room_id=?1 AND batch_id=value) AS relay_step,
        EXISTS(SELECT 1 FROM free_batches WHERE room_id=?1 AND batch_id=value) AS batch,
        EXISTS(SELECT 1 FROM free_direct_batches WHERE room_id=?1 AND batch_id=value) AS direct
        FROM json_each(?2) ORDER BY value""", (room_id, ids))
    modes = []
    for row in rows:
        message_id = row["message_id"]
        names = detached.get(message_id, [])
        if row["relay"]:
            mode = "relay"
        elif row["relay_step"]:
            continue
        elif row["batch"]:
            mode = "direct" if row["direct"] else "handoff"
        elif names:
            mode, names = "detach", []
        else:
            continue
        modes.append({"message_id": message_id, "mode": mode, "detached": names})
    return modes


def open_branches(connection, room_id, host_id):
    """Work the owner named members for directly, still waiting or under way: lines the host did not send and is not
    handed back, listed so it does not send conflicting work."""
    return [dict(row) for row in connection.execute("""SELECT m.name AS member,r.message_id,r.status FROM member_requests r
        JOIN room_members m ON m.id=r.member_id WHERE r.room_id=? AND r.member_id<>? AND r.status IN ('pending','delivering')
        AND r.purpose='ask' AND r.created_by='user' AND r.batch_id=0
        AND NOT EXISTS(SELECT 1 FROM free_queue f WHERE f.message_id=r.message_id AND f.member_id=r.member_id)
        AND NOT EXISTS(SELECT 1 FROM session_requests s WHERE s.member_request_id=r.id) ORDER BY r.id""", (room_id, host_id))]


def after_free_message(connection, room_id, message_id, actor, payload):
    """Create requests for the owner's message, or close what the member's answer covers."""
    now = int(time.time())
    if actor == "用户":
        # New owner input lets an active goal wake the host again once the room falls idle, and answers whatever the
        # host was waiting on: the goal is back to being worked on and a later pending gets its fallback again.
        # A message the host takes also replaces whatever it meant to continue with. One naming other members only
        # starts their own lines: it answers nothing the host asked, so the host's plan and goal state stay (user 2026-11-20).
        if payload.get("relay"):
            for member_id, purpose in recipients(connection, room_id, payload):
                insert_request(connection, room_id, member_id, message_id, message_id, purpose, "user")
            return
        if reaches_host(connection, room_id, payload):
            connection.execute("""UPDATE room_goals SET armed=1,phase='doing',phase_note='',phase_until=0,pending_fallback=0
                WHERE room_id=? AND status='active'""", (room_id,))
            connection.execute("DELETE FROM free_host_continues WHERE room_id=?", (room_id,))
        if discussion.hold_user_message(connection, room_id, message_id, payload):
            return
        if resume_user_gate(connection, room_id, message_id, payload):
            return
        pairs = recipients(connection, room_id, payload)
        if payload.get("sequential") is True and payload.get("to") is not None:
            queue_in_turn(connection, room_id, message_id, [member_id for member_id, _ in pairs])
            return
        for member_id, purpose in pairs:
            insert_request(connection, room_id, member_id, message_id, message_id, purpose, "user")
        return
    chain_id = answered_chain(connection, payload, actor)
    if actor["role"] == "host":
        connection.execute("""UPDATE free_host_checkins SET due_at=?+interval_seconds
            WHERE room_id=? AND host_id=? AND due_at<=?""", (now, room_id, actor["id"], now))
    if actor["access"] == "manual":
        for request_id in payload.get("request_ids", []):
            connection.execute("UPDATE member_requests SET status='completed',answer_id=? WHERE id=?", (message_id, request_id))
    else:
        execution_id = payload["execution_id"]
        connection.execute("UPDATE member_executions SET status='completed',finished_at=?,result=? WHERE id=?",
                           (now, f"message:{message_id}", execution_id))
        connection.execute("UPDATE member_requests SET status='completed',answer_id=? WHERE execution_id=? AND status='delivering'",
                           (message_id, execution_id))
        wake_background_result(connection, room_id, execution_id, message_id=message_id)
    close_also_requests(connection, room_id, actor, message_id, payload.get("also_request_ids"))
    connection.execute("UPDATE room_members SET read_until=MAX(read_until,?) WHERE id=?", (message_id, actor["id"]))
    if actor["role"] == "host" and payload.get("to") and payload.get("sequential") is True:
        start_sequence(connection, room_id, actor, message_id, payload["to"], chain_id, payload.get("loop") is True, need_plan(payload),
                       payload.get("parallel"), payload.get("detach"), payload.get("gates"))
    elif actor["role"] == "host" and payload.get("to"):
        dispatch(connection, room_id, actor, message_id, payload["to"], chain_id, payload.get("handoff") is True or bool(payload.get("next_review")),
                 payload.get("no_handoff") is True, {"need": need_plan(payload)}, payload.get("detach"))
    elif actor["role"] == "host" and payload.get("detach"):
        send_detached(connection, room_id, actor, message_id, chain_id, payload["detach"])
    if payload.get("keep_working") is True:
        keep_working(connection, room_id, actor, message_id, chain_id, payload["execution_id"])
    if actor["role"] == "host":
        remember_continue(connection, room_id, actor, message_id, chain_id, payload)
    settle_batches(connection, room_id)


def close_also_requests(connection, room_id, member, message_id, ids):
    """Requests that queued for the member while it worked, delivered by this same answer (应 2): closed with it.

    Only the member's own independent pending requests (`ask`/`route`/`all` outside any host batch, so not a relay
    step or a review, and outside a discussion), named by id (from `execution view`'s `queued_requests`); anything
    else refuses the whole answer, so nothing is closed by guesswork and no relay or review is skipped (REVIEW L3).
    """
    if ids is None:
        return
    if not isinstance(ids, list) or not ids or any(type(item) is not int for item in ids) or len(set(ids)) != len(ids):
        raise ValueError(Text("also_request_ids 须为不重复的请求编号列表"))
    for request_id in ids:
        row = connection.execute("""SELECT r.* FROM member_requests r WHERE r.room_id=? AND r.id=? AND r.member_id=? AND r.status='pending'
            AND r.purpose IN ('ask','route','all') AND r.batch_id=0
            AND NOT EXISTS (SELECT 1 FROM session_requests s WHERE s.member_request_id=r.id)""",
                                 (room_id, request_id, member["id"])).fetchone()
        if not row:
            raise FileExistsError(Text("请求 {request_id} 不是你排队中的普通请求，不能一并交付", request_id=request_id))
        connection.execute("UPDATE member_requests SET status='completed',answer_id=? WHERE id=?", (message_id, request_id))


def queued_requests(connection, member_id):
    """The member's requests waiting behind its live execution: what it may also deliver in this answer."""
    return [dict(row) for row in connection.execute("""SELECT r.id,r.message_id,r.purpose,r.created_by FROM member_requests r
        WHERE r.member_id=? AND r.status='pending' AND r.purpose IN ('ask','route','all') AND r.batch_id=0
        AND NOT EXISTS (SELECT 1 FROM session_requests s WHERE s.member_request_id=r.id) ORDER BY r.id""", (member_id,))]


def record_renewal(now):
    """Note a renewal reaching the site; the first after a gap of STALL_GRACE_SECONDS marks renewals resuming."""
    if now - renewal_clock["last"] > STALL_GRACE_SECONDS:
        renewal_clock["resumed"] = now
    renewal_clock["last"] = now


def lease_expired(lease_until, now):
    """Whether a lapsed lease means its runner stopped renewing, rather than the site or the local service stalling.

    A stall (user 2026-11-25, #10420: 48 executions failed while the site was unresponsive and their members kept
    working) lapses every lease at once. So a lapse counts only while renewals reach the site and have done so for
    STALL_GRACE_SECONDS since both the lapse and their last gap, which gives each runner a renewal after the site
    recovers; or once the lease lapsed STALL_CAP_SECONDS ago, when its runner is taken as gone.
    """
    if lease_until > now:
        return False
    if now - lease_until >= STALL_CAP_SECONDS:
        return True
    flowing = now - renewal_clock["last"] <= STALL_GRACE_SECONDS
    return flowing and now - max(renewal_clock["resumed"], lease_until) >= STALL_GRACE_SECONDS


def expire_executions(connection, room_id):
    """Fail executions whose lease lapsed; their requests stay visible as failed, never silently retried."""
    now = int(time.time())
    stale = [row for row in connection.execute(
        "SELECT id,lease_until FROM member_executions WHERE room_id=? AND status IN ('dispatched','started') AND lease_until<=?",
        (room_id, now)).fetchall() if lease_expired(row["lease_until"], now)]
    for row in stale:
        finish_execution(connection, row["id"], "failed", Text("执行租约到期，接入程序未续租"), "failed")
    if stale:
        settle_batches(connection, room_id)


def notice_stalled_executions(connection, room_id):
    """Tell the host about members whose software has shown no new output for STALL_SECONDS.

    Executions have no time limit and the runner keeps renewing a hung one, so nothing else would notice. The host
    decides whether to wait, steer, interrupt or replace; its own executions are left out, since it cannot read a notice
    while it runs. A later quiet spell after new output is reported again.
    """
    now = int(time.time())
    rows = connection.execute("""SELECT e.id,e.activity_at,e.created_at,m.name,
        (SELECT MAX(chain_id) FROM member_requests WHERE execution_id=e.id) AS chain_id
        FROM member_executions e JOIN room_members m ON m.id=e.member_id
        WHERE e.room_id=? AND e.status IN ('dispatched','started') AND m.role<>'host' AND MAX(e.activity_at,e.created_at)<=?
        AND NOT EXISTS(SELECT 1 FROM execution_capabilities c WHERE c.execution_id=e.id AND c.progress=0)""",
                              (room_id, now - STALL_SECONDS)).fetchall()
    for row in rows:
        quiet = max(row["activity_at"], row["created_at"])
        text = Text("{name} 的执行 #{execution_id} 已 {minutes} 分钟没有新输出，可能卡住。先读这次执行的详情判断，再决定等待、插话、打断、重试或换人。",
                    name=row["name"], execution_id=row["id"], minutes=(now - quiet) // 60)
        wake_host(connection, room_id, row["chain_id"], text, f"stall:{row['id']}:{quiet}")


def record_cancel_reasons(connection, where, params, reason):
    """Remember why requests are about to be cancelled; call before the status change selects them."""
    connection.execute(f"INSERT OR REPLACE INTO request_cancel_reasons (request_id,reason) SELECT id,? FROM member_requests WHERE {where}", (str(reason), *params))


def finish_execution(connection, execution_id, status, result, request_status, cancel_reason=""):
    """End one execution and move its delivered requests in the same transaction."""
    if request_status == "cancelled" and cancel_reason:
        record_cancel_reasons(connection, "execution_id=? AND status='delivering'", (execution_id,), cancel_reason)
    discussion_requests = discussion.open_discussion_requests(connection, execution_id)
    delivered = connection.execute("""SELECT id,member_id,message_id,chain_id,batch_id FROM member_requests
        WHERE execution_id=? AND status='delivering' AND NOT (purpose='observe' AND created_by='system')""", (execution_id,)).fetchall() if request_status == "failed" else []
    connection.execute("UPDATE member_executions SET status=?,finished_at=?,result=? WHERE id=? AND status IN ('dispatched','started')",
                       (status, int(time.time()), str(result)[:MAX_EXECUTION_RESULT], execution_id))
    stored_result = result if len(result) <= MAX_EXECUTION_RESULT else str(result)[:MAX_EXECUTION_RESULT]
    save_text(connection, "execution", execution_id, "result", stored_result)
    if request_status == "pending":
        observer.merge_requeued(connection, execution_id)
    connection.execute("UPDATE member_requests SET status=?,execution_id=CASE WHEN ?='pending' THEN NULL ELSE execution_id END WHERE execution_id=? AND status='delivering'",
                       (request_status, request_status, execution_id))
    if status == "failed" and request_status == "failed":
        for row in discussion_requests:
            discussion.fail_session_request(connection, row["id"], result)
    if delivered:
        wake_after_failure(connection, execution_id, delivered, result)


def open_route_messages(connection, member_id, pending_only=False):
    """(message, purpose) of host requests still open, in order; they need a new host if this one leaves."""
    states = "'pending'" if pending_only else "'pending','delivering'"
    return [(row[0], row[1]) for row in connection.execute(
        f"""SELECT message_id,purpose FROM member_requests WHERE member_id=? AND purpose IN ('route','group')
        AND status IN ({states}) ORDER BY message_id""", (member_id,))]


def hand_over_routes(connection, room_id, routes, departed_id):
    """Ask the current host to route messages left behind by the previous host."""
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active' AND id<>?",
                              (room_id, departed_id or 0)).fetchone()
    for message_id, purpose in routes if host else []:
        connection.execute("""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
            VALUES (?,?,?,?,?,'user',?)""", (room_id, host["id"], message_id, message_id, purpose, int(time.time())))


def stop_member_work(connection, member_id, reason, cancel_reason, keep_pending=False, requeue=False):
    """Void a member's live execution and, unless `keep_pending`, every open request, so nothing restarts by itself.

    The owner's stop keeps the requests that arrived while the member worked: like interrupting a turn, the member then
    goes on to the messages sent after it, while a member that leaves drops them all. With `requeue` (the owner sending
    a message at once) the interrupted turn's own requests go back to pending too, so the next delivery carries them with
    the new message and nothing the owner asked is left unanswered.
    """
    for row in connection.execute("SELECT id FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                                  (member_id,)).fetchall():
        # The interrupted turn's card stays under the message it was answering, marked stopped, after its requests move on.
        if requeue:
            connection.execute("INSERT OR IGNORE INTO retried_requests (execution_id,request_id,retried_at) SELECT ?,id,? FROM member_requests WHERE execution_id=?",
                               (row["id"], int(time.time()), row["id"]))
        finish_execution(connection, row["id"], "cancelled", reason, "pending" if requeue else "cancelled", "" if requeue else cancel_reason)
    if not keep_pending:
        record_cancel_reasons(connection, "member_id=? AND status='pending'", (member_id,), cancel_reason)
        connection.execute("UPDATE member_requests SET status='cancelled' WHERE member_id=? AND status='pending'", (member_id,))
    if cancel_reason in ("member_away", "member_removed"):
        from .private_chat import stop_departing_member_chats

        stop_departing_member_chats(connection, member_id, reason)
    discussion.after_member_stopped(connection, member_id)


def record_dispatch_intervention(connection, room_id, operation, where, params=()):
    """Record one owner operation per affected chain within its transaction."""
    connection.execute(f"""INSERT INTO room_events(room_id,at,kind,data)
        SELECT room_id,?,'dispatch.user_intervention',
            json_object('chain_id',COALESCE(NULLIF(chain_id,0),message_id),'operation',?,
                'targeted_dispatch',MAX(created_by='host' AND purpose='ask' AND execution_id IS NOT NULL))
        FROM member_requests WHERE room_id=? AND ({where})
        GROUP BY COALESCE(NULLIF(chain_id,0),message_id)""", (int(time.time() * 1000), operation, room_id, *params))


def stop_room(connection, room_id, token):
    """Owner stops the whole free room: every live execution, open request and queued turn ends, so nothing restarts by itself.

    Bound to the room alone, so it takes no revision; a running discussion is refused, since pausing it is how it stops.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    if discussion.current_session(connection, room_id, active_only=True):
        raise FileExistsError(Text("讨论进行中，请用暂停或结束讨论"))
    connection.execute("DELETE FROM free_queue WHERE room_id=?", (room_id,))
    pause_queue(connection, room_id)
    record_dispatch_intervention(connection, room_id, "stop", "status IN ('pending','delivering')")
    stop_room_work(connection, room_id, Text(OWNER_STOP_RESULT), "user_stop")
    questions.cancel_open(connection, room_id)
    return free_view(connection, room_id)


def stop_room_work(connection, room_id, reason, cancel_reason):
    """Void every live execution and open request of a room, e.g. when it is archived."""
    for row in connection.execute("SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started')",
                                  (room_id,)).fetchall():
        finish_execution(connection, row["id"], "cancelled", reason, "cancelled", cancel_reason)
    record_cancel_reasons(connection, "room_id=? AND status='pending'", (room_id,), cancel_reason)
    connection.execute("UPDATE member_requests SET status='cancelled' WHERE room_id=? AND status='pending'", (room_id,))
    # Stopping everything also stops a goal, the host's own "continue" or its timed check-in from waking the host again,
    # and a schedule the host set in its own software from coming in (`open_scheduled`).
    connection.execute("DELETE FROM free_host_continues WHERE room_id=?", (room_id,))
    connection.execute("DELETE FROM free_host_checkins WHERE room_id=?", (room_id,))
    connection.execute("""INSERT OR REPLACE INTO member_schedule_stops (member_id,stopped_at)
        SELECT id,? FROM room_members WHERE room_id=?""", (int(time.time() * 1000), room_id))
    connection.execute("UPDATE room_goals SET status='paused',paused_at=? WHERE room_id=? AND status='active'", (int(time.time()), room_id))
    # A relay waiting for the owner has nothing running to cancel; stopping everything ends it too.
    connection.execute("UPDATE free_sequences SET status='stopped' WHERE room_id=? AND status='checkpoint' AND handoff_request=0", (room_id,))
    settle_batches(connection, room_id)
    connection.execute("DELETE FROM observer_handoffs WHERE room_id=? AND request_id IS NULL", (room_id,))


HOST_WITHDRAW_RESULT = "主持人撤回派活"
OWNER_INTERRUPT_RESULT = "用户打断"
OWNER_STOP_RESULT = "用户停止全部"
OWNER_REWIND_RESULT = "用户回退了对话"


def dispatch_redirect_message(connection, host_id, execution_id, dispatch_id):
    """Find the newer owner message routed to this host during the withdrawal."""
    if type(execution_id) is not int or execution_id <= 0:
        return None
    row = connection.execute("""WITH RECURSIVE turns(id) AS (
            SELECT ? UNION SELECT c.next_id FROM execution_continuations c JOIN turns t ON t.id=c.execution_id)
        SELECT MAX(m.id) FROM turns t JOIN member_executions e ON e.id=t.id
        JOIN member_requests r ON r.execution_id=e.id JOIN messages m ON m.id=r.message_id
        WHERE e.member_id=? AND e.status IN ('dispatched','started') AND r.created_by='user' AND m.author='用户' AND m.id>?
          AND NOT EXISTS(SELECT 1 FROM guest_message_sources g WHERE g.message_id=m.id)
          AND NOT EXISTS(SELECT 1 FROM message_relays WHERE message_id=m.id)""",
                             (execution_id, host_id, dispatch_id)).fetchone()
    return row[0]


def withdraw_dispatch(connection, room_id, token, message_id, execution_id=None):
    """Take back one of the present host's dispatches: its relay or loop stops, waiting steps are cancelled, running ones
    stopped, and nothing hands back. The runner calls this with the owner credential for a host granted full control.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    message = connection.execute("SELECT author FROM messages WHERE room_id=? AND id=?", (room_id, message_id)).fetchone()
    if not message:
        raise LookupError(Text("消息不存在"))
    host = connection.execute("SELECT id,name FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host or message["author"] != host["name"]:
        raise ValueError(Text("只能撤回当前主持人自己的派活消息；用户的消息由用户撤回"))
    sequences = "room_id=? AND message_id=? AND status IN ('running','checkpoint')"
    batches = [message_id] + [row[0] for row in connection.execute(f"SELECT batch_id FROM free_sequences WHERE {sequences}", (room_id, message_id))]
    connection.execute(f"UPDATE free_sequences SET status='stopped' WHERE {sequences}", (room_id, message_id))
    marks = ",".join("?" * len(batches))
    # The dispatch's members sent along without being waited for (no batch) are taken back too.
    taken = f"(r.batch_id IN ({marks}) OR r.message_id=? AND r.batch_id=0 AND r.created_by='host' AND r.purpose='ask')"
    live = connection.execute(f"""SELECT DISTINCT e.member_id FROM member_requests r JOIN member_executions e ON e.id=r.execution_id
        WHERE r.room_id=? AND {taken} AND e.status IN ('dispatched','started')""", (room_id, *batches, message_id)).fetchall()
    affected = bool(live) or connection.execute(f"""SELECT 1 FROM member_requests r
        WHERE r.room_id=? AND {taken} AND r.status IN ('pending','delivering') LIMIT 1""",
                                                (room_id, *batches, message_id)).fetchone() is not None
    redirect = dispatch_redirect_message(connection, host["id"], execution_id, message_id) if affected else None
    for row in live:
        connection.execute("""INSERT OR IGNORE INTO dispatch_withdrawn_requests
            SELECT r.id FROM member_requests r JOIN member_executions e ON e.id=r.execution_id
            WHERE e.member_id=? AND e.status IN ('dispatched','started') AND r.status='delivering'""", (row[0],))
        stop_member_work(connection, row[0], Text(HOST_WITHDRAW_RESULT), "user_stop", keep_pending=True)
    waiting = f"id IN (SELECT r.id FROM member_requests r WHERE r.room_id=? AND {taken} AND r.status='pending')"
    connection.execute(f"INSERT OR IGNORE INTO dispatch_withdrawn_requests SELECT id FROM member_requests WHERE {waiting}",
                       (room_id, *batches, message_id))
    record_cancel_reasons(connection, waiting, (room_id, *batches, message_id), "user_stop")
    connection.execute(f"UPDATE member_requests SET status='cancelled' WHERE {waiting}", (room_id, *batches, message_id))
    connection.execute(f"UPDATE free_batches SET settled=1 WHERE room_id=? AND batch_id IN ({marks})", (room_id, *batches))
    if affected:
        connection.execute("INSERT OR IGNORE INTO dispatch_withdrawals (message_id,redirect_message_id) VALUES (?,?)",
                           (message_id, redirect))
    return free_view(connection, room_id)


def set_host_checkin(connection, room_id, token, payload):
    """Set or turn off periodic host check-ins through the runner with the owner credential.

    Setting a check-in binds it to the chain of the host's current execution.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    if payload.get("off") is True:
        connection.execute("DELETE FROM free_host_checkins WHERE room_id=?", (room_id,))
        return {"checkin": None}
    minutes = payload.get("minutes")
    low, high = CHECKIN_MINUTES
    if type(minutes) is not int or not low <= minutes <= high:
        raise ValueError(Text("minutes 须为 {low}–{high} 的整数", low=low, high=high))
    row = connection.execute("""SELECT m.id AS host_id,(SELECT MAX(r.chain_id) FROM member_requests r JOIN member_executions e ON e.id=r.execution_id
        WHERE e.member_id=m.id AND e.status IN ('dispatched','started')) AS chain_id
        FROM room_members m WHERE m.room_id=? AND m.role='host' AND m.status='active'""", (room_id,)).fetchone()
    if not row or not row["chain_id"]:
        raise FileExistsError(Text("主持人没有进行中的执行；请在处理任务时设置定时检查"))
    due_at = int(time.time()) + minutes * 60
    connection.execute("""INSERT INTO free_host_checkins (room_id,host_id,chain_id,interval_seconds,due_at) VALUES (?,?,?,?,?)
        ON CONFLICT(room_id) DO UPDATE SET host_id=excluded.host_id,chain_id=excluded.chain_id,
        interval_seconds=excluded.interval_seconds,due_at=excluded.due_at""", (room_id, row["host_id"], row["chain_id"], minutes * 60, due_at))
    return {"checkin": {"minutes": minutes, "due_at": due_at}}


def fire_host_checkin(connection, room_id):
    """Wake the host on schedule; idle check-ins spend a round and stop at the chain limit."""
    row = connection.execute("SELECT * FROM free_host_checkins WHERE room_id=?", (room_id,)).fetchone()
    now = int(time.time())
    if not row:
        return
    host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND status='active'", (room_id,)).fetchone()
    if not host or host["id"] != row["host_id"]:
        connection.execute("DELETE FROM free_host_checkins WHERE room_id=?", (room_id,))
        return
    if row["due_at"] > now:
        return
    busy = connection.execute("""SELECT 1 FROM member_requests WHERE room_id=? AND status IN ('pending','delivering') AND member_id<>?
        AND NOT (purpose='observe' AND created_by='system')
        UNION SELECT 1 FROM free_sequences WHERE room_id=? AND status='running'""", (room_id, row["host_id"], room_id)).fetchone()
    chain_id = row["chain_id"]
    due_at = row["due_at"]
    connection.execute("UPDATE free_host_checkins SET due_at=? WHERE room_id=?", (now + row["interval_seconds"], room_id))
    if not busy:
        if not out_of_rounds(connection, room_id, chain_id):
            if connection.execute("SELECT 1 FROM member_requests WHERE member_id=? AND status IN ('pending','delivering')", (row["host_id"],)).fetchone():
                return
            wake_host(connection, room_id, chain_id, Text("定时检查：房间当前没有成员在工作。检查你在等的事是否已有结果，有下一步就派活，不需要再等就用 checkin --off 关闭检查。没有需要处理的就直接结束本次执行，不发消息。"), f"checkin:idle:{due_at}")
        if out_of_rounds(connection, room_id, chain_id):
            halt_chain(connection, room_id, chain_id, "budget")
            connection.execute("DELETE FROM free_host_checkins WHERE room_id=?", (room_id,))
            return
    else:
        host_working = connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                                          (row["host_id"],)).fetchone()
        if not host_working:
            wake_host(connection, room_id, chain_id, Text("定时检查：房间里还有进行中的工作。读一下 room view 与各成员的执行进展，确认没有卡住、跑偏或失败未处理；没有需要处理的就直接结束本次执行，不发消息。"), f"checkin:{due_at}")


def inbox_needs_maintenance(connection, room_id):
    """Check maintenance deadlines without taking a writer lock for an ordinary inbox read."""
    now = int(time.time())
    earliest = connection.execute("""SELECT MIN(lease_until) FROM member_executions
        WHERE room_id=? AND status IN ('dispatched','started') AND lease_until<=?""", (room_id, now)).fetchone()[0]
    if earliest is not None and lease_expired(earliest, now):
        return True
    pending = connection.execute("""SELECT 1 FROM external_members x JOIN room_members m ON m.id=x.member_id
        WHERE x.room_id=:room AND m.status='active' AND x.ended_at=0
        AND (CASE WHEN x.claimed_at=0 THEN x.created_at+:seat_seconds ELSE x.expires_at END)<=:now
        UNION ALL SELECT 1 FROM member_executions e JOIN room_members m ON m.id=e.member_id
        WHERE e.room_id=:room AND e.status IN ('dispatched','started') AND m.role<>'host'
        AND MAX(e.activity_at,e.created_at)<=:stall_at
        AND NOT EXISTS(SELECT 1 FROM execution_capabilities c WHERE c.execution_id=e.id AND c.progress=0)
        AND EXISTS(SELECT 1 FROM room_members h WHERE h.room_id=e.room_id AND h.role='host' AND h.status='active')
        AND EXISTS(SELECT 1 FROM member_requests r WHERE r.execution_id=e.id AND r.chain_id>0)
        AND NOT EXISTS(SELECT 1 FROM free_host_wakes w WHERE w.room_id=e.room_id
            AND w.key='stall:' || e.id || ':' || MAX(e.activity_at,e.created_at))
        UNION ALL SELECT 1 FROM free_host_checkins c WHERE c.room_id=:room AND (c.due_at<=:now
            OR NOT EXISTS(SELECT 1 FROM room_members h
                WHERE h.id=c.host_id AND h.room_id=c.room_id AND h.role='host' AND h.status='active'))
        UNION ALL SELECT 1 FROM member_recommendations rec JOIN member_requests r ON r.message_id=rec.message_id AND r.purpose='route'
        WHERE rec.room_id=:room AND rec.status='waiting' AND r.status IN ('completed','cancelled','failed')
        LIMIT 1""", {"room": room_id, "now": now, "stall_at": now - STALL_SECONDS,
                     "seat_seconds": external_members.PENDING_SEAT_SECONDS}).fetchone()
    if pending:
        return True
    session = discussion.current_session(connection, room_id, active_only=True)
    if not session or session["status"] != "active":
        return False
    limits = session_limits_view(connection, room_id)
    return bool(limits and limits["reached"])


def steward_queue_ready(connection, room_id):
    """Check whether the MOSS queue can advance as a blocking question expires."""
    rows = connection.execute("""SELECT q.id,q.payload,q.failure FROM queued_messages q
        JOIN room_directory d ON d.room_id=q.room_id
        WHERE q.room_id=? AND d.system_kind='steward' AND NOT d.archived
        AND NOT EXISTS(SELECT 1 FROM queued_message_pauses p WHERE p.room_id=q.room_id)
        ORDER BY q.position,q.id""", (room_id,)).fetchall()
    if not rows or message_queue.room_busy(connection, room_id):
        return False
    # next_queued() may write failure reasons. Only inspect candidates in this snapshot.
    for row in rows:
        payload = json.loads(row["payload"])
        named = message_queue.named_members(connection, room_id, payload)
        if named is None:
            if payload.get("message_id") or not message_queue.addressed(payload):
                return not row["failure"]
        elif len(message_queue.waiting_names(connection, room_id, named, before=row["id"])) < len(named):
            return not row["failure"]
    return False


def inbox(connection, room_id, token):
    """List what the runner should deliver or reconcile; owner credential only."""
    if not connection.in_transaction:
        # The fingerprint and rows must come from the same snapshot. End the read
        # transaction before acquiring a writer lock, rather than upgrading it.
        with room_read_snapshot(connection):
            require_inbox_owner(connection, room_id, token)
            if not inbox_needs_maintenance(connection, room_id) and not steward_queue_ready(connection, room_id):
                return inbox_view(connection, room_id)
        begin_write(connection)
    require_inbox_owner(connection, room_id, token)
    enforce_session_limits(connection, room_id)
    external_members.expire_room(connection, room_id)
    expire_executions(connection, room_id)
    notice_stalled_executions(connection, room_id)
    fire_host_checkin(connection, room_id)
    release_recommendations(connection, room_id)
    if steward_queue_ready(connection, room_id):
        # Reuse the server's normal posting path under the writer lock.
        from .server import drain_room_queue
        drain_room_queue(connection, room_id)
    return inbox_view(connection, room_id)


def require_inbox_owner(connection, room_id, token):
    """Report deletion before checking credentials, so the runner can distinguish 404 from 403."""
    if not connection.execute("SELECT 1 FROM rooms WHERE id=?", (room_id,)).fetchone():
        raise LookupError(Text("房间不存在"))
    require_owner(connection, room_id, token)


def inbox_view(connection, room_id):
    """Build the delivery view from the caller's consistent SQLite snapshot."""
    archived = connection.execute("SELECT archived FROM room_directory WHERE room_id=?", (room_id,)).fetchone()[0]
    members, observers = [], []
    rows = connection.execute(f"""SELECT room_members.*,l.label,c.generation,c.member_revision,c.config_version,c.adapter AS review_adapter,
        COALESCE(s.stopped_at,0) AS schedule_stopped_at,COALESCE(mc.rewind,'') AS rewind,
        COALESCE(mc.image_model,'') AS image_model FROM room_members
        LEFT JOIN member_labels l ON l.room_id=room_members.room_id AND l.name=room_members.name
        LEFT JOIN member_review_capabilities c ON c.member_id=room_members.id
        LEFT JOIN member_schedule_stops s ON s.member_id=room_members.id
        LEFT JOIN member_capabilities mc ON mc.member_id=room_members.id
        WHERE room_members.room_id=? AND room_members.status='active' AND {REGISTERED_MEMBER} ORDER BY room_members.id""",
        (room_id,)).fetchall()
    chats = grouped_rows(connection, """SELECT member_id,id,text,status,kind FROM private_chats
        WHERE member_id IN (SELECT value FROM json_each(?)) AND status IN ('pending','running') ORDER BY id""",
        [row["id"] for row in rows], "member_id")
    from .private_chat import chat_files

    selected = observer.seat_id(connection, room_id)
    for row in rows:
        member_view = {key: row[key] for key in (*MEMBER_FIELDS, "schedule_stopped_at", "rewind", "image_model")}
        if row["id"] == selected:
            member_view["observer"] = True
        member_view["label"] = row["label"] or default_label(row["name"])
        revision = review_member_revision(row, row["generation"] or 0)
        capability = {"config_version": row["config_version"], "adapter": row["review_adapter"]} if row["member_revision"] == revision else None
        member_view["review_capability"] = {"member_id": row["id"], "member": row["name"], "revision": revision, "capability": capability}
        member_view["held_until"] = held_until(connection, row["id"])
        member_view["quota_until"] = quota_held_until(connection, row["id"])
        member_view["chats"] = [{key: item[key] for key in ("id", "text", "status")} for item in chats.get(row["id"], [])]
        for chat, item in zip(member_view["chats"], chats.get(row["id"], [])):
            files = chat_files(connection, item["id"])
            if files:
                chat["attachments"] = files
            if item["kind"] != "message":
                chat["kind"] = item["kind"]
        pending = pending_requests(connection, row["id"])
        (members if row["access"] == "runner" else observers).append({**member_view, "pending": pending})
    # Pending interjections ride along so the runner hands them to the running software at its next check.
    # `continues`: the answered execution whose software turn this one carries on (keep_working); the runner moves it over.
    executions = [{**public_execution(row), "member": row["name"], "retry": execution_retry(connection, row["id"]),
                   "background_supplement": bool(message_queue.background_requests(connection, room_id, row["id"])),
                   "continues": (connection.execute("SELECT execution_id FROM execution_continuations WHERE next_id=?",
                                                    (row["id"],)).fetchone() or [None])[0],
                   # A follow-up (续报) names the execution it follows, so a restarted runner still knows it for one.
                   "followup_of": (connection.execute("SELECT source_id FROM execution_followups WHERE execution_id=?",
                                                      (row["id"],)).fetchone() or [None])[0],
                   "scheduled": bool(connection.execute("SELECT 1 FROM execution_schedules WHERE execution_id=?", (row["id"],)).fetchone()),
                   "interjections": pending_interjections(connection, row["id"])}
                  for row in connection.execute(
         f"""SELECT {EXECUTION_PUBLIC_COLUMNS},m.name FROM member_executions e JOIN room_members m ON m.id=e.member_id
         WHERE e.room_id=? AND e.status IN ('dispatched','started') ORDER BY e.id""", (room_id,))]
    return {"room_id": room_id, "room_revision": runner_room_fingerprint(connection, room_id),
            "chat_approval_decisions": approval_decisions(connection, room_id),
            "archived": bool(archived), "members": members, "observers": observers, "executions": executions,
            "file_rewinds": [] if archived else pending_file_rewinds(connection, room_id)}


def pending_requests(connection, member_id):
    """A member's pending requests with the context its software needs: discussion turn, review, relay, hand-back, question."""
    pending = [dict(item) for item in connection.execute("""SELECT r.id,r.message_id,r.purpose,r.batch_id,r.created_by,
        (SELECT source_room_id FROM message_relays WHERE message_id=r.message_id) AS relay_room,
        sr.id AS session_request_id,sr.session_id,sr.round,sr.position,sr.read_until,sr.question AS source_question,
        t.cause_kind,t.cause_message_id AS source_message_id,t.cause_request_id,
        (SELECT action FROM group_routes WHERE message_id=r.message_id) AS group_action
        FROM member_requests r LEFT JOIN session_requests sr ON sr.member_request_id=r.id
        LEFT JOIN task_message_sources t ON t.session_request_id=sr.id
        WHERE r.member_id=? AND r.status='pending' ORDER BY r.id""", (member_id,))]
    return [{**request, **review_request_context(connection, request), **sequence_request_context(connection, request), **handoff_outcome(connection, request),
             **questions.request_context(connection, request), **observer.request_context(connection, request)} for request in pending]


def host_route_request(connection, message_id):
    """The host's request for one unnamed owner message, if the message was routed."""
    return connection.execute("SELECT * FROM member_requests WHERE message_id=? AND purpose='route'", (message_id,)).fetchone()


def recommend_member(connection, room_id, token, payload):
    """Smart scheduling suggests another member for an unnamed message; the host keeps it until the user adopts."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    confidence = payload.get("confidence")
    if payload.get("provider") not in SCHEDULER_PROVIDERS or type(confidence) not in (int, float) or not 0 <= confidence <= 1:
        raise ValueError(Text("须提供智能调度供应商 provider 与 0–1 的置信度 confidence"))
    message_id = payload.get("message_id")
    route = host_route_request(connection, message_id) if type(message_id) is int else None
    if not route or route["room_id"] != room_id:
        raise LookupError(Text("只能为交给主持人的未点名消息给出推荐"))
    target = connection.execute(f"""SELECT * FROM room_members WHERE room_id=? AND id=? AND status='active'
        AND {REGISTERED_MEMBER} AND id<>?""", (room_id, payload.get("member_id"), route["member_id"])).fetchone()
    if not target:
        raise LookupError(Text("推荐对象须为在场的其他成员"))
    now = int(time.time())
    connection.execute("""INSERT OR IGNORE INTO member_recommendations (message_id,room_id,member_id,provider,confidence,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?)""", (message_id, room_id, target["id"], payload["provider"], float(confidence), now, now + RECOMMEND_SECONDS))
    return dict(connection.execute("SELECT * FROM member_recommendations WHERE message_id=?", (message_id,)).fetchone())


def release_recommendations(connection, room_id):
    """Ask each adopted-later member once the host's request for that message has ended in any way."""
    for row in connection.execute(f"""SELECT rec.* FROM member_recommendations rec JOIN member_requests r ON r.message_id=rec.message_id AND r.purpose='route'
        WHERE rec.room_id=? AND rec.status='waiting' AND (r.status IN ('completed','cancelled','failed') OR {DETACHED_SQL})""", (room_id,)).fetchall():
        connection.execute("UPDATE member_recommendations SET status='adopted' WHERE message_id=?", (row["message_id"],))
        if row["member_id"] == observer.seat_id(connection, room_id):
            continue
        if connection.execute("SELECT 1 FROM room_members WHERE id=? AND status='active'", (row["member_id"],)).fetchone():
            connection.execute("""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
                VALUES (?,?,?,?,'ask','user',?)""", (room_id, row["member_id"], row["message_id"], row["message_id"], int(time.time())))


def group_route_plan(connection, room_id, token, message_id):
    """Read the current group, eligible members, order and revision before arranging everyone's requests."""
    require_owner(connection, room_id, token)
    group = connection.execute("""SELECT id,message_id,status FROM member_requests
        WHERE room_id=? AND message_id=? AND purpose='group' ORDER BY id DESC LIMIT 1""", (room_id, message_id)).fetchone()
    previous = connection.execute("SELECT action,request_id,message_id FROM group_routes WHERE room_id=? AND message_id=?",
                                  (room_id, message_id)).fetchone()
    if not group and not previous:
        raise LookupError(Text("这条消息没有全体待安排请求"))
    state = connection.execute(GROUP_STATE_SQL, (room_id,)).fetchone()["state"]
    snapshot = json.loads(state)
    members = [member for member in snapshot["members"] if member["status"] == "active" and member["registered"]]
    rank = {member_id: index for index, member_id in enumerate(json.loads(snapshot["order"]))}
    members.sort(key=lambda member: (member["id"] not in rank, rank.get(member["id"], 0), member["role"] != "host", member["id"]))
    return {"message_id": message_id, "request": dict(group) if group else None, "members": members,
            "title": snapshot["title"], "goal": snapshot["goal"],
            "latest_id": snapshot["latest_id"], "revision": hashlib.sha256(state.encode("utf-8")).hexdigest(),
            "result": dict(previous) if previous else None}


def route_group(connection, room_id, group, payload):
    """Arrange a pending group atomically; only the single-object handback to its host needs no roster revision."""
    action = payload["action"]
    if action not in ("all", "sequential", "host"):
        raise ValueError(Text("请全体成员回应的消息只能选 action=all、sequential 或 host"))
    if group["status"] != "pending":
        raise FileExistsError(Text("这条消息已不再等待安排"))
    if action != "host":
        if not payload.get("revision"):
            raise ValueError(Text("安排全体前须先读取 message group-plan，并带上其 revision"))
        state = connection.execute(GROUP_STATE_SQL, (room_id,)).fetchone()["state"]
        if payload["revision"] != hashlib.sha256(state.encode("utf-8")).hexdigest():
            raise FileExistsError(Text("成员、顺序或消息已变化，请重新读取全体安排状态"))
    if action == "host":
        connection.execute("UPDATE member_requests SET purpose='route' WHERE id=?", (group["id"],))
    elif action == "sequential":
        connection.execute("DELETE FROM member_requests WHERE id=?", (group["id"],))
        members = connection.execute(f"SELECT id FROM room_members WHERE room_id=? AND status='active' AND {REGISTERED_MEMBER}", (room_id,))
        queue_in_turn(connection, room_id, group["message_id"], [row["id"] for row in members])
    else:
        connection.execute("UPDATE member_requests SET purpose='all' WHERE id=?", (group["id"],))
        connection.execute(f"""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
            SELECT room_id,id,?,?,CASE WHEN id=(SELECT member_id FROM room_observer_seats WHERE room_id=?) THEN 'observe' ELSE 'all' END,
            'user',? FROM room_members WHERE room_id=? AND status='active' AND {REGISTERED_MEMBER} ORDER BY id""",
                           (group["message_id"], group["chain_id"], room_id, int(time.time()), room_id))
        # The host answers its own share like everyone, then sums up once all answers end (2026-11-21 user decision).
        connection.execute("INSERT OR IGNORE INTO group_summaries (message_id,room_id,chain_id) VALUES (?,?,?)",
                           (group["message_id"], room_id, group["chain_id"]))
    connection.execute("INSERT INTO group_routes (message_id,room_id,request_id,action) VALUES (?,?,?,?)",
                       (group["message_id"], room_id, group["id"], action))
    return {"action": action, "request_id": group["id"], "message_id": group["message_id"]}


def route_wide(connection, room_id, message_id, payload):
    """Smart scheduling answers an unnamed message with everyone (each member once, as if the user named them all, at once
    or one after another), the few members it names, or no one.

    A message naming everyone (a group request) is answered by all at once or, with action sequential, one after another.
    Only a host request that has not started changes; a started host already handles the message its own way.
    """
    action = payload["action"]
    previous = connection.execute("SELECT action,request_id,message_id FROM group_routes WHERE room_id=? AND message_id=?",
                                  (room_id, message_id)).fetchone()
    if previous:
        if previous["action"] != action:
            raise FileExistsError(Text("这条全体消息已经安排，不能改用其他动作"))
        return dict(previous)
    group = connection.execute("""SELECT * FROM member_requests WHERE room_id=? AND message_id=? AND purpose='group'
        ORDER BY id DESC LIMIT 1""", (room_id, message_id)).fetchone()
    if group:
        return route_group(connection, room_id, group, payload)
    if action == "host":
        raise ValueError(Text("只有请全体成员回应的消息可以交回主持人"))
    if action not in ("all", "sequential", "none", "some"):
        raise ValueError(Text("未点名消息只能选 action=all、sequential、some 或 none"))
    route = host_route_request(connection, message_id)
    if not route or route["room_id"] != room_id:
        raise LookupError(Text("只能处理交给主持人的未点名消息"))
    if route["status"] != "pending":
        raise FileExistsError(Text("主持人已开始处理这条消息，不再改派"))
    if action == "sequential":
        # Same as a group answered one after another: the host's request gives way to the queue, which includes the host.
        connection.execute("DELETE FROM member_requests WHERE id=?", (route["id"],))
        members = connection.execute(f"SELECT id FROM room_members WHERE room_id=? AND status='active' AND {REGISTERED_MEMBER}", (room_id,))
        selected = observer.seat_id(connection, room_id)
        queue_in_turn(connection, room_id, message_id, [row["id"] for row in members if row["id"] != selected])
        connection.execute("INSERT INTO group_routes (message_id,room_id,request_id,action) VALUES (?,?,?,?)",
                           (message_id, room_id, route["id"], action))
    elif action == "none":
        record_cancel_reasons(connection, "id=?", (route["id"],), "no_reply")
        connection.execute("UPDATE member_requests SET status='cancelled' WHERE id=?", (route["id"],))
    elif action == "some":
        route_some(connection, room_id, route, payload.get("members"))
    else:
        # The host keeps its row (one request per message and member) and now answers its own share, without dispatching.
        connection.execute("UPDATE member_requests SET purpose='all' WHERE id=?", (route["id"],))
        connection.execute(f"""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
            SELECT room_id,id,?,?,'all','user',? FROM room_members WHERE room_id=? AND status='active' AND {REGISTERED_MEMBER}
            AND id IS NOT (SELECT member_id FROM room_observer_seats WHERE room_id=?) ORDER BY id""",
                           (message_id, message_id, int(time.time()), room_id, room_id))
    requests = connection.execute("SELECT * FROM member_requests WHERE message_id=? ORDER BY id", (message_id,)).fetchall()
    return {"action": action, "requests": [dict(row) for row in requests]}


def route_some(connection, room_id, route, names):
    """Smart scheduling answers an unnamed message with the few members it names, each once, as if the user named them."""
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names) or len(set(names)) < 2:
        raise ValueError(Text("action=some 须带 members：至少两位不同的成员名"))
    found = {row["name"]: row["id"] for row in connection.execute(
        f"SELECT id,name FROM room_members WHERE room_id=? AND status='active' AND {REGISTERED_MEMBER}", (room_id,))}
    missing = [name for name in dict.fromkeys(names) if name not in found]
    if missing:
        raise FileExistsError(Text("这些成员不在场或未注册：{value1}", value1='、'.join(missing)))
    ids = [found[name] for name in dict.fromkeys(names)]
    selected = observer.seat_id(connection, room_id)
    if selected in ids:
        ids.remove(selected)
    if route["member_id"] in ids:
        # The host is one of them: it keeps its row and answers its own share, without dispatching.
        connection.execute("UPDATE member_requests SET purpose='all' WHERE id=?", (route["id"],))
    else:
        record_cancel_reasons(connection, "id=?", (route["id"],), "rerouted")
        connection.execute("UPDATE member_requests SET status='cancelled' WHERE id=?", (route["id"],))
    for member_id in ids:
        if member_id != route["member_id"]:
            connection.execute("""INSERT OR IGNORE INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at)
                VALUES (?,?,?,?,'all','user',?)""", (room_id, member_id, route["message_id"], route["message_id"], int(time.time())))


def adopt_recommendation(connection, room_id, token, message_id, payload):
    """The user adopts a recommendation before it expires: interrupt the host now, or ask the member after the host.

    Smart scheduling also sends action all or none here to have everyone or no one answer an unnamed message.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    if payload.get("action") in ("all", "none", "sequential", "host", "some"):
        return route_wide(connection, room_id, message_id, payload)
    if payload.get("action") != "adopt" or payload.get("mode") not in ("interrupt", "after"):
        raise ValueError(Text("采纳须为 action=adopt，mode 为 interrupt 或 after；全体、依次、指定几位或无需回应为 action=all、sequential、some 或 none"))
    row = connection.execute("SELECT * FROM member_recommendations WHERE room_id=? AND message_id=?", (room_id, message_id)).fetchone()
    if not row:
        raise LookupError(Text("这条消息没有智能调度推荐"))
    if row["status"] != "open":
        return {"recommendation": dict(row), "duplicate": True}
    if int(time.time()) > row["expires_at"] + RECOMMEND_GRACE_SECONDS:
        raise FileExistsError(Text("推荐已过期，可直接 @ 该成员"))
    if not connection.execute("SELECT 1 FROM room_members WHERE id=? AND status='active'", (row["member_id"],)).fetchone():
        raise FileExistsError(Text("推荐的成员已离开"))
    route = host_route_request(connection, message_id)
    mode = payload["mode"]
    if mode == "interrupt" and route["status"] == "delivering":
        # The host's execution may carry other messages too; stopping it voids that whole execution.
        finish_execution(connection, route["execution_id"], "cancelled", Text("智能调度改派，改由其他成员回答"), "cancelled", "rerouted")
    elif mode == "interrupt" and route["status"] == "pending":
        record_cancel_reasons(connection, "id=?", (route["id"],), "rerouted")
        connection.execute("UPDATE member_requests SET status='cancelled' WHERE id=?", (route["id"],))
    connection.execute("UPDATE member_recommendations SET status='waiting',mode=? WHERE message_id=?", (mode, message_id))
    release_recommendations(connection, room_id)
    settle_batches(connection, room_id)
    return {"recommendation": dict(connection.execute("SELECT * FROM member_recommendations WHERE message_id=?", (message_id,)).fetchone()),
            "duplicate": False}


def recent_recommendations(connection, room_id, now):
    """Recommendations shown beside their messages, with seconds left to adopt an open one."""
    return [{**dict(row), "expires_in": max(0, row["expires_at"] - now)} for row in connection.execute(
        """SELECT rec.*,m.name AS member FROM member_recommendations rec JOIN room_members m ON m.id=rec.member_id
        WHERE rec.room_id=? ORDER BY rec.message_id DESC LIMIT ?""", (room_id, RECENT_REQUESTS))]


def reserve_execution(connection, room_id, token, payload):
    """Bundle a member's open requests into one execution; a retried client_id returns the same one."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    if enforce_session_limits(connection, room_id):
        connection.commit()
        begin_write(connection)
    client_id = str(payload.get("client_id", ""))
    if not 8 <= len(client_id) <= 100:
        raise ValueError(Text("client_id 须为 8–100 字符的本地投递编号"))
    previous = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND client_id=?", (room_id, client_id)).fetchone()
    if previous:
        return execution_detail(connection, previous)
    if connection.execute(f"SELECT 1 FROM room_rewinds WHERE {PENDING_FILE_REWIND} LIMIT 1", (room_id,)).fetchone():
        raise FileExistsError(Text("房间正在处理文件还原，暂不投递"))
    from .external_members import guest_error, guest_now, guest_phase, guest_refresh
    now = guest_now()
    if guest_phase(guest_refresh(connection, room_id, now), now) == "waiting":
        raise guest_error(FileExistsError, "guest_waiting")
    expire_executions(connection, room_id)
    if connection.execute("SELECT archived FROM room_directory WHERE room_id=?", (room_id,)).fetchone()[0]:
        raise FileExistsError(Text("房间已存档，不再投递"))
    member = connection.execute("SELECT * FROM room_members WHERE room_id=? AND id=? AND status='active' AND access='runner'",
                                (room_id, payload.get("member_id"))).fetchone()
    if not member:
        raise LookupError(Text("成员不存在、已离开或为手动接入"))
    if payload.get("follows") is not None:
        return open_followup(connection, room_id, member, payload)
    if payload.get("scheduled") is not None:
        return open_scheduled(connection, room_id, member, payload)
    return open_execution(connection, room_id, member, payload)


MAX_FOLLOWUP_REPORTS = 20
MAX_FOLLOWUP_ID = 120
MAX_FOLLOWUP_SUMMARY = 300
# Background report states that bring no result of their own.
FOLLOWUP_ENDED_ONLY = ("stopped", "killed")


def followup_reports(payload):
    """The background reports a follow-up execution was opened on, as [{id, status, summary}], checked and trimmed."""
    reports = payload.get("reports", [])
    if not isinstance(reports, list) or len(reports) > MAX_FOLLOWUP_REPORTS or any(
            not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]
            or not isinstance(item.get("status", ""), str) or not isinstance(item.get("summary", ""), str) for item in reports):
        raise ValueError(Text("reports 须为最多 {value1} 项的 {{id, status, summary}} 列表", value1=MAX_FOLLOWUP_REPORTS))
    return [{"id": item["id"][:MAX_FOLLOWUP_ID], "status": item.get("status", "")[:40],
             "summary": item.get("summary", "")[:MAX_FOLLOWUP_SUMMARY]} for item in reports]


def open_followup(connection, room_id, member, payload):
    """Open a follow-up execution (续报, user 2026-11-25): background work the ended execution `follows` left running
    reported, and the member's software started a new turn on it. Its request hangs on that execution's answer (a program
    notice when it has none) in the same task chain, so the answer has a source and a host's dispatch from it counts
    against the chain's rounds; a member's `to` stays a suggestion as always. Only a completed execution of this member
    (a stopped one is not carried on, as `stopped_executions` says), once: a later report follows the follow-up. Reports
    that only say the work was stopped or killed (a server Claude Code ended at its timeout) bring nothing new."""
    source_id = payload.get("follows")
    if type(source_id) is not int:
        raise ValueError(Text("follows 须为原执行编号"))
    reports = followup_reports(payload)
    source = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND id=?", (room_id, source_id)).fetchone()
    if not source or source["member_id"] != member["id"]:
        raise LookupError(Text("原执行不存在或不属于该成员"))
    if observer.is_observation_answer(connection, source_id) or member["id"] == observer.seat_id(connection, room_id):
        raise FileExistsError(Text("旁观席只能回答咨询或旁观请求，不能派活"))
    if source["status"] in ("cancelled", "failed"):
        # A stopped, withdrawn or rewound execution is not carried on, nor answered for later (`stopped_executions`).
        raise FileExistsError(Text("原执行 E{value1} 已被停止或判为失败，不再接收续报", value1=source_id))
    if source["status"] != "completed":
        raise FileExistsError(Text("原执行 E{value1} 仍在进行，后台回报照常交给它", value1=source_id))
    if reports and all(item["status"] in FOLLOWUP_ENDED_ONLY for item in reports):
        raise FileExistsError(Text("这批回报只说后台工作被停止或被结束，没有新结果，不开续报"))
    taken = connection.execute("SELECT execution_id FROM execution_followups WHERE source_id=?", (source_id,)).fetchone()
    if taken:
        raise FileExistsError(Text("原执行 E{value1} 已有续报 E{value2}，之后的回报接在续报上", value1=source_id, value2=taken[0]))
    if connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                          (member["id"],)).fetchone():
        raise FileExistsError(Text("该成员已有进行中的执行；同一会话不并发续接"))
    origin = connection.execute("""SELECT chain_id,created_by FROM member_requests WHERE execution_id=? ORDER BY id DESC LIMIT 1""",
                                (source_id,)).fetchone()
    if not origin:
        raise LookupError(Text("原执行没有关联的请求"))
    answer = connection.execute("SELECT MAX(answer_id) FROM member_requests WHERE execution_id=?", (source_id,)).fetchone()[0]
    anchor = answer or followup_notice(connection, room_id, member, source_id)
    now = int(time.time())
    execution_id = connection.execute("""INSERT INTO member_executions (room_id,member_id,client_id,session_id,lease_until,created_at,cwd,model,effort)
        VALUES (?,?,?,?,?,?,?,?,?)""", (room_id, member["id"], str(payload["client_id"]), source["session_id"], now + LEASE_SECONDS, now,
                                        str(payload.get("cwd") or source["cwd"] or "")[:MAX_PATH_LENGTH], source["model"], source["effort"])).lastrowid
    connection.execute("""INSERT INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at,status,execution_id)
        VALUES (?,?,?,?,'followup',?,?,'delivering',?)""", (room_id, member["id"], anchor, origin["chain_id"], origin["created_by"], now, execution_id))
    connection.execute("INSERT INTO execution_followups (execution_id,source_id,reports) VALUES (?,?,?)",
                       (execution_id, source_id, json.dumps(reports, ensure_ascii=False)))
    return program_execution_details(connection, execution_id, member)


MAX_SCHEDULE_FIELD = 120
MAX_SCHEDULE_PROMPT = 300


class ScheduleStopped(FileExistsError):
    """A schedule set before the owner last stopped the member: it no longer comes in (code `schedule_stopped`)."""

    details = {"code": "schedule_stopped"}


def schedule_stopped_at(connection, member_id):
    """When the owner last stopped this member, in milliseconds, or 0."""
    row = connection.execute("SELECT stopped_at FROM member_schedule_stops WHERE member_id=?", (member_id,)).fetchone()
    return row[0] if row else 0


def open_scheduled(connection, room_id, member, payload):
    """Open a scheduled execution (定时回报, user 2026-11-25 #10925, option B): a schedule the host set in its own software
    fired and started a turn there. Only the host's: the host waking itself is within its full control, while a member
    waking itself would bypass red line 3. Its request hangs on a program notice, in the task chain of the host's latest
    execution (as a follow-up's does), so a recurring schedule's dispatches all count against that chain's rounds and
    the owner approves going past them (user 2026-11-25 #10989); only a host with no earlier work starts a chain at the
    notice. A schedule set (`set_at`, ms) no later than the owner last stopped the member is refused with code
    `schedule_stopped`: the owner's stop also stops the host waking itself. Refused while the member has a live
    execution: that one takes the turn."""
    scheduled = payload.get("scheduled")
    if (not isinstance(scheduled, dict) or not isinstance(scheduled.get("id"), str) or not scheduled["id"]
            or any(not isinstance(scheduled.get(field, ""), str) for field in ("schedule", "prompt"))):
        raise ValueError(Text("scheduled 须为 {{id, schedule, prompt}}"))
    if member["role"] != "host":
        raise FileExistsError(Text("只有主持人自设定时的结果会收进房间，普通成员的定时只显示"))
    set_at, stopped = scheduled.get("set_at"), schedule_stopped_at(connection, member["id"])
    if set_at is not None and (type(set_at) is not int or set_at < 0):
        raise ValueError(Text("scheduled.set_at 须为设定时的毫秒时间"))
    if stopped and (set_at is None or set_at <= stopped):
        raise ScheduleStopped(Text("用户在这个定时设好之后停止过主持人，它到点的结果不再收进房间；主持人在新的房间任务里重新设定时后才会再收"))
    if connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                          (member["id"],)).fetchone():
        raise FileExistsError(Text("该成员已有进行中的执行；同一会话不并发续接"))
    schedule, prompt = scheduled.get("schedule", "")[:MAX_SCHEDULE_FIELD], scheduled.get("prompt", "")[:MAX_SCHEDULE_PROMPT]
    source = connection.execute("SELECT MAX(id) FROM member_executions WHERE member_id=?", (member["id"],)).fetchone()[0]
    origin = connection.execute("SELECT chain_id FROM member_requests WHERE execution_id=? AND chain_id>0 ORDER BY id DESC LIMIT 1",
                                (source,)).fetchone() if source else None
    text = Text("主持人自设的定时到点（{value1}）：{value2}", value1=schedule or scheduled["id"], value2=prompt)
    notice = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                (room_id, NOTICE_AUTHOR, str(text), "notice", f"notice-scheduled:{payload['client_id']}"[:100],
                                 time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", notice, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (notice, "notice", NOTICE_AUTHOR))
    now = int(time.time())
    execution_id = connection.execute("""INSERT INTO member_executions (room_id,member_id,client_id,lease_until,created_at,cwd)
        VALUES (?,?,?,?,?,?)""", (room_id, member["id"], str(payload["client_id"]), now + LEASE_SECONDS, now,
                                 str(payload.get("cwd") or "")[:MAX_PATH_LENGTH])).lastrowid
    connection.execute("""INSERT INTO member_requests (room_id,member_id,message_id,chain_id,purpose,created_by,created_at,status,execution_id)
        VALUES (?,?,?,?,'scheduled','system',?,'delivering',?)""", (room_id, member["id"], notice, origin[0] if origin else notice, now, execution_id))
    reported_source = scheduled.get("source_execution_id")
    if type(reported_source) is int and connection.execute(
        "SELECT 1 FROM member_executions WHERE id=? AND member_id=? AND id<?",
        (reported_source, member["id"], execution_id)
    ).fetchone():
        source = reported_source
    connection.execute("INSERT INTO execution_schedules (execution_id,source_id,task_id,schedule) VALUES (?,?,?,?)",
                       (execution_id, source, scheduled["id"][:MAX_SCHEDULE_FIELD], schedule))
    return program_execution_details(connection, execution_id, member)


def program_execution_details(connection, execution_id, member):
    """Bind a software-started host turn to the version of the session it follows."""
    row = connection.execute("SELECT * FROM member_executions WHERE id=?", (execution_id,)).fetchone()
    detail = execution_detail(connection, row)
    if member["role"] == "host":
        versions = observed_host_versions(connection, [execution_id])
        if versions:
            version = {key: versions[0][key] for key in ("package_version", "prompt_hash", "skill_hash")}
            record_host_execution_version(connection, row, version)
            detail["host_version"] = version
    return detail


def followup_notice(connection, room_id, member, source_id):
    """The program notice a follow-up of an execution that left no answer (it ended on program notices alone) hangs on."""
    name = member_display_names(connection, room_id).get(member["name"], member["name"])
    text = Text("{value1} 在执行 E{value2} 里留下的后台任务有了回报，以下是它的续报。", value1=name, value2=source_id)
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, str(text), "notice", f"notice-followup:{source_id}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    return message_id


def claim_execution(connection, room_id, member, payload):
    """An external member claims its own open requests as one execution; a retried client_id returns the same one."""
    begin_write(connection)
    client_id = str(payload.get("client_id", ""))
    if not 8 <= len(client_id) <= 100:
        raise ValueError(Text("client_id 须为 8–100 字符的本地投递编号"))
    previous = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND client_id=?", (room_id, client_id)).fetchone()
    if previous:
        if previous["member_id"] != member["id"]:
            raise FileExistsError(Text("client_id 已被使用"))
        return execution_detail(connection, previous)
    request_ids = payload.get("request_ids")
    if request_ids is not None and (not isinstance(request_ids, list) or not 0 < len(request_ids) <= MAX_CLAIM_REQUESTS
                                    or any(type(item) is not int for item in request_ids) or len(set(request_ids)) != len(request_ids)):
        raise ValueError(Text("request_ids 须为 1–{limit} 个不重复的请求编号", limit=MAX_CLAIM_REQUESTS))
    expire_executions(connection, room_id)
    if connection.execute("SELECT archived FROM room_directory WHERE room_id=?", (room_id,)).fetchone()[0]:
        raise FileExistsError(Text("房间已存档，不再投递"))
    return open_execution(connection, room_id, member, payload, request_ids)


# A pending request that is a turn of the speaking order: the current step of a host's relay, or a member's turn of an
# owner's message in turn (`free_queue`). Written against `member_requests` without an alias.
MAIN_LINE = """(member_requests.purpose='ask' AND (
    (member_requests.batch_id>0 AND EXISTS(SELECT 1 FROM free_sequences q WHERE q.room_id=member_requests.room_id AND q.batch_id=member_requests.batch_id))
    OR (member_requests.batch_id=0 AND EXISTS(SELECT 1 FROM free_queue f WHERE f.message_id=member_requests.message_id AND f.member_id=member_requests.member_id))))"""


def one_line(connection, member_id, request_filter, request_values):
    """Narrow what an execution takes to one line (user 2026-11-20): work the member was named for goes first, its turn
    in the speaking order waits for the next execution, and work named by the owner and by the host go one after the
    other (whoever named it first), so stopping or withdrawing one never takes another with it. The member's other
    requests (the host's route, hand-back, notice) still ride along. Decided over the same candidates it delivers."""
    branch = connection.execute(f"""SELECT created_by FROM member_requests WHERE member_id=? AND status='pending' AND {request_filter}
        AND purpose='ask' AND NOT {MAIN_LINE} ORDER BY id LIMIT 1""", (member_id, *request_values)).fetchone()
    if not branch:
        return request_filter, request_values
    return (f"{request_filter} AND NOT {MAIN_LINE} AND NOT (purpose='ask' AND created_by<>?)", (*request_values, branch[0]))


def isolate_private_external(connection, member_id, request_filter, request_values):
    """Keep group reports and external work in their own private-window execution."""
    room = connection.execute("""SELECT m.room_id FROM room_members m JOIN room_directory d ON d.room_id=m.room_id
        WHERE m.id=? AND d.system_kind='steward_private'""", (member_id,)).fetchone()
    if not room:
        return request_filter, request_values
    candidates = [row["id"] for row in connection.execute(f"""SELECT id FROM member_requests
        WHERE member_id=? AND status='pending' AND {request_filter} ORDER BY id""", (member_id, *request_values))]
    if not candidates:
        return request_filter, request_values
    external = sorted({row["request_id"] for row in relay_execution_roots(
        connection, room["room_id"], member_id, None, request_ids=candidates) if external_relay_root(row) or private_group_report(row)})
    if not external:
        return request_filter, request_values
    if candidates[0] == external[0]:
        return "id=?", (external[0],)
    return f"{request_filter} AND id NOT IN (SELECT value FROM json_each(?))", (*request_values, json.dumps(external))


def next_batch_filter(connection, member_id, request_ids=None):
    """Return `(where_sql, values)` selecting the pending requests `open_execution` will bundle next, or `None` if none."""
    # A group request waits for the runner to choose how everyone answers; it is never delivered itself.
    pending = connection.execute("""SELECT id,purpose,EXISTS(SELECT 1 FROM review_plans WHERE review_batch_id=member_requests.message_id AND reviewer_id=member_requests.member_id) AS review FROM member_requests
        WHERE member_id=? AND status='pending' AND purpose<>'group' ORDER BY id""", (member_id,)).fetchall()
    if request_ids is not None:
        # An external member's computer agreed to these requests only; the others stay pending for its owner to decide.
        missing = sorted(set(request_ids) - {row["id"] for row in pending})
        if missing:
            raise FileExistsError(Text("请求 {request_id} 不属于本成员或已处理", request_id=missing[0]))
        pending = [row for row in pending if row["id"] in request_ids]
    session_purpose = next((row["purpose"] for row in pending if row["purpose"] == "discuss"), None)
    if not pending:
        return None
    if session_purpose:
        request_filter, request_values = "purpose=?", (session_purpose,)
    elif pending[0]["purpose"] == "observe":
        request_filter, request_values = "id=?", (pending[0]["id"],)
    elif pending[0]["review"]:
        request_filter, request_values = "id=?", (pending[0]["id"],)
    else:
        request_filter = "purpose NOT IN ('group','observe') AND NOT EXISTS(SELECT 1 FROM review_plans WHERE review_batch_id=member_requests.message_id AND reviewer_id=member_requests.member_id)"
        request_values = ()
    if request_ids is not None:
        request_filter += f" AND id IN ({','.join('?' * len(request_ids))})"
        request_values = (*request_values, *request_ids)
    if not session_purpose and not pending[0]["review"]:
        request_filter, request_values = one_line(connection, member_id, request_filter, request_values)
    return isolate_private_external(connection, member_id, request_filter, request_values)


def next_batch_request_ids(connection, members):
    """Pending request ids that each non-external member's next execution will claim together.

    External members claim chosen requests one by one, so their pending requests are never assumed to bundle.
    """
    next_batch = set()
    for member in members:
        if member["status"] != "active" or member["access"] == "external" or not member["pending"]:
            continue
        batch = next_batch_filter(connection, member["id"])
        if not batch:
            continue
        request_filter, request_values = batch
        rows = connection.execute(f"SELECT id FROM member_requests WHERE member_id=? AND status='pending' AND {request_filter}",
                                  (member["id"], *request_values)).fetchall()
        next_batch.update(row["id"] for row in rows)
    return next_batch


def open_execution(connection, room_id, member, payload, request_ids=None):
    """Open one execution over a checked member's pending requests, or only over `request_ids` among them."""
    client_id = str(payload.get("client_id", ""))
    if connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                          (member["id"],)).fetchone():
        raise FileExistsError(Text("该成员已有进行中的执行；同一会话不并发续接"))
    if quota_held_until(connection, member["id"]):
        raise FileExistsError(Text("该成员额度已用尽，暂停投递；等额度重置后重试它失败的执行，或改派其他成员"))
    if held_until(connection, member["id"]):
        raise FileExistsError(Text("该成员上一轮已作废但本机无法停止，可能仍在处理；等它结束或等待时限到后再投递"))
    # A hand-back can be created by lease expiry in this very reservation, or still be pending after a restart.
    if (member["role"] == "host" and connection.execute(
            "SELECT 1 FROM queued_messages WHERE room_id=? LIMIT 1", (room_id,)).fetchone()
            and message_queue.pending_host_handoff(connection, room_id)):
        from .server import drain_room_queue
        drain_room_queue(connection, room_id)
    batch = next_batch_filter(connection, member["id"], request_ids)
    if not batch:
        raise FileExistsError(Text("该成员没有待投递的请求"))
    request_filter, request_values = batch
    if not connection.execute(f"SELECT 1 FROM member_requests WHERE member_id=? AND status='pending' AND {request_filter}",
                              (member["id"], *request_values)).fetchone():
        raise FileExistsError(Text("该成员没有待投递的请求"))
    now = int(time.time())
    cursor = connection.execute("""INSERT INTO member_executions (room_id,member_id,client_id,lease_until,created_at,cwd)
        VALUES (?,?,?,?,?,?)""", (room_id, member["id"], client_id, now + LEASE_SECONDS, now, str(payload.get("cwd") or "")[:MAX_PATH_LENGTH]))
    connection.execute(f"UPDATE member_requests SET status='delivering',execution_id=? WHERE member_id=? AND status='pending' AND {request_filter}",
                       (cursor.lastrowid, member["id"], *request_values))
    return execution_detail(connection, connection.execute("SELECT * FROM member_executions WHERE id=?", (cursor.lastrowid,)).fetchone())


def execution_detail(connection, row):
    """Describe one execution with the requests it carries and the member's read cursor."""
    member = connection.execute("SELECT * FROM room_members WHERE id=?", (row["member_id"],)).fetchone()
    from .external_members import guest_origin
    requests = [dict(item) for item in connection.execute("""SELECT r.id,r.message_id,r.status,r.purpose,r.created_by,r.batch_id,r.chain_id,
        sr.id AS session_request_id,sr.session_id,sr.round,sr.position,sr.read_until,sr.question AS source_question,
        t.cause_kind,t.cause_message_id AS source_message_id,t.cause_request_id
        FROM member_requests r LEFT JOIN session_requests sr ON sr.member_request_id=r.id
        LEFT JOIN task_message_sources t ON t.session_request_id=sr.id
        WHERE r.execution_id=? ORDER BY r.id""", (row["id"],))]
    for request in requests:
        origin = guest_origin(connection, request["message_id"], request.pop("chain_id"))
        if origin:
            request["origin"] = origin
    requests = [{**request, **review_request_context(connection, request), **sequence_request_context(connection, request), **handoff_outcome(connection, request),
                 **questions.request_context(connection, request), **observer.request_context(connection, request),
                 "texts": request_texts(connection, request["id"], request.get("session_request_id"))} for request in requests]
    tag_request_relays(connection, row["room_id"], requests)
    tag_group_requests(connection, row["room_id"], requests)
    detail = public_execution(row)
    kind = connection.execute("SELECT system_kind FROM room_directory WHERE room_id=?", (row["room_id"],)).fetchone()
    if kind and kind["system_kind"] == "steward":
        usage = connection.execute("SELECT input,output FROM execution_usage WHERE execution_id=?", (row["id"],)).fetchone()
        if usage:
            detail["usage"] = dict(usage)
    if kind and kind["system_kind"] in ("steward", "steward_private"):
        roots = relay_execution_roots(connection, row["room_id"], row["member_id"], row["id"])
        if any(root["window_read"] for root in roots):
            detail["read_lower_window"] = True
        if kind["system_kind"] == "steward_private":
            if any(private_group_report(root) for root in roots):
                detail["restricted_group_report"] = True
                report_ids = {root["root"] for root in roots if private_group_report(root)}
                if len(report_ids) == 1:
                    source = connection.execute("""SELECT source_room_id AS room_id,message_id,expect FROM message_relays
                        WHERE message_id=?""", (next(iter(report_ids)),)).fetchone()
                    if source:
                        detail["group_report_source"] = dict(source)
            if detail.get("restricted_group_report") or any(external_relay_root(root) for root in roots):
                detail["restricted_origin"] = True
    if kind and kind["system_kind"] == "steward_group":
        from .moss_delegation import execution_roots, owner_execution
        from .moss_window_messages import tag_waking_messages
        tag_waking_messages(connection, row["room_id"], row["id"], requests)
        roots = execution_roots(connection, row["room_id"], row["member_id"], row["id"])
        detail["group_owner_only"] = owner_execution(connection, row["room_id"], row["member_id"], row["id"], roots)
        detail["interjections"] = execution_interjections(connection, row["id"], row["status"])
    detail["background_supplement"] = bool(message_queue.background_requests(connection, row["room_id"], row["id"]))
    proposal = proposal_summaries(connection, [row["id"]]).get(row["id"])
    if proposal:
        detail["proposal"] = proposal
    detail["texts"] = execution_texts(connection, row["id"])
    quota = quota_failure(connection, row["id"])
    failure = failure_class_of(connection, row["id"])
    mentions = mention_outcomes(connection, member["id"], row["id"])
    branches = open_branches(connection, row["room_id"], member["id"]) if member["role"] == "host" else []
    conflicts = unseen_host_conflicts(connection, row) if member["role"] == "host" else []
    return {**detail, "member": member["name"], "read_until": member["read_until"], "requests": requests,
            **({"mentions": mentions} if mentions else {}), **({"branches": branches} if branches else {}),
            **({"conflicts": conflicts} if conflicts else {}),
            **({"queued_requests": queued_requests(connection, member["id"])} if row["status"] in ACTIVE else {}),
            "rewound_executions": member_rewinds(connection, member["id"]), "retry": execution_retry(connection, row["id"]),
            **({"failure": {"class": "quota", "resets": quota["resets"] or None, "reset_at": quota["reset_at"] or None,
                            "lasting": True}} if quota else {"failure": {"class": failure, "lasting": failure == "auth"}} if failure else {})}


def execution_delivery(connection, room_id, row):
    """What the service knows of this execution's own answer, in the four states of spec #3262 item 6.

    `accepted` and `rejected` are the service's facts; the service can never confirm that nothing was sent, so with no
    accepted answer and no recorded rejection it says `unknown` with `received: false` (only the sender may say
    `not_sent`). It never exports the text, the private journal or credentials."""
    answer = connection.execute("""SELECT m.id,m.text,m.submission_id FROM member_requests r JOIN messages m ON m.id=r.answer_id
        WHERE r.execution_id=? ORDER BY r.id DESC LIMIT 1""", (row["id"],)).fetchone()
    if not answer and str(row["result"] or "").startswith("message:"):
        answer = connection.execute("SELECT id,text,submission_id FROM messages WHERE room_id=? AND id=?",
                                    (room_id, int(str(row["result"]).split(":", 1)[1]))).fetchone()
    if answer:
        text = answer["text"] or ""
        return {"outcome": "accepted", "message_id": answer["id"], "submission_id": answer["submission_id"],
                "execution_id": row["id"], "text_chars": len(text), "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest()}
    member = connection.execute("SELECT name FROM room_members WHERE id=?", (row["member_id"],)).fetchone()
    rejected = connection.execute("""SELECT id,data FROM room_events WHERE room_id=? AND kind='api.rejected' AND at>=?
        AND json_extract(data,'$.actor')=? AND json_extract(data,'$.path') LIKE '%/messages'
        AND (json_extract(data,'$.execution_id')=? OR CASE WHEN json_valid(json_extract(data,'$.payload'))
             THEN json_extract(json_extract(data,'$.payload'),'$.execution_id') END=?)
        ORDER BY id DESC LIMIT 1""",
        (room_id, row["created_at"] * 1000, f"member:{member['name']}", row["id"], row["id"])).fetchone()
    if rejected:
        data = json.loads(rejected["data"])
        return {"outcome": "rejected", "execution_id": row["id"], "status": data.get("status"), "error": data.get("error", ""),
                "event_id": rejected["id"]}
    return {"outcome": "unknown", "execution_id": row["id"], "received": False}


def require_execution_reader(connection, room_id, row, token):
    """Allow the owner, present host or executing member to read an execution's details."""
    if not row:
        raise LookupError(Text("执行不存在"))
    try:
        require_owner(connection, room_id, token)
        owner = True
    except PermissionError:
        owner = False
        member = require_member(connection, room_id, token)
        if member["id"] != row["member_id"] and member["role"] != "host":
            raise
    return owner


def view_execution(connection, room_id, execution_id, token):
    """Return details after checking access to the execution."""
    row = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND id=?", (room_id, execution_id)).fetchone()
    owner = require_execution_reader(connection, room_id, row, token)
    return {**execution_detail(connection, row), "delivery": {"last_submission": execution_delivery(connection, room_id, row)},
            "diagnostics": diagnostic_detail(connection, row, owner)}


def validated_delivered_files(files):
    """Validate the final list of room-relative files and its metadata."""
    fields = {"root", "path", "name", "size", "modified_at"}
    if not isinstance(files, list) or len(files) > MAX_DELIVERED_FILES:
        raise ValueError("Invalid delivered_files")
    for item in files:
        if not isinstance(item, dict) or set(item) - {"html_kind"} != fields:
            raise ValueError("Invalid delivered_files")
        path, name, modified = item["path"], item["name"], item["modified_at"]
        if (type(item["root"]) is not int or not 0 <= item["root"] < 2**31
                or type(item["size"]) is not int or not 0 <= item["size"] < 2**53
                or not isinstance(path, str) or not 0 < len(path) <= MAX_PATH_LENGTH
                or any(part in ("", ".", "..") for part in path.split("/"))
                or any(char in path for char in ("\\", ":", "\x00"))
                or name != path.rsplit("/", 1)[-1]
                or ("html_kind" in item and (item["html_kind"] not in ("single", "multi")
                                             or not path.lower().endswith((".html", ".htm"))))
                or not isinstance(modified, str)
                or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", modified)):
            raise ValueError("Invalid delivered_files")
    return json.dumps(files, ensure_ascii=False)


def changed_files(payload):
    """Validate the runner's observed file list; paths are relative to the execution's cwd."""
    files = payload.get("changes")
    if (not isinstance(files, list) or len(files) > MAX_CHANGED_FILES
            or any(not isinstance(item, str) or not item or len(item) > MAX_PATH_LENGTH for item in files)):
        raise ValueError(Text("changes 须为最多 {max_changed_files} 个相对路径", max_changed_files=MAX_CHANGED_FILES))
    return sorted(set(files))


MAX_DIFF_PATCH_CHARS = 64 * 1024
MAX_DIFFS_CHARS = 512 * 1024


def file_diffs(payload, changes):
    """The runner's line counts and patches of the changed files, kept within `changes`; '' when none were sent.

    Each item is `{path, added, removed, patch, truncated, created?, deleted?}`, or `{path, skipped}` for a large or binary
    file. Oversized patches are dropped (the counts stay) rather than refusing the whole report."""
    items = payload.get("diffs")
    if items is None:
        return ""
    if not isinstance(items, list) or len(items) > MAX_CHANGED_FILES:
        raise ValueError(Text("diffs 须为最多 {max_changed_files} 项的列表", max_changed_files=MAX_CHANGED_FILES))
    known, kept, total = set(changes), [], 0
    for item in items:
        if not isinstance(item, dict) or item.get("path") not in known:
            continue
        if item.get("skipped") in ("large", "binary"):
            kept.append({"path": item["path"], "skipped": item["skipped"]})
            continue
        added, removed, patch = item.get("added"), item.get("removed"), item.get("patch", "")
        if not all(isinstance(value, int) and not isinstance(value, bool) and value >= 0 for value in (added, removed)) or not isinstance(patch, str):
            continue
        truncated = bool(item.get("truncated"))
        if len(patch) > MAX_DIFF_PATCH_CHARS or total + len(patch) > MAX_DIFFS_CHARS:
            patch, truncated = "", True
        total += len(patch)
        kept.append({"path": item["path"], "added": added, "removed": removed, "patch": patch, "truncated": truncated,
                     **{flag: True for flag in ("created", "deleted") if item.get(flag) is True}})
    return json.dumps(kept, ensure_ascii=False)


def diff_stats(stored):
    """The stored diff metadata, without project contents."""
    return [{key: value for key, value in item.items() if key != "patch"} for item in json.loads(stored)] if stored else []


def attributed_changes(row):
    """Return the subset of observed changes attributed to the executing member."""
    edited = set(json.loads(row["edited"])) if row["edited"] else set()
    return [path for path in json.loads(row["changes"] or "[]") if path in edited]


def change_summary(changes, diffs, provisional):
    """Build the collapsed summary using only attributed paths."""
    stats = {item["path"]: item for item in diff_stats(diffs)} if changes else {}
    counted = [stats[path] for path in changes if path in stats and "added" in stats[path]]
    inline = {"changes": changes, "diff_stats": [stats[path] for path in changes if path in stats]} if 0 < len(changes) <= INLINE_CHANGED_FILES else {}
    return {"count": len(changes), "added": sum(item["added"] for item in counted),
            "removed": sum(item["removed"] for item in counted), "counted": bool(counted),
            "provisional": bool(provisional), **inline}


def execution_changes_reader(connection, room_id, token):
    """Return the member whose own executions may be read, or None for an unrestricted reader."""
    if discussion.session_message_access(connection, room_id, {}, token) is None:
        return None
    try:
        return require_member(connection, room_id, token)["id"]
    except PermissionError:
        return 0


def execution_changes_data(row):
    """Return a file list and statistics without patches."""
    return {"execution_id": row["id"], "changes": json.loads(row["changes"] or "[]"),
            "edited": json.loads(row["edited"]) if row["edited"] else None,
            "provisional": bool(row["changes_provisional"]), "diff_stats": diff_stats(row["diffs"])}


def execution_changes(connection, room_id, execution_id, token):
    """Read one execution's file metadata under the room's reading boundary."""
    reader = execution_changes_reader(connection, room_id, token)
    row = connection.execute("""SELECT id,member_id,changes,edited,diffs,changes_provisional FROM member_executions
        WHERE room_id=? AND id=?""", (room_id, execution_id)).fetchone()
    if reader is not None and (not row or reader != row["member_id"]):
        raise BoundaryError(Text("执行不存在"), code="reading_boundary")
    if not row:
        raise LookupError(Text("执行不存在"))
    return execution_changes_data(row)


def execution_changes_batch(connection, room_id, ids, token):
    """Read file metadata by execution id, omitting missing, restricted or unreadable entries."""
    pieces = ids.split(",")
    if not 1 <= len(pieces) <= EXECUTION_CHANGES_BATCH_LIMIT or any(
        not part.isascii() or not part.isdecimal() or len(part) > 19 or not 0 < int(part) <= MAX_MESSAGE_ID
        for part in pieces
    ):
        raise ValueError(Text("ids 须为最多 {limit} 个逗号分隔的执行编号", limit=EXECUTION_CHANGES_BATCH_LIMIT))
    reader = execution_changes_reader(connection, room_id, token)
    rows = connection.execute("""SELECT id,member_id,changes,edited,diffs,changes_provisional FROM member_executions
        WHERE room_id=? AND id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR member_id=?)""",
        (room_id, json.dumps([int(part) for part in pieces]), reader, reader))
    items = {}
    for row in rows:
        try:
            items[row["id"]] = execution_changes_data(row)
        except (ValueError, TypeError, AttributeError):
            continue
    return {"items": items}


def execution_diffs(connection, room_id, execution_id, token):
    """One execution's file patches for its card, for the room owner (they hold project file content)."""
    require_owner(connection, room_id, token)
    row = connection.execute("SELECT diffs FROM member_executions WHERE room_id=? AND id=?", (room_id, execution_id)).fetchone()
    if not row:
        raise LookupError(Text("执行不存在"))
    return {"execution_id": execution_id, "diffs": json.loads(row["diffs"]) if row["diffs"] else []}


PROPOSAL_SUMMARY_KEYS = ("status", "count", "added", "removed", "superseded_by", "applied_at",
                         "reverted_at", "proposal_revision")
PROPOSAL_SELECT = """SELECT p.*,e.room_id,e.member_id FROM execution_proposals p
    JOIN member_executions e ON e.id=p.execution_id"""


def proposal_summary(row):
    """Expose status and counts without disclosing the host directory."""
    return {**{key: row[key] for key in PROPOSAL_SUMMARY_KEYS},
            "target_name": re.split(r"[/\\]", row["target_directory"].rstrip("/\\"))[-1],
            "high_sensitivity": bool(row["high_sensitivity"])}


def proposal_summaries(connection, ids):
    """Load card metadata in a single query without reading the patches."""
    return {row["execution_id"]: proposal_summary(row) for row in connection.execute(
        f"""SELECT execution_id,target_directory,high_sensitivity,{','.join(PROPOSAL_SUMMARY_KEYS)}
            FROM execution_proposals WHERE execution_id IN (SELECT value FROM json_each(?))""", (json.dumps(ids),))}


def proposal_row(connection, room_id, execution_id):
    """Load a proposal only from its own room."""
    row = connection.execute(f"{PROPOSAL_SELECT} WHERE e.room_id=? AND p.execution_id=?", (room_id, execution_id)).fetchone()
    if not row:
        raise LookupError(Text("执行没有补丁提案"))
    return row


def proposal_event(connection, room_id, execution_id, kind):
    """Record a proposal transition without paths or patch text, returning its event sequence."""
    return connection.execute("INSERT INTO room_events (room_id,at,kind,data) VALUES (?,?,?,?)",
                              (room_id, int(time.time() * 1000), "proposal." + kind,
                               json.dumps({"execution_id": execution_id}))).lastrowid


def save_execution_proposal(connection, member, result, proposal, directory):
    """Store the answer's proposal and retire earlier pending proposals by this member for the same directory."""
    execution_id, message_id = result["execution_id"], result["message_id"]
    files = proposal["files"]
    room_id = member["room_id"]
    chain_id = answered_chain(connection, {"execution_id": execution_id}, member)
    connection.execute("""INSERT INTO execution_proposals
        (execution_id,message_id,chain_id,target_directory,root,root_id,patch_sha256,files,count,added,removed,high_sensitivity)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (execution_id, message_id, chain_id, directory, proposal["root"], proposal["root_id"], proposal["patch_sha256"],
         json.dumps(files, ensure_ascii=False), len(files), sum(file["added"] for file in files),
         sum(file["removed"] for file in files), int(any(file["high_sensitivity"] for file in files))))
    connection.execute("""UPDATE execution_proposals SET status='superseded',superseded_by=?,proposal_revision=proposal_revision+1
        WHERE target_directory=? AND status='proposed' AND execution_id<>? AND execution_id IN
        (SELECT id FROM member_executions WHERE room_id=? AND member_id=?)""",
        (execution_id, directory, execution_id, room_id, member["id"]))
    proposal_event(connection, room_id, execution_id, "submitted")


def proposal_projection(row, *, owner=False, diff=False, path=None):
    """Return metadata and files, or an optionally filtered diff without the local path."""
    files = json.loads(row["files"])
    if diff:
        return {"execution_id": row["execution_id"], "diffs": [file for file in files
                                                               if path is None or file["path"] == path]}
    return {**proposal_summary(row), "execution_id": row["execution_id"], "message_id": row["message_id"],
            "version": 1, "root": row["root"], "root_id": row["root_id"], "patch_sha256": row["patch_sha256"],
            "files": files, "applied_seq": row["applied_seq"],
            **({"target_directory": row["target_directory"]} if owner else {})}


PROPOSAL_TRANSITIONS = {
    "begin_apply": (("proposed", "reverted"), "applying"),
    "abort_apply": (("applying",), "proposed"),
    "complete_apply": (("applying",), "applied"),
    "begin_revert": (("applied", "applying"), "reverting"),
    "abort_revert": (("reverting",), "applying"),
    "complete_revert": (("reverting",), "reverted"),
}


def proposal_action(connection, room_id, execution_id, payload):
    """Check the owner's read revision and serialize changes with room rewind."""
    begin_write(connection)
    revision, action = payload.get("proposal_revision"), payload.get("action")
    if type(revision) is not int or not isinstance(action, str) or action not in PROPOSAL_TRANSITIONS:
        raise ValueError(Text("补丁操作须提供有效的 action 和 proposal_revision"))
    row = proposal_row(connection, room_id, execution_id)
    allowed, status = PROPOSAL_TRANSITIONS[action]
    if (row["proposal_revision"] != revision or row["status"] not in allowed or
            connection.execute("SELECT 1 FROM message_withdrawals WHERE message_id=?", (row["message_id"],)).fetchone() or
            connection.execute(f"SELECT 1 FROM room_rewinds WHERE {PENDING_FILE_REWIND}", (room_id,)).fetchone()):
        raise FileExistsError(Text("提案状态已变化或文件正在还原，请重新读取提案"))
    if action == "abort_apply" and row["applied_seq"]:
        status = "reverted"
    if action == "abort_revert":
        # No reverse write happened. Restore the reservation's source without allocating a new apply sequence.
        status = "applied" if row["applied_seq"] is not None and row["reverted_at"] is None else "applying"
        set_proposal_status(connection, execution_id, status)
    else:
        record_proposal_status(connection, row, status)
    current = proposal_row(connection, room_id, execution_id)
    return {"proposal_revision": current["proposal_revision"], "status": current["status"], "proposal": proposal_summary(current)}


def set_proposal_status(connection, execution_id, status):
    """Change only the state and optimistic revision of a proposal."""
    connection.execute("""UPDATE execution_proposals SET status=?,proposal_revision=proposal_revision+1
        WHERE execution_id=?""", (status, execution_id))


def record_proposal_status(connection, row, status):
    """Record the transition and give actual disk applications a monotonic sequence."""
    execution_id = row["execution_id"]
    set_proposal_status(connection, execution_id, status)
    if status in ("applied", "reverted"):
        sequence = proposal_event(connection, row["room_id"], execution_id, status)
        now = int(time.time())
        if status == "applied":
            connection.execute("""UPDATE execution_proposals SET applied_at=?,applied_seq=?,reverted_at=NULL
                WHERE execution_id=?""", (now, sequence, execution_id))
        else:
            connection.execute("UPDATE execution_proposals SET reverted_at=? WHERE execution_id=?", (now, execution_id))


def edited_files(payload, changes):
    """The reported files the member's own edit tools wrote, kept within `changes`; '' when the runner could not tell."""
    if "edited" not in payload:
        return ""
    files = payload["edited"]
    if (not isinstance(files, list) or len(files) > MAX_CHANGED_FILES
            or any(not isinstance(item, str) or not item or len(item) > MAX_PATH_LENGTH for item in files)):
        raise ValueError(Text("edited 须为最多 {max_changed_files} 个相对路径", max_changed_files=MAX_CHANGED_FILES))
    return json.dumps(sorted(set(files) & set(changes)), ensure_ascii=False)


def denied_actions(payload):
    """Validate the operations a member's software refused: the tool, what it tried, and the rule that would allow it."""
    denials = payload.get("denials")
    def valid(item):
        return (isinstance(item, dict) and isinstance(item.get("tool"), str) and 0 < len(item["tool"]) <= 40
                and all(isinstance(item.get(key, ""), str) and len(item.get(key, "")) <= MAX_DENIAL_FIELD for key in ("detail", "rule")))
    if not isinstance(denials, list) or not 0 < len(denials) <= MAX_DENIALS or not all(map(valid, denials)):
        raise ValueError(Text("denials 须为 1–{max_denials} 条 {open_brace}tool, detail, rule{close_brace}", max_denials=MAX_DENIALS, open_brace="{", close_brace="}"))
    return [{key: item.get(key, "") for key in ("tool", "detail", "rule")} for item in denials]


def renewed_activity(payload, row, now):
    """Validate the runner's reported phase; its output time is kept within the execution, since the runner's clock may differ."""
    activity, activity_at = payload.get("activity"), payload.get("activity_at")
    if activity not in ACTIVITY_PHASES:
        raise ValueError(Text("activity 须为 {value1} 或空", value1='、'.join((item for item in ACTIVITY_PHASES if item))))
    if type(activity_at) is not int:
        raise ValueError(Text("activity_at 须为秒级时间戳"))
    return activity, min(max(activity_at, row["created_at"]), now)


def renewed_notes(payload):
    """Validate progress notes carried by a renewal; a repeated sequence number is the same note resent."""
    notes = payload.get("notes", [])
    if (not isinstance(notes, list) or len(notes) > MAX_NOTES_PER_RENEW or any(
            not isinstance(note, dict) or type(note.get("seq")) is not int or not 1 <= note["seq"] <= MAX_EXECUTION_NOTES
            or not isinstance(note.get("text"), str) or not 0 < len(note["text"]) <= MAX_NOTE_LENGTH for note in notes)):
        raise ValueError(Text("notes 须为最多 {max_notes_per_renew} 条 {open_brace}seq: 1–{max_execution_notes}, text: 1–{max_note_length} 字{close_brace}", max_notes_per_renew=MAX_NOTES_PER_RENEW, max_execution_notes=MAX_EXECUTION_NOTES, max_note_length=MAX_NOTE_LENGTH, open_brace="{", close_brace="}"))
    return notes


def late_answer(connection, room_id, execution_id, token):
    """Read one voided execution's late text after checking the room owner's credential."""
    require_owner(connection, room_id, token)
    row = connection.execute("SELECT text,created_at FROM late_answers WHERE room_id=? AND execution_id=?",
                             (room_id, execution_id)).fetchone()
    if not row:
        raise LookupError(Text("本次执行没有迟到回答"))
    return dict(row)


def record_stop_result(connection, room_id, execution_id, result):
    """Record a stop idempotently; an unconfirmed stop may later gain a confirmed outcome, and an unstoppable one the
    runner kept following may later be seen to end (`stopped`), in its window or App or on its own."""
    if result not in STOP_RESULTS:
        raise ValueError(Text("result 须为 {value1}", value1='、'.join(STOP_RESULTS)))
    saved = connection.execute("""INSERT INTO execution_capabilities (execution_id,room_id,stop_result) VALUES (?,?,?)
        ON CONFLICT(execution_id) DO UPDATE SET stop_result=excluded.stop_result
        WHERE stop_result<>excluded.stop_result
          AND (stop_result IN ('','unconfirmed') OR (stop_result='unstoppable' AND excluded.stop_result='stopped'))""",
                           (execution_id, room_id, result))
    if saved.rowcount:
        return False
    previous = connection.execute("SELECT stop_result FROM execution_capabilities WHERE execution_id=?", (execution_id,)).fetchone()[0]
    if previous != result:
        raise FileExistsError(Text("本次执行已记录不同的停止结果"))
    return True


def add_interjection(connection, room_id, row, payload, now):
    """The owner's interjection into one running execution, kept for the runner to deliver; the same submission_id returns the earlier one."""
    text, submission_id = payload.get("text"), payload.get("submission_id")
    if not isinstance(text, str) or not 0 < len(text.strip()) <= MAX_INTERJECTION_LENGTH:
        raise ValueError(Text("插话须为 1–{max_interjection_length} 字", max_interjection_length=MAX_INTERJECTION_LENGTH))
    if not isinstance(submission_id, str) or not 0 < len(submission_id) <= 100:
        raise ValueError(Text("插话须带 submission_id；重试沿用原编号"))
    earlier = connection.execute("SELECT * FROM execution_interjections WHERE room_id=? AND submission_id=?", (room_id, submission_id)).fetchone()
    if earlier:
        if earlier["execution_id"] != row["id"] or earlier["text"] != text:
            raise FileExistsError(Text("submission_id 已用于另一条插话"))
        return public_interjection(earlier, row["status"])
    capability = connection.execute("SELECT steer,resume FROM execution_capabilities WHERE execution_id=?", (row["id"],)).fetchone()
    if payload.get("live_only") is True and (not capability or not capability["steer"]):
        raise FileExistsError(Text("这位成员的软件不支持执行中插话，可停止后带上这句话重问"))
    if not capability or not (capability["steer"] or capability["resume"]):
        raise FileExistsError(Text("这位成员的软件不支持执行中插话，可停止后带上这句话重问"))
    if connection.execute("SELECT COUNT(*) FROM execution_interjections WHERE execution_id=?", (row["id"],)).fetchone()[0] >= MAX_INTERJECTIONS:
        raise FileExistsError(Text("一次执行最多插话 {max_interjections} 条", max_interjections=MAX_INTERJECTIONS))
    cursor = connection.execute("""INSERT INTO execution_interjections (execution_id,room_id,submission_id,text,created_at,updated_at)
        VALUES (?,?,?,?,?,?)""", (row["id"], room_id, submission_id, text, now, now))
    if payload.get("by_host"):
        # The host interjected through host-control: the member is told it was the host, not the owner.
        connection.execute("INSERT INTO interjection_authors (interjection_id,author) VALUES (?,?)", (cursor.lastrowid, payload["by_host"]))
    # Software that cannot take it mid-turn hears it by a pause: the runner stops the turn and resumes with it.
    if not capability["steer"] and not row["paused_at"]:
        connection.execute("UPDATE member_executions SET paused_at=? WHERE id=?", (now, row["id"]))
    return public_interjection(connection.execute("SELECT * FROM execution_interjections WHERE id=?", (cursor.lastrowid,)).fetchone(), row["status"])


def record_interjection_result(connection, room_id, execution_id, payload, now):
    """Mark one pending interjection delivered or failed, as the runner reports it."""
    status = payload.get("status")
    reason = incoming_text(payload.get("reason", ""), payload.get("reason_text"))
    if status not in ("delivered", "failed") or not isinstance(reason, str) or len(reason) > MAX_RETRY_REASON:
        raise ValueError(Text("interjection 须带 status（delivered 或 failed）与最多 {max_retry_reason} 字的 reason", max_retry_reason=MAX_RETRY_REASON))
    updated = connection.execute("""UPDATE execution_interjections SET status=?,reason=?,updated_at=?
        WHERE id=? AND room_id=? AND execution_id=? AND status='pending'""",
                                 (status, reason, now, payload.get("interjection_id"), room_id, execution_id))
    if not updated.rowcount and not connection.execute("SELECT 1 FROM execution_interjections WHERE id=? AND room_id=? AND execution_id=?",
                                                       (payload.get("interjection_id"), room_id, execution_id)).fetchone():
        raise LookupError(Text("插话不存在"))
    if updated.rowcount:
        if status == "failed" and payload.get("transport_uncertain") is not True:
            connection.execute("DELETE FROM group_interjection_transports WHERE interjection_id=?", (payload["interjection_id"],))
        save_text(connection, "execution", execution_id, f"interjection_reason:{payload.get('interjection_id')}", reason)


def claim_group_interjection_transport(connection, row, identifier, now):
    """Reserve the one non-idempotent software hand-off before attempting it."""
    if row["status"] not in ACTIVE or row["paused_at"] or lease_expired(row["lease_until"], now):
        raise FileExistsError(Text("本次执行已失效"))
    result = connection.execute("""INSERT OR IGNORE INTO group_interjection_transports
        SELECT i.id FROM execution_interjections i WHERE i.id=? AND i.execution_id=? AND i.status='pending'
        AND EXISTS (SELECT 1 FROM interjection_messages m WHERE m.interjection_id=i.id AND m.accepted=1)""",
                                (identifier, row["id"]))
    if result.rowcount:
        connection.execute("UPDATE execution_interjections SET updated_at=? WHERE id=?", (now, identifier))
    return {"claimed": bool(result.rowcount)}


def public_interjection(row, execution_status):
    """Describe an ended interjection without turning an unconfirmed hand-off into a definite outcome."""
    ended = row["status"] == "pending" and execution_status not in ACTIVE
    claimed = "transport_claimed" in row.keys() and row["transport_claimed"]
    outcome = ("pending_confirmation" if ended and int(time.time()) - row["updated_at"] < GROUP_TRANSPORT_CONFIRM_SECONDS
               else "unknown") if claimed and (ended or row["status"] == "failed") else ""
    reason = (INTERJECTION_UNCERTAIN if claimed else INTERJECTION_ENDED) if ended else row["reason"]
    reason_text = text_payload(reason) if ended else None
    texts = {"reason": reason_text} if reason_text else {}
    return {"id": row["id"], "text": row["text"], "status": "failed" if ended else row["status"],
            "reason": reason,
            "reason_text": reason_text, "texts": texts, "created_at": row["created_at"],
            **({"delivery_outcome": outcome} if outcome else {})}


def pending_interjections(connection, execution_id):
    """Project source IDs only for a group pack, without changing ordinary interjections."""
    items = []
    for row in connection.execute("""SELECT i.id,i.text,COALESCE(a.author,'') AS author,
        (SELECT json_group_array(message_id) FROM interjection_messages WHERE interjection_id=i.id AND accepted=1) AS message_ids
        FROM execution_interjections i LEFT JOIN interjection_authors a ON a.interjection_id=i.id
        WHERE i.execution_id=? AND i.status='pending' ORDER BY i.id""", (execution_id,)):
        message_ids = json.loads(row["message_ids"])
        items.append({"id": row["id"], "text": row["text"], "author": row["author"],
                      **({"message_ids": message_ids} if message_ids else {})})
    return items


def execution_interjections(connection, execution_id, execution_status):
    """Every interjection of one execution in the order the owner sent them."""
    stored = load_texts(connection, "execution", execution_id)
    return [interjection_with_text(row, execution_status, stored) for row in connection.execute(
        """SELECT i.*, (SELECT json_group_array(message_id) FROM interjection_messages
        WHERE interjection_id=i.id AND accepted=1) AS message_ids,
        (SELECT json_group_array(message_id) FROM interjection_messages
        WHERE interjection_id=i.id) AS requested_message_ids,
        EXISTS(SELECT 1 FROM group_interjection_transports g WHERE g.interjection_id=i.id) AS transport_claimed
        FROM execution_interjections i WHERE execution_id=? ORDER BY id""", (execution_id,))]


def interjection_with_text(row, execution_status, metadata):
    """Expose an interjection with translated failure text when it failed."""
    item = public_interjection(row, execution_status)
    if message_ids := json.loads(row["message_ids"]):
        item["message_ids"] = message_ids
        if "requested_message_ids" in row.keys():
            item["requested_message_ids"] = sorted(json.loads(row["requested_message_ids"]))
        item["submission_id"] = row["submission_id"]
    reason = metadata.get(f"interjection_reason:{row['id']}")
    if reason and item["status"] == "failed":
        item["texts"] = {"reason": reason}
        item["reason_text"] = reason
    return item


def observed_host_versions(connection, execution_ids):
    """Find each execution's own version, or the nearest version on its parent turn."""
    ids = list(execution_ids)
    if not ids:
        return []
    # CROSS JOIN forces SQLite to drive from the small CTE and look up member_executions by primary key
    # instead of full-scanning the table to satisfy ORDER BY.
    rows = connection.execute("""WITH RECURSIVE lineage(root,id,depth) AS (
            SELECT value,value,0 FROM json_each(?)
            UNION ALL SELECT l.root,COALESCE(c.execution_id,f.source_id,s.source_id),l.depth+1
            FROM lineage l LEFT JOIN execution_continuations c ON c.next_id=l.id
            LEFT JOIN execution_followups f ON f.execution_id=l.id LEFT JOIN execution_schedules s ON s.execution_id=l.id
            WHERE COALESCE(c.execution_id,f.source_id,s.source_id)<l.id),
        versions AS (SELECT l.root AS execution_id,v.package_version,v.prompt_hash,v.skill_hash,
            ROW_NUMBER() OVER(PARTITION BY l.root ORDER BY l.depth) AS priority
            FROM lineage l JOIN host_execution_versions v ON v.execution_id=l.id)
        SELECT v.execution_id,v.package_version,v.prompt_hash,v.skill_hash,e.model,e.effort
        FROM versions v CROSS JOIN member_executions e ON e.id=v.execution_id WHERE v.priority=1 ORDER BY v.execution_id""",
                              (json.dumps(ids),))
    return [dict(row) for row in rows]


def record_host_execution_version(connection, row, version):
    """Keep the delivery's version once for a host execution."""
    if not isinstance(version, dict):
        raise ValueError(Text("执行版本格式无效"))
    package_version, prompt_hash, skill_hash = version.get("package_version"), version.get("prompt_hash"), version.get("skill_hash")
    if (not isinstance(package_version, str) or not re.fullmatch(r"[0-9A-Za-z.+-]{1,80}", package_version)
            or not isinstance(prompt_hash, str) or not re.fullmatch(r"(?:[a-f0-9]{12})?", prompt_hash)
            or skill_hash is not None and (not isinstance(skill_hash, str) or not re.fullmatch(r"[a-f0-9]{16}", skill_hash))):
        raise ValueError(Text("执行版本格式无效"))
    if connection.execute("SELECT 1 FROM room_members WHERE id=? AND role='host'", (row["member_id"],)).fetchone():
        connection.execute("INSERT OR IGNORE INTO host_execution_versions VALUES (?,?,?,?)",
                           (row["id"], package_version, prompt_hash, skill_hash))


def bump_room_revision(connection, room_id):
    """Invalidate cached room snapshots after a late execution metadata report."""
    connection.execute("UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=?", (room_id,))


def is_detached(connection, execution_id):
    """Whether this execution was explicitly moved to the background."""
    return connection.execute("SELECT 1 FROM detached_executions WHERE execution_id=?", (execution_id,)).fetchone() is not None


def detach_execution(connection, room_id, execution):
    """Release waiters without changing the execution, its requests, or their provenance."""
    execution_id = execution["id"]
    if execution["status"] not in ACTIVE:
        raise FileExistsError(Text("只能将进行中的执行转到后台"))
    requests = connection.execute("""SELECT id,batch_id,purpose FROM member_requests
        WHERE room_id=? AND execution_id=? ORDER BY id""", (room_id, execution_id)).fetchall()
    if any(item["purpose"] == "discuss_host" for item in requests):
        raise FileExistsError(Text("主持人正在安排讨论，转到后台会让讨论停住"))
    inserted = connection.execute("INSERT OR IGNORE INTO detached_executions (execution_id) VALUES (?)", (execution_id,))
    if not inserted.rowcount:
        return
    connection.execute("UPDATE execution_retries SET stopped=1 WHERE execution_id=? AND retry_at>0", (execution_id,))
    turns = discussion.detach_session_requests(connection, execution_id)
    settle_batches(connection, room_id)
    release_recommendations(connection, room_id)
    bump_room_revision(connection, room_id)
    data = {"execution_id": execution_id, "request_ids": [item["id"] for item in requests],
            "batch_ids": sorted({item["batch_id"] for item in requests if item["batch_id"]}),
            "discussion_request_ids": turns, "room_busy": message_queue.room_busy(connection, room_id)}
    connection.execute("INSERT INTO room_events (room_id,at,kind,data) VALUES (?,?,'execution.detached',?)",
                       (room_id, time.time_ns() // 1_000_000, json.dumps(data)))


def execution_action(connection, room_id, execution_id, token, payload, member=None):
    """Runner-side lifecycle: renew, fail, release undelivered work, report how the software was reached, whether a voided one stopped, or observed file changes."""
    begin_write(connection)
    action = payload.get("action")
    duplicate = False
    if member:
        # An external member already authenticated by backend/external_members.py, acting on its own execution.
        pass
    elif action == "fail":
        try:
            require_owner(connection, room_id, token)
        except PermissionError:
            member = require_member(connection, room_id, token)
    else:
        require_owner(connection, room_id, token)
    if enforce_session_limits(connection, room_id):
        connection.commit()
    row = connection.execute("SELECT * FROM member_executions WHERE room_id=? AND id=?", (room_id, execution_id)).fetchone()
    if not row:
        raise LookupError(Text("执行不存在"))
    if member and member["id"] != row["member_id"]:
        raise PermissionError(Text("只能报告自己执行的失败") if action == "fail" else Text("执行编号不属于本成员"))
    observer.reject_host_control(connection, room_id, row["member_id"], payload.get("by_host"))
    now = int(time.time())
    if action == "detach":
        if member:
            raise PermissionError(Text("只有房主可以将执行转到后台"))
        detach_execution(connection, room_id, row)
    elif action == "report":
        # Observed after the process ends, so the execution may already be complete; recorded once. A provisional report
        # (what had changed when the answer arrived, the software still closing its turn) is replaced by that final one.
        provisional = payload.get("provisional") is True
        if "delivered_files" in payload:
            files = validated_delivered_files(payload["delivered_files"])
            if (provisional or row["status"] != "completed" or not row["finished_at"]
                    or execution_delivery(connection, room_id, row)["outcome"] != "accepted"):
                raise FileExistsError("Cannot finalize delivered_files before execution completes")
            if row["delivered_files"] is None:
                connection.execute("UPDATE member_executions SET delivered_files=? WHERE id=?", (files, execution_id))
            elif json.loads(row["delivered_files"]) != payload["delivered_files"]:
                raise FileExistsError("delivered_files already finalized")
        diagnostics = payload.get("diagnostics")
        workspace_only = isinstance(diagnostics, dict) and isinstance(diagnostics.get("workspace_issues"), list)
        if "changes" in payload or ("delivered_files" not in payload and not workspace_only):
            if row["changes"] and (provisional or not row["changes_provisional"]):
                raise FileExistsError(Text("本次执行的改动已记录"))
            changes = changed_files(payload)
            connection.execute("UPDATE member_executions SET changes=?,edited=?,diffs=?,changes_provisional=? WHERE id=?",
                               (json.dumps(changes, ensure_ascii=False), edited_files(payload, changes), file_diffs(payload, changes), int(provisional), execution_id))
            if changes:
                observer.report_changes(connection, room_id, execution_id)
    elif action == "model":
        # What the runner's adapter says this execution ran with: the chosen model on delivery, then the session log's
        # after it ends, so a finished execution may still report. An empty field keeps what was reported before.
        values = {field: payload.get(field, "") for field in ("model", "effort")}
        if any(not isinstance(value, str) for value in values.values()):
            raise ValueError(Text("model 与 effort 须为字符串"))
        if member is None and "host_version" in payload:
            record_host_execution_version(connection, row, payload["host_version"])
        model, effort = (value.strip()[:MAX_MODEL_LENGTH] or row[field] for field, value in values.items())
        if (model, effort) != (row["model"], row["effort"]):
            connection.execute("UPDATE member_executions SET model=?,effort=? WHERE id=?", (model, effort, execution_id))
            bump_room_revision(connection, room_id)
    elif action == "usage":
        # Read from the software after its turn, like the model, so a finished execution may still report.
        record_usage(connection, room_id, row, payload, now)
        if payload.get("turn") is not None:
            bump_room_revision(connection, room_id)
    elif action == "denials":
        # Like file changes, read from the software's output once its process ends; recorded once.
        saved = connection.execute("INSERT OR IGNORE INTO execution_denials (execution_id,room_id,denials) VALUES (?,?,?)",
                                   (execution_id, room_id, json.dumps(denied_actions(payload), ensure_ascii=False)))
        if not saved.rowcount:
            raise FileExistsError(Text("本次执行的拒绝记录已记录"))
    elif action == "segments":
        # The last segments and notes arrive after the member's answer ended the execution; such notes are dated at its end.
        finished = 0 if row["status"] in ACTIVE else (row["finished_at"] or 1)
        notes = renewed_notes(payload)
        save_segments(connection, "free", room_id, execution_id, row["created_at"], finished, payload, optional=bool(notes))
        for note in notes:
            text = incoming_text(note["text"], note.get("text_text"))
            saved = connection.execute("INSERT OR IGNORE INTO execution_notes (execution_id,seq,room_id,text,created_at) VALUES (?,?,?,?,?)",
                                       (execution_id, note["seq"], room_id, str(text), min(now, finished) if finished else now))
            if saved.rowcount:
                save_text(connection, "execution", execution_id, f"note:{note['seq']}", text)
    elif action == "stopped":
        # After a voided execution: whether the runner ended its software, or could not because it works in a window or App.
        if row["status"] != "cancelled":
            raise FileExistsError(Text("只有已作废的执行才报告停止结果"))
        duplicate = record_stop_result(connection, room_id, execution_id, payload.get("result"))
    elif action == "delivery":
        if row["status"] not in (*ACTIVE, "cancelled"):
            raise FileExistsError(Text("执行已结束"))
        # What this delivery can do, as the runner's adapter reported; a retried delivery may differ, so the latest counts.
        if type(payload.get("stoppable")) is not bool or type(payload.get("progress")) is not bool:
            raise ValueError(Text("delivery 须带布尔值 stoppable 与 progress"))
        # Older runners report no `steer` or `resume`; their deliveries take no interjection and no pause.
        if type(payload.get("steer", False)) is not bool or type(payload.get("resume", False)) is not bool:
            raise ValueError(Text("delivery 的 steer 与 resume 须为布尔值"))
        connection.execute("""INSERT INTO execution_capabilities (execution_id,room_id,stoppable,progress,steer,resume,group_owner_context) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(execution_id) DO UPDATE SET stoppable=excluded.stoppable,progress=excluded.progress,steer=excluded.steer,
            resume=excluded.resume,group_owner_context=MAX(group_owner_context,excluded.group_owner_context)""",
                           (execution_id, room_id, int(payload["stoppable"]), int(payload["progress"]),
                            int(payload.get("steer", False)), int(payload.get("resume", False)),
                            int(payload.get("group_owner_context") is True)))
    elif action == "background_tasks":
        # The latest list replaces the earlier one; it may arrive just after the execution ended, with the final states.
        tasks = checked_background_tasks(payload)
        connection.execute("""INSERT INTO execution_background_tasks (execution_id,room_id,tasks,updated_at) VALUES (?,?,?,?)
            ON CONFLICT(execution_id) DO UPDATE SET tasks=excluded.tasks,updated_at=excluded.updated_at""",
                           (execution_id, room_id, json.dumps(tasks, ensure_ascii=False), now))
    elif action == "claim_group_interjection":
        return claim_group_interjection_transport(connection, row, payload.get("interjection_id"), now)
    elif action == "interjection":
        # The runner's report on one interjection: it reached the software, or why it could not; a repeated report changes nothing.
        record_interjection_result(connection, room_id, execution_id, payload, now)
    elif action == "retry":
        quota = quota_failure(connection, execution_id)
        signed_out = failure_class_of(connection, execution_id) == "auth"
        retry_failed(connection, room_id, row)
        connection.execute("DELETE FROM execution_failures WHERE execution_id=?", (execution_id,))
    elif row["status"] not in ACTIVE:
        raise FileExistsError(Text("执行已结束"))
    elif action == "renew":
        # No time limit on one execution: it runs while the runner keeps renewing.
        if lease_expired(row["lease_until"], now):
            raise FileExistsError(Text("执行租约已到期，不能续租"))
        record_renewal(now)
        # Older runners renew without activity; the last reported one is kept.
        activity, activity_at = renewed_activity(payload, row, now) if "activity" in payload else (row["activity"], row["activity_at"])
        notes = renewed_notes(payload)
        connection.execute("UPDATE member_executions SET lease_until=?,activity=?,activity_at=? WHERE id=?",
                           (now + LEASE_SECONDS, activity, activity_at, execution_id))
        for note in notes:
            text = incoming_text(note["text"], note.get("text_text"))
            saved = connection.execute("INSERT OR IGNORE INTO execution_notes (execution_id,seq,room_id,text,created_at) VALUES (?,?,?,?,?)",
                                       (execution_id, note["seq"], room_id, str(text), now))
            if saved.rowcount:
                save_text(connection, "execution", execution_id, f"note:{note['seq']}", text)
    elif action == "pause":
        # The owner's pause from the private chat: the runner stops the software's turn, the execution stays live and
        # resumes in the same session with the owner's next line. Ending the turn is the member's interrupt instead.
        capability = connection.execute("SELECT resume FROM execution_capabilities WHERE execution_id=?", (execution_id,)).fetchone()
        if not capability or not capability["resume"]:
            raise FileExistsError(Text("这位成员的接入方式不能暂停后接着做；要结束这次执行请用停止"))
        if not row["paused_at"]:
            connection.execute("UPDATE member_executions SET paused_at=? WHERE id=?", (now, execution_id))
    elif action == "resume":
        # The runner resumed the paused turn in the same session.
        connection.execute("UPDATE member_executions SET paused_at=0 WHERE id=?", (execution_id,))
    elif action == "interject":
        interjection = add_interjection(connection, room_id, row, payload, now)
        detail = execution_detail(connection, connection.execute("SELECT * FROM member_executions WHERE id=?", (execution_id,)).fetchone())
        return {**detail, "interjection": interjection}
    elif action == "retry_wait":
        # A manual member's session refused the delivery: the runner keeps the execution and delivers again at retry_at.
        attempt, retry_at = payload.get("attempt"), payload.get("retry_at")
        reason = incoming_text(payload.get("reason"), payload.get("reason_text"))
        if message_queue.background_requests(connection, room_id, execution_id):
            finish_execution(connection, execution_id, "failed", reason or Text("执行失败"), "failed")
            settle_batches(connection, room_id)
            return execution_detail(connection, connection.execute("SELECT * FROM member_executions WHERE id=?", (execution_id,)).fetchone())
        if (type(attempt) is not int or not 1 <= attempt <= MAX_RETRIES or type(retry_at) is not int or retry_at <= 0
                or not isinstance(reason, str) or not 0 < len(reason) <= MAX_RETRY_REASON):
            raise ValueError(Text("retry_wait 须带 attempt（1–{max_retries}）、秒级 retry_at 与 reason（最多 {max_retry_reason} 字）", max_retries=MAX_RETRIES, max_retry_reason=MAX_RETRY_REASON))
        connection.execute("""INSERT INTO execution_retries (execution_id,room_id,attempt,retry_at,reason,stopped) VALUES (?,?,?,?,?,0)
            ON CONFLICT(execution_id) DO UPDATE SET attempt=excluded.attempt,retry_at=excluded.retry_at,reason=excluded.reason,stopped=0""",
                           (execution_id, room_id, attempt, retry_at, reason))
        save_text(connection, "execution", execution_id, "retry_reason", reason)
    elif action == "retry_start":
        connection.execute("UPDATE execution_retries SET retry_at=0 WHERE execution_id=?", (execution_id,))
    elif action in ("retry_now", "retry_stop"):
        # The owner's answer to a waiting retry: deliver now, or stop so the runner fails the execution.
        change = "retry_at=?" if action == "retry_now" else "stopped=1"
        updated = connection.execute(f"UPDATE execution_retries SET {change} WHERE execution_id=? AND retry_at>0 AND stopped=0",
                                     ((now, execution_id) if action == "retry_now" else (execution_id,)))
        if not updated.rowcount:
            raise FileExistsError(Text("本次执行没有在等待自动重试"))
    elif action == "reject_review":
        request = connection.execute("""SELECT r.id FROM member_requests r JOIN review_plans p ON p.review_batch_id=r.message_id AND p.reviewer_id=r.member_id
            WHERE r.execution_id=? AND r.status='delivering' AND r.purpose='ask'""", (execution_id,)).fetchall()
        count = connection.execute("SELECT COUNT(*) FROM member_requests WHERE execution_id=? AND status='delivering'", (execution_id,)).fetchone()[0]
        if len(request) != 1 or count != 1 or not isinstance(payload.get("reason"), str) or not payload["reason"].strip():
            raise ValueError(Text("reject_review 只用于单个评审执行，须说明拒绝原因"))
        reason = incoming_text(payload["reason"], payload.get("reason_text"))
        finish_execution(connection, execution_id, "cancelled", Text("评审未投递：{reason}", reason=str(reason)[:400]), "cancelled")
        settle_batches(connection, room_id)
    elif action == "fail":
        reason = incoming_text(payload.get("reason") or "执行失败", payload.get("reason_text"))
        record_failure_class(connection, room_id, execution_id, payload)
        finish_execution(connection, execution_id, "failed", reason, "failed")
        settle_batches(connection, room_id)
    elif action == "quiet":
        # A program notice (failure reminder, timed check, hand-back) with nothing to handle ends without a message; so
        # does a follow-up whose turn brought nothing to say (the program opened it, nobody asked for an answer).
        purposes = {item[0] for item in connection.execute(
            "SELECT purpose FROM member_requests WHERE execution_id=? AND status='delivering'", (execution_id,))}
        if not purposes or not purposes <= {"notice", "followup", "scheduled"}:
            raise ValueError(Text("只有只带程序通知、续报或定时回报的执行可以不回答就结束"))
        connection.execute("""INSERT OR IGNORE INTO stored_texts(owner,owner_id,field,template,params)
            SELECT t.owner,t.owner_id,'quiet',t.template,t.params FROM stored_texts t
            JOIN member_requests r ON r.message_id=t.owner_id
            WHERE t.owner='message' AND t.field='trigger' AND t.template='steward_proactive'
              AND r.execution_id=? AND r.status='delivering' AND r.answer_id IS NULL""", (execution_id,))
        finish_execution(connection, execution_id, "completed", Text("后台回报这一轮没有交来新内容，未发消息") if "followup" in purposes
                         else Text("定时这一轮没有需要处理的事，未发消息") if "scheduled" in purposes
                         else Text("没有需要处理的事，未发消息"), "completed")
        settle_batches(connection, room_id)
    elif action == "release":
        # Only for proven non-delivery: the requests return to the queue unchanged.
        reason = incoming_text(payload.get("reason") or "未送达", payload.get("reason_text"))
        if message_queue.background_requests(connection, room_id, execution_id):
            finish_execution(connection, execution_id, "failed", reason, "failed")
            settle_batches(connection, room_id)
        else:
            finish_execution(connection, execution_id, "cancelled", reason, "pending")
    else:
        raise ValueError(Text("action 须为 renew、fail、release、report、segments、interject、interjection、retry_wait、retry_start、retry_now、retry_stop 或 retry"))
    if action != "fail" or not member:
        record_diagnostics(connection, execution_id, payload, time.time_ns() // 1_000_000)
    detail = execution_detail(connection, connection.execute("SELECT * FROM member_executions WHERE id=?", (execution_id,)).fetchone())
    if action == "retry" and quota:
        # Retrying a usage-limit failure is allowed (the owner may know the quota is back) but likely fails again before the reset.
        warning = Text("这次执行因额度用尽失败（重置时间：{resets}）；额度重置前重试多半仍会失败，可改派其他成员。", resets=quota["resets"]) \
            if quota["resets"] else Text("这次执行因额度用尽失败（重置时间未知）；额度重置前重试多半仍会失败，可改派其他成员。")
        return {**detail, "warning": warning, "warning_text": text_payload(warning)}
    if action == "retry" and signed_out:
        warning = Text("这次执行因登录失效失败；用户在本机重新登录该软件之前，重试仍会失败。")
        return {**detail, "warning": warning, "warning_text": text_payload(warning)}
    return {**detail, "duplicate": duplicate} if action == "stopped" else detail


def record_failure_class(connection, room_id, execution_id, payload):
    """Keep an explicitly supported adapter failure class; only quota carries reset times."""
    if payload.get("failure_class") is None:
        return
    reset_at = payload.get("reset_at", 0)
    if payload["failure_class"] in ("auth", "output_truncated", "compaction_failed", "policy_blocked", "region_blocked"):
        connection.execute("""INSERT OR REPLACE INTO execution_failures (execution_id,room_id,failure_class,resets,failed_at,reset_at)
            VALUES (?,?,?,?,?,0)""", (execution_id, room_id, payload["failure_class"], "", int(time.time())))
        return
    if payload["failure_class"] != "quota" or not isinstance(payload.get("resets", ""), str) or type(reset_at) is not int:
        raise ValueError(Text("failure_class 只能为 quota、auth、output_truncated、compaction_failed、policy_blocked 或 region_blocked，resets 须为文字，reset_at 须为整数秒"))
    now = int(time.time())
    # A reset already past or implausibly far is the adapter misreading the text: hold for the fixed time instead.
    reset_at = reset_at if now < reset_at <= now + MAX_QUOTA_HOLD_SECONDS else 0
    connection.execute("""INSERT OR REPLACE INTO execution_failures (execution_id,room_id,failure_class,resets,failed_at,reset_at)
        VALUES (?,?,?,?,?,?)""", (execution_id, room_id, "quota", payload.get("resets", "")[:MAX_RESETS_TEXT], now, reset_at))


def retry_failed(connection, room_id, execution):
    """Owner retry of a failed execution: its requests go back to the same member's queue and the runner delivers them anew.

    The failed execution stays as history but no longer carries the requests, so a second retry is refused. A host batch
    that failed as a whole reopens and its chain resumes, so the host still gets the answer back; a relay stopped at that
    step runs again and passes the answer on.
    """
    if execution["status"] != "failed":
        raise FileExistsError(Text("只有失败的执行可以重试"))
    if observer.is_observation_answer(connection, execution["id"]) or message_queue.background_requests(connection, room_id, execution["id"]):
        raise FileExistsError(Text("后台执行失败后不重试，请按需另派任务"))
    requests = connection.execute("""SELECT id,batch_id,chain_id FROM member_requests r WHERE execution_id=? AND status='failed'
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=r.message_id)
        AND NOT EXISTS(SELECT 1 FROM session_requests s WHERE s.member_request_id=r.id)""", (execution["id"],)).fetchall()
    if not requests:
        raise FileExistsError(Text("这次执行没有可重试的请求：已重试过，或是讨论发言（由主持人重新安排）"))
    if not connection.execute("SELECT 1 FROM room_members WHERE id=? AND status='active'", (execution["member_id"],)).fetchone():
        raise FileExistsError(Text("该成员已离开或暂离，无法重试"))
    now = int(time.time())
    connection.executemany("INSERT OR IGNORE INTO retried_requests (execution_id,request_id,retried_at) VALUES (?,?,?)",
                           [(execution["id"], request["id"], now) for request in requests])
    connection.execute(f"UPDATE member_requests SET status='pending',execution_id=NULL WHERE id IN ({','.join('?' * len(requests))})",
                       [request["id"] for request in requests])
    reopen_batches(connection, room_id, requests)
    # Work handed out again under a goal: when it ends and the room is idle, the host is woken to carry on.
    connection.execute("UPDATE room_goals SET armed=1 WHERE room_id=? AND status='active'", (room_id,))


def revive_failed(connection, room_id, execution):
    """Take a late answer to an execution the runner failed, as long as nobody acted on that failure since.

    The runner fails an execution when it sees the software's turn end with no answer; an answer arriving afterwards
    shows that judgement was wrong (e.g. the turn waited on a background agent). Its requests still marked failed and
    not retried make the execution live again inside the caller's transaction, so the answer then completes it as usual.
    A stopped, withdrawn or rewound execution is cancelled, not failed, and is never revived.

    Returns:
        The live execution row, or None when the failure was already retried, was a discussion turn, or the member
        already has another live execution (one live execution per member).
    """
    if execution["status"] != "failed":
        return None
    if observer.is_observation_answer(connection, execution["id"]) != (execution["member_id"] == observer.seat_id(connection, room_id)):
        return None
    if connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND id<>? AND status IN ('dispatched','started')",
                          (execution["member_id"], execution["id"])).fetchone():
        return None
    if connection.execute("""SELECT 1 FROM member_requests r JOIN message_withdrawals w ON w.message_id=r.message_id
        WHERE r.execution_id=?""", (execution["id"],)).fetchone():
        return None
    requests = connection.execute(f"""SELECT id,batch_id,chain_id FROM member_requests r WHERE execution_id=? AND status='failed'
        AND ({DETACHED_SQL} OR NOT EXISTS(SELECT 1 FROM session_requests s WHERE s.member_request_id=r.id))""", (execution["id"],)).fetchall()
    if not requests:
        return None
    connection.execute(f"UPDATE member_requests SET status='delivering' WHERE id IN ({','.join('?' * len(requests))})",
                       [request["id"] for request in requests])
    connection.execute("UPDATE member_executions SET status='started',lease_until=? WHERE id=?",
                       (int(time.time()) + LEASE_SECONDS, execution["id"]))
    if not is_detached(connection, execution["id"]):
        reopen_batches(connection, room_id, requests)
    return connection.execute("SELECT * FROM member_executions WHERE id=?", (execution["id"],)).fetchone()


def reopen_batches(connection, room_id, requests):
    """Reopen what a failure closed for these requests: the batch, an all-failed chain, a relay stopped at that step."""
    for request in requests:
        batch_id, chain_id = request["batch_id"], request["chain_id"]
        # The batch settles again however the retry ends, so its outcome reaches the host even when other members of it
        # had already finished (COVERAGE 3②: a retry that failed again used to tell nobody).
        if batch_id:
            connection.execute("UPDATE free_batches SET settled=0 WHERE room_id=? AND batch_id=?", (room_id, batch_id))
        # A relay step stopped by one failed member of its group resumes too: the others' answers wait for this one.
        # So does a batch whose review still waits: its hand-back must open again once the retried member delivers.
        if batch_id and (not connection.execute(
                "SELECT 1 FROM member_requests WHERE room_id=? AND batch_id=? AND status='completed'", (room_id, batch_id)).fetchone()
                or connection.execute("SELECT 1 FROM free_sequences WHERE room_id=? AND batch_id=? AND status='stopped'",
                                      (room_id, batch_id)).fetchone()
                or connection.execute("SELECT 1 FROM review_plans WHERE room_id=? AND batch_id=? AND status='pending'",
                                      (room_id, batch_id)).fetchone()):
            connection.execute("DELETE FROM free_chains WHERE room_id=? AND chain_id=? AND reason='all_failed'", (room_id, chain_id))
            connection.execute("UPDATE free_sequences SET status='running' WHERE room_id=? AND batch_id=? AND status='stopped'",
                               (room_id, batch_id))


def owned_member(connection, room_id, member_id, token):
    """Read one member after proving the owner's credential."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    member = connection.execute("SELECT * FROM room_members WHERE room_id=? AND id=?", (room_id, member_id)).fetchone()
    if not member or member["status"] == "removed":
        raise LookupError(Text("成员不存在"))
    return member


def interrupt_member(connection, room_id, member_id, token, by_host=""):
    """Owner stop: void the live execution; requests that arrived meanwhile stay queued for the member's next turn.

    `by_host` names the host when it stopped the member through host-control, so the result says who did it.
    """
    owned_member(connection, room_id, member_id, token)
    observer.reject_host_control(connection, room_id, member_id, by_host)
    pause_queue(connection, room_id)
    reason = Text("主持人 {host} 打断", host=by_host) if by_host else Text(OWNER_INTERRUPT_RESULT)
    if not by_host:
        record_dispatch_intervention(connection, room_id, "stop",
                                     "member_id=? AND status='delivering' AND execution_id IN ("
                                     "SELECT id FROM member_executions WHERE member_id=? AND status IN ('dispatched','started'))",
                                     (member_id, member_id))
    stop_member_work(connection, member_id, reason, "user_stop", keep_pending=True)
    if not by_host:
        connection.execute("INSERT OR REPLACE INTO member_schedule_stops (member_id,stopped_at) VALUES (?,?)",
                           (member_id, int(time.time() * 1000)))
    settle_batches(connection, room_id)
    return free_view(connection, room_id)


QUEUE_RESTART_RESULT = "已打断：你立即发送了新消息，它会连同这条一起处理"
# The original request records who assigned the work, even after the room changes host.
INTERJECTION_PARENT_SQL = """(parent.author='用户' OR
    (parent.author NOT IN ('', '系统') AND parent.source<>'notice'
     AND original.created_by='host' AND original.purpose='ask'
     AND NOT EXISTS(SELECT 1 FROM free_sequences s, json_each(s.steps) step
         WHERE s.room_id=parent.room_id AND s.message_id<>parent.id AND json_extract(step.value,'$[2]')=parent.id)))"""


def interrupt_for_message(connection, room_id, message_id):
    """The owner's "send now" of a queued message to members still at work (user 2026-11-23, #7819): a member whose
    software takes an interjection hears of it in its running turn, which then also answers it; any other is
    interrupted and takes it, with the interrupted work, next.

    The interjection only points at the message (red line 6); the request joins the running execution, so the answer
    that ends the turn closes it. Members whose software can neither take an interjection nor stop are left alone:
    voiding their turn would only discard its answer. Unlike the owner's stop, the rest of the queue is not paused.

    Raises:
        FileExistsError: a recipient is busy and can neither be interjected nor stopped; the caller keeps the message queued.
    """
    busy = connection.execute("""SELECT r.id AS request_id, r.member_id, m.name, c.stoppable, c.steer, c.resume, e.id AS execution_id,
        (SELECT COUNT(*) FROM execution_interjections i WHERE i.execution_id=e.id) AS interjections FROM member_requests r
        JOIN room_members m ON m.id=r.member_id
        JOIN member_executions e ON e.member_id=r.member_id AND e.status IN ('dispatched','started')
        LEFT JOIN execution_capabilities c ON c.execution_id=e.id
        WHERE r.room_id=? AND r.message_id=? AND r.status='pending'""", (room_id, message_id)).fetchall()
    steerable = [row for row in busy if (row["steer"] or row["resume"]) and row["interjections"] < MAX_INTERJECTIONS]
    stopped = [row for row in busy if row not in steerable]
    blocked = [row["name"] for row in stopped if row["stoppable"] == 0]
    if blocked:
        raise FileExistsError(Text("{value1} 正在执行且无法打断，这条消息继续排队，等它答完后发送", value1='、'.join(blocked)))
    now = int(time.time())
    source = connection.execute("""SELECT r.title FROM message_relays m JOIN rooms r ON r.id=m.source_room_id
        WHERE m.message_id=?""", (message_id,)).fetchone()
    notice = (Text("房间「{room}」的主持人刚发来消息 #{message_id}，请先读原文。", room=source[0], message_id=message_id)
              if source else Text("用户刚发来消息 #{message_id}，请先读原文，在这一轮的回答里一并处理。", message_id=message_id))
    for row in steerable:
        execution = connection.execute("SELECT * FROM member_executions WHERE id=?", (row["execution_id"],)).fetchone()
        add_interjection(connection, room_id, execution, {"text": str(notice),
                                                          "submission_id": f"queue-{message_id}-{row['member_id']}"}, now)
        connection.execute("UPDATE member_requests SET status='delivering',execution_id=? WHERE id=?", (row["execution_id"], row["request_id"]))
    for row in stopped:
        stop_member_work(connection, row["member_id"], notice if source else Text(QUEUE_RESTART_RESULT), "user_stop", keep_pending=True, requeue=True)
        if not source:
            connection.execute(f"""INSERT OR IGNORE INTO restarted_message_parents(request_id,parent_message_id)
                SELECT ?,MIN(parent.id) FROM retried_requests old JOIN member_requests original ON original.id=old.request_id
                JOIN messages parent ON parent.id=original.message_id AND {INTERJECTION_PARENT_SQL}
                WHERE old.execution_id=? AND original.room_id=? AND parent.id<? HAVING COUNT(*)>0""",
                (row["request_id"], row["execution_id"], room_id, message_id))
    if stopped:
        settle_batches(connection, room_id)
    return bool(busy)


def withdrawals(connection, room_id):
    """The room's taken-back messages by id, so the page keeps them in place while AI readers skip them."""
    return [{key: value for key, value in dict(row).items() if value is not None} for row in connection.execute(
        """SELECT w.message_id,w.kind,g.label AS author_label FROM message_withdrawal_rooms r
        JOIN message_withdrawals w ON w.message_id=r.message_id
        LEFT JOIN guest_message_sources s ON s.message_id=r.message_id
        LEFT JOIN room_guest_visits g ON g.guest_id=s.guest_id WHERE r.room_id=? ORDER BY r.message_id""", (room_id,))]


def owner_message(connection, room_id, message_id):
    """One visible message of the user in a free room without an open discussion, which a retract or rewind may take back."""
    row = connection.execute("SELECT * FROM messages WHERE room_id=? AND id=?", (room_id, message_id)).fetchone()
    if not row:
        raise LookupError(Text("消息不存在"))
    if row["author"] != "用户" or connection.execute("SELECT 1 FROM message_relays WHERE message_id=?", (message_id,)).fetchone():
        raise ValueError(Text("只能撤回或编辑用户自己的消息"))
    if connection.execute("SELECT 1 FROM room_directory WHERE room_id=? AND archived=1", (room_id,)).fetchone():
        raise ValueError(Text("房间已存档；恢复后才能撤回或编辑"))
    if discussion.blocks_message_change(connection, room_id, message_id):
        raise FileExistsError(Text("讨论进行中，或这条消息之后开启过讨论，不能撤回或编辑"))
    return row


def retract_message(connection, room_id, message_id, token):
    """Owner takes back a message no member began to handle: its queued requests end and AI readers no longer see it.

    Bound to one known message, so it takes no revision; a message any member started, answered or failed is refused.
    A member working on an earlier message may still have read it, which the room cannot know.

    Returns:
        `{"message_id", "text", "duplicate"}`; the text lets the page put it back in the input for editing.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    message = owner_message(connection, room_id, message_id)
    if connection.execute("SELECT 1 FROM message_withdrawals WHERE message_id=?", (message_id,)).fetchone():
        return {"message_id": message_id, "text": message["text"], "duplicate": True}
    if connection.execute("SELECT 1 FROM member_requests WHERE message_id=? AND status IN ('delivering','completed','failed')", (message_id,)).fetchone():
        raise FileExistsError(Text("已有成员开始处理这条消息，不能撤回；可以编辑这条消息回退到它之前"))
    if connection.execute("SELECT 1 FROM execution_proposals WHERE message_id=? AND status IN ('applying','reverting')",
                          (message_id,)).fetchone():
        raise FileExistsError(Text("提案状态已变化或文件正在还原，请重新读取提案"))
    record_dispatch_intervention(connection, room_id, "retract", "message_id=?", (message_id,))
    connection.execute("UPDATE member_requests SET status='cancelled' WHERE message_id=? AND status='pending'", (message_id,))
    connection.execute("DELETE FROM free_queue WHERE message_id=?", (message_id,))
    connection.execute("INSERT INTO message_withdrawals (message_id,kind,created_at) VALUES (?,'retracted',?)", (message_id, int(time.time())))
    settle_batches(connection, room_id)
    return {"message_id": message_id, "text": message["text"], "duplicate": False}


# Executions a rewind takes back: any touching a message from the rewind point on, and any still running.
REWOUND_EXECUTIONS = """SELECT e.id,e.member_id,m.access FROM member_executions e JOIN room_members m ON m.id=e.member_id
    WHERE e.room_id=? AND (e.status IN ('dispatched','started')
    OR EXISTS(SELECT 1 FROM member_requests r WHERE r.execution_id=e.id AND (r.message_id>=? OR r.answer_id>=?))) ORDER BY e.id"""


def rewind_plan(connection, room_id, message_id):
    """What rewinding to just before a message takes back, and a revision of the state it was read from.

    Each member reports what happens to its session: `cut` (the runner cuts it before the first taken-back execution),
    `fresh` (its context is rebuilt each time), `unchanged` (no taken-back execution) or `kept` (manual members,
    and software the runner reported it cannot cut, keep what they saw). The runner reports each member's effect from its
    adapter (`member_capabilities`); a member without a report is kept.
    """
    owner_message(connection, room_id, message_id)
    if connection.execute("SELECT 1 FROM message_withdrawals WHERE message_id=?", (message_id,)).fetchone():
        raise FileExistsError(Text("这条消息已被撤回或回退"))
    executions, local_file_executions = {}, set()
    for row in connection.execute(REWOUND_EXECUTIONS, (room_id, message_id, message_id)):
        executions.setdefault(row["member_id"], []).append(row["id"])
        if row["access"] != "external":
            local_file_executions.add(row["id"])
    members = []
    for row in connection.execute("""SELECT m.id,m.name,m.access,(SELECT rewind FROM member_capabilities c WHERE c.member_id=m.id) AS rewind
        FROM room_members m WHERE m.room_id=? AND m.status<>'removed' ORDER BY m.id""", (room_id,)):
        taken = executions.get(row["id"], [])
        effect = row["rewind"] if row["access"] == "runner" else "kept"
        session = "kept" if effect in (None, "kept") else "unchanged" if not taken else effect
        members.append({"id": row["id"], "name": row["name"], "executions": taken, "session": session})
    count = connection.execute("""SELECT COUNT(*) FROM messages m WHERE m.room_id=? AND m.id>=?
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)""", (room_id, message_id)).fetchone()[0]
    latest = connection.execute("SELECT COALESCE(MAX(id),0) FROM messages WHERE room_id=?", (room_id,)).fetchone()[0]
    proposals = list(connection.execute("""SELECT p.execution_id,p.status,p.proposal_revision FROM execution_proposals p
        JOIN member_executions e ON e.id=p.execution_id WHERE e.room_id=? AND
        (p.message_id>=? OR p.execution_id IN (SELECT value FROM json_each(?))) ORDER BY p.execution_id""",
        (room_id, message_id, json.dumps([item for group in executions.values() for item in group]))))
    # External turns only touch the host worktree through applied proposals, never local checkpoints.
    execution_ids = sorted(local_file_executions | {row["execution_id"] for row in proposals if row["status"] == "applied"})
    state = json.dumps([message_id, latest, count, members, execution_ids,
                        [[row["execution_id"], row["proposal_revision"]] for row in proposals]])
    return {"message_id": message_id, "messages": count, "members": members,
            "restore_files": False, "execution_ids": execution_ids, "restore_result": None,
            "revision": hashlib.sha256(state.encode("utf-8")).hexdigest()[:12]}


def rewind_room(connection, room_id, token, payload):
    """Owner returns the room to just before one of its messages, as editing that message does.

    Read the plan first (`GET rewind?message_id=`) and send its revision: a missing revision is refused and a changed
    one conflicts. The message and everything after it stay on the page but leave AI reads; running work stops, open
    requests on them end, members read again from before the message, and each runner member's session is cut before
    its first taken-back execution when it next works. The runner can restore files only if explicitly requested.
    """
    require_owner(connection, room_id, token)
    begin_write(connection)
    message_id = payload.get("message_id")
    if type(message_id) is not int:
        raise ValueError(Text("须提供要回退到其之前的消息编号 message_id"))
    if payload.get("revision") is None:
        raise ValueError(Text("回退前须先读取回退计划（GET rewind?message_id=），并带上其 revision"))
    restore_files = payload.get("restore_files", False)
    if type(restore_files) is not bool:
        raise ValueError(Text("restore_files 须为布尔值"))
    plan = rewind_plan(connection, room_id, message_id)
    if payload["revision"] != plan["revision"]:
        raise FileExistsError(Text("房间已有新的消息或执行，请重新读取回退计划后再确认"))
    if connection.execute(f"""{PROPOSAL_SELECT} WHERE e.room_id=? AND p.status IN ('applying','reverting') LIMIT 1""",
                          (room_id,)).fetchone():
        raise FileExistsError(Text("有提案的应用或撤销未完成，请先恢复该操作"))
    record_dispatch_intervention(connection, room_id, "rewind",
                                 "message_id>=? OR answer_id>=? OR execution_id IN ("
                                 "SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started'))",
                                 (message_id, message_id, room_id))
    now = int(time.time())
    for row in connection.execute("SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started')", (room_id,)).fetchall():
        finish_execution(connection, row["id"], "cancelled", Text(OWNER_REWIND_RESULT), "cancelled", "user_stop")
    record_cancel_reasons(connection, "room_id=? AND message_id>=? AND status IN ('pending','failed')", (room_id, message_id), "user_stop")
    connection.execute("UPDATE member_requests SET status='cancelled' WHERE room_id=? AND message_id>=? AND status IN ('pending','failed')", (room_id, message_id))
    connection.execute("DELETE FROM free_queue WHERE room_id=? AND message_id>=?", (room_id, message_id))
    # Batches of taken-back dispatches never hand back, and a dispatch the round limit held from them is never sent.
    connection.execute("UPDATE free_batches SET settled=1 WHERE room_id=? AND batch_id>=?", (room_id, message_id))
    connection.execute("""UPDATE free_sequences SET status='stopped' WHERE room_id=? AND status IN ('running','checkpoint')
        AND (batch_id>=? OR message_id>=?)""", (room_id, message_id, message_id))
    connection.execute("""UPDATE free_chain_holds SET message_id=0,host_id=0,names='[]',handoff=0,asked_rounds=0,asked_reason=''
        WHERE room_id=? AND message_id>=?""", (room_id, message_id))
    connection.execute("""INSERT INTO message_withdrawals (message_id,kind,created_at) SELECT id,'rewound',? FROM messages m
        WHERE m.room_id=? AND m.id>=? AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)""", (now, room_id, message_id))
    connection.execute("UPDATE room_members SET read_until=MIN(read_until,?) WHERE room_id=?", (message_id - 1, room_id))
    cuts = {str(member["id"]): member["executions"] for member in plan["members"] if member["session"] == "cut"}
    restore_executions = plan["execution_ids"] if restore_files else []
    cursor = connection.execute("""INSERT INTO room_rewinds (room_id,message_id,cuts,created_at,restore_files,restore_executions)
        VALUES (?,?,?,?,?,?)""", (room_id, message_id, json.dumps(cuts), now, int(restore_files), json.dumps(restore_executions)))
    if not restore_files:
        revert_rewound_proposals(connection, room_id, json.dumps(plan["execution_ids"]))
    settle_batches(connection, room_id)
    return {"rewind_id": cursor.lastrowid, **plan, "restore_files": restore_files}


PENDING_FILE_REWIND = "room_id=? AND restore_files=1 AND restore_result IS NULL AND restore_executions<>'[]'"
REWIND_RESULT_LIST_LIMIT = 100


def pending_file_rewinds(connection, room_id):
    """List opt-in file restore jobs for the room runner, in rewind order, until a result is recorded."""
    rows = connection.execute(f"""
        SELECT r.id,r.restore_executions,(SELECT json_group_array(e.id)
            FROM json_each(r.restore_executions) j JOIN member_executions e ON e.id=j.value AND e.room_id=r.room_id
            LEFT JOIN execution_capabilities c ON c.execution_id=e.id
            WHERE e.status='cancelled' AND COALESCE(c.stop_result,'')<>'stopped') AS unconfirmed_stops
        FROM room_rewinds r WHERE {PENDING_FILE_REWIND} ORDER BY r.id""", (room_id,))
    jobs = []
    for row in rows:
        job = {"rewind_id": row["id"], "execution_ids": json.loads(row["restore_executions"]),
               "unconfirmed_stops": json.loads(row["unconfirmed_stops"])}
        proposals = [rewind_proposal(patch) for patch in rewound_proposals(connection, room_id, row["restore_executions"])]
        if proposals:
            job["proposals"] = proposals
        jobs.append(job)
    return jobs


def rewound_proposals(connection, room_id, execution_ids):
    """Read applied patches in reverse physical apply order, independent of execution creation."""
    return connection.execute(f"""{PROPOSAL_SELECT} WHERE e.room_id=? AND p.status='applied'
        AND p.execution_id IN (SELECT value FROM json_each(?)) ORDER BY p.applied_seq DESC""",
        (room_id, execution_ids))


def rewind_proposal(row):
    """Send the private reversion instructions only through the owner's inbox."""
    return {**{key: row[key] for key in ("execution_id", "applied_seq", "target_directory", "patch_sha256")},
            "files": json.loads(row["files"])}


def revert_rewound_proposals(connection, room_id, execution_ids):
    """Close the applied proposals covered by a completed or conversation-only rewind."""
    for row in rewound_proposals(connection, room_id, execution_ids).fetchall():
        record_proposal_status(connection, row, "reverted")


def rewind_result_item(kind, item, execution_ids):
    """Accept only relative paths, known execution IDs, and machine-readable reasons."""
    keys = {"path"} if kind == "restored" else {"path", "reason"} if kind == "skipped_modified" else {"execution_id", "reason"}
    if not isinstance(item, dict) or item.keys() != keys:
        return False
    if "execution_id" in keys and (type(item["execution_id"]) is not int or item["execution_id"] not in execution_ids):
        return False
    if "reason" in keys and not (isinstance(item["reason"], str) and re.fullmatch(r"[a-z_]{1,64}", item["reason"])):
        return False
    if "path" not in keys:
        return True
    path = item["path"]
    return (isinstance(path, str) and 0 < len(path) <= 512 and not re.search(r"[\x00-\x1f\\:]", path)
            and all(part not in ("", ".", "..") for part in path.split("/")))


def normalize_rewind_result(result, execution_ids):
    """Bound the detail retained for each category while preserving actual totals."""
    kinds = ("restored", "skipped_modified", "skipped_untracked")
    error = Text("文件还原结果须包含各类计数及不含本机绝对路径的明细")
    if not isinstance(result, dict) or result.keys() != set(kinds) | {"counts"}:
        raise ValueError(error)
    counts = result["counts"]
    if not isinstance(counts, dict) or counts.keys() != set(kinds):
        raise ValueError(error)
    for kind in kinds:
        items, count = result[kind], counts[kind]
        if (not isinstance(items, list) or len(items) > REWIND_RESULT_LIST_LIMIT or type(count) is not int
                or not len(items) <= count <= 1_000_000
                or not all(rewind_result_item(kind, item, execution_ids) for item in items)):
            raise ValueError(error)
    return json.dumps(result, ensure_ascii=False, sort_keys=True)


def file_rewind_result(connection, room_id, rewind_id, token, payload=None):
    """Read or idempotently record the result of one owner-authorized file restore."""
    require_owner(connection, room_id, token)
    if payload is not None:
        begin_write(connection)
    row = connection.execute("""SELECT restore_executions,restore_result FROM room_rewinds
        WHERE room_id=? AND id=? AND restore_files=1 AND restore_executions<>'[]'""", (room_id, rewind_id)).fetchone()
    if not row:
        raise LookupError(Text("文件还原请求不存在"))
    previous = row["restore_result"]
    if payload is None:
        return {"rewind_id": rewind_id, "restore_result": json.loads(previous) if previous else None}
    result = normalize_rewind_result(payload.get("restore_result"), set(json.loads(row["restore_executions"])))
    if previous and previous != result:
        raise FileExistsError(Text("此文件还原请求已记录不同结果"))
    if previous is None:
        connection.execute("UPDATE room_rewinds SET restore_result=? WHERE room_id=? AND id=?", (result, room_id, rewind_id))
        revert_rewound_proposals(connection, room_id, row["restore_executions"])
        bump_room_revision(connection, room_id)
    return {"rewind_id": rewind_id, "restore_result": json.loads(result), "duplicate": previous is not None}


# The runner checks this many of a member's latest rewinds before each execution.
RECENT_REWINDS = 50


def member_rewinds(connection, member_id):
    """Executions taken back from one member by recent rewinds, oldest first; the runner cuts before the earliest it finds."""
    taken = set()
    for row in connection.execute("SELECT cuts FROM room_rewinds WHERE room_id=(SELECT room_id FROM room_members WHERE id=?) ORDER BY id DESC LIMIT ?",
                                  (member_id, RECENT_REWINDS)):
        taken.update(json.loads(row["cuts"]).get(str(member_id), []))
    return sorted(taken)


def add_member(connection, room_id, token, payload, now, *, acting_token=""):
    """Owner adds a member while the room keeps running; other members are not interrupted."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    if "copy_from" in payload and acting_token and require_member(connection, room_id, acting_token)["role"] != "host":
        raise PermissionError(Text("只有本房间的主持人能运行此命令"))
    member = member_value(payload)
    existing = connection.execute("SELECT * FROM room_members WHERE room_id=? AND name=? AND status<>'removed'", (room_id, member["name"])).fetchone()
    if existing and existing["status"] == "active" and existing["token_hash"] == token_hash(member["token"]) and all(
            existing[key] == member[key] for key in ("adapter", "access", "session_mode")):
        return free_view(connection, room_id)
    if existing:
        raise FileExistsError(Text("{value1} 已是本房间成员；离开的成员请用请回", value1=member['name']))
    identity = copy_member_identity(connection, room_id, member, payload) if "copy_from" in payload else None
    require_fresh_member_token(connection, room_id, member["token"])
    insert_member(connection, room_id, member, now)
    if identity:
        label, description = identity
        label_members(connection, room_id, token, {"labels": {member["name"]: label}})
        describe_members(connection, room_id, token, {"descriptions": {member["name"]: description}})
    queue_invited_expert(connection, room_id, member["name"], now)
    sync_participants(connection, room_id)
    result = free_view(connection, room_id)
    if identity:
        result.update(labels={member["name"]: label}, descriptions={member["name"]: description})
    return result


def copy_member_identity(connection, room_id, member, payload):
    """Resolve the known source and allocate its display name in the admission transaction."""
    source_id = payload["copy_from"]
    if type(source_id) is not int or source_id <= 0:
        raise ValueError(Text("须指定有效的来源成员编号。"))
    if external_members.guest_mode_active(connection, room_id):
        raise PermissionError(Text("外部用户在场期间不能复制成员。"))
    source = connection.execute("""SELECT name,access FROM room_members
        WHERE room_id=? AND id=? AND status<>'removed'""", (room_id, source_id)).fetchone()
    if (not source or source["access"] != member["access"] or member["session_mode"] != "new"
            or platform_of(source["name"]) != platform_of(member["name"])):
        raise FileExistsError(Text("来源成员已变化，请刷新后重试复制。"))
    names = member_display_names(connection, room_id)
    label = payload.get("label")
    if label is None:
        number = 2
        taken = set(names.values()) | set(names) | {member["name"]}
        while True:
            suffix = f" {number}"
            label = names[source["name"]][:MAX_MEMBER_LABEL - len(suffix)] + suffix
            if label not in taken:
                break
            number += 1
    description = payload.get("description", member_descriptions(connection, room_id).get(source["name"], ""))
    return label, description


def record_steward_session(connection, room_id, member_id, software, now):
    """Mark a real session change in the conversation, without creating a model request."""
    display = Text("MOSS 从这里开始新会话（{software}）", software=software)
    message_id = connection.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
        VALUES(?,'系统',?,'system',?,?)""", (room_id, str(display), f"steward-session-{member_id}", now)).lastrowid
    connection.execute("INSERT INTO message_details(message_id,kind,submitted_by) VALUES(?,'notice','系统')", (message_id,))
    save_text(connection, "message", message_id, "trigger", Text(STEWARD_SESSION_TEMPLATE))
    save_text(connection, "message", message_id, "text", display)


def replace_steward_member(connection, room_id, token, payload, now):
    """Swap the one steward identity in place, leaving the room and its history intact."""
    begin_write(connection)
    require_owner(connection, room_id, token)
    directory = connection.execute("SELECT system_kind,archived FROM room_directory WHERE room_id=?", (room_id,)).fetchone()
    if directory["system_kind"] not in ("steward", "steward_private", "steward_group"):
        raise FileExistsError(Text("只有 MOSS 窗口可以更换软件。"))
    if directory["archived"]:
        raise FileExistsError(Text("房间已存档；恢复后才能继续协作"))
    member = member_value(payload)
    if directory["system_kind"] == "steward_private" and member["access"] != "runner":
        raise ValueError(Text("私信窗口须由托管成员担任主持人"))
    if directory["system_kind"] == "steward_group" and (member["access"] != "runner" or member["session_mode"] != "new"):
        raise ValueError(Text("群窗口须由唯一托管成员担任主持人"))
    hashed = token_hash(member["token"])
    current = connection.execute("SELECT * FROM room_members WHERE room_id=? AND status<>'removed'", (room_id,)).fetchone()
    if current and current["status"] == "active" and current["token_hash"] == hashed and all(
            current[key] == member[key] for key in ("name", "adapter", "access", "session_mode")):
        return free_view(connection, room_id)
    # An existing credential of another room must not become a site-wide MOSS credential.
    if connection.execute("SELECT 1 FROM room_members WHERE token_hash=? UNION ALL SELECT 1 FROM room_modes WHERE control_hash=?",
                          (hashed, hashed)).fetchone():
        raise ValueError(Text("须提供独立的新成员凭证"))
    expire_executions(connection, room_id)
    if current and connection.execute("SELECT 1 FROM member_executions WHERE member_id=? AND status IN ('dispatched','started')",
                                      (current["id"],)).fetchone():
        return {**free_view(connection, room_id), "busy": True}
    if current:
        discussion.pause_session_for_host_change(connection, room_id)
        stop_member_work(connection, current["id"], Text("成员已移除"), "member_removed", keep_pending=True)
        connection.execute("UPDATE room_members SET status='removed' WHERE id=?", (current["id"],))
    insert_member(connection, room_id, member, now)
    if current:
        replacement_id = connection.execute("SELECT id FROM room_members WHERE room_id=? AND name=?",
                                            (room_id, member["name"])).fetchone()["id"]
        connection.execute("UPDATE member_requests SET member_id=? WHERE member_id=? AND status='pending' AND execution_id IS NULL",
                           (replacement_id, current["id"]))
        software = payload.get("software_label")
        if not isinstance(software, str) or not software.strip():
            software = platform_of(member["name"]) or member["name"]
        record_steward_session(connection, room_id, replacement_id, software.strip(), now)
    label_members(connection, room_id, token, {"labels": {member["name"]: "MOSS"}})
    sync_participants(connection, room_id)
    settle_batches(connection, room_id)
    return free_view(connection, room_id)


def list_dropped_work(connection, room_id, member):
    """A member back from away: tell the host which questions its leaving cancelled, without dispatching them again.

    Only the trailing run of requests cancelled by that leave counts; the host decides whether they still matter, since
    the work may have moved on meanwhile.
    """
    if member["role"] == "host":
        return
    dropped = []
    for row in connection.execute("""SELECT r.id,r.message_id,r.chain_id,r.purpose,c.reason FROM member_requests r
            LEFT JOIN request_cancel_reasons c ON c.request_id=r.id WHERE r.member_id=? ORDER BY r.id DESC""", (member["id"],)):
        if row["reason"] != "member_away":
            break
        if row["purpose"] == "ask":
            dropped.append(row)
    if not dropped:
        return
    name = member_display_names(connection, room_id).get(member["name"], member["name"])
    messages = "、".join(f"#{row['message_id']}" for row in reversed(dropped))
    wake_host(connection, room_id, max(row["chain_id"] for row in dropped),
              Text("{name} 已请回。它离开时取消了发给它的请求（消息 {messages}），程序没有自动补派；还需要的话重新点名派给它。",
                   name=name, messages=messages), f"rejoined:{member['id']}:{dropped[0]['id']}")


def queue_invited_expert(connection, room_id, name, now):
    """Queue a new expert at the tail of an existing live plan, without changing the current speaker or hold.

    A manual expert is queued only once it has registered (the invite alone does not), and only once per invitation.
    """
    member = connection.execute("SELECT * FROM room_members WHERE room_id=? AND name=? AND status='active'", (room_id, name)).fetchone()
    if not member or name not in active_members(connection, room_id):
        return
    session = discussion.current_session(connection, room_id)
    if session and session["status"] != "concluded":
        discussion.queue_session_invite(connection, session, member)


def adopt_manual_member(connection, room_id, member, payload):
    """Hand a manual expert to the local service once its CLI reported the session it runs in; the owner's service resumes that session."""
    reported = connection.execute("SELECT session_id FROM member_sessions WHERE member_id=?", (member["id"],)).fetchone()
    if not registered_at(connection, member):
        raise ValueError(Text("成员尚未注册，不能转为托管"))
    adapter = payload.get("adapter")
    if (not reported or reported["session_id"] != payload.get("session_id") or not isinstance(adapter, str)
            or not ADAPTER_VALUE.fullmatch(adapter) or adapter == "manual"):
        raise ValueError(Text("成员尚未上报与之相符的会话，不能转为托管"))
    if member["access"] != "manual" or member["status"] != "active":
        raise ValueError(Text("只有在场的手动成员可以转为托管"))
    connection.execute("UPDATE room_members SET access='runner',adapter=?,session_mode='borrowed' WHERE id=?", (payload["adapter"], member["id"]))
    connection.execute("DELETE FROM member_sessions WHERE member_id=?", (member["id"],))
    # A free room's service answers as the member, so it takes over with a credential the owner's side generated.
    if payload.get("token") is not None:
        require_fresh_member_token(connection, room_id, payload["token"])
        connection.execute("UPDATE room_members SET token_hash=? WHERE id=?", (token_hash(payload["token"]), member["id"]))


ROOM_LINK_RELATIONS = ("child", "parent")
ROOM_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,64}")


def linked_room_values(connection, room_id, other, host):
    """Check another room on this site and the host's display name a cross-room record names; returns the trimmed host."""
    if not isinstance(other, str) or not ROOM_ID_PATTERN.fullmatch(other) or other == room_id \
            or not connection.execute("SELECT 1 FROM rooms WHERE id=?", (other,)).fetchone():
        raise ValueError(Text("关联的房间不存在"))
    if not isinstance(host, str) or not 0 < len(host.strip()) <= MODEL_TEXT_LIMIT:
        raise ValueError(Text("host 须为 1–100 字的主持人名称"))
    return host.strip()


def record_relay_send(connection, room_id, token, payload):
    """Record one successful linked-room send in the sending room without creating a member request."""
    require_owner(connection, room_id, token)
    return save_relay_receipt(connection, room_id, payload)


def save_relay_receipt(connection, room_id, payload):
    """Save the sending room’s receipt for a host-to-host message."""
    begin_write(connection)
    target = payload.get("target_room_id")
    host = linked_room_values(connection, room_id, target, payload.get("host"))
    raw_text, member = payload.get("text"), payload.get("member", "")
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    if not text or len(text) > 32000 or not isinstance(member, str):
        raise ValueError(Text("发信留痕须包含有效的正文与成员名称"))
    identifier = payload.get("submission_id")
    if not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", identifier):
        raise ValueError(Text("submission_id 必须是 8–100 位字母、数字、下划线或连字符"))
    sent, queued, interrupted = payload.get("target_message_id"), payload.get("queued_id"), payload.get("interrupted", False)
    if (any(type(value) is not int or value < 1 for value in (sent, queued) if value is not None)
            or type(interrupted) is not bool or (queued and (sent or interrupted))):
        raise ValueError(Text("发信留痕的送达或排队状态无效"))
    previous = connection.execute("""SELECT m.id,m.text,s.target_room_id FROM messages m
        LEFT JOIN room_relay_sends s ON s.message_id=m.id WHERE m.room_id=? AND m.submission_id=?""",
                                  (room_id, identifier)).fetchone()
    if previous:
        # Receipts written before normalization may still store outer whitespace.
        if previous["target_room_id"] != target or previous["text"].strip() != text:
            raise FileExistsError(Text("这个提交编号已被另一条内容使用，请为新发言生成新编号"))
        return {"message_id": previous["id"], "duplicate": True}
    message_id = connection.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
        VALUES(?,?,?,'room_relay_sent',?,?)""", (room_id, NOTICE_AUTHOR, text, identifier,
        time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,'notice',?)", (message_id, NOTICE_AUTHOR))
    if queued and payload.get("target_submission_id"):
        delivered = connection.execute("SELECT id FROM messages WHERE room_id=? AND submission_id=?",
                                       (target, payload["target_submission_id"])).fetchone()
        sent = delivered[0] if delivered else None
    state = "queued" if queued and not sent else "delivered"
    if sent and connection.execute("SELECT 1 FROM message_relays WHERE reply_to=? AND source_room_id=?", (sent, target)).fetchone():
        state = "replied"
    connection.execute("""INSERT INTO room_relay_sends
        (message_id,room_id,target_room_id,target_message_id,queued_id,interrupted,host,member,state) VALUES (?,?,?,?,?,?,?,?,?)""",
                       (message_id, room_id, target, sent, queued, interrupted, host, member, state))
    return {"message_id": message_id, "duplicate": False}


# What a host did through `launch host-control`, one sentence each; `{detail}` is the step's own value (text, number).
HOST_ACTION_TEXTS = {
    "stop": "主持人 {host} 打断了 {member}",
    "stop-all": "主持人 {host} 停止了房间里的全部工作",
    "steer": "主持人 {host} 向 {member} 插话：{detail}",
    "retry": "主持人 {host} 重试了执行 #{detail}",
    "withdraw": "主持人 {host} 撤回了 #{detail} 派出的活",
    "order": "主持人 {host} 调整了发言顺序：{detail}",
    "invite": "主持人 {host} 邀请 {member} 加入",
    "away": "主持人 {host} 让 {member} 暂离",
    "remove": "主持人 {host} 移除了 {member}",
    "back": "主持人 {host} 请回了 {member}",
    "access:read": "主持人 {host} 把 {member} 的项目权限改为只读",
    "access:write": "主持人 {host} 把 {member} 的项目权限改为可写",
    "access:auto": "主持人 {host} 把 {member} 的项目权限改为自动",
    "access:full": "主持人 {host} 把 {member} 的项目权限改为全放开",
    "adapter": "主持人 {host} 把 {member} 的接入方式改为 {detail}",
    "label": "主持人 {host} 把 {member} 改名为 {detail}",
    "description": "主持人 {host} 更新了 {member} 的描述",
    "checkin": "主持人 {host} 设定每 {detail} 分钟定时检查",
    "checkin:off": "主持人 {host} 关闭了定时检查",
    "discussion:start": "主持人 {host} 开启了讨论：{detail}",
    "discussion:pause": "主持人 {host} 暂停了讨论",
    "discussion:resume": "主持人 {host} 恢复了讨论",
    "discussion:end": "主持人 {host} 结束了讨论",
    "goal:start": "主持人 {host} 开启了 Goal：{detail}",
    "goal:pause": "主持人 {host} 暂停了 Goal",
    "goal:resume": "主持人 {host} 恢复了 Goal",
    "goal:end": "主持人 {host} 结束了 Goal",
}
HOST_ACTION_DETAIL_LIMIT = 2000


def record_host_action(connection, room_id, token, host, payload):
    """Leave a one-line record of a control the host ran through `launch host-control`, so the owner sees in the
    message flow what the host did to members and the room. Nobody is woken.

    The host's name comes from its own credential (`acting_host`), never from the payload; a retry with the same
    `submission_id` returns the record already there.
    """
    require_owner(connection, room_id, token)
    if not host:
        raise PermissionError(Text("只有主持人经 host-control 的操作才能留痕"))
    action, member, detail = payload.get("action"), payload.get("member", ""), payload.get("detail", "")
    if action not in HOST_ACTION_TEXTS:
        raise ValueError(Text("主持人操作类型无效"))
    if not isinstance(member, str) or len(member) > 100 or not isinstance(detail, (str, int)) or len(str(detail)) > HOST_ACTION_DETAIL_LIMIT:
        raise ValueError(Text("主持人操作留痕的成员或内容无效"))
    identifier = payload.get("submission_id")
    if not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", identifier):
        raise ValueError(Text("submission_id 必须是 8–100 位字母、数字、下划线或连字符"))
    begin_write(connection)
    previous = connection.execute("SELECT id FROM messages WHERE room_id=? AND submission_id=?", (room_id, f"host-action-{identifier}")).fetchone()
    if previous:
        return {"message_id": previous[0], "duplicate": True}
    text = Text(HOST_ACTION_TEXTS[action], host=host, member=member, detail=str(detail))
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "host_action", f"host-action-{identifier}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    return {"message_id": message_id, "duplicate": False}


def record_room_link(connection, room_id, token, payload):
    """Leave a card naming a room this room's host created (`child`) or the room whose host created this one (`parent`).

    The runner writes one on each side with each room's owner credential after `host-control create-room`; nobody is
    woken. A retry for the same pair returns the card already there.
    """
    require_owner(connection, room_id, token)
    relation = payload.get("relation")
    if relation not in ROOM_LINK_RELATIONS:
        raise ValueError(Text("relation 须为 child 或 parent"))
    host = linked_room_values(connection, room_id, payload.get("room_id"), payload.get("host"))
    begin_write(connection)
    existing = connection.execute("SELECT message_id FROM room_links WHERE room_id=? AND other_room_id=?", (room_id, payload["room_id"])).fetchone()
    if existing:
        return {"message_id": existing[0], "duplicate": True}
    title = connection.execute("SELECT title FROM rooms WHERE id=?", (payload["room_id"],)).fetchone()[0]
    text = (Text("主持人 {host} 新建了房间「{title}」。", host=host, title=title) if relation == "child"
            else Text("本房间由房间「{title}」的主持人 {host} 新建。", host=host, title=title))
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "room_link", f"room-link-{payload['room_id']}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    connection.execute("INSERT INTO room_links (message_id,room_id,other_room_id,relation,host) VALUES (?,?,?,?,?)",
                       (message_id, room_id, payload["room_id"], relation, host))
    return {"message_id": message_id, "duplicate": False}


# The largest limit a relay may carry on how many messages two linked rooms' hosts pass each other (0 is unlimited).
MAX_RELAY_LIMIT = 100


def relay_count(connection, room_id, source):
    """Count messages exchanged since the last owner message in either room."""
    spoke = connection.execute("""SELECT COALESCE(MAX(m.id),0) FROM messages m WHERE m.room_id IN (?,?) AND m.author='用户'
        AND NOT EXISTS (SELECT 1 FROM message_relays r WHERE r.message_id=m.id)""", (room_id, source)).fetchone()[0]
    return connection.execute("""SELECT COUNT(*) FROM message_relays r JOIN messages m ON m.id=r.message_id WHERE m.id>?
        AND ((m.room_id=? AND r.source_room_id=?) OR (m.room_id=? AND r.source_room_id=?))""", (spoke, room_id, source, source, room_id)).fetchone()[0]


def check_relay(connection, room_id, relay):
    """Validate the source room, reply reference, and the pair's message limit.

    `relay.limit` is the owner's limit the runner reads from this computer's preferences (0 or absent: unlimited, user
    2026-11-21). It counts both directions since the owner's own last message in either room; past it the write is a 409
    until the owner speaks. Returns the trimmed host name.
    """
    if not isinstance(relay, dict):
        raise ValueError(Text("relay 须为含 room_id 与 host 的对象"))
    host = linked_room_values(connection, room_id, relay.get("room_id"), relay.get("host"))
    if not isinstance(relay.get("member", ""), str):
        raise ValueError(Text("relay.member 须为成员名称"))
    source, limit = relay["room_id"], relay.get("limit", 0)
    if type(limit) is not int or not 0 <= limit <= MAX_RELAY_LIMIT:
        raise ValueError(Text("relay.limit 须为 0–100 的整数，0 表示不限"))
    if relay.get("expect", "reply") not in ("reply", "none"):
        raise ValueError(Text("expect 须为 reply 或 none"))
    reply_to = relay.get("reply_to")
    if reply_to is not None and (type(reply_to) is not int or not connection.execute(
            """SELECT 1 FROM message_relays r JOIN messages m ON m.id=r.message_id
               WHERE m.room_id=? AND r.source_room_id=? AND r.message_id=? AND r.expect='reply'""",
            (source, room_id, reply_to)).fetchone()):
        raise ValueError(Text("只能回复对方发来的、需要回传的消息"))
    if not limit:
        return host
    passed = relay_count(connection, room_id, source)
    if passed >= limit:
        raise FileExistsError(Text("两个房间的主持人自用户上次发言后已互传 {count} 条消息，达到上限；请等用户在任一房间发言后再继续", count=passed))
    return host


def tag_group_requests(connection, room_id, requests):
    """Expose group provenance on both room reads and execution claims."""
    if requests and connection.execute("SELECT 1 FROM room_directory WHERE room_id=? AND system_kind='steward_group'",
                                       (room_id,)).fetchone():
        from .moss_delegation import tag_requests
        tag_requests(connection, room_id, requests)


def tag_request_relays(connection, room_id, requests):
    """Project stored relay origins and trust only an owner relay from a superior window."""
    if not requests:
        return
    relays = {row["message_id"]: row for row in connection.execute("""SELECT r.message_id,r.source_room_id,
        r.origin,r.host,r.expect,s.system_kind AS source_kind,t.system_kind AS target_kind
        FROM message_relays r JOIN room_directory t ON t.room_id=?
        LEFT JOIN room_directory s ON s.room_id=r.source_room_id
        WHERE r.message_id IN (SELECT value FROM json_each(?))""",
        (room_id, json.dumps([item["message_id"] for item in requests])))}
    for request in requests:
        row = relays.get(request["message_id"])
        if not row:
            continue
        superior = ((row["source_kind"] == "steward" and row["target_kind"] in ("steward_group", "steward_private"))
                    or (row["source_kind"] == "steward_private" and row["target_kind"] == "steward_group"))
        request["relay"] = {"origin": row["origin"], "authority": "superior" if superior and row["origin"] == "owner" else "",
                            **({"group_report": True} if row["source_kind"] == "steward_group" and row["target_kind"] == "steward_private" else {}),
                            "from_room": row["source_room_id"], "host": row["host"], "expect": row["expect"],
                            "message_id": row["message_id"]}


def relay_execution_roots(connection, room_id, member_id, execution_id, *, request_ids=None):
    """Resolve each request through its question history, so an answer never starts a new owner root."""
    scope = "member_id=:member AND execution_id=:execution" if request_ids is None else "id IN (SELECT value FROM json_each(:requests))"
    return connection.execute(f"""WITH RECURSIVE
        question_messages(question_id,message_id,host_reply) AS (
            SELECT q.id,m.value,m.key=2 OR (m.key=0 AND json_extract(NULLIF(q.answer,''),'$.action')='decided')
            FROM room_questions q
            JOIN json_each(json_array(q.answer_message_id,q.request_message_id,q.recommendation_message_id)) m
            WHERE q.room_id=:room AND m.value>0
            UNION
            SELECT q.id,json_extract(e.detail,'$.message_id'),e.kind IN ('recommended','decided') FROM room_questions q
            JOIN question_events e ON e.question_id=q.id
            WHERE q.room_id=:room AND json_type(e.detail,'$.message_id')='integer'
        ),
        question_requests(question_id,message_id,request_id) AS (
            SELECT qm.question_id,qm.message_id,ids.value FROM question_messages qm
            JOIN room_questions q ON q.id=qm.question_id JOIN json_each(q.request_ids) ids
            UNION
            SELECT qm.question_id,qm.message_id,r.id FROM question_messages qm
            LEFT JOIN member_requests answered ON answered.room_id=:room AND answered.answer_id=qm.message_id
            LEFT JOIN member_requests r ON r.room_id=:room AND (r.execution_id=answered.execution_id OR r.id=answered.id)
            WHERE qm.host_reply
        ),
        questions AS (
            SELECT qr.message_id, COALESCE(r.execution_id,q.execution_id) AS execution_id,
                   COALESCE(NULLIF(r.chain_id,0),r.message_id,0) AS root,
                   r.id IS NULL OR r.purpose IN ('followup','keep_working') OR (r.purpose='notice' AND r.message_id!=r.chain_id)
                   OR EXISTS (SELECT 1 FROM message_withdrawals w
                       WHERE w.message_id IN (q.message_id,qr.message_id,q.answer_message_id,q.request_message_id,r.message_id)) AS report
            FROM question_requests qr JOIN room_questions q ON q.id=qr.question_id
            LEFT JOIN member_requests r ON r.id=qr.request_id AND r.room_id=q.room_id
                AND COALESCE(NULLIF(r.chain_id,0),r.message_id)<qr.message_id
        ),
        lineage(id,root,report,execution_id) AS (
            SELECT id,COALESCE(NULLIF(chain_id,0),message_id),
                   purpose IN ('followup','keep_working') OR (purpose='notice' AND message_id!=chain_id),execution_id
            FROM member_requests WHERE room_id=:room AND {scope}
            UNION
            SELECT l.id,q.root,l.report OR q.report,q.execution_id FROM lineage l JOIN questions q
                ON l.root=q.message_id AND q.root<l.root
        ),
        inputs(id,root,report,window_read) AS (
            SELECT l.id,l.root,l.report,0 FROM lineage l
            WHERE NOT EXISTS (SELECT 1 FROM questions q WHERE l.root=q.message_id AND q.root<l.root)
            UNION
            SELECT l.id,im.message_id,l.report,0 FROM lineage l
            JOIN execution_interjections i ON i.execution_id=l.execution_id AND i.room_id=:room
            JOIN interjection_messages im ON im.interjection_id=i.id AND im.accepted=1
            UNION
            SELECT l.id,l.root,1,1 FROM lineage l
            WHERE EXISTS (SELECT 1 FROM execution_window_reads w WHERE w.execution_id=l.execution_id)
        )
        SELECT r.id AS request_id,r.message_id,r.status,l.root,m.author,m.source,relay.chain,relay.origin,
               r.purpose, EXISTS(SELECT 1 FROM question_messages qm WHERE qm.message_id=r.message_id) AS question_message,
               l.report OR EXISTS (SELECT 1 FROM question_messages qm WHERE qm.message_id=l.root) AS report,
               d.system_kind AS relay_kind,s.owner AS external_owner,t.template,l.window_read,
               EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id IN (l.root,r.message_id)) AS withdrawn
        FROM inputs l JOIN member_requests r ON r.id=l.id
        LEFT JOIN messages m ON m.id=l.root AND m.room_id=:room
        LEFT JOIN message_relays relay ON relay.message_id=m.id
        LEFT JOIN room_directory d ON d.room_id=relay.source_room_id
        LEFT JOIN external_message_sources s ON s.room_id=:room AND s.message_id=m.id
        LEFT JOIN stored_texts t ON t.owner='message' AND t.owner_id=m.id AND t.field='trigger'
        ORDER BY r.id,l.root DESC""",
        {"room": room_id, "member": member_id, "execution": execution_id, "requests": json.dumps(request_ids)}).fetchall()


def external_relay_root(row):
    """A verified group guest stays external even when bundled with owner work or other reports."""
    return row["origin"] == "external" or row["external_owner"] == 0


def private_group_report(row):
    """An upward relay from a group remains report material even after an owner confirmation."""
    return row["relay_kind"] == "steward_group"


def relay_provenance(connection, room_id, member_id, execution_id, roots=None):
    """Combine roots across requests, without elevating mixed work, background follow-ups or returned reports."""
    rows = relay_execution_roots(connection, room_id, member_id, execution_id) if roots is None else roots
    chain, origins = [], set()
    for row in rows:
        if row["report"] or row["withdrawn"]:
            origins.add("report")
        if row["origin"]:
            chain.extend(json.loads(row["chain"]))
            origins.add(row["origin"])
        elif row["external_owner"] is not None:
            origins.add("owner" if row["external_owner"] else "external")
        elif row["template"] in ("steward_scheduled", "steward_proactive"):
            origins.add(row["template"].removeprefix("steward_"))
        else:
            origins.add("owner" if row["author"] == "用户" and row["source"] not in ("guest", "system") else "report")
    origin = "external" if "external" in origins else origins.pop() if len(origins) == 1 else "report"
    return list(dict.fromkeys([*chain, room_id])), origin


def save_message_relay(connection, room_id, message_id, relay):
    """Label an owner-credential message the host of another room sent: `relay = {room_id, host}`."""
    host = check_relay(connection, room_id, relay)
    connection.execute("INSERT INTO message_relays (message_id,source_room_id,host,member,expect,reply_to,chain,origin,speak) VALUES (?,?,?,?,?,?,?,?,?)",
                       (message_id, relay["room_id"], host, relay.get("member", ""), relay.get("expect", "reply"), relay.get("reply_to"),
                        json.dumps(relay.get("chain", [])), relay.get("origin", "report"), int(relay.get("speak") is True)))
    if relay.get("reply_to"):
        connection.execute("""UPDATE room_relay_sends SET state='replied'
            WHERE room_id=? AND target_room_id=? AND target_message_id=?""", (room_id, relay["room_id"], relay["reply_to"]))


def record_model_change(connection, room_id, member, payload):
    """Leave a visible system record that the owner (or the host for it) changed a member's model; nobody is woken.

    The model lives in the local service's configuration, so the service reports the change here once it is saved
    (COVERAGE 9): readers of the room see which model wrote what, and the member's next task names the change too.
    """
    before, after = payload.get("from"), payload.get("to")
    if not all(isinstance(value, str) and 0 < len(value.strip()) <= MODEL_TEXT_LIMIT for value in (before, after)):
        raise ValueError(Text("from 与 to 须为 1–100 字的模型说明"))
    name = member_display_names(connection, room_id).get(member["name"], member["name"])
    # Who changed it is part of the record: the host through host-control (named by the site from its credential), or
    # else the owner (user 2026-11-19, #5682: a bare record left the owner asking whether the host meant it).
    host = payload.get("by_host") or ""
    if host == name:
        text = Text("主持人 {host} 把自己的模型从 {before} 换为 {after}，下次执行起生效。", host=host, before=before.strip(), after=after.strip())
    elif host:
        text = Text("主持人 {host} 把 {name} 的模型从 {before} 换为 {after}，下次执行起生效。", host=host, name=name, before=before.strip(), after=after.strip())
    else:
        text = Text("用户把 {name} 的模型从 {before} 换为 {after}，下次执行起生效。", name=name, before=before.strip(), after=after.strip())
    message_id = connection.execute("INSERT INTO messages(room_id,author,text,source,submission_id,created_at) VALUES(?,?,?,?,?,?)",
                                    (room_id, NOTICE_AUTHOR, text, "notice", f"model-{member['id']}-{uuid.uuid4().hex}",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))).lastrowid
    save_text(connection, "message", message_id, "text", text)
    connection.execute("INSERT INTO message_details (message_id,kind,submitted_by) VALUES (?,?,?)", (message_id, "notice", NOTICE_AUTHOR))
    return message_id


def record_adopt_failure(connection, room_id, member, payload):
    """Keep why the local service could not take over the reported session, so the page says why requests stay undelivered."""
    reason = payload.get("reason")
    if not isinstance(reason, str) or not reason.strip():
        raise ValueError(Text("须提供 reason"))
    reported = connection.execute("SELECT session_id FROM member_sessions WHERE member_id=?", (member["id"],)).fetchone()
    if not reported or reported["session_id"] != payload.get("session_id"):
        raise ValueError(Text("成员尚未上报与之相符的会话"))
    connection.execute("INSERT OR REPLACE INTO member_adopt_failures (member_id,room_id,session_id,reason) VALUES (?,?,?,?)",
                       (member["id"], room_id, reported["session_id"], reason.strip()[:ADOPT_REASON_LIMIT]))


def require_fresh_member_token(connection, room_id, token):
    """Prevent owner or another member's credential from being reused for a new identity."""
    hashed = token_hash(token)
    if not hashed or connection.execute("SELECT 1 FROM room_members WHERE room_id=? AND token_hash=? UNION ALL SELECT 1 FROM room_modes WHERE room_id=? AND control_hash=?",
                                        (room_id, hashed, room_id, hashed)).fetchone():
        raise ValueError(Text("须提供独立的新成员凭证"))


def batch_member_presence(connection, room_id, token, payload):
    """Check every selected seat under the owner write lock before applying presence changes."""
    require_owner(connection, room_id, token)
    action, ids = payload.get("action"), payload.get("member_ids")
    if action not in ("away", "remove") or not isinstance(ids, list) or not ids or any(
        type(member_id) is not int or not 0 < member_id <= 2**63 - 1 for member_id in ids
    ):
        raise ValueError(Text("批量成员操作需要离开或移除动作及有效的成员编号"))
    members = [owned_member(connection, room_id, member_id, token) for member_id in dict.fromkeys(ids)]
    protected = [member["name"] for member in members if member["role"] == "host" or member["access"] == "external"]
    if protected:
        raise ValueError(Text("主持人和外部成员不能批量离开或移除：{names}", names="、".join(protected)))
    for member in members:
        observer.reject_host_control(connection, room_id, member["id"], payload.get("by_host"))
        if action != "away" or member["status"] != "away":
            member_action(connection, room_id, member["id"], token, {"action": action}, return_view=False)
    return free_view(connection, room_id)


def member_action(connection, room_id, member_id, token, payload, *, return_view=True):
    """Owner sends a member away, brings it back with a new credential, or removes it.

    Leaving voids live work at once. Coming back requires a fresh credential, so copies of the
    old one never revive; the software session is kept by the local runner, not here. The
    `role` action makes one runner or manual member the AI host, replacing any previous host.
    """
    member = owned_member(connection, room_id, member_id, token)
    action = payload.get("action")
    observer.reject_host_control(connection, room_id, member_id, payload.get("by_host"))
    if member_id == observer.seat_id(connection, room_id):
        if action in ("role", "adopt"):
            raise FileExistsError(Text("请先撤下旁观席，再更换该成员的角色或接入方式"))
        if action in ("away", "remove"):
            connection.execute("UPDATE room_observer_seats SET member_id=NULL,generation=generation+1 WHERE room_id=?", (room_id,))
    if action in ("away", "remove", "role"):
        directory = connection.execute("SELECT system_kind FROM room_directory WHERE room_id=?", (room_id,)).fetchone()
        if directory and directory["system_kind"] in ("steward", "steward_private", "steward_group"):
            raise FileExistsError(Text("MOSS 窗口不能移除成员、让成员暂离或更换主持人。"))
    if member["access"] == "external" and action in ("role", "active", "adopt"):
        raise ValueError(Text("外部成员不能担任主持人或被请回；需要时重新邀请"))
    routed = []
    if action in ("away", "remove"):
        if member["role"] == "host":
            discussion.pause_session_for_host_change(connection, room_id)
        else:
            discussion.session_member_change(connection, room_id, member, action)
        # Unnamed messages still waiting on a departing host move to its successor instead of being dropped.
        routed = open_route_messages(connection, member_id)
        stop_member_work(connection, member_id, Text("成员已离开") if action == "away" else Text("成员已移除"),
                         "member_away" if action == "away" else "member_removed")
        connection.execute("UPDATE room_members SET status=? WHERE id=?", ("away" if action == "away" else "removed", member_id))
    elif action == "active":
        hashed = token_hash(payload.get("token"))
        if member["status"] == "active" and hashed and hmac.compare_digest(hashed, member["token_hash"]):
            return free_view(connection, room_id)
        if member["status"] != "away" or not hashed or hmac.compare_digest(hashed, member["token_hash"]):
            raise ValueError(Text("只有离开的成员可以请回，且须提供新的成员凭证"))
        require_fresh_member_token(connection, room_id, payload.get("token"))
        connection.execute("UPDATE room_members SET status='active',token_hash=? WHERE id=?", (hashed, member_id))
        list_dropped_work(connection, room_id, member)
        if discussion.current_session(connection, room_id, active_only=True):
            discussion.session_member_change(connection, room_id, member, action)
        else:
            queue_invited_expert(connection, room_id, member["name"], int(time.time()))
    elif action == "adopt":
        adopt_manual_member(connection, room_id, member, payload)
        connection.execute("DELETE FROM member_adopt_failures WHERE member_id=?", (member_id,))
    elif action == "adopt_failed":
        record_adopt_failure(connection, room_id, member, payload)
        return free_view(connection, room_id)
    elif action == "model_changed":
        return {"message_id": record_model_change(connection, room_id, member, payload)}
    elif action == "role":
        role = payload.get("role")
        if role not in ("host", "member"):
            raise ValueError(Text("role 须为 host 或 member"))
        if role == "member" and member["role"] == "host":
            raise ValueError(Text("自由房间须由一位 AI 主持；请指定另一位成员担任主持人"))
        if role == "host":
            discussion.pause_session_for_host_change(connection, room_id)
            # Unnamed messages the old host has not started move to the new host, which carries the host rules.
            old_host = connection.execute("SELECT id FROM room_members WHERE room_id=? AND role='host' AND id<>?", (room_id, member_id)).fetchone()
            if old_host:
                routed = open_route_messages(connection, old_host["id"], pending_only=True)
                record_cancel_reasons(connection, "member_id=? AND purpose IN ('route','group') AND status='pending'", (old_host["id"],), "rerouted")
                connection.execute("UPDATE member_requests SET status='cancelled' WHERE member_id=? AND purpose IN ('route','group') AND status='pending'", (old_host["id"],))
            connection.execute("UPDATE room_members SET role='member' WHERE room_id=? AND role='host'", (room_id,))
        connection.execute("UPDATE room_members SET role=? WHERE id=?", (role, member_id))
        if role == "host":
            pin_host(connection, room_id, old_host["id"] if old_host else None)
    else:
        raise ValueError(Text("action 须为 away、active、remove、role、adopt、adopt_failed 或 model_changed"))
    settle_batches(connection, room_id)
    sync_participants(connection, room_id)
    hand_over_routes(connection, room_id, routed, member_id if action in ("away", "remove") else None)
    return free_view(connection, room_id) if return_view else None


# Imported last: session_room imports helpers from this module, so both load in either order.
from . import session_room as discussion  # noqa: E402
from . import questions  # noqa: E402
from . import external_members  # noqa: E402
