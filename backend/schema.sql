CREATE TABLE IF NOT EXISTS rooms (
    host_strategy TEXT NOT NULL DEFAULT '',
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL,
    state_text TEXT NOT NULL DEFAULT '', state_until INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS room_directory (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id),
    position INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
    system_kind TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO room_directory (room_id,position)
    SELECT id,ROW_NUMBER() OVER (ORDER BY created_at,id) FROM rooms;
CREATE TRIGGER IF NOT EXISTS add_room_to_directory AFTER INSERT ON rooms
BEGIN
    INSERT INTO room_directory (room_id,position)
        VALUES (NEW.id,(SELECT COALESCE(MAX(position),0)+1 FROM room_directory));
END;
-- `directories` is a JSON array of absolute paths: the first is the main project directory of rooms created in the
-- folder, the rest their other project directories. Rooms keep their own copy; editing the folder only changes new rooms.
CREATE TABLE IF NOT EXISTS topic_folders (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, directories TEXT NOT NULL DEFAULT '[]',
    system_kind TEXT NOT NULL DEFAULT ''
);
-- A room's published share link on the official share site; the manage token lets the owner renew or revoke it from any
-- device. Never part of a room backup.
CREATE TABLE IF NOT EXISTS room_share_links (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    share_id TEXT NOT NULL, url TEXT NOT NULL, manage_token TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    card_json TEXT NOT NULL DEFAULT '{}', card_edits TEXT NOT NULL DEFAULT '{}'
);
-- Site-wide preferences of the person managing the site; `last_room` is the room they last opened on any device.
CREATE TABLE IF NOT EXISTS site_preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS directory_settings (
    id INTEGER PRIMARY KEY CHECK (id=1),
    uncategorized_position INTEGER CHECK (uncategorized_position>=0)
);
CREATE TABLE IF NOT EXISTS room_folder_assignments (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id),
    folder_id TEXT REFERENCES topic_folders(id) ON DELETE SET NULL
);
INSERT OR IGNORE INTO room_folder_assignments (room_id,folder_id)
    SELECT id,NULL FROM rooms;
CREATE TRIGGER IF NOT EXISTS add_room_to_folder_assignments AFTER INSERT ON rooms
BEGIN
    INSERT INTO room_folder_assignments (room_id,folder_id) VALUES (NEW.id,NULL);
END;
CREATE TABLE IF NOT EXISTS room_creations (
    submission_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL UNIQUE REFERENCES rooms(id),
    request_text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS room_user_requests (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id),
    text TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS room_briefs (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id),
    text TEXT NOT NULL, until INTEGER NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id),
    author TEXT NOT NULL, text TEXT NOT NULL, reply_to INTEGER REFERENCES messages(id),
    source TEXT NOT NULL, submission_id TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(room_id, submission_id)
);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, id);
CREATE INDEX IF NOT EXISTS messages_room_created ON messages(room_id, created_at);
CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    private_scope INTEGER NOT NULL DEFAULT 0,
    private_chat_id INTEGER REFERENCES private_chats(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    file_name TEXT NOT NULL, content_type TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    actor TEXT NOT NULL, submission_id TEXT NOT NULL, created_at TEXT NOT NULL,
    -- Pixel size as shown (EXIF rotation applied) of PNG/JPEG/GIF/WebP images; 0 when the header gives none,
    -- NULL when not measured yet.
    width INTEGER, height INTEGER,
    -- The type (image/webp or image/jpeg) of a smaller copy a page made for showing in messages; NULL when none.
    thumbnail_type TEXT,
    -- When the owner cleared the original bytes to free space (the record and thumbnail stay); NULL while kept.
    cleared_at TEXT,
    storage TEXT, object_name TEXT, stored_at TEXT, object_scope TEXT,
    UNIQUE(room_id, submission_id)
);
CREATE TABLE IF NOT EXISTS cloud_folders (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES cloud_folders(id) ON DELETE SET NULL,
    name TEXT NOT NULL, created_at TEXT NOT NULL,
    trashed_at TEXT, trash_root TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_folders_live_name
    ON cloud_folders(COALESCE(parent_id,''), name) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS cloud_folders_parent ON cloud_folders(parent_id);
CREATE INDEX IF NOT EXISTS cloud_folders_trash_root ON cloud_folders(trash_root);
-- Independent copies survive removal of their source room; the account can still list, download or delete them.
CREATE TABLE IF NOT EXISTS cloud_files (
    id TEXT PRIMARY KEY,
    room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('attachment','project_file','project_folder','upload')),
    source_ref TEXT NOT NULL,
    file_name TEXT NOT NULL, content_type TEXT NOT NULL,
    size INTEGER NOT NULL, object_name TEXT NOT NULL,
    submission_id TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
    stored_at TEXT, cleared_at TEXT,
    purpose TEXT NOT NULL DEFAULT 'keep', expires_at TEXT, source_version TEXT,
    folder_id TEXT REFERENCES cloud_folders(id) ON DELETE SET NULL,
    trashed_at TEXT, trash_root TEXT, thumbnail_type TEXT,
    purge_started INTEGER NOT NULL DEFAULT 0,
    UNIQUE(room_id, submission_id)
);
CREATE INDEX IF NOT EXISTS cloud_files_folder ON cloud_files(folder_id);
CREATE INDEX IF NOT EXISTS cloud_files_trash_root ON cloud_files(trash_root);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_drive_submissions ON cloud_files(submission_id)
    WHERE room_id IS NULL AND source_kind='upload';
CREATE INDEX IF NOT EXISTS cloud_transfers_due ON cloud_files(expires_at)
    WHERE purpose != 'keep' AND cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS cloud_files_pending ON cloud_files(created_at)
    WHERE stored_at IS NULL AND cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id, position);
-- Applied to existing databases too by init_database, which reruns this schema at startup.
CREATE INDEX IF NOT EXISTS attachments_room_message ON attachments(room_id, message_id);
CREATE INDEX IF NOT EXISTS attachments_live_cloud_size ON attachments(size)
    WHERE storage='object' AND object_name IS NOT NULL AND cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS cloud_files_live_size ON cloud_files(size) WHERE cleared_at IS NULL;
CREATE TRIGGER IF NOT EXISTS validate_attachment_link BEFORE UPDATE OF message_id ON attachments
WHEN NEW.message_id IS NOT NULL AND (
    (OLD.message_id IS NOT NULL AND OLD.message_id != NEW.message_id)
    OR NOT EXISTS (
        SELECT 1 FROM messages m JOIN message_details d ON d.message_id=m.id
        WHERE m.id=NEW.message_id AND m.room_id=NEW.room_id AND d.submitted_by=NEW.actor
    )
)
BEGIN
    SELECT RAISE(ABORT, 'attachment_unavailable');
END;
CREATE TABLE IF NOT EXISTS message_summaries (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id),
    text TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS message_host_experience (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    experience_id TEXT NOT NULL, text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS host_experience_usage ON message_host_experience(experience_id);
CREATE TABLE IF NOT EXISTS message_dispatch_reasons (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_settings (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id),
    host TEXT NOT NULL, background TEXT NOT NULL DEFAULT '', boundaries TEXT NOT NULL DEFAULT '',
    experts TEXT NOT NULL, focus TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS message_details (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id),
    kind TEXT NOT NULL DEFAULT 'opinion', submitted_by TEXT NOT NULL
);
-- A member's message spoken on its own (its user asked in its own window), bound to no request or execution.
CREATE TABLE IF NOT EXISTS proactive_messages (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);
-- A card in a room naming a room its host created (`child`) or the room whose host created it (`parent`); the runner
-- writes one on each side after `host-control create-room`. Wakes nobody; one per pair of rooms.
CREATE TABLE IF NOT EXISTS room_links (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    other_room_id TEXT NOT NULL,
    relation TEXT NOT NULL CHECK(relation IN ('child','parent')),
    host TEXT NOT NULL,
    UNIQUE(room_id, other_room_id)
);
-- Sender-side receipts survive deletion of the destination room.
CREATE TABLE IF NOT EXISTS room_relay_sends (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    target_room_id TEXT NOT NULL,
    target_message_id INTEGER,
    queued_id INTEGER,
    interrupted INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'delivered' CHECK(state IN ('queued','delivered','replied','cancelled')),
    host TEXT NOT NULL,
    member TEXT NOT NULL DEFAULT ''
);
-- One tracked delegation per original MOSS send card. Child IDs stay useful as history even after deletion.
CREATE TABLE IF NOT EXISTS moss_delegations (
    message_id INTEGER PRIMARY KEY REFERENCES room_relay_sends(message_id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT '' CHECK(state IN ('','waiting','waiting_user','completed','failed','cancelled','unreported')),
    summary TEXT NOT NULL DEFAULT '',
    result_message_id INTEGER,
    reminder_message_id INTEGER,
    review_message_id INTEGER,
    updated_at TEXT
);
CREATE INDEX IF NOT EXISTS moss_delegation_destination ON room_relay_sends(target_room_id,room_id);
CREATE INDEX IF NOT EXISTS room_relay_sends_room ON room_relay_sends(room_id);
CREATE INDEX IF NOT EXISTS moss_delegations_state ON moss_delegations(state);
-- Each rework is still its own dispatch and review. The first card follows the latest attempt.
CREATE TABLE IF NOT EXISTS moss_reworks (
    message_id INTEGER PRIMARY KEY REFERENCES room_relay_sends(message_id) ON DELETE CASCADE,
    root_message_id INTEGER NOT NULL REFERENCES room_relay_sends(message_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS moss_rework_root ON moss_reworks(root_message_id,message_id);
-- A question sent back to MOSS belongs to a specific child delegation, even while queued.
CREATE TABLE IF NOT EXISTS moss_decision_links (
    parent_room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    delegation_id INTEGER NOT NULL REFERENCES room_relay_sends(message_id) ON DELETE CASCADE,
    PRIMARY KEY(parent_room_id,submission_id)
);
CREATE INDEX IF NOT EXISTS moss_decision_delegation ON moss_decision_links(delegation_id);
CREATE TABLE IF NOT EXISTS moss_task_rooms (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    source_window_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
    source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    project_access TEXT NOT NULL DEFAULT 'write' CHECK(project_access IN ('write','full'))
);
-- A MOSS group window is bound to one channel chat; restore its archived room before reusing it.
CREATE TABLE IF NOT EXISTS moss_windows (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    UNIQUE(channel,chat_id)
);
-- Group delegations and upward reports share a daily allowance, retained across conversation clears.
CREATE TABLE IF NOT EXISTS moss_group_deliveries (
    channel TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('task','report')),
    submission_id TEXT NOT NULL,
    charged INTEGER NOT NULL CHECK(charged IN (0,1)),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(channel,chat_id,kind,submission_id)
);
CREATE INDEX IF NOT EXISTS moss_group_delivery_time ON moss_group_deliveries(channel,chat_id,created_at);
-- Clearing a window retires a conversation, not its settings or the group it belonged to.
CREATE TABLE IF NOT EXISTS moss_window_clears (
    previous_room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
    submission_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    channel TEXT,
    chat_id TEXT,
    archived_at TEXT NOT NULL
);
-- Platform message identity and sender metadata for messages received through an external MOSS window.
CREATE TABLE IF NOT EXISTS external_message_sources (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    platform_message_id TEXT NOT NULL,
    mentioned INTEGER NOT NULL CHECK(mentioned IN (0,1)),
    owner INTEGER NOT NULL CHECK(owner IN (0,1)),
    UNIQUE(room_id,platform_message_id)
);
CREATE TABLE IF NOT EXISTS moss_send_tickets (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    ticket TEXT NOT NULL, target TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS moss_channel_out (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    channel TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    platform_ids TEXT NOT NULL DEFAULT '[]'
);
-- A private answer that the group-window runner records but does not deliver to the group.
CREATE TABLE IF NOT EXISTS moss_silent_answers (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);
-- An owner-credential message the host of another room sent here through `host-control room-post`: where it came from.
-- Only a label; the write itself is the owner's, so it routes and wakes like the owner's own message.
CREATE TABLE IF NOT EXISTS message_relays (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    source_room_id TEXT NOT NULL,
    chain TEXT NOT NULL DEFAULT '[]',
    origin TEXT NOT NULL DEFAULT 'report',
    speak INTEGER NOT NULL DEFAULT 0,
    expect TEXT NOT NULL DEFAULT 'reply',
    reply_to INTEGER,
    host TEXT NOT NULL,
    member TEXT NOT NULL DEFAULT ''
);
-- Site administrator account (single user) and its login sessions. Raw tokens and passwords are never stored.
CREATE TABLE IF NOT EXISTS site_admin (
    id INTEGER PRIMARY KEY CHECK(id=1),
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '',
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
-- Logins end after a week unused or a month in all; label is the browser that signed in. The older table
-- admin_sessions held logins that never expired and is no longer read, so upgrading signs everyone out once.
CREATE TABLE IF NOT EXISTS admin_logins (
    token_hash TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
);
-- Wrong-password backoff per client address; the row with source '*' counts all addresses within an hour.
-- site_admin.failed_attempts and locked_until are no longer used.
-- The online website has no accounts: it accepts a device only if the paired computer signed it into its device list.
-- machine_sign_keys holds each computer's signing key; machine_devices its latest signed list (devices' public keys and
-- expiry). Website passkey tables of an earlier version (admin_passkeys, admin_challenges) are no longer read.
CREATE TABLE IF NOT EXISTS machine_sign_keys (
    machine_id TEXT PRIMARY KEY REFERENCES local_machines(id) ON DELETE CASCADE,
    sign_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS machine_devices (
    machine_id TEXT PRIMARY KEY REFERENCES local_machines(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    signature TEXT NOT NULL,
    issued_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_attempts (
    source TEXT PRIMARY KEY,
    failed INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
-- One-time registration token from `codiscuss token` on the deploying computer; cleared once the administrator registers.
CREATE TABLE IF NOT EXISTS admin_setup (
    id INTEGER PRIMARY KEY CHECK(id=1),
    token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- Every room is a free collaboration room; a discussion is a session inside it. Holds the owner's control hash.
CREATE TABLE IF NOT EXISTS room_modes (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode='free'),
    control_hash TEXT NOT NULL DEFAULT ''
);

-- A room's limits for its next discussion, set at creation or in the topic while no discussion is open; a started
-- discussion copies them into session_limits.
CREATE TABLE IF NOT EXISTS discussion_limits (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    max_rounds INTEGER NOT NULL DEFAULT 0,
    max_minutes INTEGER NOT NULL DEFAULT 0,
    execution_minutes INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO discussion_limits(room_id,execution_minutes) SELECT id,0 FROM rooms;
DROP TRIGGER IF EXISTS limits_room_created;
CREATE TRIGGER limits_room_created AFTER INSERT ON rooms
BEGIN
    INSERT INTO discussion_limits(room_id,execution_minutes) VALUES (NEW.id,0);
END;
-- Freeze dispatch-to-publication time independently of the recent execution list.
CREATE TABLE IF NOT EXISTS message_timings (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    elapsed_seconds INTEGER NOT NULL CHECK(elapsed_seconds>=0)
);
-- A failed assertion rolls back the whole D1 batch, including concurrent writes.
CREATE TABLE IF NOT EXISTS runtime_assertions (
    id TEXT PRIMARY KEY, allowed INTEGER NOT NULL CHECK(allowed=1)
);
-- Triggers of the retired discussion-room model (speaking floor, turns, relay, room-scoped runtime and phase).
-- Dropped on every start so an older database stops enforcing them; its leftover tables are removed by
-- migrations/drop_legacy_discussion.sql.
DROP TRIGGER IF EXISTS reject_archived_resume;
DROP TRIGGER IF EXISTS validate_turn_answer;
DROP TRIGGER IF EXISTS reject_inactive_opinion;
DROP TRIGGER IF EXISTS reject_inactive_turn;
DROP TRIGGER IF EXISTS reject_conclusion_with_open_turn;
DROP TRIGGER IF EXISTS require_opinion_turn;
DROP TRIGGER IF EXISTS initialize_room_floor;
DROP TRIGGER IF EXISTS transfer_host_floor;
DROP TRIGGER IF EXISTS require_message_floor;
DROP TRIGGER IF EXISTS return_message_floor;
DROP TRIGGER IF EXISTS require_host_floor;
DROP TRIGGER IF EXISTS nominate_expert_floor;
DROP TRIGGER IF EXISTS cancel_turn_floor;
DROP TRIGGER IF EXISTS limits_topic_started;
DROP TRIGGER IF EXISTS limits_phase_started;
DROP TRIGGER IF EXISTS limits_turn_started;
DROP TRIGGER IF EXISTS record_event_timing;
DROP TRIGGER IF EXISTS runtime_generation;
DROP TRIGGER IF EXISTS runtime_turn_created;
DROP TRIGGER IF EXISTS relay_turn_promoted;
DROP TRIGGER IF EXISTS relay_plan_replaced;
DROP TRIGGER IF EXISTS relay_hold_user_message;
DROP TRIGGER IF EXISTS relay_hold_goal;
DROP TRIGGER IF EXISTS relay_hold_topic;
DROP TRIGGER IF EXISTS relay_plan_concluded;
DROP TRIGGER IF EXISTS relay_plan_participants;
DROP TRIGGER IF EXISTS runtime_turn_answered;
DROP TRIGGER IF EXISTS runtime_topic_stop;
DROP TRIGGER IF EXISTS runtime_user_message;
DROP TRIGGER IF EXISTS runtime_turn_cancelled;
DROP TRIGGER IF EXISTS runtime_archive;
DROP TRIGGER IF EXISTS runtime_participants_changed;
DROP TRIGGER IF EXISTS runtime_experts_changed;
DROP TRIGGER IF EXISTS runtime_goal_changed;
DROP TRIGGER IF EXISTS runtime_constraints_changed;
DROP TRIGGER IF EXISTS pause_clock_stopped;
DROP TRIGGER IF EXISTS pause_clock_resumed;
DROP TRIGGER IF EXISTS session_for_new_discussion;
DROP TRIGGER IF EXISTS session_follows_phase_insert;
DROP TRIGGER IF EXISTS session_follows_phase;
DROP TRIGGER IF EXISTS conclusion_snapshot;
DROP TRIGGER IF EXISTS revision_free_settings_insert;
DROP TRIGGER IF EXISTS revision_free_settings_update;
-- Room members; their requests and executions follow.
CREATE TABLE IF NOT EXISTS room_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    adapter TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','host')),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','away','removed')),
    token_hash TEXT NOT NULL,
    read_until INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    access TEXT NOT NULL DEFAULT 'runner',
    session_mode TEXT NOT NULL DEFAULT 'new'
);
CREATE UNIQUE INDEX IF NOT EXISTS member_name ON room_members(room_id,name) WHERE status<>'removed';
CREATE UNIQUE INDEX IF NOT EXISTS member_credential ON room_members(room_id,token_hash) WHERE token_hash<>'';
CREATE INDEX IF NOT EXISTS room_members_by_status ON room_members(room_id,status);

-- Local service attestation, never a permission grant. Re-imported rooms require a fresh attestation.
CREATE TABLE IF NOT EXISTS member_review_capabilities (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    member_revision TEXT NOT NULL,
    config_version TEXT NOT NULL,
    adapter TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS invalidate_member_review_capability
AFTER UPDATE OF token_hash,status,adapter,access,session_mode ON room_members
WHEN NEW.token_hash<>OLD.token_hash OR NEW.status<>OLD.status OR NEW.adapter<>OLD.adapter
    OR NEW.access<>OLD.access OR NEW.session_mode<>OLD.session_mode
BEGIN
    INSERT INTO member_review_capabilities(member_id,member_revision,config_version,adapter,recorded_at,generation)
        VALUES(NEW.id,'','',NEW.adapter,0,1)
        ON CONFLICT(member_id) DO UPDATE SET member_revision='',config_version='',generation=generation+1;
END;
-- A manual member's own software session, reported by its CLI on posting; the local service uses it to take the member over.
CREATE TABLE IF NOT EXISTS member_sessions (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    client TEXT NOT NULL
);
-- Why the local service could not take over a manual member's reported session; shown only while that session is still the reported one.
CREATE TABLE IF NOT EXISTS member_adopt_failures (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reason TEXT NOT NULL
);
-- A manual member's own registration; it is bound to the credential it used, so a re-issued credential must register again.
CREATE TABLE IF NOT EXISTS member_registrations (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    registered_at TEXT NOT NULL
);
-- Marks members of the retired web-relay access; no new rows are written.
CREATE TABLE IF NOT EXISTS member_manual_sources (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source='web')
);
CREATE TABLE IF NOT EXISTS member_executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'dispatched'
        CHECK(status IN ('dispatched','started','completed','cancelled','failed')),
    session_id TEXT NOT NULL DEFAULT '',
    lease_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL DEFAULT '',
    changes TEXT NOT NULL DEFAULT '',
    delivered_files TEXT,
    -- 1 while `changes` is what had changed when the answer arrived; the report after the software exits replaces it.
    changes_provisional INTEGER NOT NULL DEFAULT 0,
    -- The changed files the member's own edit tools wrote; '' when its software could not tell (see possible_conflicts).
    edited TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    activity TEXT NOT NULL DEFAULT '',
    activity_at INTEGER NOT NULL DEFAULT 0,
    -- When the owner paused it from the private chat (0 = not paused): the runner stopped its software turn and resumes
    -- the same execution in the same session with the owner's next line; the execution itself stays live.
    paused_at INTEGER NOT NULL DEFAULT 0,
    -- The model and effort this execution ran with, as the runner's adapter reported them ('' when unknown): the
    -- chosen ones on delivery, replaced by what the software's session log says once it ends. Shown on the card.
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    UNIQUE(room_id,client_id)
);
-- Dispatch review facts kept separately from execution and message rows.
CREATE TABLE IF NOT EXISTS host_execution_versions (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    package_version TEXT NOT NULL,
    prompt_hash TEXT NOT NULL,
    skill_hash TEXT
);
CREATE TABLE IF NOT EXISTS dispatch_feedback (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    rating TEXT NOT NULL CHECK(rating IN ('good','bad')),
    should_be TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_feedback_cases (
    message_id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL,
    snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dispatch_feedback_cases_room ON dispatch_feedback_cases(room_id,message_id);
CREATE TABLE IF NOT EXISTS dispatch_withdrawals (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    legacy INTEGER NOT NULL DEFAULT 0,
    redirect_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS dispatch_withdrawn_requests (
    request_id INTEGER PRIMARY KEY REFERENCES member_requests(id) ON DELETE CASCADE
);
-- What the owner wrote about each member (strengths, division of work), by name so it survives leaving and rejoining.
CREATE TABLE IF NOT EXISTS member_descriptions (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,name)
);
-- Display labels the owner gave members (e.g. from a named preset); screens show them, the name stays the identity.
CREATE TABLE IF NOT EXISTS member_labels (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,name)
);
-- Progress notes the runner saw a member's software write between tool calls; numbered per execution so a retried renewal adds nothing.
CREATE TABLE IF NOT EXISTS execution_notes (
    execution_id INTEGER NOT NULL REFERENCES member_executions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(execution_id,seq)
);
-- Operations a member's software refused without asking, since a headless run cannot ask for approval; reported once by the
-- runner after the process ends, as a JSON list of {tool, detail, rule}, so the owner can see and allow them.
CREATE TABLE IF NOT EXISTS execution_denials (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    denials TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS execution_diagnostics (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    details TEXT NOT NULL
);
-- A manual member's session refused a delivery: the runner keeps the execution and delivers again at retry_at
-- (0 while delivering). The owner may ask for it now or stop it, and the runner then fails it. Not part of backups.
-- What the runner's adapter classified a failed execution as ('quota' a usage limit, 'auth' signed out,
-- 'output_truncated' the model's reply hit its output cap) and, for 'quota', the reset time it reported, as the
-- software's own text, plus `reset_at` (Unix seconds, 0 when unknown) when the adapter could compute it.
-- An unclassified failure has no row. Retrying the execution removes it.
CREATE TABLE IF NOT EXISTS execution_failures (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    failure_class TEXT NOT NULL CHECK(failure_class IN ('quota','auth','output_truncated','compaction_failed','policy_blocked','region_blocked')),
    resets TEXT NOT NULL DEFAULT '',
    failed_at INTEGER NOT NULL,
    reset_at INTEGER NOT NULL DEFAULT 0
);
-- The requests an execution carried before they moved to another: a failed one the owner retried, or a turn the owner
-- interrupted by sending a message at once. Its card keeps its place under their message. Not part of backups.
CREATE TABLE IF NOT EXISTS retried_requests (
    execution_id INTEGER NOT NULL REFERENCES member_executions(id) ON DELETE CASCADE,
    request_id INTEGER NOT NULL REFERENCES member_requests(id) ON DELETE CASCADE,
    retried_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (execution_id, request_id)
);
CREATE TABLE IF NOT EXISTS execution_retries (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    retry_at INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    stopped INTEGER NOT NULL DEFAULT 0
);
-- Phases the runner saw a member's software go through in one execution, as
-- millisecond offsets from its delivery; numbered per execution, and a resent segment keeps the later end. Not part of backups.
CREATE TABLE IF NOT EXISTS execution_segments (
    source TEXT NOT NULL CHECK(source='free'),
    execution_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    tool TEXT NOT NULL DEFAULT '',
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    PRIMARY KEY(source,execution_id,seq)
);
CREATE INDEX IF NOT EXISTS execution_segments_room ON execution_segments(room_id);
CREATE INDEX IF NOT EXISTS execution_segments_by_phase ON execution_segments(source,execution_id,phase);
-- One live execution per member: different members may run in parallel, one session never twice.
CREATE UNIQUE INDEX IF NOT EXISTS one_member_execution ON member_executions(member_id)
    WHERE status IN ('dispatched','started');
CREATE INDEX IF NOT EXISTS member_executions_member ON member_executions(member_id);
CREATE INDEX IF NOT EXISTS member_executions_member_room ON member_executions(member_id,room_id,id);
-- The client-id uniqueness index cannot satisfy ORDER BY id LIMIT on a room's history.
CREATE INDEX IF NOT EXISTS member_executions_room_recent ON member_executions(room_id,id);
CREATE INDEX IF NOT EXISTS member_executions_room_created ON member_executions(room_id,created_at);
CREATE INDEX IF NOT EXISTS member_executions_room_changes ON member_executions(room_id,id) WHERE changes<>'';
CREATE INDEX IF NOT EXISTS member_executions_room_live ON member_executions(room_id,id) WHERE status IN ('dispatched','started');
CREATE TABLE IF NOT EXISTS member_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','delivering','completed','cancelled','failed')),
    execution_id INTEGER REFERENCES member_executions(id),
    answer_id INTEGER REFERENCES messages(id),
    created_at INTEGER NOT NULL,
    chain_id INTEGER NOT NULL DEFAULT 0,
    batch_id INTEGER NOT NULL DEFAULT 0,
    purpose TEXT NOT NULL DEFAULT 'ask',
    created_by TEXT NOT NULL DEFAULT 'user',
    UNIQUE(message_id,member_id)
);
CREATE INDEX IF NOT EXISTS member_requests_open ON member_requests(member_id,status);
CREATE TABLE IF NOT EXISTS room_observer_eligible (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS room_observer_seats (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER REFERENCES room_members(id) ON DELETE SET NULL,
    generation INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS observer_handoffs (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    handoff_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    request_id INTEGER REFERENCES member_requests(id) ON DELETE SET NULL,
    PRIMARY KEY(room_id,batch_id)
);
CREATE INDEX IF NOT EXISTS observer_handoffs_request ON observer_handoffs(request_id);
CREATE UNIQUE INDEX IF NOT EXISTS observer_pending_request ON member_requests(member_id)
    WHERE purpose='observe' AND created_by='system' AND status='pending';
CREATE TABLE IF NOT EXISTS observation_messages (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS member_requests_execution ON member_requests(execution_id);
CREATE INDEX IF NOT EXISTS member_requests_answer ON member_requests(answer_id);
CREATE INDEX IF NOT EXISTS member_requests_room_answer ON member_requests(room_id,answer_id);
CREATE INDEX IF NOT EXISTS member_requests_room ON member_requests(room_id);
CREATE INDEX IF NOT EXISTS member_requests_room_chain ON member_requests(room_id,chain_id);
CREATE INDEX IF NOT EXISTS member_requests_room_status ON member_requests(room_id,status);
CREATE INDEX IF NOT EXISTS member_requests_by_message ON member_requests(room_id,message_id,status);
CREATE INDEX IF NOT EXISTS member_requests_batch ON member_requests(batch_id,status);

-- A live execution may release the room without losing its original requests.
CREATE TABLE IF NOT EXISTS detached_executions (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS restarted_message_parents (
    request_id INTEGER PRIMARY KEY REFERENCES member_requests(id) ON DELETE CASCADE,
    parent_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE
);
-- Where a request's cards sit on the page: the room's latest message when the request was made. The page shows every
-- card (working, failed, stopped, answer) under the top-level message at or before it, ordered by when its work started,
-- whatever kind of request it is. Kept at creation so later messages never move it. Rows made before this table get the
-- latest message no newer than the request (and before its answer).
CREATE TABLE IF NOT EXISTS request_layout (
    request_id INTEGER PRIMARY KEY REFERENCES member_requests(id) ON DELETE CASCADE,
    after_message_id INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS request_layout_insert AFTER INSERT ON member_requests
BEGIN
    INSERT OR IGNORE INTO request_layout (request_id,after_message_id)
    VALUES (NEW.id, COALESCE((SELECT MAX(id) FROM messages WHERE room_id=NEW.room_id), NEW.message_id));
END;
INSERT OR IGNORE INTO request_layout (request_id,after_message_id)
SELECT r.id, COALESCE((SELECT m.id FROM messages m WHERE m.room_id=r.room_id AND m.id>=r.message_id
    AND m.id<COALESCE(r.answer_id,9223372036854775807) AND CAST(strftime('%s',m.created_at) AS INTEGER)<=r.created_at
    ORDER BY m.id DESC LIMIT 1), r.message_id)
FROM member_requests r WHERE NOT EXISTS (SELECT 1 FROM request_layout l WHERE l.request_id=r.id);
-- Web chatbots are no longer members: earlier ones are removed and their open requests cancelled; their messages keep
-- the author name. member_manual_sources stays only to recognise those earlier members.
UPDATE member_requests SET status='cancelled' WHERE status IN ('pending','delivering') AND member_id IN (
    SELECT member_id FROM member_manual_sources UNION SELECT id FROM room_members WHERE access='online');
INSERT OR IGNORE INTO member_manual_sources (member_id,source) SELECT id,'web' FROM room_members WHERE access='online';
UPDATE room_members SET access='manual' WHERE access='online';
UPDATE room_members SET status='removed',role='member' WHERE status<>'removed' AND id IN (SELECT member_id FROM member_manual_sources);
-- One durable disposition per @everyone message; also prevents a host fallback from being routed again after restart.
-- The original group request may be deleted for a sequential queue, so request_id is a receipt, not a foreign key.
CREATE TABLE IF NOT EXISTS group_routes (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    request_id INTEGER NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('all','sequential','host'))
);
-- An @everyone message answered at once in a room with a host: once every answer ends, the host is handed it once to
-- sum up and arrange what comes next. The row goes when that hand-over is decided.
CREATE TABLE IF NOT EXISTS group_summaries (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    chain_id INTEGER NOT NULL
);
-- Visible record of each smart-scheduling decision in a discussion; it is not a message and moves no round or floor.
CREATE TABLE IF NOT EXISTS scheduler_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    after_message_id INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK(kind IN ('interjection','round')),
    label TEXT NOT NULL,
    confidence REAL,
    applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
    provider TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduler_decisions_room ON scheduler_decisions(room_id,id);
-- What the decision model was asked and chose, shown folded under the decision; not part of backups.
CREATE TABLE IF NOT EXISTS scheduler_decision_details (
    decision_id INTEGER PRIMARY KEY REFERENCES scheduler_decisions(id) ON DELETE CASCADE,
    detail TEXT NOT NULL
);
-- The owner's verdict on one decision; a 'bad' one may also say who should have answered and why.
-- Kept apart from the decision so older databases need no column change.
CREATE TABLE IF NOT EXISTS scheduler_feedback (
    decision_id INTEGER PRIMARY KEY REFERENCES scheduler_decisions(id) ON DELETE CASCADE,
    rating TEXT NOT NULL CHECK(rating IN ('good','bad')),
    should_be TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
-- Messages the local service is still asking the decision model about; a transient marker, not part of backups.
CREATE TABLE IF NOT EXISTS scheduler_routing (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, message_id)
);
-- Older development databases may retain execution_deliveries; it is no longer read or written.
-- The background work an execution's software left running or finished (sub-agents, background commands, monitors,
-- schedules), as its adapter last listed it: a JSON list of {id, kind, title, state, started_at, ended_at, next_at,
-- schedule}. A side table so older databases need no column change; executions are not backed up, so neither is this.
CREATE TABLE IF NOT EXISTS execution_background_tasks (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    tasks TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
);
-- What the runner's adapter reported each execution can do (stop it, see its progress), and whether its software stopped
-- once the execution was voided: the page describes a stop as it really went (a window or App the runner cannot stop
-- keeps generating). A side table so older databases need no column change; executions are not backed up, so neither is this.
CREATE TABLE IF NOT EXISTS execution_capabilities (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    stoppable INTEGER CHECK(stoppable IN (0,1)),
    progress INTEGER CHECK(progress IN (0,1)),
    stop_result TEXT NOT NULL DEFAULT '' CHECK(stop_result IN ('','stopped','unstoppable','unconfirmed')),
    steer INTEGER CHECK(steer IN (0,1)),
    -- The runner can stop the software's turn and continue the same session, so a pause keeps the execution.
    resume INTEGER CHECK(resume IN (0,1)),
    group_owner_context INTEGER NOT NULL DEFAULT 0
);
-- What the owner said into one running execution without ending it (an interjection from the private-chat page), and
-- whether the runner got it into the member's software: pending until the runner reports delivered or failed. A retry
-- with the same submission_id is the same interjection. Not backed up, like the executions it belongs to.
CREATE TABLE IF NOT EXISTS execution_interjections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id INTEGER NOT NULL REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed')),
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(room_id,submission_id)
);
CREATE INDEX IF NOT EXISTS execution_interjections_execution ON execution_interjections(execution_id);
CREATE TABLE IF NOT EXISTS interjection_messages (
    interjection_id INTEGER NOT NULL REFERENCES execution_interjections(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    -- A request may contain more messages than fit. Keep its whole membership for idempotent replay.
    accepted INTEGER NOT NULL CHECK(accepted IN (0,1)),
    PRIMARY KEY(interjection_id, message_id)
);
CREATE INDEX IF NOT EXISTS accepted_interjection_messages ON interjection_messages(message_id) WHERE accepted=1;
CREATE TABLE IF NOT EXISTS group_interjection_transports (
    interjection_id INTEGER PRIMARY KEY REFERENCES execution_interjections(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS execution_window_reads (
    execution_id INTEGER NOT NULL REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    PRIMARY KEY(execution_id, room_id)
);
-- The owner's private chat with one room member: each row is one thing the owner said and the member's reply, outside
-- the room's messages, so other members never read it. It runs in the member's own session: while the member works on
-- a room execution that takes interjections it goes in as one (`interjected`, execution_id); otherwise it waits
-- (`pending`) until the member is idle and the runner runs it as its own turn (`running`), taking the reply from the
-- software's own output (`answered`). The owner may stop it (`stopped`); the runner reports `failed` with a reason.
CREATE TABLE IF NOT EXISTS private_chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK(kind IN ('message','compact')),
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','answered','failed','stopped','interjected')),
    reply TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    execution_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(room_id,submission_id)
);
CREATE TABLE IF NOT EXISTS private_chat_receipts (
    chat_id INTEGER PRIMARY KEY REFERENCES private_chats(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS private_chat_approvals (
    chat_id INTEGER NOT NULL REFERENCES private_chats(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    command TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','queued','allowed','denied','expired','closed')),
    decision TEXT CHECK(decision IN ('allow','deny')),
    PRIMARY KEY(chat_id,request_id)
);
CREATE INDEX IF NOT EXISTS private_chats_member ON private_chats(member_id,id);
-- What a rewind does to each runner member's session, as its adapter reported: cut by the runner, rebuilt each time
-- (fresh), or kept as it is. A member without a report is kept; manual and online members are always kept.
-- image_model: the image model it can generate and edit images with, '' when it has none.
CREATE TABLE IF NOT EXISTS member_capabilities (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    rewind TEXT NOT NULL CHECK(rewind IN ('cut','fresh','kept')),
    image_model TEXT NOT NULL DEFAULT ''
);
-- What a runner member's session context held after its latest reported execution (tokens, and the model's window, 0
-- when unknown), and which account's quota it draws on (`account_quotas`). Read from the software after a turn; not backed up.
CREATE TABLE IF NOT EXISTS member_usage (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    execution_id INTEGER NOT NULL DEFAULT 0,
    account TEXT NOT NULL DEFAULT '',
    context_used INTEGER NOT NULL DEFAULT 0,
    context_window INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
-- The tokens one execution's model calls took in all, as the runner's adapter read them after the turn: input not read
-- from cache, cache reads, cache writes and output. Shown on its card with the cache hit rate; not backed up.
CREATE TABLE IF NOT EXISTS execution_usage (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    member_id INTEGER NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS execution_usage_member ON execution_usage(member_id);
CREATE INDEX IF NOT EXISTS execution_usage_room ON execution_usage(room_id);
-- The latest usage limits (5-hour, 7-day and other windows) or prepaid balance one account showed, shared by every room on
-- this site: a software's sign-in (`Claude`, `Codex`, ...) or a model API key reference (`api:<name>`). `quota` is JSON.
CREATE TABLE IF NOT EXISTS account_quotas (
    account TEXT PRIMARY KEY,
    quota TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
-- Changed account quota readings for subscription utilization (retained for 180 days).
CREATE TABLE IF NOT EXISTS account_quota_history (
    id INTEGER PRIMARY KEY,
    account TEXT NOT NULL,
    group_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    minutes INTEGER NOT NULL,
    used REAL NOT NULL,
    resets_at INTEGER NOT NULL,
    read_at INTEGER NOT NULL,
    plan TEXT,
    reset_credits INTEGER
);
CREATE INDEX IF NOT EXISTS idx_account_quota_history_window
    ON account_quota_history(account, group_name, kind, minutes, id);
CREATE INDEX IF NOT EXISTS idx_account_quota_history_read_at ON account_quota_history(read_at);

-- What a member submitted for an execution the user had already voided. Refused as an answer, so it never joins the
-- transcript or AI reads; kept so the page can show the late work folded, and so a member the runner could not stop
-- is known to have finished that turn. One per execution; not backed up, like executions.
CREATE TABLE IF NOT EXISTS late_answers (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
-- Why a request was cancelled; a side table so older databases need no column change. Requests cancelled before it existed have no row.
CREATE TABLE IF NOT EXISTS request_cancel_reasons (
    request_id INTEGER PRIMARY KEY REFERENCES member_requests(id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK(reason IN ('user_stop','member_away','member_removed','rerouted','no_reply','archived',
                                         'guest_disconnected','guest_withdrawn'))
);
-- External members (backend/external_members.py): a room_members row with access='external' runs on another computer and
-- reaches this room only through the runner's gateway. Its grant, expiry and quota live here; `token_hash` repeats the
-- member's credential hash so every route can refuse that credential outside the member-scope routes. Ended members stay.
CREATE TABLE IF NOT EXISTS external_members (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    machine TEXT NOT NULL,
    claimed_at INTEGER NOT NULL DEFAULT 0,
    invite_version INTEGER NOT NULL DEFAULT 0,
    invite_duration TEXT NOT NULL DEFAULT '1h',
    machine_label TEXT NOT NULL DEFAULT '',
    -- What the other computer says it runs, for display only: an AI platform name and a model ID.
    platform TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL CHECK(scope IN ('discuss','read')),
    directories TEXT NOT NULL DEFAULT '[]',
    expires_at INTEGER NOT NULL,
    hourly_bytes INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    hourly_reads INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL DEFAULT 0,
    end_reason TEXT NOT NULL DEFAULT '' CHECK(end_reason IN ('','revoked','expired','left'))
);
CREATE INDEX IF NOT EXISTS external_member_credential ON external_members(token_hash);
-- Every read an external member asked for, allowed or not; quota counts come from here, so they survive restarts.
-- `at` is epoch milliseconds; `directory` is the opened directory's path at the time, shown to the owner only.
CREATE TABLE IF NOT EXISTS external_reads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    op TEXT NOT NULL CHECK(op IN ('ls','read','grep','pull','stat')),
    root INTEGER NOT NULL,
    directory TEXT NOT NULL,
    path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    allowed INTEGER NOT NULL,
    code TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    paths TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS external_reads_member ON external_reads(member_id,at);
-- The answer may leave the transcript while its patch is still needed for file rewind.
CREATE TABLE IF NOT EXISTS execution_proposals (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL UNIQUE,
    chain_id INTEGER NOT NULL,
    target_directory TEXT NOT NULL,
    root INTEGER NOT NULL,
    root_id TEXT NOT NULL,
    patch_sha256 TEXT NOT NULL,
    files TEXT NOT NULL,
    count INTEGER NOT NULL,
    added INTEGER NOT NULL,
    removed INTEGER NOT NULL,
    high_sensitivity INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','applying','applied','reverting','reverted','superseded')),
    superseded_by INTEGER,
    applied_at INTEGER,
    applied_seq INTEGER,
    reverted_at INTEGER,
    proposal_revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS execution_proposals_apply ON execution_proposals(applied_seq);
CREATE TABLE IF NOT EXISTS proposal_host_watermarks (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    applied_seq INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS proposal_host_watermark AFTER INSERT ON member_executions
WHEN EXISTS (SELECT 1 FROM room_members WHERE id=NEW.member_id AND role='host')
BEGIN
    INSERT INTO proposal_host_watermarks (execution_id,applied_seq)
    SELECT NEW.id,COALESCE(MAX(p.applied_seq),0) FROM execution_proposals p
    JOIN member_executions e ON e.id=p.execution_id WHERE e.room_id=NEW.room_id;
END;
-- A request the external member's computer declined or let time out; it is cancelled with reason 'no_reply' and the
-- page shows it as not agreed to.
CREATE TABLE IF NOT EXISTS external_declines (
    request_id INTEGER PRIMARY KEY REFERENCES member_requests(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK(outcome IN ('declined','timeout')),
    at INTEGER NOT NULL
);
-- Messages the owner took back: a retracted one no member began to handle, or the history a rewind returned to before.
-- AI readers no longer see them; the page keeps each in place. No room column, so it never clashes with messages.room_id in joins.
CREATE TABLE IF NOT EXISTS message_withdrawals (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('retracted','rewound')),
    created_at INTEGER NOT NULL
);
-- An indexed room lookup without adding a room_id column that would make existing message joins ambiguous.
CREATE TABLE IF NOT EXISTS message_withdrawal_rooms (
    message_id INTEGER PRIMARY KEY REFERENCES message_withdrawals(message_id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS message_withdrawal_rooms_room ON message_withdrawal_rooms(room_id,message_id);
INSERT INTO message_withdrawal_rooms(message_id,room_id)
    SELECT w.message_id,m.room_id FROM message_withdrawals w JOIN messages m ON m.id=w.message_id
    WHERE NOT EXISTS(SELECT 1 FROM message_withdrawal_rooms r WHERE r.message_id=w.message_id);
CREATE TRIGGER IF NOT EXISTS withdrawal_room_insert AFTER INSERT ON message_withdrawals
BEGIN
    INSERT INTO message_withdrawal_rooms(message_id,room_id) SELECT NEW.message_id,room_id FROM messages WHERE id=NEW.message_id;
END;
CREATE TRIGGER IF NOT EXISTS withdrawal_room_move AFTER UPDATE OF room_id ON messages
BEGIN
    UPDATE message_withdrawal_rooms SET room_id=NEW.room_id WHERE message_id=NEW.id;
END;
-- Each rewind and, per member id, the executions it took back (JSON {member id: [execution ids]}): before the member's next
-- execution the runner cuts its session before the earliest of them it finds. Not part of backups, since executions are not.
CREATE TABLE IF NOT EXISTS room_rewinds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    cuts TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    restore_files INTEGER NOT NULL DEFAULT 0 CHECK(restore_files IN (0,1)),
    restore_executions TEXT NOT NULL DEFAULT '[]',
    restore_result TEXT
);
-- What produced a decision (model, threshold, prompt and package versions), so ratings stay comparable across versions.
CREATE TABLE IF NOT EXISTS scheduler_decision_context (
    decision_id INTEGER PRIMARY KEY REFERENCES scheduler_decisions(id) ON DELETE CASCADE,
    context TEXT NOT NULL
);
-- The exact input the decision model saw (state and full questions with option descriptions); not part of backups.
CREATE TABLE IF NOT EXISTS scheduler_decision_inputs (
    decision_id INTEGER PRIMARY KEY REFERENCES scheduler_decisions(id) ON DELETE CASCADE,
    input TEXT NOT NULL
);
-- A self-contained copy of each decision the owner currently rates bad, kept when its room is deleted so prompts can be reviewed.
CREATE TABLE IF NOT EXISTS scheduler_feedback_cases (
    decision_id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL,
    room_title TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    should_be TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    rated_at TEXT NOT NULL
);
-- Smart scheduling's suggestion that another member answer an unnamed message. The host keeps the message;
-- the user may adopt before expires_at (waiting until the host's request ends for mode 'after'), otherwise it lapses.
CREATE TABLE IF NOT EXISTS member_recommendations (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    confidence REAL NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','waiting','adopted')),
    mode TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS member_recommendations_room ON member_recommendations(room_id,status);
CREATE INDEX IF NOT EXISTS member_recommendations_recent ON member_recommendations(room_id,message_id);
-- Ordinary members can suggest a response without creating work or spending a chain budget.
CREATE TABLE IF NOT EXISTS member_suggestions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id,member_id)
);
-- A host's dispatch: its named requests form one batch that hands back to the host once.
CREATE TABLE IF NOT EXISTS free_batches (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL,
    chain_id INTEGER NOT NULL,
    host_id INTEGER NOT NULL,
    settled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (room_id,batch_id)
);
-- A host's one-after-another dispatch: each step is a one-member batch hung on the previous answer and costs one chain round.
-- After the last member it hands back to the host; a loop's hand-back is a checkpoint from which the host (or smart
-- scheduling for it) may run the next pass. `steps` lists [pass, member_id, batch_id, position] for every step started.
-- `gates` are hand-backs after a step in the middle or at the end: [{after, repeat_from}] by step index; at one the host
-- goes on to the next step, or (with repeat_from) runs the steps from repeat_from again. `loop` is a gate after the last step.
CREATE TABLE IF NOT EXISTS free_sequences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chain_id INTEGER NOT NULL,
    host_id INTEGER NOT NULL,
    member_ids TEXT NOT NULL,
    loop INTEGER NOT NULL DEFAULT 0,
    pass INTEGER NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    batch_id INTEGER NOT NULL,
    answer_id INTEGER NOT NULL DEFAULT 0,
    handoff_request INTEGER NOT NULL DEFAULT 0,
    steps TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','checkpoint','done','stopped')),
    gates TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS free_sequences_batch ON free_sequences(room_id,batch_id);
CREATE INDEX IF NOT EXISTS free_sequences_handoff ON free_sequences(handoff_request);
-- Members the user named to answer one after another, in the room's speaking order: each gets its request once the one before
-- it ends. Asked rows stay so the speaking order can show who already answered; the owner may reorder rows not yet asked.
CREATE TABLE IF NOT EXISTS free_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS free_queue_room ON free_queue(room_id,id);
CREATE INDEX IF NOT EXISTS free_queue_message ON free_queue(message_id,id);
-- Only not-yet-requested queue rows participate in advancement. Historical rows remain in free_queue.
CREATE TABLE IF NOT EXISTS free_queue_waiting (
    id INTEGER PRIMARY KEY REFERENCES free_queue(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS free_queue_waiting_room ON free_queue_waiting(room_id,message_id,id);
CREATE INDEX IF NOT EXISTS free_queue_waiting_message ON free_queue_waiting(message_id,member_id);
INSERT INTO free_queue_waiting(id,room_id,message_id,member_id)
    SELECT q.id,q.room_id,q.message_id,q.member_id FROM free_queue q
    WHERE NOT EXISTS(SELECT 1 FROM member_requests r WHERE r.message_id=q.message_id AND r.member_id=q.member_id)
      AND NOT EXISTS(SELECT 1 FROM free_queue_waiting w WHERE w.id=q.id);
-- Owner messages sent while members still work wait here, in position order, and are posted one by one once the room is idle.
-- `payload` is the message as sent (submission_id included); `failure` holds why posting it failed, which holds the queue.
CREATE TABLE IF NOT EXISTS queued_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    submission_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    failure TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE(room_id,submission_id)
);
CREATE INDEX IF NOT EXISTS queued_messages_room ON queued_messages(room_id,position);
-- A room's queue paused because the owner stopped members; the owner resumes it.
CREATE TABLE IF NOT EXISTS queued_message_pauses (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE
);
-- Site-wide composer behaviour: whether messages sent while members work are queued (1) or sent at once (0).
CREATE TABLE IF NOT EXISTS composer_settings (
    id INTEGER PRIMARY KEY CHECK (id=1),
    queueing INTEGER NOT NULL DEFAULT 1 CHECK (queueing IN (0,1))
);
CREATE TRIGGER IF NOT EXISTS queue_waiting_insert AFTER INSERT ON free_queue
BEGIN
    INSERT INTO free_queue_waiting(id,room_id,message_id,member_id)
        SELECT NEW.id,NEW.room_id,NEW.message_id,NEW.member_id
        WHERE NOT EXISTS(SELECT 1 FROM member_requests WHERE message_id=NEW.message_id AND member_id=NEW.member_id);
END;
CREATE TRIGGER IF NOT EXISTS queue_waiting_move AFTER UPDATE OF room_id,message_id,member_id ON free_queue
BEGIN
    DELETE FROM free_queue_waiting WHERE id=OLD.id;
    INSERT INTO free_queue_waiting(id,room_id,message_id,member_id)
        SELECT NEW.id,NEW.room_id,NEW.message_id,NEW.member_id
        WHERE NOT EXISTS(SELECT 1 FROM member_requests WHERE message_id=NEW.message_id AND member_id=NEW.member_id);
END;
CREATE TRIGGER IF NOT EXISTS queue_waiting_requested AFTER INSERT ON member_requests
BEGIN
    DELETE FROM free_queue_waiting WHERE message_id=NEW.message_id AND member_id=NEW.member_id;
END;
CREATE TRIGGER IF NOT EXISTS queue_waiting_request_deleted AFTER DELETE ON member_requests
BEGIN
    INSERT INTO free_queue_waiting(id,room_id,message_id,member_id)
        SELECT q.id,q.room_id,q.message_id,q.member_id FROM free_queue q
        WHERE q.message_id=OLD.message_id AND q.member_id=OLD.member_id
          AND NOT EXISTS(SELECT 1 FROM member_requests WHERE message_id=q.message_id AND member_id=q.member_id)
          AND NOT EXISTS(SELECT 1 FROM free_queue_waiting WHERE id=q.id);
END;
CREATE TRIGGER IF NOT EXISTS queue_waiting_request_moved AFTER UPDATE OF message_id,member_id ON member_requests
BEGIN
    DELETE FROM free_queue_waiting WHERE message_id=NEW.message_id AND member_id=NEW.member_id;
    INSERT INTO free_queue_waiting(id,room_id,message_id,member_id)
        SELECT q.id,q.room_id,q.message_id,q.member_id FROM free_queue q
        WHERE q.message_id=OLD.message_id AND q.member_id=OLD.member_id
          AND NOT EXISTS(SELECT 1 FROM member_requests WHERE message_id=q.message_id AND member_id=q.member_id)
          AND NOT EXISTS(SELECT 1 FROM free_queue_waiting WHERE id=q.id);
END;
CREATE INDEX IF NOT EXISTS free_batches_chain ON free_batches(room_id,chain_id);
CREATE INDEX IF NOT EXISTS free_batches_unsettled ON free_batches(room_id,batch_id) WHERE settled=0;
-- The owner's default speaking order (JSON list of member ids); members it lacks follow, the host first, then by joining order.
CREATE TABLE IF NOT EXISTS speaking_orders (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    member_ids TEXT NOT NULL
);
-- Chains whose automatic progress stopped (budget reached or every dispatched member failed).
CREATE TABLE IF NOT EXISTS free_chains (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    chain_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (room_id,chain_id)
);
-- A host's dispatch that asked to come back (`handoff`); every batch now comes back, so this only marks the request.
CREATE TABLE IF NOT EXISTS free_handoffs (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL,
    PRIMARY KEY (room_id,batch_id)
);
-- A host's one-member dispatch with `no_handoff`: a completed answer goes straight to the user (a failure still comes back).
CREATE TABLE IF NOT EXISTS free_direct_batches (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL,
    PRIMARY KEY (room_id,batch_id)
);
-- A host that dispatched with `keep_working` goes on working in the same software turn: its answered execution is
-- followed by `next_id`, a new one the runner moves that turn onto; a later answer to the first goes to the live one.
CREATE TABLE IF NOT EXISTS execution_continuations (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    next_id INTEGER NOT NULL REFERENCES member_executions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS execution_continuations_by_next ON execution_continuations(next_id);
-- A follow-up execution (续报): background work (a sub-agent, a background command, a monitor) that the ended execution
-- `source_id` left running reported, and the member's software started a new turn on it; the runner opened this one
-- for that turn, so its answer has a source (red line 4, user 2026-11-25). One per source: a later report follows the
-- follow-up. `reports`: what the software said reported, as [{id, status, summary}].
CREATE TABLE IF NOT EXISTS execution_followups (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    source_id INTEGER NOT NULL UNIQUE REFERENCES member_executions(id) ON DELETE CASCADE,
    reports TEXT NOT NULL DEFAULT '[]'
);
-- A scheduled execution (定时回报): a schedule the host set in its own software (Claude Code's CronCreate) fired, and the
-- runner opened this one for the turn it started, so its answer has a source (user 2026-11-25 #10925, option B: the
-- host's only). `source_id`: the member's latest execution then, whose credential its software still holds, so an
-- answer bound to that one comes here (NULL when it had none). `task_id`, `schedule`: the schedule as the software named it.
-- When the owner last stopped a member (its own stop, stop-all, archiving), in milliseconds: a schedule its software
-- had set before that no longer comes into the room as a scheduled report (user 2026-11-25 #10989), so the owner's
-- stop also stops the host waking itself; one it sets afterwards does.
CREATE TABLE IF NOT EXISTS member_schedule_stops (
    member_id INTEGER PRIMARY KEY REFERENCES room_members(id) ON DELETE CASCADE,
    stopped_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS execution_schedules (
    execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
    source_id INTEGER UNIQUE REFERENCES member_executions(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL DEFAULT '',
    schedule TEXT NOT NULL DEFAULT ''
);
-- What the program handed to the host once (a failure, a possible conflict, its own continue): `key` keeps it to one
-- wake-up per event, `chain_id` counts it as a round of that chain, `message_id` is the notice its request hangs on.
CREATE TABLE IF NOT EXISTS free_host_wakes (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    chain_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY (room_id,key)
);
CREATE INDEX IF NOT EXISTS free_host_wakes_by_message ON free_host_wakes(message_id,key);
-- The host's latest answer asked to continue once the room is idle; a later request for the host or a new owner
-- message supersedes it (`after_request` is the newest request when it was asked).
-- The host's timed check-in: while the room still has work in flight, the host gets a notice every interval to look
-- for stuck or drifting work; it ends by itself once the room is idle, on stop-all, or when the host changes.
CREATE TABLE IF NOT EXISTS free_host_checkins (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    host_id INTEGER NOT NULL,
    chain_id INTEGER NOT NULL,
    interval_seconds INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    -- The last check sent when the room went idle; cleared when work is in flight again.
    idle_notice INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS free_host_continues (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    host_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    chain_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    after_request INTEGER NOT NULL
);
-- The owner's per-room limit on rounds a host may run from one owner message (a round is one host dispatch, its members'
-- answers and the hand-back; a whole relay pass is one); rooms without a row use the default, 0 means unlimited.
CREATE TABLE IF NOT EXISTS free_round_limits (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    max_rounds INTEGER NOT NULL
);
-- A chain the owner let run on past its limit: the rounds added, and the dispatch the limit held back, which is sent
-- when the owner continues (message_id 0 when nothing is held). asked_rounds/asked_reason: the host's `need_rounds`
-- request that stopped it, the rounds to add for the owner to approve (0 when the plain limit stopped it).
CREATE TABLE IF NOT EXISTS free_chain_holds (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    chain_id INTEGER NOT NULL,
    extra_rounds INTEGER NOT NULL DEFAULT 0,
    message_id INTEGER NOT NULL DEFAULT 0,
    host_id INTEGER NOT NULL DEFAULT 0,
    names TEXT NOT NULL DEFAULT '[]',
    handoff INTEGER NOT NULL DEFAULT 0,
    asked_rounds INTEGER NOT NULL DEFAULT 0,
    asked_reason TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (room_id,chain_id)
);
-- A relay's later steps within one pass: their batches ride on the pass's first step and cost no round.
CREATE TABLE IF NOT EXISTS free_relay_steps (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL,
    PRIMARY KEY (room_id,batch_id)
);
-- A discussion is a switch on a room, not a room type: one thin record per started discussion.
-- Session status is written by the application.
CREATE TABLE IF NOT EXISTS discussion_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'paused' CHECK(status IN ('active','paused','concluded')),
    started_message_id INTEGER NOT NULL DEFAULT 0,
    ended_message_id INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session ON discussion_sessions(room_id) WHERE status IN ('active','paused');
CREATE INDEX IF NOT EXISTS discussion_sessions_room ON discussion_sessions(room_id);
-- Historical conclusion snapshots are written by the application and remain readable across later discussions.
CREATE TABLE IF NOT EXISTS discussion_conclusions (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    stop_reason TEXT NOT NULL DEFAULT '',
    max_rounds INTEGER NOT NULL DEFAULT 0,
    max_minutes INTEGER NOT NULL DEFAULT 0,
    brief TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    state_until INTEGER NOT NULL DEFAULT 0,
    concluded_at TEXT NOT NULL
);
-- Session-scoped settings and state.
CREATE TABLE IF NOT EXISTS session_start_submissions (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    session_id INTEGER NOT NULL UNIQUE REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    request_json TEXT NOT NULL,
    PRIMARY KEY (room_id,submission_id)
);
CREATE TABLE IF NOT EXISTS session_state (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    phase TEXT NOT NULL CHECK(phase IN ('initial','discussing')),
    revision INTEGER NOT NULL DEFAULT 0,
    read_until INTEGER NOT NULL DEFAULT 0,
    held_since INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_limits (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    max_rounds INTEGER NOT NULL DEFAULT 0,
    max_minutes INTEGER NOT NULL DEFAULT 0,
    execution_minutes INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL DEFAULT 0,
    stop_reason TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_round_budgets (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    base INTEGER NOT NULL DEFAULT 0,
    cap INTEGER NOT NULL DEFAULT 0,
    extra INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_pauses (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    paused_at INTEGER NOT NULL DEFAULT 0,
    paused_seconds INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_options (
    session_id INTEGER PRIMARY KEY REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    named_followup INTEGER NOT NULL DEFAULT 0 CHECK(named_followup IN (0,1))
);
CREATE TABLE IF NOT EXISTS session_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    round INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    member_id INTEGER NOT NULL REFERENCES room_members(id),
    purpose TEXT NOT NULL CHECK(purpose IN ('discuss','discuss_host')),
    question TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','open','answered','failed','skipped','cancelled')),
    member_request_id INTEGER UNIQUE REFERENCES member_requests(id),
    submission_id TEXT NOT NULL,
    read_until INTEGER DEFAULT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(session_id,submission_id)
);
CREATE INDEX IF NOT EXISTS session_requests_queue ON session_requests(session_id,status,round,position,id);
CREATE INDEX IF NOT EXISTS session_requests_rounds ON session_requests(session_id,round,position,id) WHERE purpose='discuss';
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session_request ON session_requests(session_id)
    WHERE status='open' AND purpose='discuss';
CREATE TABLE IF NOT EXISTS task_message_sources (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    session_id INTEGER NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
    session_request_id INTEGER NOT NULL UNIQUE REFERENCES session_requests(id) ON DELETE CASCADE,
    cause_kind TEXT NOT NULL CHECK(cause_kind IN ('session_started','scheduled_speaker','speaker_answered','round_complete','user_message','member_change','request_failed')),
    cause_message_id INTEGER REFERENCES messages(id),
    cause_request_id INTEGER REFERENCES member_requests(id)
);
CREATE INDEX IF NOT EXISTS task_message_sources_session ON task_message_sources(session_id,message_id);

-- One host-authorized review step for one implementation batch. Imported plans remain history only.
CREATE TABLE IF NOT EXISTS review_plans (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chain_id INTEGER NOT NULL,
    host_id INTEGER NOT NULL,
    reviewer_id INTEGER NOT NULL,
    reviewer_name TEXT NOT NULL,
    config_version TEXT NOT NULL,
    member_revision TEXT NOT NULL,
    scope TEXT NOT NULL,
    implementers TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','advanced','imported')),
    review_batch_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    advance_submission TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(room_id,batch_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_advance_submission ON review_plans(room_id,advance_submission)
    WHERE advance_submission<>'';
-- UNION ALL (the two sources never share a message) lets SQLite push a message_id lookup into each indexed arm;
-- plain UNION materializes both tables on every lookup. Recreated on each schema run so existing databases pick it up.
DROP VIEW IF EXISTS internal_task_messages;
CREATE VIEW internal_task_messages AS
    SELECT message_id FROM task_message_sources
    UNION ALL SELECT review_batch_id AS message_id FROM review_plans WHERE review_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS review_plans_batch_message ON review_plans(review_batch_id);

-- Cached directory aggregates: backfill existing rooms once, then maintain them in the same write transaction.
-- Withdrawal keeps a transcript card, so it does not change these counts. Internal task/review messages do.
CREATE TABLE IF NOT EXISTS room_message_stats (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    message_count INTEGER NOT NULL DEFAULT 0,
    latest_id INTEGER NOT NULL DEFAULT 0
);
INSERT INTO room_message_stats(room_id,message_count,latest_id)
    SELECT r.id,COUNT(m.id),COALESCE(MAX(m.id),0) FROM rooms r
    LEFT JOIN messages m ON m.room_id=r.id
        AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)
    WHERE NOT EXISTS(SELECT 1 FROM room_message_stats stats WHERE stats.room_id=r.id) GROUP BY r.id;
CREATE TABLE IF NOT EXISTS room_owner_reads (
    room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    owner_read_until INTEGER NOT NULL,
    failure_dismissed_at INTEGER NOT NULL DEFAULT 0
);
-- Existing rooms start at their current head on upgrade, with subsequent reads shared across devices.
INSERT OR IGNORE INTO room_owner_reads(room_id,owner_read_until)
    SELECT room_id,latest_id FROM room_message_stats;
CREATE TRIGGER IF NOT EXISTS owner_read_new_room AFTER INSERT ON rooms
BEGIN
    INSERT INTO room_owner_reads(room_id,owner_read_until) VALUES(NEW.id,0);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_room AFTER INSERT ON rooms
BEGIN
    INSERT INTO room_message_stats(room_id) VALUES(NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_insert AFTER INSERT ON messages
WHEN NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=NEW.id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,NEW.id)
        WHERE room_id=NEW.room_id;
END;
CREATE TRIGGER IF NOT EXISTS message_stats_delete BEFORE DELETE ON messages
WHEN NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=OLD.id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>OLD.id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=OLD.room_id;
END;
CREATE TRIGGER IF NOT EXISTS message_stats_move_before BEFORE UPDATE OF room_id,id ON messages
WHEN NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=OLD.id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>OLD.id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=OLD.room_id;
END;
CREATE TRIGGER IF NOT EXISTS message_stats_move_after AFTER UPDATE OF room_id,id ON messages
WHEN NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=NEW.id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,NEW.id)
        WHERE room_id=NEW.room_id;
END;
CREATE TRIGGER IF NOT EXISTS message_stats_task_insert AFTER INSERT ON task_message_sources
WHEN EXISTS(SELECT 1 FROM messages WHERE id=NEW.message_id) AND NOT EXISTS(SELECT 1 FROM review_plans WHERE review_batch_id=NEW.message_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=NEW.message_id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>NEW.message_id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.message_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_task_delete AFTER DELETE ON task_message_sources
WHEN EXISTS(SELECT 1 FROM messages WHERE id=OLD.message_id) AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.message_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,OLD.message_id)
        WHERE room_id=(SELECT room_id FROM messages WHERE id=OLD.message_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_task_update_old AFTER UPDATE OF message_id ON task_message_sources
WHEN OLD.message_id IS NOT NEW.message_id AND EXISTS(SELECT 1 FROM messages WHERE id=OLD.message_id) AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.message_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,OLD.message_id)
        WHERE room_id=(SELECT room_id FROM messages WHERE id=OLD.message_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_task_update_new AFTER UPDATE OF message_id ON task_message_sources
WHEN OLD.message_id IS NOT NEW.message_id AND EXISTS(SELECT 1 FROM messages WHERE id=NEW.message_id) AND NOT EXISTS(SELECT 1 FROM review_plans WHERE review_batch_id=NEW.message_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=NEW.message_id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>NEW.message_id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.message_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_review_insert AFTER INSERT ON review_plans
WHEN EXISTS(SELECT 1 FROM messages WHERE id=NEW.review_batch_id) AND NOT EXISTS(SELECT 1 FROM task_message_sources WHERE message_id=NEW.review_batch_id)
    AND (SELECT COUNT(*) FROM review_plans WHERE review_batch_id=NEW.review_batch_id)=1
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=NEW.review_batch_id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>NEW.review_batch_id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.review_batch_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_review_delete AFTER DELETE ON review_plans
WHEN EXISTS(SELECT 1 FROM messages WHERE id=OLD.review_batch_id) AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.review_batch_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,OLD.review_batch_id)
        WHERE room_id=(SELECT room_id FROM messages WHERE id=OLD.review_batch_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_review_update_old AFTER UPDATE OF review_batch_id ON review_plans
WHEN OLD.review_batch_id IS NOT NEW.review_batch_id AND EXISTS(SELECT 1 FROM messages WHERE id=OLD.review_batch_id) AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=OLD.review_batch_id)
BEGIN
    UPDATE room_message_stats SET message_count=message_count+1,latest_id=MAX(latest_id,OLD.review_batch_id)
        WHERE room_id=(SELECT room_id FROM messages WHERE id=OLD.review_batch_id);
END;
CREATE TRIGGER IF NOT EXISTS message_stats_review_update_new AFTER UPDATE OF review_batch_id ON review_plans
WHEN OLD.review_batch_id IS NOT NEW.review_batch_id AND EXISTS(SELECT 1 FROM messages WHERE id=NEW.review_batch_id) AND NOT EXISTS(SELECT 1 FROM task_message_sources WHERE message_id=NEW.review_batch_id)
    AND (SELECT COUNT(*) FROM review_plans WHERE review_batch_id=NEW.review_batch_id)=1
BEGIN
    UPDATE room_message_stats SET message_count=message_count-1,
        latest_id=CASE WHEN latest_id=NEW.review_batch_id THEN (SELECT COALESCE(MAX(m.id),0) FROM messages m
            WHERE m.room_id=room_message_stats.room_id AND m.id<>NEW.review_batch_id AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)) ELSE latest_id END
        WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.review_batch_id);
END;

-- Runtime idempotency receipts for converting one host interjection to an ordinary request.
CREATE TABLE IF NOT EXISTS session_ask_submissions (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    source_request_id INTEGER NOT NULL UNIQUE REFERENCES member_requests(id) ON DELETE CASCADE,
    request_id INTEGER NOT NULL REFERENCES member_requests(id) ON DELETE CASCADE,
    PRIMARY KEY (room_id,submission_id)
);

-- A computer running the local service, paired by the site administrator. Only project names and ids and the
-- configured client of each platform are published; directories and credentials stay on that computer.
CREATE TABLE IF NOT EXISTS local_machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    projects TEXT NOT NULL DEFAULT '[]',
    clients TEXT NOT NULL DEFAULT '{}',
    seen_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
-- One-time binding tokens a bound computer issues for a hosted account on itself (10 minutes, hash only); a computer
-- bound this way is that computer's child and cannot issue tokens of its own (2026-11-19, #5494).
CREATE TABLE IF NOT EXISTS machine_setup (
    token_hash TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL REFERENCES local_machines(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS machine_parents (
    machine_id TEXT PRIMARY KEY REFERENCES local_machines(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL REFERENCES local_machines(id) ON DELETE CASCADE
);
-- A room launch submitted from a device without the local service; the paired computer claims and runs it.
-- The request (with the room's new credentials) is cleared once the launch finishes or fails.
CREATE TABLE IF NOT EXISTS remote_launches (
    id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    request TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','done','failed')),
    result TEXT NOT NULL DEFAULT '{}',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_launches_machine ON remote_launches(machine_id, status);
-- The P-256 public key a paired computer publishes so other devices can encrypt commands only it can read.
CREATE TABLE IF NOT EXISTS machine_keys (
    machine_id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL
);
-- A local-service operation relayed from a device without the local service. Request and response are end-to-end
-- encrypted between that device and the computer, so the site never holds keys, paths or results in plaintext;
-- the request is cleared once claimed and the row is deleted once read or expired.
CREATE TABLE IF NOT EXISTS machine_commands (
    id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    request TEXT NOT NULL DEFAULT '{}',
    response TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','done')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_commands_machine ON machine_commands(machine_id, status);

-- Change revisions, so idle rooms are not read on every poll. Every write a reader could show or act on gives its room the next
-- value of one site-wide sequence: a room's revision tells a runner or page that this room changed, and the largest revision
-- (read through the index) tells a page that anything on the site changed. The '' row stands for directory-only changes.
-- Triggers update or insert without conflicts, so an outer INSERT OR IGNORE cannot override them into skipping the bump.
CREATE TABLE IF NOT EXISTS room_revisions (
    room_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS room_revisions_order ON room_revisions(revision);
DROP TRIGGER IF EXISTS revision_message_insert;
CREATE TRIGGER revision_message_insert AFTER INSERT ON messages
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_message_update;
CREATE TRIGGER revision_message_update AFTER UPDATE ON messages
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_relay_send_update AFTER UPDATE ON room_relay_sends
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
END;
CREATE TRIGGER IF NOT EXISTS revision_moss_report_update AFTER UPDATE OF state,summary,result_message_id ON moss_delegations
WHEN OLD.state IS NOT NEW.state OR OLD.summary IS NOT NEW.summary OR OLD.result_message_id IS NOT NEW.result_message_id
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions)
        WHERE room_id=(SELECT room_id FROM room_relay_sends WHERE message_id=NEW.message_id);
END;
DROP TRIGGER IF EXISTS revision_message_withdrawal;
CREATE TRIGGER revision_message_withdrawal AFTER INSERT ON message_withdrawals
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.message_id);
    INSERT INTO room_revisions (room_id,revision) SELECT (SELECT room_id FROM messages WHERE id=NEW.message_id),(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=(SELECT room_id FROM messages WHERE id=NEW.message_id));
END;
DROP TRIGGER IF EXISTS revision_member_insert;
CREATE TRIGGER revision_member_insert AFTER INSERT ON room_members
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_member_update;
CREATE TRIGGER revision_member_update AFTER UPDATE ON room_members
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_registration_insert;
CREATE TRIGGER revision_registration_insert AFTER INSERT ON member_registrations
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_registration_update;
CREATE TRIGGER revision_registration_update AFTER UPDATE ON member_registrations
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_session_report_insert;
CREATE TRIGGER revision_session_report_insert AFTER INSERT ON member_sessions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_adopt_failure_insert;
CREATE TRIGGER revision_adopt_failure_insert AFTER INSERT ON member_adopt_failures
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_session_report_update;
CREATE TRIGGER revision_session_report_update AFTER UPDATE ON member_sessions
WHEN OLD.session_id IS NOT NEW.session_id OR OLD.client IS NOT NEW.client
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_request_insert;
CREATE TRIGGER revision_request_insert AFTER INSERT ON member_requests
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_request_status;
CREATE TRIGGER revision_request_status AFTER UPDATE OF status ON member_requests
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_execution_insert;
CREATE TRIGGER revision_execution_insert AFTER INSERT ON member_executions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_execution_status;
CREATE TRIGGER revision_execution_status AFTER UPDATE OF status ON member_executions
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
-- Non-progress execution reports must invalidate full views even without SSE. Renewals/notes stay lightweight.
DROP TRIGGER IF EXISTS revision_execution_report;
CREATE TRIGGER revision_execution_report AFTER UPDATE OF changes,result,session_id,delivered_files ON member_executions
WHEN OLD.changes IS NOT NEW.changes OR OLD.result IS NOT NEW.result OR OLD.session_id IS NOT NEW.session_id
    OR OLD.delivered_files IS NOT NEW.delivered_files
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_proposal_insert AFTER INSERT ON execution_proposals
BEGIN
    INSERT INTO room_revisions (room_id,revision)
        SELECT room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions) FROM member_executions WHERE id=NEW.execution_id
        ON CONFLICT(room_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS revision_proposal_update AFTER UPDATE ON execution_proposals
BEGIN
    INSERT INTO room_revisions (room_id,revision)
        SELECT room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions) FROM member_executions WHERE id=NEW.execution_id
        ON CONFLICT(room_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS revision_proposal_delete AFTER DELETE ON execution_proposals
BEGIN
    INSERT INTO room_revisions (room_id,revision)
        SELECT room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions) FROM member_executions WHERE id=OLD.execution_id
        ON CONFLICT(room_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS revision_chat_insert AFTER INSERT ON private_chats
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_chat_update AFTER UPDATE OF status ON private_chats
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_private_chat_receipt AFTER INSERT ON private_chat_receipts
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions)
      WHERE room_id=(SELECT room_id FROM private_chats WHERE id=NEW.chat_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_interjection_insert AFTER INSERT ON execution_interjections
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_interjection_update AFTER UPDATE OF status ON execution_interjections
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_capability_insert AFTER INSERT ON execution_capabilities
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_capability_update AFTER UPDATE ON execution_capabilities
WHEN OLD.stoppable IS NOT NEW.stoppable OR OLD.progress IS NOT NEW.progress OR OLD.stop_result IS NOT NEW.stop_result OR OLD.steer IS NOT NEW.steer
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_denials_insert AFTER INSERT ON execution_denials
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
CREATE TRIGGER IF NOT EXISTS revision_late_answer AFTER INSERT ON late_answers
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_retry_insert;
CREATE TRIGGER revision_retry_insert AFTER INSERT ON execution_retries
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_retry_update;
CREATE TRIGGER revision_retry_update AFTER UPDATE ON execution_retries
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_discussion_insert;
CREATE TRIGGER revision_discussion_insert AFTER INSERT ON discussion_sessions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_discussion_status;
CREATE TRIGGER revision_discussion_status AFTER UPDATE OF status ON discussion_sessions
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_plan_insert;
CREATE TRIGGER revision_plan_insert AFTER INSERT ON session_requests
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id);
    INSERT INTO room_revisions (room_id,revision) SELECT (SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id),(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id));
END;
DROP TRIGGER IF EXISTS revision_plan_status;
CREATE TRIGGER revision_plan_status AFTER UPDATE OF status ON session_requests
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id);
    INSERT INTO room_revisions (room_id,revision) SELECT (SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id),(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id));
END;
DROP TRIGGER IF EXISTS revision_session_phase;
CREATE TRIGGER revision_session_phase AFTER UPDATE OF phase ON session_state
WHEN OLD.phase IS NOT NEW.phase
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id);
    INSERT INTO room_revisions (room_id,revision) SELECT (SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id),(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id));
END;
DROP TRIGGER IF EXISTS revision_session_limits;
CREATE TRIGGER revision_session_limits AFTER UPDATE ON session_limits
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id);
    INSERT INTO room_revisions (room_id,revision) SELECT (SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id),(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=(SELECT room_id FROM discussion_sessions WHERE id=NEW.session_id));
END;
DROP TRIGGER IF EXISTS revision_topic_update;
CREATE TRIGGER revision_topic_update AFTER UPDATE ON topic_settings
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_brief_insert;
CREATE TRIGGER revision_brief_insert AFTER INSERT ON room_briefs
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_brief_update;
CREATE TRIGGER revision_brief_update AFTER UPDATE ON room_briefs
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_user_request_insert;
CREATE TRIGGER revision_user_request_insert AFTER INSERT ON room_user_requests
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_user_request_update;
CREATE TRIGGER revision_user_request_update AFTER UPDATE ON room_user_requests
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_decision_insert;
CREATE TRIGGER revision_decision_insert AFTER INSERT ON scheduler_decisions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_recommendation_insert;
CREATE TRIGGER revision_recommendation_insert AFTER INSERT ON member_recommendations
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_recommendation_status;
CREATE TRIGGER revision_recommendation_status AFTER UPDATE OF status ON member_recommendations
WHEN OLD.status IS NOT NEW.status
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_description_insert;
CREATE TRIGGER revision_description_insert AFTER INSERT ON member_descriptions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_description_update;
CREATE TRIGGER revision_description_update AFTER UPDATE ON member_descriptions
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_label_insert;
CREATE TRIGGER revision_label_insert AFTER INSERT ON member_labels
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_label_update;
CREATE TRIGGER revision_label_update AFTER UPDATE ON member_labels
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_order_insert;
CREATE TRIGGER revision_order_insert AFTER INSERT ON speaking_orders
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_order_update;
CREATE TRIGGER revision_order_update AFTER UPDATE ON speaking_orders
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_room_insert;
CREATE TRIGGER revision_room_insert AFTER INSERT ON rooms
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.id);
END;
DROP TRIGGER IF EXISTS revision_room_update;
CREATE TRIGGER revision_room_update AFTER UPDATE ON rooms
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.id);
END;
DROP TRIGGER IF EXISTS revision_room_delete;
CREATE TRIGGER revision_room_delete AFTER DELETE ON rooms
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_directory_update;
CREATE TRIGGER revision_directory_update AFTER UPDATE ON room_directory
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_assignment_update;
CREATE TRIGGER revision_assignment_update AFTER UPDATE ON room_folder_assignments
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_folder_insert;
CREATE TRIGGER revision_folder_insert AFTER INSERT ON topic_folders
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_folder_update;
CREATE TRIGGER revision_folder_update AFTER UPDATE ON topic_folders
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_folder_delete;
CREATE TRIGGER revision_folder_delete AFTER DELETE ON topic_folders
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_queued_message_insert;
CREATE TRIGGER revision_queued_message_insert AFTER INSERT ON queued_messages
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_queued_message_update;
CREATE TRIGGER revision_queued_message_update AFTER UPDATE ON queued_messages
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_queued_message_delete;
CREATE TRIGGER revision_queued_message_delete AFTER DELETE ON queued_messages
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=OLD.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT OLD.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=OLD.room_id);
END;
DROP TRIGGER IF EXISTS revision_queue_pause_insert;
CREATE TRIGGER revision_queue_pause_insert AFTER INSERT ON queued_message_pauses
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=NEW.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT NEW.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=NEW.room_id);
END;
DROP TRIGGER IF EXISTS revision_queue_pause_delete;
CREATE TRIGGER revision_queue_pause_delete AFTER DELETE ON queued_message_pauses
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id=OLD.room_id;
    INSERT INTO room_revisions (room_id,revision) SELECT OLD.room_id,(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id=OLD.room_id);
END;
DROP TRIGGER IF EXISTS revision_composer_settings_insert;
CREATE TRIGGER revision_composer_settings_insert AFTER INSERT ON composer_settings
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_composer_settings_update;
CREATE TRIGGER revision_composer_settings_update AFTER UPDATE ON composer_settings
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
DROP TRIGGER IF EXISTS revision_directory_settings;
CREATE TRIGGER revision_directory_settings AFTER UPDATE ON directory_settings
BEGIN
    UPDATE room_revisions SET revision=(SELECT MAX(revision)+1 FROM room_revisions) WHERE room_id='';
    INSERT INTO room_revisions (room_id,revision) SELECT '',(SELECT COALESCE(MAX(revision),0)+1 FROM room_revisions)
        WHERE NOT EXISTS (SELECT 1 FROM room_revisions WHERE room_id='');
END;
-- The platform once called Gemini is identified as Antigravity (the software); screens still show the nickname Gemini.
-- Member names move to the new ID, with any instance suffix (Gemini-2 → Antigravity-2); names inside stored JSON follow.
-- Message text keeps what was written. Each statement only touches rows still holding the old ID, so reruns change nothing.
UPDATE room_members SET name='Antigravity'||substr(name,7) WHERE name='Gemini' OR name GLOB 'Gemini-*';
UPDATE messages SET author='Antigravity'||substr(author,7) WHERE author='Gemini' OR author GLOB 'Gemini-*';
UPDATE message_summaries SET author='Antigravity'||substr(author,7) WHERE author='Gemini' OR author GLOB 'Gemini-*';
UPDATE message_details SET submitted_by='Antigravity'||substr(submitted_by,7) WHERE submitted_by='Gemini' OR submitted_by GLOB 'Gemini-*';
UPDATE attachments SET actor='Antigravity'||substr(actor,7) WHERE actor='Gemini' OR actor GLOB 'Gemini-*';
UPDATE topic_settings SET host='Antigravity'||substr(host,7) WHERE host='Gemini' OR host GLOB 'Gemini-*';
UPDATE member_descriptions SET name='Antigravity'||substr(name,7) WHERE name='Gemini' OR name GLOB 'Gemini-*';
UPDATE member_labels SET name='Antigravity'||substr(name,7) WHERE name='Gemini' OR name GLOB 'Gemini-*';
UPDATE scheduler_feedback SET should_be='Antigravity'||substr(should_be,7) WHERE should_be='Gemini' OR should_be GLOB 'Gemini-*';
UPDATE scheduler_feedback_cases SET should_be='Antigravity'||substr(should_be,7) WHERE should_be='Gemini' OR should_be GLOB 'Gemini-*';
UPDATE review_plans SET reviewer_name='Antigravity'||substr(reviewer_name,7) WHERE reviewer_name='Gemini' OR reviewer_name GLOB 'Gemini-*';
UPDATE topic_settings SET experts=replace(replace(experts,'"Gemini"','"Antigravity"'),'"Gemini-','"Antigravity-') WHERE experts LIKE '%"Gemini%';
UPDATE free_chain_holds SET names=replace(replace(names,'"Gemini"','"Antigravity"'),'"Gemini-','"Antigravity-') WHERE names LIKE '%"Gemini%';
UPDATE room_creations SET request_text=replace(replace(request_text,'"Gemini"','"Antigravity"'),'"Gemini-','"Antigravity-') WHERE request_text LIKE '%"Gemini%';
UPDATE session_start_submissions SET request_json=replace(replace(request_json,'"Gemini"','"Antigravity"'),'"Gemini-','"Antigravity-') WHERE request_json LIKE '%"Gemini%';
UPDATE scheduler_decision_inputs SET input=replace(replace(input,'"Gemini"','"Antigravity"'),'"Gemini-','"Antigravity-') WHERE input LIKE '%"Gemini%';
-- Room event log: an append-only record of each room state change, written by the triggers below so every code path
-- is covered and later edits cannot forget it. State tables are overwritten in place; this log keeps the order of
-- what happened (which request was created under which message, why it was cancelled, which batch handed back) so the
-- timeline page can list and replay it. `at` is epoch milliseconds; `data` holds ids, names resolve at read time.
CREATE TABLE IF NOT EXISTS room_strategy_appends (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    submission_id TEXT NOT NULL,
    PRIMARY KEY (room_id, submission_id)
);

CREATE TABLE IF NOT EXISTS room_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS room_waits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL DEFAULT 0,
    end_message_id INTEGER NOT NULL DEFAULT 0,
    end_reason TEXT NOT NULL DEFAULT '' CHECK(end_reason IN ('','user','superseded','withdrawn','member_removed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS room_waits_open_member ON room_waits(member_id) WHERE ended_at=0;
CREATE INDEX IF NOT EXISTS room_waits_open ON room_waits(room_id, created_at) WHERE ended_at=0;
CREATE TRIGGER IF NOT EXISTS room_wait_opened AFTER INSERT ON room_waits BEGIN
    INSERT INTO room_events(room_id,at,kind,data)
    VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'wait.opened',
        json_object('wait_id',NEW.id,'message_id',NEW.message_id,'member_id',NEW.member_id,'created_at',NEW.created_at));
END;
DROP TRIGGER IF EXISTS room_wait_closed;
CREATE TRIGGER room_wait_closed AFTER UPDATE OF ended_at ON room_waits
WHEN OLD.ended_at=0 AND NEW.ended_at>0 BEGIN
    INSERT INTO room_events(room_id,at,kind,data)
    VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'wait.closed',
        json_object('wait_id',NEW.id,'message_id',NEW.message_id,'member_id',NEW.member_id,
                    'ended_at',NEW.ended_at,'end_message_id',NEW.end_message_id,'end_reason',NEW.end_reason));
END;
CREATE TRIGGER IF NOT EXISTS room_wait_message_withdrawn AFTER INSERT ON message_withdrawals BEGIN
    UPDATE room_waits SET ended_at=NEW.created_at,end_reason='withdrawn'
        WHERE message_id=NEW.message_id AND ended_at=0;
END;
CREATE TRIGGER IF NOT EXISTS room_wait_dispatch_withdrawn AFTER INSERT ON dispatch_withdrawals BEGIN
    UPDATE room_waits SET ended_at=CAST(strftime('%s','now') AS INTEGER),end_reason='withdrawn'
        WHERE message_id=NEW.message_id AND ended_at=0;
END;
CREATE TRIGGER IF NOT EXISTS room_wait_member_removed AFTER UPDATE OF status ON room_members
WHEN OLD.status<>'removed' AND NEW.status='removed' BEGIN
    UPDATE room_waits SET ended_at=CAST(strftime('%s','now') AS INTEGER),end_reason='member_removed'
        WHERE member_id=NEW.id AND ended_at=0;
END;
CREATE TABLE IF NOT EXISTS stored_texts (
    owner TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    field TEXT NOT NULL,
    template TEXT NOT NULL,
    params TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (owner, owner_id, field)
);
CREATE INDEX IF NOT EXISTS room_events_room ON room_events(room_id,id);
CREATE INDEX IF NOT EXISTS room_events_room_kind ON room_events(room_id,kind,id);
CREATE INDEX IF NOT EXISTS room_events_kind_at ON room_events(kind,at);
CREATE INDEX IF NOT EXISTS room_events_host_changes ON room_events(room_id,id)
    WHERE kind IN ('member.joined','member.changed');
-- Stop analytics names this index so it does not scan every api.write event.
CREATE INDEX IF NOT EXISTS room_events_owner_stop ON room_events(at,room_id)
    WHERE kind='api.write' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.path') END='/stop';
CREATE INDEX IF NOT EXISTS room_events_request_terminal ON room_events(
    room_id,CAST(CASE WHEN json_valid(data) THEN json_extract(data,'$.request_id') END AS NUMERIC),at)
    WHERE kind='request.changed' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.status') END
        IN ('completed','failed','cancelled');
-- Anonymous UTC-day contributions; the key is site-private and never returned by an API.
CREATE TABLE IF NOT EXISTS analytics_sealed_days (
    archive_key TEXT NOT NULL, day TEXT NOT NULL, counts TEXT NOT NULL, histograms TEXT NOT NULL,
    PRIMARY KEY(archive_key,day)
);
CREATE INDEX IF NOT EXISTS analytics_sealed_day ON analytics_sealed_days(day);
-- A destroyed room's cleanup and its receipt; the room's own rows are already gone. While `cleaning`, the title and the
-- owner credential's hash stay so the page can show the entry and the room's runner can report what it removed on its
-- computer; once `done`, they and the session IDs are cleared and only the per-category counts remain.
CREATE TABLE IF NOT EXISTS room_destructions (
    room_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    control_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('cleaning','done')),
    expect_runner INTEGER NOT NULL DEFAULT 0,
    -- 1 when the room destroyed itself under its auto-destroy setting, not by its owner's hand.
    automatic INTEGER NOT NULL DEFAULT 0,
    items TEXT NOT NULL DEFAULT '[]',
    -- Every session ID the room's runner members ran in, by member: rewinds leave earlier sessions behind on that computer.
    sessions TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT ''
);
DROP TRIGGER IF EXISTS event_message_posted;
CREATE TRIGGER event_message_posted AFTER INSERT ON messages
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'message.posted',
        json_object('message_id',NEW.id,'author',NEW.author,'source',NEW.source,'reply_to',NEW.reply_to,'text',substr(NEW.text,1,80)));
END;
DROP TRIGGER IF EXISTS event_message_withdrawn;
CREATE TRIGGER event_message_withdrawn AFTER INSERT ON message_withdrawals
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'message.withdrawn',
        json_object('message_id',NEW.message_id,'kind',NEW.kind) FROM messages WHERE id=NEW.message_id;
END;
DROP TRIGGER IF EXISTS event_room_rewound;
CREATE TRIGGER event_room_rewound AFTER INSERT ON room_rewinds
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'room.rewound',
        json_object('rewind_id',NEW.id,'message_id',NEW.message_id));
END;
DROP TRIGGER IF EXISTS event_member_joined;
CREATE TRIGGER event_member_joined AFTER INSERT ON room_members
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'member.joined',
        json_object('member_id',NEW.id,'role',NEW.role,'status',NEW.status,'adapter',NEW.adapter));
END;
DROP TRIGGER IF EXISTS event_member_changed;
CREATE TRIGGER event_member_changed AFTER UPDATE OF role,status ON room_members
    WHEN OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'member.changed',
        json_object('member_id',NEW.id,'role',NEW.role,'status',NEW.status,'from_role',OLD.role,'from_status',OLD.status));
END;
DROP TRIGGER IF EXISTS event_request_created;
CREATE TRIGGER event_request_created AFTER INSERT ON member_requests
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'request.created',
        json_object('request_id',NEW.id,'member_id',NEW.member_id,'message_id',NEW.message_id,'purpose',NEW.purpose,
            'created_by',NEW.created_by,'chain_id',NEW.chain_id,'batch_id',NEW.batch_id,'status',NEW.status));
END;
DROP TRIGGER IF EXISTS event_request_changed;
CREATE TRIGGER event_request_changed AFTER UPDATE OF status,execution_id,answer_id ON member_requests
    WHEN OLD.status IS NOT NEW.status OR OLD.execution_id IS NOT NEW.execution_id OR OLD.answer_id IS NOT NEW.answer_id
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'request.changed',
        json_object('request_id',NEW.id,'member_id',NEW.member_id,'message_id',NEW.message_id,'status',NEW.status,
            'from_status',OLD.status,'execution_id',NEW.execution_id,'answer_id',NEW.answer_id));
END;
DROP TRIGGER IF EXISTS event_request_cancel_reason;
CREATE TRIGGER event_request_cancel_reason AFTER INSERT ON request_cancel_reasons
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'request.cancel_reason',
        json_object('request_id',NEW.request_id,'member_id',member_id,'reason',NEW.reason) FROM member_requests WHERE id=NEW.request_id;
END;
DROP TRIGGER IF EXISTS event_execution_created;
CREATE TRIGGER event_execution_created AFTER INSERT ON member_executions
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.created',
        json_object('execution_id',NEW.id,'member_id',NEW.member_id,'status',NEW.status));
END;
DROP TRIGGER IF EXISTS event_execution_changed;
CREATE TRIGGER event_execution_changed AFTER UPDATE OF status ON member_executions
    WHEN OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.changed',
        json_object('execution_id',NEW.id,'member_id',NEW.member_id,'status',NEW.status,'from_status',OLD.status,'result',substr(NEW.result,1,200)));
END;
CREATE TRIGGER IF NOT EXISTS event_execution_scheduled AFTER INSERT ON execution_schedules
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT e.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.scheduled',
        json_object('execution_id',NEW.execution_id,'source_id',NEW.source_id,'member_id',e.member_id,'task_id',NEW.task_id,'schedule',NEW.schedule)
        FROM member_executions e WHERE e.id=NEW.execution_id;
END;
CREATE TRIGGER IF NOT EXISTS event_execution_followup AFTER INSERT ON execution_followups
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT e.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.followup',
        json_object('execution_id',NEW.execution_id,'source_id',NEW.source_id,'member_id',e.member_id,'reports',json(NEW.reports))
        FROM member_executions e WHERE e.id=NEW.execution_id;
END;
DROP TRIGGER IF EXISTS event_execution_retry;
CREATE TRIGGER event_execution_retry AFTER INSERT ON execution_retries
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.retry',
        json_object('execution_id',NEW.execution_id,'attempt',NEW.attempt,'retry_at',NEW.retry_at,'reason',substr(NEW.reason,1,200),'stopped',NEW.stopped));
END;
DROP TRIGGER IF EXISTS event_execution_retry_changed;
CREATE TRIGGER event_execution_retry_changed AFTER UPDATE ON execution_retries
    WHEN OLD.attempt IS NOT NEW.attempt OR OLD.stopped IS NOT NEW.stopped
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.retry',
        json_object('execution_id',NEW.execution_id,'attempt',NEW.attempt,'retry_at',NEW.retry_at,'reason',substr(NEW.reason,1,200),'stopped',NEW.stopped));
END;
DROP TRIGGER IF EXISTS event_execution_late_answer;
CREATE TRIGGER event_execution_late_answer AFTER INSERT ON late_answers
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'execution.late_answer',
        json_object('execution_id',NEW.execution_id,'text',substr(NEW.text,1,80)));
END;
DROP TRIGGER IF EXISTS event_batch_opened;
CREATE TRIGGER event_batch_opened AFTER INSERT ON free_batches
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'batch.opened',
        json_object('batch_id',NEW.batch_id,'chain_id',NEW.chain_id,'host_id',NEW.host_id));
END;
DROP TRIGGER IF EXISTS event_batch_settled;
CREATE TRIGGER event_batch_settled AFTER UPDATE OF settled ON free_batches
    WHEN OLD.settled IS NOT NEW.settled
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'batch.settled',
        json_object('batch_id',NEW.batch_id,'chain_id',NEW.chain_id,'settled',NEW.settled));
END;
DROP TRIGGER IF EXISTS event_batch_handoff;
CREATE TRIGGER event_batch_handoff AFTER INSERT ON free_handoffs
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'batch.handoff',
        json_object('batch_id',NEW.batch_id));
END;
DROP TRIGGER IF EXISTS event_queue_added;
CREATE TRIGGER event_queue_added AFTER INSERT ON free_queue
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'queue.added',
        json_object('queue_id',NEW.id,'message_id',NEW.message_id,'member_id',NEW.member_id));
END;
DROP TRIGGER IF EXISTS event_queue_removed;
CREATE TRIGGER event_queue_removed AFTER DELETE ON free_queue
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT OLD.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'queue.removed',
        json_object('queue_id',OLD.id,'message_id',OLD.message_id,'member_id',OLD.member_id) WHERE EXISTS (SELECT 1 FROM rooms WHERE id=OLD.room_id);
END;
DROP TRIGGER IF EXISTS event_chain_held;
CREATE TRIGGER event_chain_held AFTER INSERT ON free_chain_holds
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'chain.held',
        json_object('chain_id',NEW.chain_id,'message_id',NEW.message_id,'names',NEW.names,'handoff',NEW.handoff,'extra_rounds',NEW.extra_rounds));
END;
DROP TRIGGER IF EXISTS event_chain_released;
CREATE TRIGGER event_chain_released AFTER DELETE ON free_chain_holds
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) SELECT OLD.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'chain.released',
        json_object('chain_id',OLD.chain_id,'message_id',OLD.message_id) WHERE EXISTS (SELECT 1 FROM rooms WHERE id=OLD.room_id);
END;
DROP TRIGGER IF EXISTS event_scheduler_decided;
CREATE TRIGGER event_scheduler_decided AFTER INSERT ON scheduler_decisions
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'scheduler.decided',
        json_object('decision_id',NEW.id,'after_message_id',NEW.after_message_id,'kind',NEW.kind,'label',NEW.label,
            'confidence',NEW.confidence,'applied',NEW.applied,'provider',NEW.provider));
END;
DROP TRIGGER IF EXISTS event_scheduler_applied;
CREATE TRIGGER event_scheduler_applied AFTER UPDATE OF applied ON scheduler_decisions
    WHEN OLD.applied IS NOT NEW.applied
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'scheduler.applied',
        json_object('decision_id',NEW.id,'label',NEW.label,'applied',NEW.applied));
END;
DROP TRIGGER IF EXISTS event_discussion_created;
CREATE TRIGGER event_discussion_created AFTER INSERT ON discussion_sessions
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'discussion.created',
        json_object('session_id',NEW.id,'status',NEW.status,'goal',substr(NEW.goal,1,80)));
END;
DROP TRIGGER IF EXISTS event_discussion_changed;
CREATE TRIGGER event_discussion_changed AFTER UPDATE OF status ON discussion_sessions
    WHEN OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'discussion.changed',
        json_object('session_id',NEW.id,'status',NEW.status,'from_status',OLD.status));
END;
-- Goal mode: one user-set objective per room at a time that the host keeps pursuing. `armed` lets an idle room wake the host
-- once; the host dispatching work or the owner posting re-arms it. Times are epoch seconds; 0 budgets mean no limit.
CREATE TABLE IF NOT EXISTS room_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    objective TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','complete','blocked','budget_limited','cleared')),
    max_continues INTEGER NOT NULL DEFAULT 0,
    max_minutes INTEGER NOT NULL DEFAULT 0,
    continues INTEGER NOT NULL DEFAULT 0,
    armed INTEGER NOT NULL DEFAULT 1,
    start_request_id INTEGER,
    started_message_id INTEGER NOT NULL DEFAULT 0,
    ended_message_id INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    paused_at INTEGER NOT NULL DEFAULT 0,
    paused_seconds INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER NOT NULL DEFAULT 0,
    end_note TEXT NOT NULL DEFAULT '',
    -- Seconds the room stays idle before an active goal in phase `doing` wakes the host.
    idle_seconds INTEGER NOT NULL DEFAULT 120,
    -- Host-declared phase: doing (idle wakes it), waiting (background work) or pending (the user's input). The last two
    -- wake the host only once `phase_until` passes (0 = never); `pending_fallback` marks that wake-up spent until the user speaks.
    phase TEXT NOT NULL DEFAULT 'doing' CHECK(phase IN ('doing','waiting','pending')),
    phase_note TEXT NOT NULL DEFAULT '',
    phase_since INTEGER NOT NULL DEFAULT 0,
    phase_until INTEGER NOT NULL DEFAULT 0,
    pending_fallback INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_goal ON room_goals(room_id) WHERE status IN ('active','paused');
CREATE INDEX IF NOT EXISTS room_goals_pending_by_room ON room_goals(room_id) WHERE status='active' AND phase='pending';
CREATE UNIQUE INDEX IF NOT EXISTS room_goals_start_request ON room_goals(start_request_id) WHERE start_request_id IS NOT NULL;
-- Each automatic wake-up: the visible system message it hangs on and the host request it created.
CREATE TABLE IF NOT EXISTS goal_continuations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL REFERENCES room_goals(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    request_id INTEGER NOT NULL,
    wrapup INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS goal_continuations_goal ON goal_continuations(goal_id,id);
DROP TRIGGER IF EXISTS event_goal_created;
CREATE TRIGGER event_goal_created AFTER INSERT ON room_goals
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'goal.created',
        json_object('goal_id',NEW.id,'status',NEW.status,'objective',substr(NEW.objective,1,80),'start_request_id',NEW.start_request_id,
            'max_continues',NEW.max_continues,'max_minutes',NEW.max_minutes));
END;
DROP TRIGGER IF EXISTS event_goal_changed;
CREATE TRIGGER event_goal_changed AFTER UPDATE ON room_goals
    WHEN OLD.status IS NOT NEW.status OR OLD.continues IS NOT NEW.continues OR OLD.objective IS NOT NEW.objective
        OR OLD.max_continues IS NOT NEW.max_continues OR OLD.max_minutes IS NOT NEW.max_minutes
        OR OLD.idle_seconds IS NOT NEW.idle_seconds OR OLD.phase IS NOT NEW.phase OR OLD.phase_until IS NOT NEW.phase_until
BEGIN
    INSERT INTO room_events (room_id,at,kind,data) VALUES (NEW.room_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),'goal.changed',
        json_object('goal_id',NEW.id,'status',NEW.status,'from_status',OLD.status,'continues',NEW.continues,
            'objective',CASE WHEN OLD.objective IS NOT NEW.objective THEN substr(NEW.objective,1,80) END,
            'max_continues',NEW.max_continues,'max_minutes',NEW.max_minutes,'note',substr(NEW.end_note,1,200),
            'idle_seconds',NEW.idle_seconds,'phase',NEW.phase,'from_phase',OLD.phase,'phase_until',NEW.phase_until,
            'phase_note',CASE WHEN OLD.phase IS NOT NEW.phase THEN substr(NEW.phase_note,1,200) END));
END;
-- Questions a member asks the owner (backend/questions.py, spec #3329): one group of items with its explanation message,
-- the requests it was asked from, and, for a relay's user gate, the gate it carries on. `version` binds every write;
-- `answer` is the structured record the owner's answer message was written from. `pending` keeps the owner's request
-- for a recommendation or a decision until the host replies.
CREATE TABLE IF NOT EXISTS room_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    asker_id INTEGER NOT NULL,
    asker TEXT NOT NULL,
    execution_id INTEGER NOT NULL DEFAULT 0,
    request_ids TEXT NOT NULL DEFAULT '[]',
    contract TEXT NOT NULL CHECK(contract IN ('handoff','supplement')),
    blocking INTEGER NOT NULL,
    items TEXT NOT NULL,
    refs TEXT NOT NULL DEFAULT '[]',
    message_id INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK(status IN ('waiting_user','waiting_recommendation','delegated','answered','cancelled','expired')),
    sequence_id INTEGER NOT NULL DEFAULT 0,
    gate_pass INTEGER NOT NULL DEFAULT 0,
    gate_after INTEGER NOT NULL DEFAULT -1,
    recommendation_message_id INTEGER NOT NULL DEFAULT 0,
    recommendation TEXT NOT NULL DEFAULT '',
    pending TEXT NOT NULL DEFAULT '',
    request_message_id INTEGER NOT NULL DEFAULT 0,
    answer TEXT NOT NULL DEFAULT '',
    answer_message_id INTEGER NOT NULL DEFAULT 0,
    answer_submission_id TEXT NOT NULL DEFAULT '',
    submission_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    waiting_since INTEGER NOT NULL,
    answered_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE(room_id, submission_id)
);
CREATE INDEX IF NOT EXISTS room_questions_open ON room_questions(room_id,status,waiting_since);
CREATE INDEX IF NOT EXISTS room_questions_answer ON room_questions(answer_message_id);
CREATE INDEX IF NOT EXISTS room_questions_request ON room_questions(request_message_id);
CREATE TABLE IF NOT EXISTS question_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question_id INTEGER NOT NULL REFERENCES room_questions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS question_events_question ON question_events(question_id,id);
-- Who interjected when it was not the owner: the host acting through host-control (its display name). Kept apart so the
-- interjection table needs no new column; the runner labels the text it hands the member accordingly.
CREATE TABLE IF NOT EXISTS interjection_authors (
    interjection_id INTEGER PRIMARY KEY REFERENCES execution_interjections(id) ON DELETE CASCADE,
    author TEXT NOT NULL
);
-- Staged local directories/files ready to deploy to the public sites host; written only by local runner commands.
CREATE TABLE IF NOT EXISTS room_site_stages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    execution_id INTEGER,
    message_id INTEGER,
    member TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    directory TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'directory' CHECK (kind IN ('directory', 'file')),
    file_count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    files_json TEXT NOT NULL DEFAULT '[]',
    spots_json TEXT NOT NULL DEFAULT '[]',
    rejected_json TEXT NOT NULL DEFAULT '[]',
    ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0, 1)),
    site_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS room_site_stages_room ON room_site_stages(room_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS room_site_stages_exec ON room_site_stages(room_id, execution_id);
-- Public metadata of deployed websites (never stores device_token or absolute local paths).
CREATE TABLE IF NOT EXISTS room_sites (
    site_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    message_id INTEGER,
    execution_id INTEGER,
    member TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    directory TEXT NOT NULL DEFAULT '',
    current_version INTEGER NOT NULL DEFAULT 1,
    previous_version INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'taken_down', 'revoked')),
    versions_json TEXT NOT NULL DEFAULT '[]',
    files_json TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    password_protected INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS room_sites_room ON room_sites(room_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS room_sites_status ON room_sites(status, expires_at);

CREATE TABLE IF NOT EXISTS room_guest_visits (
    invite_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    guest_id TEXT UNIQUE,
    key_id TEXT,
    token_hash TEXT UNIQUE,
    label TEXT NOT NULL,
    scope TEXT NOT NULL,
    private_chat INTEGER NOT NULL,
    requested_mode TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    invite_expires_at INTEGER NOT NULL,
    joined_at INTEGER,
    expires_at INTEGER,
    ended_at INTEGER,
    reason TEXT,
    stop_for_admission INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS room_guest_current ON room_guest_visits(room_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS room_guest_history ON room_guest_visits(room_id,created_at DESC);
CREATE TABLE IF NOT EXISTS guest_message_sources (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    guest_id TEXT NOT NULL REFERENCES room_guest_visits(guest_id) ON DELETE CASCADE,
    mentions TEXT NOT NULL
);
