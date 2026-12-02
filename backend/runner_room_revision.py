"""Transactional revision of the room data consumed by the runner, separate from UI updates."""

import json
import time
import uuid

from .runtime import begin_write

PROCESS_EPOCH = uuid.uuid4().hex

# Only inputs to runner-visible room state. In particular, notes, phase segments and
# lease-only renewals belong to progress reads, not to the runner's cached room view.
ROOM_TABLES = """
    rooms:id messages room_message_stats room_owner_reads room_briefs room_user_requests
    room_directory room_folder_assignments room_links room_modes topic_settings discussion_limits
    room_members member_labels member_descriptions member_sessions member_adopt_failures
    member_registrations member_capabilities
    member_usage execution_usage execution_failures execution_retries execution_capabilities execution_denials
    execution_background_tasks execution_interjections late_answers member_requests
    group_routes group_summaries scheduler_decisions scheduler_routing member_recommendations
    review_plans free_queue free_queue_waiting queued_messages queued_message_pauses
    free_batches free_sequences free_chains free_handoffs free_direct_batches free_relay_steps
    free_host_wakes free_host_checkins free_host_continues free_round_limits free_chain_holds external_message_sources
    speaking_orders discussion_sessions discussion_conclusions room_goals goal_continuations
    room_questions room_waits external_members room_guest_visits private_chats
    moss_task_rooms moss_windows moss_window_clears:previous_room_id room_relay_sends
""".split()

RELATED_TABLES = {
    "room_members": ("member_review_capabilities:member_id", "member_schedule_stops:member_id"),
    "member_requests": ("request_layout:request_id", "request_cancel_reasons:request_id"),
    "member_executions": ("execution_continuations:execution_id", "execution_followups:execution_id",
                          "execution_schedules:execution_id", "retried_requests:execution_id",
                          "execution_proposals:execution_id"),
    "discussion_sessions": ("session_state:session_id", "session_limits:session_id",
                            "session_round_budgets:session_id", "session_pauses:session_id",
                            "session_options:session_id", "session_requests:session_id", "task_message_sources:session_id"),
    "messages": ("message_withdrawals:message_id", "message_relays:message_id",
                 "guest_message_sources:message_id", "message_details:message_id", "moss_channel_out:message_id",
                 "moss_delegations:message_id"),
}

EXECUTION_STATE_COLUMNS = """id room_id member_id client_id status session_id created_at finished_at result changes
    delivered_files changes_provisional edited cwd paused_at model effort""".split()
TEXT_SCOPE = """CASE {row}.owner
    WHEN 'room' THEN {row}.owner_id
    WHEN 'session_request' THEN (SELECT s.room_id FROM session_requests r JOIN discussion_sessions s
        ON s.id=r.session_id WHERE r.id={row}.owner_id)
    WHEN 'execution' THEN CASE WHEN {row}.field NOT LIKE 'note:%'
        THEN (SELECT room_id FROM member_executions WHERE id={row}.owner_id) END
    END"""


def bump_sql(scope):
    """Update a room or quota account scope, ignoring a deleted/missing parent."""
    return f"""INSERT INTO runner_room_revisions(scope, token)
        SELECT key, lower(hex(randomblob(16))) FROM (SELECT {scope} AS key)
        WHERE key GLOB 'quota:*' OR EXISTS(SELECT 1 FROM rooms WHERE id=key)
        ON CONFLICT(scope) DO UPDATE SET token=excluded.token;"""


def add_triggers(connection, table, scope, watched_columns=()):
    """Remember inserts, deletes and effective changes, including writes from other connections."""
    update = f"UPDATE OF {','.join(watched_columns)}" if watched_columns else "UPDATE"
    changed = " OR ".join(f"OLD.{column} IS NOT NEW.{column}" for column in watched_columns)
    old, new = (scope.format(row=row) for row in ("OLD", "NEW"))
    for operation, when, statements in (
        ("INSERT", "", bump_sql(new)),
        (update, f"WHEN {changed}" if changed else "", bump_sql(new) + bump_sql(f"CASE WHEN ({old}) IS NOT ({new}) THEN ({old}) END")),
        ("DELETE", "", bump_sql(old)),
    ):
        name = f"runner_revision_{table}_{operation.split()[0].lower()}"
        replace_trigger(connection, name, f"AFTER {operation} ON {table} {when} BEGIN {statements} END")


def replace_trigger(connection, name, definition):
    """Refresh a trigger from the current code within the caller's migration transaction."""
    connection.execute(f"DROP TRIGGER IF EXISTS {name}")
    connection.execute(f"CREATE TRIGGER {name} {definition}")


def install(connection):
    """Install Python runner revision tracking after all room tables have been migrated."""
    begin_write(connection)
    connection.execute("""CREATE TABLE IF NOT EXISTS runner_room_revisions (
        scope TEXT PRIMARY KEY, token TEXT NOT NULL)""")
    for spec in ROOM_TABLES:
        table, _, key = spec.partition(":")
        add_triggers(connection, table, "{row}." + (key or "room_id"))
    add_triggers(connection, "member_executions", "{row}.room_id", EXECUTION_STATE_COLUMNS)
    for parent, specs in RELATED_TABLES.items():
        for spec in specs:
            table, key = spec.split(":")
            add_triggers(connection, table, f"(SELECT room_id FROM {parent} WHERE id={{row}}.{key})")
    add_triggers(connection, "stored_texts", TEXT_SCOPE)
    add_triggers(connection, "account_quotas", "'quota:' || {row}.account",
                 ("account", "quota", "updated_at"))
    replace_trigger(connection, "runner_revision_room_cleanup",
                    "AFTER DELETE ON rooms BEGIN DELETE FROM runner_room_revisions WHERE scope=OLD.id; END")


def fingerprint(connection, room_id):
    """Read indexed room/account tokens and include the Goal fallback deadline."""
    tokens = [row[0] for row in connection.execute("""SELECT token FROM runner_room_revisions
        WHERE scope IN (SELECT ?1 UNION SELECT 'quota:' || u.account FROM room_members m
            JOIN member_usage u ON u.member_id=m.id WHERE m.room_id=?1 AND m.status<>'removed')
        ORDER BY scope""", (room_id,))]
    now = int(time.time())
    goal_due = connection.execute("""SELECT EXISTS(SELECT 1 FROM room_goals
        WHERE room_id=? AND status IN ('active','paused') AND status='active'
          AND phase<>'doing' AND phase_until BETWEEN 1 AND ?)""", (room_id, now)).fetchone()[0]
    return json.dumps([PROCESS_EPOCH, room_id, tokens, goal_due], separators=(",", ":"))
