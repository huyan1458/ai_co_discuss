/** Resident local service that dispatches registered rooms to software or configured API participants. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup_room, close_log_worker, sweep_adapters } from './adapters/index.mjs';
import { cleanup_room_checkpoints } from './file_checkpoint.mjs';
import { close_workspace_worker } from './workspace_worker.mjs';
import { same_session_family } from './adapters/profiles.mjs';
import { room_directories } from './project_files.mjs';
import { ensure_global_experts_migrated } from './experts.mjs';
import { atomic_json } from './files.mjs';
import * as storage_guard from './storage_guard.mjs';
import { relay_health_writer } from './relay_health.mjs';
import { text_locale, t, with_channel_locale } from './i18n.mjs';
import { DiscussionStore, acquire_lock, api, load_config, pause_if_running, service_drafts, validate_config } from './discussion_runner.mjs';
import { FreeRoomRunner, LIVE, member_drafts, write_proactive_access } from './free_runner.mjs';
import { CHANNELS, can_notify, flush_moss_channel_replies, moss_approval_text, moss_question_channels, moss_setup_text,
  notice_sent, receive_replies, route_moss_message, send_notice } from './channels.mjs';
import { answer_moss_group_question, flush_moss_group, moss_window_key, moss_windows, route_moss_group, send_moss_group_question } from './moss_windows.mjs';
import { SCHEDULER_PROVIDERS } from './scheduler.mjs';
import { saved_api_keys } from './discussion_api.mjs';
import { answer_by_weixin } from './question_weixin.mjs';
import { OPERATOR_EVENTS_FILE, account_space, drafts_root } from './account_space.mjs';
import { install_pi, pi_outdated } from './pi_runtime.mjs';
import { site_fetch } from './entry_client.mjs';
import { STEWARD_PROACTIVE_POLL_MS } from './steward_proactive.mjs';
import { destroy_draft_space, destroy_room_sessions, room_bindings } from './room_destruction.mjs';

// A destroyed room's cleanup result is reported a few times before giving up; the receipt then shows the room as still cleaning.
const DESTRUCTION_REPORT_TRIES = 5;
const DESTRUCTION_REPORT_RETRY_MS = 10_000;
// A destroyed room's member processes are asked to stop first; its sessions are removed after this wait, retried while held.
const DESTRUCTION_SESSION_WAIT_MS = 3000;
const DESTRUCTION_SESSION_TRIES = 4;
// How often sessions a destroyed room left held are tried again, and where those rooms are kept until they clear.
const DESTRUCTION_RETRY_MS = 10 * 60_000;
const DESTRUCTION_RETRIES_FILE = 'destruction-retries.json';
const DESTRUCTION_RETRY_DAYS = 7;
const POLL_MS = 2000;
const ERROR_RETRY_MAX_MS = 60_000;
const FILE_CONTENT_CHECK_MS = 60_000;
// The service loop only checks which rooms are due; each room keeps its own interval, so a short loop costs no site requests.
const LOOP_MS = 500;
const STATUS_HEARTBEAT_MS = 30_000;
// A hosted site is polled less often than a local one: every request spends its database quota.
const REMOTE_POLL_MS = 10_000;
// A hosted site is asked this often which rooms changed; an idle room is read in full only then, or at the safety interval.
const REVISION_POLL_MS = 3000;
// Safety interval for an idle room whose changes arrive by revision or update stream (local sites included).
const IDLE_REMOTE_POLL_MS = 5 * 60_000;
const IDLE_LOCAL_MIN_MS = 10 * 60_000;
const IDLE_LOCAL_SPREAD_MS = 5 * 60_000;
const BULK_WAKE_CONCURRENCY = 8;
const REVISION_TIMEOUT_MS = 10_000;
const UPDATE_RETRY_MS = 5000;
// The update stream sends a heartbeat every 15 seconds; silence longer than this means it may have dropped unnoticed.
const STREAM_STALE_MS = 45_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REMOTE_SYNC_MS = 3000;
// A relayed-command claim that waited at least this long is followed by the next one at once.
const RELAY_RESTART_MIN_MS = 1000;
const START_WAIT_MS = 5000;
// Pausing every room's running work before exit can take this long when many rooms are busy (an update stops it).
const STOP_WAIT_MS = 60_000;
// Left by `service stop` and cleared by any start: the local supervisor restarts a service that exited only without it.
const STOPPED_MARKER = 'service.stopped';
const REGISTRY_WAIT_MS = 5000;
// Housekeeping: logs above the limit keep only their newest part; a launch folder no room uses is removed once it is this old.
const SWEEP_MS = 6 * 60 * 60 * 1000;
const LOG_LIMIT_BYTES = 5 * 1024 * 1024;
const LOG_KEEP_BYTES = 1024 * 1024;
const STALE_LAUNCH_MS = 7 * 24 * 60 * 60 * 1000;
// One execution's task, credential and software log, e.g. `free-12.task.json`, `claude-free-12.log`; `event-` is the older mode.
const EXECUTION_FILE = /^(?:[a-z_]+-)?(?:free|event)-(\d+)\.(?:task\.json|access\.json|log)$/;
const SERVICE_LOGS = ['service.log', join('local', 'website.log'), join('local', 'supervisor.log')];
const SCRIPT = fileURLToPath(import.meta.url);
const REPO_ROOT = dirname(dirname(SCRIPT));
const SHORTCUT_NAME = 'AI CoDiscuss 讨论服务.lnk';
const TICK_STATES = { undefined: 'running', waiting: 'paused', false: 'idle' };
const STATUS_LABELS = { running: '运行中', paused: '已暂停', idle: '等待启动', error: '异常' };
const USAGE = '用法: discussion_service.mjs start|stop|restart|status|open|run|list|add|remove|clean|shortcut|autostart [--config 私有配置.json] [on|off]';
export const CONNECTION_FIELDS = ['executable', 'ipc_directory'];

/** Read one atomic configuration version for editing and worker acknowledgement. */
export function configuration_snapshot(path) {
  const content = readFileSync(path, 'utf8');
  return { config: JSON.parse(content), version: createHash('sha256').update(content).digest('hex') };
}

/** Compare atomically replaced JSON files without opening or parsing them. */
function file_stamp(path) {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}` : null;
}

/** Private per-user directory holding the registry, lock, status and log; moves the legacy AppData location once. */
export function service_home() {
  if (process.env.DISCUSS_SERVICE_HOME) return migrate_platform_ids(resolve(process.env.DISCUSS_SERVICE_HOME));
  const home = join(homedir(), '.codiscuss');
  const legacy = join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'ai-codiscuss', 'service');
  if (existsSync(home) || !existsSync(legacy)) return migrate_platform_ids(home);
  return migrate_platform_ids(migrate_service_home(legacy, home) ? home : legacy);
}

// The platform once called Gemini is identified as Antigravity (the software); screens still show the nickname Gemini.
const PLATFORM_IDS_MARKER = 'platform-ids-v1';
const OLD_PLATFORM = 'Gemini', NEW_PLATFORM = 'Antigravity';
const PLATFORM_TOKEN = /"Gemini(-[0-9A-Za-z_]{1,16})?"/g;

/** Rename the old platform ID wherever a JSON text names a member or platform: "Gemini", "Gemini-2" (never a label like "Gemini-文档"). */
function rename_platform_text(text) {
  return text.replace(PLATFORM_TOKEN, (_, suffix = '') => `"${NEW_PLATFORM}${suffix}"`);
}

/**
 * Move this computer's saved members from the old platform ID to the new one, once per service directory: the machine
 * defaults, presets, every room configuration, and each room's runtime store (session bindings, deliveries, member contexts).
 * Execution logs, task files and drafts keep the old name as history.
 */
export function migrate_platform_ids(home) {
  const marker = join(home, PLATFORM_IDS_MARKER);
  if (!existsSync(home) || existsSync(marker)) return home;
  try { rename_saved_members(home); }
  // Without the marker the next start tries again; the service still runs, and members not yet renamed fail visibly.
  catch (error) { process.stderr.write(`成员 ID 迁移（${OLD_PLATFORM} → ${NEW_PLATFORM}）未完成：${error.message}\n`); return home; }
  writeFileSync(marker, `${new Date().toISOString()}\n`);
  return home;
}

/** Rename the old platform ID in the service directory's files and runtime stores. */
function rename_saved_members(home) {
  const launches = join(home, 'launches');
  const configs = new Set(read_registry(home));
  if (existsSync(launches)) for (const entry of readdirSync(launches)) configs.add(join(launches, entry, 'config.json'));
  const files = [join(home, 'launch-settings.json'), join(home, 'expert-presets.json')];
  for (const path of configs) {
    files.push(path, join(dirname(path), 'launch.json'));
    // A manual member's credential file keeps its path, which the member's own session was given; only the name inside changes.
    if (existsSync(dirname(path))) for (const entry of readdirSync(dirname(path))) if (/^manual-.+\.access\.json$/.test(entry)) files.push(join(dirname(path), entry));
  }
  for (const path of files) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8'), renamed = rename_platform_text(text);
    if (renamed !== text) atomic_json(path, JSON.parse(renamed));
  }
  for (const path of configs) {
    const runtime = join(dirname(path), 'runtime', 'runtime.sqlite3');
    if (existsSync(runtime)) migrate_runtime_ids(runtime);
  }
}

/** Rename member names in one runtime store: exact values, member-context keys and member names inside stored JSON. */
function migrate_runtime_ids(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      for (const { name: column, type } of db.prepare(`PRAGMA table_info("${table}")`).all()) {
        if (type && !/TEXT/i.test(type)) continue;
        db.prepare(`UPDATE "${table}" SET "${column}"=? || substr("${column}", ?) WHERE "${column}"=? OR "${column}" GLOB ?`)
          .run(NEW_PLATFORM, OLD_PLATFORM.length + 1, OLD_PLATFORM, `${OLD_PLATFORM}-*`);
        db.prepare(`UPDATE "${table}" SET "${column}"=? || substr("${column}", ?) WHERE "${column}" GLOB ?`)
          .run(`member-context:${NEW_PLATFORM}`, `member-context:${OLD_PLATFORM}`.length + 1, `member-context:${OLD_PLATFORM}*`);
        const update = db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`);
        for (const row of db.prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE "${column}" LIKE ?`).all(`%"${OLD_PLATFORM}%`)) {
          const renamed = rename_platform_text(row.value);
          if (renamed !== row.value) update.run(renamed, row.id);
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { db.close(); }
}

/** Move a stopped service directory and rewrite absolute paths that pointed into it; a running one stays put. */
export function migrate_service_home(from, to) {
  if (service_pid(from) || service_pid(join(from, 'local'))) return false;
  // An MSIX-redirected view would move only the app's private copy; leave that to an ordinary terminal.
  try { assert_shared_home(from); } catch { return false; }
  try { renameSync(from, to); }
  catch { return existsSync(to); }
  try {
    const moved = new Map();
    for (const path of json_files(to)) rewrite_json(path, from, to, moved);
    for (const path of read_registry(to)) if (!inside(path, to) && existsSync(path)) rewrite_json(path, from, to, moved);
    // Drafts are keyed by the run directory, so a moved run directory needs its drafts renamed too.
    for (const [before, after] of moved) {
      const source = service_drafts(to, before), target = service_drafts(to, after);
      if (existsSync(source) && !existsSync(target)) renameSync(source, target);
    }
    process.stderr.write(`服务目录已迁移：${from} → ${to}\n`);
  } catch (error) { process.stderr.write(`服务目录已迁移到 ${to}，但部分旧路径未改写：${error.message}\n`); }
  return true;
}

/** Compare path prefixes with the platform's case rules. */
function inside(path, directory) {
  const [a, b] = process.platform === 'win32' ? [path, directory].map(item => item.replaceAll('/', '\\').toLowerCase()) : [path, directory];
  return a === b || (a.startsWith(b) && /[\\/]/.test(a[b.length]));
}

/** List JSON files under a directory, recursively. */
function json_files(directory) {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => join(entry.parentPath, entry.name));
}

/** Rewrite one JSON file's moved path strings, recording run directories whose drafts must follow. */
function rewrite_json(path, from, to, moved) {
  const replace = value => {
    if (typeof value === 'string') return inside(value, from) ? to + value.slice(from.length) : value;
    if (Array.isArray(value)) return value.map(replace);
    if (!value || typeof value !== 'object') return value;
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
    if (typeof value.data_directory === 'string' && result.data_directory !== value.data_directory) {
      moved.set(value.data_directory, result.data_directory);
      if (typeof result.draft_directory === 'string') result.draft_directory = service_drafts(to, result.data_directory);
    }
    return result;
  };
  let original;
  try { original = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
  const updated = replace(original);
  if (JSON.stringify(updated) !== JSON.stringify(original)) atomic_json(path, updated);
}

/** Reject an MSIX-private write view before reading shared service state or changing it. */
export function assert_shared_home(home) {
  if (process.platform !== 'win32') return;
  let directory = resolve(home);
  while (!existsSync(directory)) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`服务目录没有可访问的父目录：${home}`);
    directory = parent;
  }
  const probe = join(directory, `.codiscuss-path-${randomUUID()}`);
  closeSync(openSync(probe, 'wx', 0o600));
  try {
    const actual = realpathSync.native(probe);
    // Compare the container suffix so a short user-profile name (ADMINI~1) is not a redirect.
    const container = actual.match(/\\AppData\\Local\\Packages\\[^\\]+\\LocalCache\\(?:Local|Roaming)\\/i)?.[0];
    if (container && !probe.toLowerCase().includes(container.toLowerCase())) {
      throw new Error(`Windows MSIX 正在重定向服务目录 ${home}，实际写入 ${dirname(actual)}。`
        + '请从应用外的普通终端执行 codiscuss local start/stop；'
        + '或让所有入口使用同一个 AppData 之外的 DISCUSS_SERVICE_HOME。原数据不会自动迁移。');
    }
  } finally { unlinkSync(probe); }
}

/** Read the registered private room configuration paths. */
export function read_registry(home) {
  const path = join(home, 'rooms.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).configs || [] : [];
}

/** Read room identity independently of software validity, isolating unreadable configuration files. */
export function registered_identity(path) {
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    return { site: new URL(config.site).origin, room: config.room };
  } catch { return null; }
}

/** Serialize the entire registry read-modify-write across short-lived CLI processes. */
function update_registry(home, update) {
  mkdirSync(home, { recursive: true });
  const lock = new DatabaseSync(join(home, 'registry-lock.sqlite3'));
  try {
    lock.exec(`PRAGMA busy_timeout=${REGISTRY_WAIT_MS}; BEGIN IMMEDIATE`);
    atomic_json(join(home, 'rooms.json'), { configs: update(read_registry(home)) });
    lock.exec('COMMIT');
  } finally {
    lock.close();
  }
}

/** Register a validated room once; the same site and room may not be served twice. */
export function register_room(home, config_path) {
  const path = resolve(config_path);
  const config = load_config(path);
  update_registry(home, registered => {
    const configs = registered.filter(item => item !== path);
    for (const item of configs) {
      const other = registered_identity(item);
      if (other?.site === config.site && other.room === config.room) throw new Error(`房间 ${config.room} 已由 ${item} 登记`);
    }
    return [...configs, path];
  });
  return config;
}

/** Remove one configuration path from the registry. */
export function unregister_room(home, config_path) {
  const path = resolve(config_path);
  update_registry(home, configs => {
    if (!configs.includes(path)) throw new Error('该配置未登记');
    return configs.filter(item => item !== path);
  });
}

/** One registered room: its own data-directory lock, store and dispatcher. */
/**
 * A link to the room that opens on a phone: the room's own site when it is not this computer's loopback address, else a
 * hosted site this computer is paired with (its page reaches the room through the relay). None when neither exists.
 */
export async function phone_link(home, site, room) {
  const remote = origin => { try { return !LOOPBACK.has(new URL(origin).hostname); } catch { return false; } };
  let origin = remote(site) ? new URL(site).origin : null;
  if (!origin) {
    try {
      // Loaded lazily, as in run_service: the launch module depends on this one.
      const { machine_links } = await import('./remote_launch.mjs');
      origin = Object.keys(machine_links(home).sites).find(remote) || null;
    } catch { origin = null; }
  }
  return origin ? `${origin}/?room=${encodeURIComponent(room)}` : '';
}

/** `page` names the setup page to open when there is no room: 主理人's (`settings`) or 私聊's (`private-settings`). */
async function moss_phone_link(home, site, room = '', page = 'settings') {
  const remote = await phone_link(home, site, room);
  const url = new URL(remote || site);
  url.searchParams.delete('room');
  url.searchParams.set('moss', room || page);
  return url.href;
}

function group_ops(home, config, log, wake) {
  const channel = CHANNELS.find(item => item.id === config.moss_window.channel && item.capabilities?.groups);
  if (!channel?.ready(home)) return null;
  const path = join(home, 'launch-settings.json');
  const choice = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).create_preferences?.scheduler : null;
  const base_url = SCHEDULER_PROVIDERS[choice?.provider]?.base_url;
  const api_key_ref = base_url && saved_api_keys(home)[base_url];
  const scheduler = choice?.enabled !== false && choice?.model && api_key_ref ? { ...choice, base_url, api_key_ref } : null;
  return { channel, config, log, wake, scheduler, request: api, send: send_notice };
}

class RoomWorker {
  constructor(path, create_runner, log, home) {
    this.path = path;
    this.home = home;
    this.create_runner = create_runner;
    this.log = log;
    this.state = { config: path, status: 'starting', error: '' };
    try {
      const config = this.read_control().config;
      this.state.site = config.site;
      this.state.room = config.room;
    } catch {}
    this.adopt_failed = new Set();
    // Set by the service: check this room again now.
    this.wake = () => {};
  }
  /** Open lazily so a busy lock or broken file is retried instead of stopping the service. */
  open() {
    const snapshot = this.read_control();
    const config = { ...snapshot.config };
    config.draft_directory = service_drafts(this.home, config.directory);
    const release = acquire_lock(config.directory);
    try { this.store = new DiscussionStore(config.directory); }
    catch (error) { release(); throw error; }
    this.store.scope(config);
    this.config = config;
    this.release = release;
    this.runner = this.create_runner(config, this.store, message => this.log(`${config.room}: ${message}`));
    // A settled scheduling decision changed the room; its next step should not wait for the next poll.
    if (this.runner.on_decided) this.runner.on_decided = () => this.wake();
    // A goal waiting on the owner reaches their Weixin, when this computer has one bound.
    if ('notifier' in this.runner) this.runner.notifier = {
      home: this.home,
      ready: () => config.moss_window ? Boolean(group_ops(this.home, config, this.log)) : can_notify(this.home), sent: key => notice_sent(this.home, key),
      send: async notice => {
        if ((config.steward || config.steward_private) && notice.question) {
          const link = await moss_phone_link(this.home, notice.room.site, notice.room.room);
          const safe = { ...notice, paragraphs: [moss_approval_text(link)], question: null, web_only: true, verbatim: true };
          const channels = moss_question_channels(this.home, config, this.runner.room, notice.question.id);
          return send_notice(this.home, { ...safe, ...(channels.length === 1 ? { only: channels[0] } : {}) });
        }
        if (config.moss_window && notice.question) {
          const ops = group_ops(this.home, config, this.log, () => this.wake());
          return ops ? send_moss_group_question(this.home, ops, notice) : { status: 'unbound' };
        }
        const link = await phone_link(this.home, notice.room.site, notice.room.room);
        const opening = link ? [t('打开房间（需在已配对的设备上）：{link}', { link })] : [];
        return send_notice(this.home, { ...notice, paragraphs: [...notice.paragraphs, ...opening] });
      } };
    // A hosted account's instance has no Weixin of its own: its failures go to an outbox the computer owner's panel relays.
    if ('on_failed' in this.runner && account_space(this.home).projects_root) {
      const outbox = join(this.home, OPERATOR_EVENTS_FILE);
      this.runner.on_failed = event => appendFileSync(outbox, `${JSON.stringify({ id: randomUUID(), at: Date.now(), kind: 'failed', ...event })}\n`, { mode: 0o600 });
    }
    Object.assign(this.state, { site: config.site, room: config.room, config_version: snapshot.version });
  }
  /** Cache the validated file independently of whether its settings can be adopted yet. */
  read_control() {
    const stamp = this.checked_config_stamp = file_stamp(this.path);
    const now = Date.now();
    if (this.control?.stamp === stamp && now - this.control.checked_at < FILE_CONTENT_CHECK_MS) return this.control;
    const snapshot = configuration_snapshot(this.path);
    const config = this.control?.stamp === stamp && this.control.version === snapshot.version
      ? this.control.config : validate_config(snapshot.config, dirname(this.path));
    this.control = { stamp, checked_at: now, version: snapshot.version, config };
    return this.control;
  }
  /** During error backoff, a file change should wake this room without waiting for the deadline. */
  config_changed() {
    try { return file_stamp(this.path) !== this.checked_config_stamp; }
    catch { return false; } // Report stat errors in the room tick, not the service loop.
  }
  /** Reload connection paths and credentials while retaining the exact conversation context. */
  async refresh_control() {
    const snapshot = this.read_control();
    if (snapshot.version === this.state.config_version && !this.runner.config_dirty) return;
    const updated = snapshot.config;
    if (updated.site !== this.config.site || updated.room !== this.config.room || updated.directory !== this.config.directory) {
      throw new Error('已登记配置的房间或数据目录发生变化，请移除原登记后重新接入');
    }
    const codex_switches = Object.entries(this.config.participants).filter(([name, previous]) => {
      const next = updated.participants[name];
      return next && same_session_family(previous.adapter, next.adapter);
    });
    const codex_switch = codex_switches.length > 0;
    const discussion = codex_switch ? await api(this.config, '/discussion') : null;
    if (codex_switch && discussion?.session?.status === 'active') {
      throw new Error('讨论运行中不能切换 Codex 接入方式');
    }
    // The runner owns all free-room and discussion requests; only connection context is adopted here.
    this.runner.adopt?.({ ...updated, draft_directory: this.config.draft_directory });
    this.config = this.runner.config || { ...updated, draft_directory: this.config.draft_directory };
    this.state.config_version = snapshot.version;
  }
  /** A manual Claude, Codex or agy expert that has registered and whose CLI reported its session is handed to the service, which resumes that session from the next turn on. */
  async adopt_manual_members() {
    // The runner has just read the room; reading it again here would double every poll.
    const members = (this.runner.room ?? await api(this.config, '')).free?.members || [];
    for (const member of members) {
      const key = `${member.name}:${member.reported_session}`;
      // A restored room keeps its Claude Code members manual so their original window stays the only writer.
      if (member.access !== 'manual' || member.status !== 'active' || !member.registered_at || !member.reported_session || this.adopt_failed.has(key)
        || this.config.keep_manual?.includes(member.name)) continue;
      try {
        const { adopt_member_profile_async } = await import('./discussion_launch.mjs');
        const member_token = `${randomUUID()}${randomUUID()}`;
        // A removed member's name stays in the local configuration; a manual member invited under it again is another member.
        if (member.name in this.config.participants) this.runner.forget_member?.(member.name);
        const adapter = await adopt_member_profile_async(this.home, this.path, { name: member.name,
          session_id: member.reported_session, client: member.reported_client, member_token });
        await api(this.config, `/members/${member.id}`, { action: 'adopt', adapter, session_id: member.reported_session, token: member_token });
        // Its window can speak proactively at once, before any task hands it a credential.
        write_proactive_access(this.config, member.name, member_token, member.reported_session);
        this.log(`${this.config.room}: ${member.name} 已转为本机托管`);
      } catch (error) {
        this.adopt_failed.add(key);
        this.log(`${this.config.room}: ${member.name} 未能转为托管，保持手动：${error.message}`);
        // Requests to this member stay undelivered, so the page must say why; the log alone is invisible there.
        await api(this.config, `/members/${member.id}`, { action: 'adopt_failed', session_id: member.reported_session, reason: error.message })
          .catch(report_error => this.log(`${this.config.room}: ${member.name} 接管失败原因未能上报：${report_error.message}`));
      }
    }
  }
  /** Run one bounded dispatcher iteration and keep the last result for status. */
  async tick(options) {
    const previous_status = this.state.status;
    try {
      if (!this.runner) this.open();
      else await this.refresh_control();
      const result = await this.runner.tick(options);
      if (this.config.steward || this.config.steward_private) await with_channel_locale(this.home, () => this.flush_moss_replies());
      if (this.config.moss_window) {
        const ops = group_ops(this.home, this.config, this.log);
        if (ops) await with_channel_locale(this.home, () => flush_moss_group(this.home, ops, this.runner.room));
      }
      await this.adopt_manual_members();
      Object.assign(this.state, { status: TICK_STATES[result], error: '' });
      this.idle = this.runner.idle?.() === true;
    } catch (error) {
      this.idle = false;
      if (await this.deleted(error)) { this.removed = true; return; }
      if (error.message !== this.state.error) this.log(`${this.state.room || this.path}: ${error.message}`);
      Object.assign(this.state, { status: 'error', error: error.message });
    }
    if (this.state.status !== previous_status) {
      this.log(`${this.state.site || ''}/${this.state.room || this.path}: ${STATUS_LABELS[this.state.status]}`);
    }
    this.state.checked_at = Math.floor(Date.now() / 1000);
  }
  async flush_moss_replies() {
    try {
      const { site, room } = this.config;
      await flush_moss_channel_replies(this.home, { config: this.config, room: this.runner.room, request: api,
        link: await moss_phone_link(this.home, site, room) });
    } catch (error) { this.log(`MOSS channel: ${error.message}`); }
  }
  /** Confirm a 404 against the room itself, so a room deleted on the website is told apart from a missing route. */
  async deleted(error) {
    // A deleted room's credential is gone too, so a request needing it may be refused (403) before the room is looked up.
    if (!/^HTTP 40[34]/.test(error.message)) return false;
    try {
      await api(this.config || validate_config(configuration_snapshot(this.path).config, dirname(this.path)), '');
      return false;
    } catch (failure) { return failure.message === 'HTTP 404: 房间不存在'; }
  }
  /** Stopping the service pauses its runs, so the website does not wait for absent consumers. */
  async close(pause) {
    if (!this.runner) return;
    if (pause) {
      try { await pause_if_running(this.config); }
      catch (error) { this.log(`${this.config.room}: 停止回执未确认；租约到期后拒绝写入：${error.message}`); }
    }
    await this.runner.stop_children();
    this.store.close();
    this.release();
    this.runner = null;
  }
}

/** Keep workers aligned with the registry and tick each one per poll. */
export class DiscussionService {
  constructor(home, create_runner, log = () => {}, guard = storage_guard) {
    this.home = home;
    this.guard = guard;
    this.drafts_root = drafts_root(home);
    this.storage_audience = { restricted: Boolean(account_space(home).projects_root) };
    this.create_runner = create_runner || ((config, store, write_log) => {
      const runner = new FreeRoomRunner(config, store, undefined, write_log);
      runner.on_drafts_finished = name => this.refresh_drafts(config, name);
      runner.storage_reason = async stoppable => {
        try {
          const key = basename(config.draft_directory);
          const disk = this.disk_space();
          const low = this.guard.block_reason(null, key, disk, this.storage_audience);
          if (low) return low;
          let snapshot = await this.scan_storage(Boolean(this.guard.block_reason(this.storage, '', null)), disk);
          if (!this.guard.block_reason(snapshot, '', null) && this.guard.block_reason(snapshot, key, null, { stoppable })) {
            snapshot = await this.refresh_drafts(config);
          }
          return this.guard.block_reason(snapshot, key, this.disk_space(), { ...this.storage_audience, stoppable });
        } catch (error) {
          return this.guard.storage_error_reason ? this.guard.storage_error_reason(error) : storage_guard.storage_error_reason(error);
        }
      };
      return runner;
    });
    this.log = log;
    this.workers = new Map();
    this.storage = null;
    this.storage_scan = null;
    this.storage_stops = new Map();
    this.draft_scans = new Map();
    this.disk_checked = -Infinity;
    // Rooms whose destruction this computer is still cleaning up; the loop leaves them to that one cleanup.
    this.cleaning = new Set();
    // How often each room is checked without a push: a local site costs nothing, a hosted one spends its database quota.
    this.intervals = { local: POLL_MS, remote: REMOTE_POLL_MS, revisions: REVISION_POLL_MS, idle: IDLE_REMOTE_POLL_MS };
    // Per hosted site: when its revisions were last asked, whether a check is in flight, and whether the site offers them.
    this.revisions = new Map();
    // The resident service turns this on so a site's update stream checks its rooms at once; tests leave it off.
    this.push = false;
    this.streams = new Map();
    this.bulk_wakes = new Map();
    this.closed = false;
  }
  /**
   * Reload the registry, close removed rooms, then tick the rooms that are due. `wait: true` ticks every idle room and
   * waits for them; `wait: false` returns at once, so a slow remote site never delays the other rooms.
   */
  async tick({ wait = true } = {}) {
    this.retry_destructions().catch(error => this.log(`销毁重试失败：${error.message}`));
    const registered = this.registered_paths();
    for (const [path, worker] of this.workers) {
      if (!registered.has(path)) { await worker.busy; await worker.close(true); this.workers.delete(path); }
    }
    for (const path of registered) {
      if (this.cleaning.has(path)) continue;
      if (!this.workers.has(path)) {
        const worker = new RoomWorker(path, this.create_runner, this.log, this.home);
        worker.wake = () => { if (this.workers.get(path) === worker) this.start(path, worker); };
        this.workers.set(path, worker);
      }
      const worker = this.workers.get(path);
      const pending = this.bulk_wakes.get(worker.state.site)?.pending;
      if (worker.idle === false) pending?.delete(path);
      if (!worker.busy && worker.state.status === 'error' && worker.config_changed()) {
        this.start(path, worker);
        continue;
      }
      const due = !this.stream_live(worker.state.site) && worker.fallback_at !== undefined
        ? worker.fallback_at : worker.next_at ?? 0;
      if (worker.busy || pending?.has(path) || (!wait && Date.now() < due)) continue;
      if (!wait && worker.idle !== false && worker.state.site) this.queue_bulk_wake(worker.state.site, path, worker);
      else this.start(path, worker, { reuse_empty_guest: !wait && this.stream_live(worker.state.site) });
    }
    if (this.push) for (const site of new Set([...this.workers.values()].map(worker => worker.state.site).filter(Boolean))) this.watch(site);
    const checks = this.check_revisions();
    const proactive = this.check_steward_proactive();
    if (wait) await Promise.all([checks, proactive]);
    if (wait) await Promise.all([...this.workers.values()].map(worker => worker.busy));
    this.write_status();
  }
  /** Refresh the registry only when its on-disk file changes. */
  registered_paths() {
    const path = join(this.home, 'rooms.json');
    const stamp = file_stamp(path);
    const now = Date.now();
    if (this.registry?.stamp === stamp && now - this.registry.checked_at < FILE_CONTENT_CHECK_MS) return this.registry.paths;
    const content = stamp === null ? '{}' : readFileSync(path, 'utf8');
    const paths = this.registry?.content === content ? this.registry.paths : new Set(JSON.parse(content).configs || []);
    this.registry = { stamp, checked_at: now, content, paths };
    return this.registry.paths;
  }
  /** A silent or disconnected stream no longer justifies extending the idle safety interval. */
  stream_live(site) {
    const heard_at = this.streams.get(site)?.heard_at;
    return Boolean(heard_at && Date.now() - heard_at < STREAM_STALE_MS);
  }
  /** Independent local safety deadlines avoid repeatedly polling all historical rooms in the same burst. */
  schedule_worker(worker) {
    const { site, room } = worker.state;
    const local = !site || LOOPBACK.has(new URL(site).hostname);
    const now = Date.now();
    worker.fallback_at = undefined;
    if (worker.state.status === 'error') {
      worker.error_delay = Math.min(worker.error_delay ? worker.error_delay * 2 : POLL_MS, ERROR_RETRY_MAX_MS);
      worker.next_at = now + worker.error_delay;
      return;
    }
    worker.error_delay = 0;
    if (worker.idle && local && room && this.stream_live(site)) {
      const offset = createHash('sha256').update(room).digest().readUInt32BE() / 2 ** 32;
      worker.next_at = now + IDLE_LOCAL_MIN_MS + Math.floor(offset * IDLE_LOCAL_SPREAD_MS);
      worker.fallback_at = now + this.intervals.idle;
      return;
    }
    const watched = worker.idle && (this.stream_live(site) || (!local && this.revisions.get(site)?.supported !== false));
    worker.next_at = now + (watched ? this.intervals.idle : local ? this.intervals.local : this.intervals.remote);
  }
  /** Check the account's MOSS triggers in the same polling loop, independently of project deliveries. */
  check_steward_proactive() {
    if (this.closed || this.steward_poll || Date.now() < (this.steward_poll_at || 0)) return this.steward_poll;
    this.steward_poll_at = Date.now() + STEWARD_PROACTIVE_POLL_MS;
    this.steward_poll = import('./discussion_launch.mjs').then(({ poll_steward_proactive }) => poll_steward_proactive(this.home, { log: message => this.log(message) }))
      .catch(error => this.log(`MOSS: ${error.message}`)).finally(() => { this.steward_poll = null; });
    return this.steward_poll;
  }
  /** Start one room's tick; a room asked again while busy ticks once more right after. */
  start(path, worker, options) {
    if (this.closed) return;
    if (!options) worker.error_delay = 0;
    if (worker.busy) { worker.woken = true; return; }
    // Nothing awaits this tick, so its failure is logged here instead of crashing the service.
    worker.busy = this.tick_worker(path, worker, options).catch(error => this.log(`${worker.state.room || path}: 检查失败：${error.message}`))
      .finally(() => {
        // Counted from the end of the tick, once the room's site is known; a slow site does not poll back to back.
        this.schedule_worker(worker);
        worker.busy = null;
        if (worker.woken && this.workers.get(path) === worker) { worker.woken = false; this.start(path, worker); }
      });
  }
  /**
   * Ask each hosted site which of its rooms changed since the last check and tick those at once; one small read per site
   * replaces a full read of every idle room. A room missing from the answer was deleted, and its next tick removes it.
   * A site that does not answer (404 without revisions, or an error) leaves its rooms on the regular interval and is asked
   * again after the safety interval.
   */
  async check_revisions() {
    const sites = new Map();
    for (const [path, worker] of this.workers) {
      const site = worker.state.site;
      if (site && worker.state.room && !LOOPBACK.has(new URL(site).hostname)) sites.set(site, [...(sites.get(site) || []), [path, worker]]);
    }
    const checks = [];
    for (const [site, entries] of sites) {
      const watch = this.revisions.get(site) ?? { at: 0, busy: false, supported: true };
      this.revisions.set(site, watch);
      // A live update stream reports every change, so the site is not asked for revisions meanwhile.
      if (this.stream_live(site)) continue;
      if (this.closed || watch.busy || Date.now() - watch.at < (watch.supported ? this.intervals.revisions : this.intervals.idle)) continue;
      Object.assign(watch, { at: Date.now(), busy: true });
      const rooms = entries.map(([, worker]) => encodeURIComponent(worker.state.room)).join(',');
      checks.push(site_fetch(`${site}/api/revisions?rooms=${rooms}`, { redirect: 'error', signal: AbortSignal.timeout(REVISION_TIMEOUT_MS) })
        .then(async response => {
          // Without an answer (no such route, or the site failing) the rooms fall back to the regular interval at once,
          // instead of waiting out the safety interval for a revision that may not come.
          if (!response.ok) {
            if (watch.supported) for (const [, worker] of entries) if (worker.state.status !== 'error') worker.next_at = 0;
            watch.supported = false;
            return;
          }
          watch.supported = true;
          const revisions = (await response.json()).rooms || {};
          for (const [path, worker] of entries) {
            const revision = revisions[worker.state.room] ?? null;
            if (worker.revision !== revision) {
              worker.revision = revision;
              if (worker.idle !== false) this.queue_bulk_wake(site, path, worker);
              else this.start(path, worker);
            }
          }
        })
        // A failed check is retried at the next interval; idle rooms still get their safety tick.
        .catch(() => {})
        .finally(() => { watch.busy = false; }));
    }
    await Promise.all(checks);
  }
  /** Check a site's rooms now, as its website reported a change; `rooms` limits it to the rooms that changed. */
  wake(site, rooms = null) {
    if (this.closed || rooms?.length === 0) return;
    const queue = this.bulk_wakes.get(site) ?? { pending: new Map(), active: 0 };
    for (const [path, worker] of this.workers) {
      if (worker.state.site !== site) continue;
      if (rooms === null && worker.idle !== false) queue.pending.set(path, worker);
      else if (rooms === null || rooms.includes(worker.state.room)) {
        queue.pending.delete(path);
        this.start(path, worker);
      }
    }
    if (rooms !== null || !queue.pending.size) return;
    this.bulk_wakes.set(site, queue);
    this.drain_bulk_wake(site, queue);
  }
  /** Put due idle work on the same bounded queue used for stream catch-up. */
  queue_bulk_wake(site, path, worker) {
    const queue = this.bulk_wakes.get(site) ?? { pending: new Map(), active: 0 };
    queue.pending.set(path, worker);
    this.bulk_wakes.set(site, queue);
    this.drain_bulk_wake(site, queue);
  }
  /** Limit reconnect and overflow work per site without delaying named room changes. */
  drain_bulk_wake(site, queue) {
    if (this.closed) return;
    for (const [path, worker] of queue.pending) {
      if (queue.active >= BULK_WAKE_CONCURRENCY) break;
      if (this.workers.get(path) !== worker || worker.state.site !== site) { queue.pending.delete(path); continue; }
      if (worker.busy) {
        if (!worker.bulk_wake_waiting) {
          worker.bulk_wake_waiting = true;
          worker.busy.then(() => { worker.bulk_wake_waiting = false; this.drain_bulk_wake(site, queue); });
        }
        continue;
      }
      queue.pending.delete(path);
      this.start(path, worker);
      if (worker.idle === false) continue;
      queue.active++;
      const next = () => { queue.active--; this.drain_bulk_wake(site, queue); };
      worker.busy.then(next, next);
    }
    if (!queue.pending.size && !queue.active) this.bulk_wakes.delete(site);
  }
  /**
   * Follow a site's `/api/updates` stream and wake the rooms each change names, so a message reaches the AI within
   * milliseconds instead of the next poll. A site without push (204) is left to polling; a dropped stream reconnects.
   */
  watch(site) {
    if (this.streams.has(site) || this.closed) return;
    const controller = new AbortController();
    const stream = { controller, heard_at: 0 };
    stream.done = (async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await site_fetch(`${site}/api/updates`, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
          if (response.status === 204) return;
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
          stream.heard_at = Date.now();
          const decoder = new TextDecoder();
          let buffer = '';
          for await (const chunk of response.body) {
            stream.heard_at = Date.now();
            buffer += decoder.decode(chunk, { stream: true }).replaceAll('\r\n', '\n');
            for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
              // `ready` comes on every (re)connection, so changes missed while disconnected are picked up too.
              const frame = buffer.slice(0, end);
              if (/^event: ?(change|ready)$/m.test(frame)) this.wake(site, changed_rooms(frame));
              buffer = buffer.slice(end + 2);
            }
          }
        } catch { /* Reconnect below; polling covers the gap. */ }
        stream.heard_at = 0;
        await sleep(UPDATE_RETRY_MS, undefined, { signal: controller.signal }).catch(() => {});
      }
    })();
    this.streams.set(site, stream);
  }
  /** Concurrent deliveries and maintenance share one scan for this service home. */
  disk_space() { return storage_guard.storage_disk(this.home, this.drafts_root, this.guard.disk_free); }

  scan_storage(force = false, disk = this.disk_space()) {
    if (this.storage_scan) return this.storage_scan;
    const volumes = disk.volumes || [disk.available_bytes];
    const drop = volumes.reduce((sum, available, index) => sum + Math.max(0, (this.scan_available?.[index] ?? available) - available), 0);
    const remaining = this.storage && storage_guard.HOME_LIMIT - this.storage.total_bytes;
    const early = remaining > 0 && drop >= remaining;
    if (!force && !early && this.storage) return this.storage;
    this.scan_available = volumes;
    this.storage_disk = disk;
    this.storage_scan = this.guard.measure(this.home, { members: true, drafts_root: this.drafts_root }).catch(error => { this.storage = null; throw error; }).then(snapshot => {
      if (early && snapshot.unreadable > (this.storage.unreadable ?? 0)) {
        snapshot = { ...snapshot, uncertain_growth: true };
      }
      this.storage = snapshot;
      for (const { runner, config } of this.workers.values()) {
        if (!runner?.reclaim_failed_scratch || this.closed) continue;
        const room_bytes = snapshot.rooms[basename(config.draft_directory)] || 0;
        if (snapshot.draft_bytes >= storage_guard.DRAFT_LIMIT * storage_guard.SCRATCH_PRESSURE_RATIO ||
            room_bytes >= storage_guard.ROOM_DRAFT_LIMIT * storage_guard.SCRATCH_PRESSURE_RATIO) {
          try { runner.reclaim_failed_scratch(); } catch (error) { this.log(error.message); }
        }
      }
      if (!this.closed) this.enforce_storage();
      return snapshot;
    }).finally(() => { this.storage_scan = null; });
    return this.storage_scan;
  }

  /** Refresh a finished member or a blocked room, sharing simultaneous reads of the same subtree. */
  async refresh_drafts(config, member) {
    if (this.storage_scan) await this.storage_scan;
    const base = this.storage;
    if (!base || base.truncated) return this.scan_storage(true);
    const path = member ? member_drafts(config, member) : config.draft_directory;
    if (this.draft_scans.has(path)) return this.draft_scans.get(path);
    for (const [other, pending] of this.draft_scans) {
      if (dirname(other) === path || dirname(path) === other) {
        await pending;
        return this.refresh_drafts(config, member);
      }
    }
    const room = basename(config.draft_directory);
    const parents = [dirname(config.draft_directory), config.draft_directory, path];
    if (parents.some(dir => lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())) return this.scan_storage(true);
    const scan = this.guard.measure(path, { model_dirs: [], members: true, room_key: member ? '' : room }).then(async usage => {
      if (this.storage_scan) return this.storage_scan;
      if (this.storage !== base) return this.storage || this.scan_storage(true);
      if (usage.shared_links || usage.truncated || usage.unreadable) return this.scan_storage(true);
      const members = (base.members ||= {})[room] ||= {};
      const delta = usage.total_bytes - ((member ? members[basename(path)] : base.rooms[room]) || 0);
      if (delta && (member ? base.linked_members?.[room]?.[basename(path)] : base.shared_links)) return this.scan_storage(true);
      if (member) members[basename(path)] = usage.total_bytes;
      else base.members[room] = usage.members?.[room] || {};
      base.rooms[room] = (base.rooms[room] || 0) + delta;
      base.draft_bytes += delta;
      base.total_bytes += delta;
      if (!this.closed) this.enforce_storage();
      return base;
    }).finally(() => this.draft_scans.delete(path));
    this.draft_scans.set(path, scan);
    return scan;
  }

  /** Apply a sampled limit to busy rooms through their capability-aware stop operation. */
  enforce_storage() {
    for (const { runner, config } of this.workers.values()) {
      if (!runner?.inbox?.executions?.length && !runner?.children?.size) continue;
      const reason = this.guard.block_reason(this.storage, basename(config.draft_directory), this.storage_disk, { ...this.storage_audience, running: true });
      if (!reason || this.storage_stops.has(runner)) continue;
      const stopping = Promise.resolve().then(() => runner.stop_for_storage(reason))
        .catch(error => this.log(error.message)).finally(() => this.storage_stops.delete(runner));
      this.storage_stops.set(runner, stopping);
    }
  }

  /** Check disk space independently of any pending quota scan. */
  monitor_storage(maintenance = false, now = Date.now()) {
    const active = [...this.workers.values()].some(({ runner }) => runner?.inbox?.executions?.length || runner?.children?.size);
    if (!active && !maintenance) return;
    const disk_due = active && now - this.disk_checked >= storage_guard.DISK_CHECK_MS;
    if (disk_due) {
      this.disk_checked = now;
      this.storage_disk = this.disk_space();
      this.enforce_storage();
    }
    if (!this.storage_scan && (maintenance || disk_due)) {
      const scan = this.scan_storage(maintenance, disk_due ? this.storage_disk : undefined);
      if (!this.storage_scan) return;
      scan.catch(error => this.log(error.message));
    }
  }

  /** Publish changes immediately, and batch timestamp-only updates into the heartbeat. */
  write_status({ stopped = false } = {}) {
    const warning_reason = storage_guard.warn_reason(this.storage, this.storage_audience);
    const storage = this.storage && { total_bytes: this.storage.total_bytes, local_bytes: this.storage.local_bytes || 0,
      unreadable: this.storage.unreadable || 0, warning: Boolean(warning_reason), warning_reason };
    const rooms = [...this.workers.values()].map(worker => worker.state);
    const now = Date.now();
    const state = JSON.stringify({ storage, rooms: rooms.map(({ checked_at, ...room }) => room) });
    if (!stopped && state === this.last_status && now - this.status_written_at < STATUS_HEARTBEAT_MS) return;
    atomic_json(join(this.home, 'status.json'), { pid: process.pid, ready: !stopped, updated_at: Math.floor(now / 1000), storage, rooms });
    this.last_status = state;
    this.status_written_at = now;
  }
  /** Tick one room; a room deleted on its website is unregistered here. */
  async tick_worker(path, worker, options) {
    await worker.tick(options);
    // The service loop publishes one snapshot for all rooms instead of rewriting it for each completed room.
    if (!worker.removed) return;
    // The room no longer exists on its website, so there is nothing to pause; drop the registration once.
    const config = worker.config, directory = config?.directory;
    this.cleaning.add(path);
    try { await this.clean_removed_room(path, worker, config, directory); } finally { this.cleaning.delete(path); }
  }
  /** Remove what a room deleted on its website left here, and report it when the website confirms it was destroyed. */
  async clean_removed_room(path, worker, config, directory) {
    await worker.close(false);
    this.workers.delete(path);
    // AI sessions are removed only for a room the website confirms was destroyed and still accepts this room's credential:
    // a missing room alone may be a replaced database or another site on the same port. They go before the runtime
    // folder does, since the bindings naming them are in it.
    const record = config ? await api(config, '/destruction').catch(() => null) : null;
    let items = [];
    if (record?.sessions) items = await this.destroy_sessions(config, path, record.sessions);
    // The draft folder made for the room goes with it; a project folder is the user's and stays.
    if (record?.sessions) items.push(...destroy_draft_space(this.home, config, folders_in_use(this.home, path)));
    // Sessions still held are tried again later from this record, since the room's own folder goes below.
    if (items.some(item => item.kind === 'sessions' && item.state === 'failed')) {
      // Only what finding the sessions needs: each member's software and the session it was invited with.
      const participants = Object.fromEntries(Object.entries(config.participants || {})
        .map(([name, profile]) => [name, { adapter: profile.adapter, ...(profile.session_id ? { session_id: profile.session_id } : {}) }]));
      save_destruction_retry(this.home, { site: config.site, room: config.room, token: config.token, participants,
        executed: record.sessions, items, since: Date.now() });
    }
    try { unregister_room(this.home, path); } catch { /* Already removed by another command. */ }
    // Its runtime, task files and answer drafts serve no one now; a file still held is left to the periodic sweep.
    try { remove_room_files(this.home, path, directory, worker.state.room); } catch (error) { this.log(`${worker.state.room || path}: 本机文件未能删除，稍后清理：${error.message}`); }
    const folder = dirname(resolve(path));
    const draft_dirs = [directory, folder, join(folder, 'runtime')].filter(Boolean).map(dir => service_drafts(this.home, dir));
    const leftover = (dirname(folder) === resolve(this.home, 'launches') && existsSync(folder)) || draft_dirs.some(existsSync);
    items.push({ kind: 'runtime_files', state: leftover ? 'failed' : 'deleted' });
    this.log(`${worker.state.site || ''}/${worker.state.room || path}: 房间已在网站删除，已撤销登记并删除本机文件`);
    if (record?.sessions) this.report_destruction(config, items);
  }
  /** Retry the sessions destroyed rooms still left held, now and then and once at start; report each room that clears. */
  async retry_destructions() {
    if (Date.now() - (this.retried_at || 0) < DESTRUCTION_RETRY_MS) return;
    this.retried_at = Date.now();
    for (const pending of read_destruction_retries(this.home)) {
      // A session held for days (open in the user's own window, say) is given up on; its receipt keeps saying not deleted.
      if (Date.now() - (pending.since || 0) > DESTRUCTION_RETRY_DAYS * 24 * 60 * 60_000) {
        this.log(`${pending.room}: 销毁后仍有会话记录删不掉，已停止重试`);
        drop_destruction_retry(this.home, pending);
        continue;
      }
      const config = { site: pending.site, room: pending.room, token: pending.token, participants: pending.participants };
      const fresh = destroy_room_sessions(config, sessions_in_use(this.home, ''), {}, pending.executed);
      // Earlier removals stay counted: the failed item carries them, and the counts add up.
      const items = merge_destruction_items(pending.items, fresh);
      if (items.some(item => item.state === 'failed')) { save_destruction_retry(this.home, { ...pending, items }); continue; }
      try { await api(config, '/destruction', { items }); }
      catch (error) { if (!/^HTTP 40[34]/.test(error.message)) { this.log(`${pending.room}: 销毁结果未能上报：${error.message}`); continue; } }
      drop_destruction_retry(this.home, pending);
    }
  }
  /** Remove a destroyed room's sessions at once, waiting between retries when an exiting process still holds a file. */
  async destroy_sessions(config, path, executed) {
    // A session removed in an earlier attempt is gone in the next one, so removed counts add up across attempts.
    let merged = [];
    for (let attempt = 0; attempt < DESTRUCTION_SESSION_TRIES; attempt += 1) {
      if (attempt > 0) await sleep(DESTRUCTION_SESSION_WAIT_MS);
      let items;
      try { items = destroy_room_sessions(config, sessions_in_use(this.home, path), {}, executed); }
      catch (error) { this.log(`${config.room}: 会话记录未能删除：${error.message}`); items = [{ kind: 'sessions', state: 'failed', count: 0 }]; }
      merged = merge_destruction_items(merged, items);
      if (!items.some(item => item.state === 'failed')) break;
    }
    return merged;
  }
  /** Tell the website what this computer removed for a destroyed room; a room deleted before receipts existed has no record. */
  async report_destruction(config, items) {
    for (let attempt = 0; attempt < DESTRUCTION_REPORT_TRIES; attempt += 1) {
      try { await api(config, '/destruction', { items }); return; }
      catch (error) {
        if (error.message.startsWith('HTTP 404') || error.message.startsWith('HTTP 403')) return;
        if (attempt === DESTRUCTION_REPORT_TRIES - 1) this.log(`${config.room}: 销毁结果未能上报：${error.message}`);
        else await sleep(DESTRUCTION_REPORT_RETRY_MS);
      }
    }
  }
  /** Pause running rooms and release every lock and child process, once their current ticks finish. */
  /** Post the owner's Weixin reply to the room it answers, as the owner, and check that room at once. */
  async moss_reply(reply, current = null) {
    const { post_steward_channel_message, steward_site } = await import('./steward.mjs');
    if (!current) {
      const { steward_command } = await import('./discussion_launch.mjs');
      const status = await steward_command(this.home, 'steward', { window: 'private' });
      if (!status.configured) {
        // 私聊 has no software yet: the link opens its own first page, where the owner picks one (#17292).
        const link = await moss_phone_link(this.home, steward_site(this.home), '', 'private-settings');
        return moss_setup_text(link);
      }
      const opened = await steward_command(this.home, 'steward', { window: 'private', open: true, lang: text_locale() },
        { start_service: async () => ({ running: true }) });
      for (const path of read_registry(this.home)) {
        if (registered_identity(path)?.room !== opened.room_id) continue;
        const config = validate_config(configuration_snapshot(path).config, dirname(path));
        if (config.steward_private) current = { config, wake: () => this.workers.get(path)?.wake() };
        break;
      }
    }
    if (!current) throw new Error(t('这台电脑已不再接入该房间'));
    const { config } = current;
    const link = await moss_phone_link(this.home, config.site, config.room);
    if (reply.question_id) return moss_approval_text(link);
    const received = await route_moss_message(this.home, { ...reply, config, link, request: api, post: post_steward_channel_message });
    current.wake();
    return received;
  }
  async moss_group_message(channel, item) {
    const window = moss_windows(this.home)[moss_window_key(channel.id, item.chat.id)];
    const owner = channel.owner_id?.(this.home);
    if (owner && item.sender?.id === owner && item.mentioned === true) {
      const text = item.text?.trim();
      // Only stopping works from the group; a group is turned on from the web page alone (user #17310).
      if (text === '停止工作' && window?.enabled) {
        const { moss_group_channel_stop } = await import('./discussion_launch.mjs');
        return moss_group_channel_stop(this.home, channel, item);
      }
    }
    if (!window?.enabled) return;
    const path = read_registry(this.home).find(file => registered_identity(file)?.room === window.room);
    if (!path) return;
    const config = configuration_snapshot(path).config;
    if (config.moss_window?.channel !== channel.id || config.moss_window?.chat_id !== item.chat.id) return;
    const ops = group_ops(this.home, config, this.log, () => this.workers.get(path)?.wake());
    if (ops) await route_moss_group(this.home, ops, item);
  }

  async weixin_reply({ site, room, text, files, question_id, version, channel, label, owner_notice, platform_id }) {
    const worker = [...this.workers.values()].find(item => item.config?.site === site && item.config?.room === room);
    if (!worker) throw new Error('这台电脑已不再接入该房间');
    if ((worker.config.steward || worker.config.steward_private) && channel) return this.moss_reply({ channel, label, text, files, question_id }, worker);
    if (worker.config.moss_window && question_id) {
      const ops = group_ops(this.home, worker.config, this.log, () => worker.wake());
      return ops ? answer_moss_group_question(this.home, ops, { question_id, version, text }) : '';
    }
    if (worker.config.moss_window && !question_id) {
      const group = worker.config.moss_window;
      const key = moss_window_key(group.channel, group.chat_id);
      const pending = moss_windows(this.home)[key]?.pending_owner;
      const ops = group_ops(this.home, worker.config, this.log, () => worker.wake());
      if (!ops || !pending || owner_notice !== `moss-group-owner:${room}:${pending.message_id}`) return '';
      const id = ops.channel.owner_id(this.home);
      await route_moss_group(this.home, ops, { chat: { kind: 'group', id: group.chat_id }, sender: { id, name: t('负责人') },
        text, owner: true, owner_notice: true, message_id: `private-${channel}-${platform_id || randomUUID()}` });
      return '';
    }
    // A reply to a question's notice answers that question (or leaves it to the host), never a plain message.
    if (question_id) {
      const confirmation = await answer_by_weixin((path, payload) => api(worker.config, path, payload), { question_id, version, text });
      worker.wake();
      return confirmation;
    }
    await api(worker.config, '/messages', { author: '用户', text, submission_id: randomUUID() });
    worker.wake();
    return t('已发到房间「{room}」', { room: worker.runner?.room_title || room });
  }
  async close() {
    this.closed = true;
    this.bulk_wakes.clear();
    await this.storage_scan?.catch(error => this.log(error.message));
    await Promise.all(this.storage_stops.values());
    for (const stream of this.streams.values()) stream.controller.abort();
    await Promise.all([...this.streams.values()].map(stream => stream.done));
    this.streams.clear();
    await Promise.all([...this.workers.values()].map(worker => worker.busy));
    for (const worker of this.workers.values()) await worker.close(true);
    try { this.write_status({ stopped: true }); } catch (error) { this.log(error.message); }
    this.workers.clear();
    await Promise.all([close_workspace_worker(), close_log_worker()]);
  }
}

/** Named rooms, an empty list for directory-only changes, or null when any room may have changed. */
function changed_rooms(frame) {
  const data = frame.match(/^data: ?(.*)$/m)?.[1];
  try {
    const { rooms, directory } = JSON.parse(data);
    return Array.isArray(rooms) && rooms.length ? rooms : directory === true ? [] : null;
  }
  catch { return null; }
}

/** The folders (resolved) the other rooms registered here work in, as main or extra directories. */
export function folders_in_use(home, except) {
  const used = new Set();
  for (const path of read_registry(home)) {
    if (resolve(path) === resolve(except)) continue;
    try {
      const config = JSON.parse(readFileSync(path, 'utf8'));
      for (const folder of room_directories(config)) if (typeof folder === 'string' && folder) used.add(resolve(folder));
    } catch { /* An unreadable room names no folder. */ }
  }
  return used;
}

/** Destroyed rooms whose sessions are still to be removed here. */
export function read_destruction_retries(home) {
  try { return JSON.parse(readFileSync(join(home, DESTRUCTION_RETRIES_FILE), 'utf8')).rooms || []; } catch { return []; }
}

/** Keep (or update) one destroyed room to retry, by site and room. */
function save_destruction_retry(home, pending) {
  const rooms = read_destruction_retries(home).filter(item => item.site !== pending.site || item.room !== pending.room);
  atomic_json(join(home, DESTRUCTION_RETRIES_FILE), { rooms: [...rooms, pending] });
}

/** Forget one destroyed room once its sessions are gone and the website knows. */
function drop_destruction_retry(home, pending) {
  atomic_json(join(home, DESTRUCTION_RETRIES_FILE), { rooms: read_destruction_retries(home).filter(item => item.site !== pending.site || item.room !== pending.room) });
}

/** Combine receipt items of two attempts: removed session counts add up, everything else takes the later state. */
export function merge_destruction_items(earlier, later) {
  const merged = new Map(earlier.map(item => [`${item.kind}:${item.adapter || ''}:${item.detail || ''}`, item]));
  for (const item of later) {
    const key = `${item.kind}:${item.adapter || ''}:${item.detail || ''}`, previous = merged.get(key);
    merged.set(key, item.kind === 'sessions' && previous ? { ...item, count: (previous.count || 0) + (item.count || 0) } : item);
  }
  return [...merged.values()];
}

/** Session IDs the other rooms registered here use, as invited or as bound, which a destroyed room must leave alone. */
export function sessions_in_use(home, except) {
  const used = new Set();
  for (const path of read_registry(home)) {
    if (resolve(path) === resolve(except)) continue;
    try {
      const config = validate_config(JSON.parse(readFileSync(path, 'utf8')), dirname(resolve(path)));
      for (const profile of Object.values(config.participants || {})) if (profile?.session_id) used.add(profile.session_id);
      for (const session_id of Object.values(room_bindings(config.directory))) used.add(session_id);
    } catch { /* An unreadable room cannot name its sessions; its own destruction handles them. */ }
  }
  return used;
}

/**
 * Remove a file or directory tree, clearing read-only bits on failure and continuing past locked or
 * permission-denied entries so sibling files and later cleanup targets are still removed.
 */
function remove_tree(target) {
  if (!target) return;
  try { rmSync(target, { recursive: true, force: true }); return; }
  catch (error) { if (error.code === 'ENOENT') return; }
  let first_error = null;
  const note = (error) => { if (!first_error && error.code !== 'ENOENT') first_error = error; };
  const make_writable = (path, mode) => { try { chmodSync(path, mode); } catch { /* Best effort. */ } };
  const walk = (path) => {
    let entry;
    try { entry = lstatSync(path); } catch (error) { note(error); return; }
    if (entry.isSymbolicLink()) {
      try { unlinkSync(path); }
      catch (error) { try { rmdirSync(path); } catch { note(error); } }
      return;
    }
    if (!entry.isDirectory()) {
      try { unlinkSync(path); return; } catch (error) {
        make_writable(path, 0o666);
        try { unlinkSync(path); } catch { note(error); }
      }
      return;
    }
    make_writable(path, 0o777);
    let children;
    try { children = readdirSync(path); } catch (error) { note(error); return; }
    for (const name of children) walk(join(path, name));
    try { rmdirSync(path); } catch (error) {
      make_writable(path, 0o777);
      try { rmdirSync(path); } catch { note(error); }
    }
  };
  walk(target);
  if (first_error) throw first_error;
}

/** Delete one room's local files: its adapter state, answer drafts, and its launch folder when created under launches/. */
export function remove_room_files(home, config_path, data_directory, room_id) {
  const folder = dirname(resolve(config_path));
  const directories = [...new Set([data_directory, folder, join(folder, 'runtime')].filter(Boolean).map(dir => resolve(dir)))];
  let first_error = null;
  const attempt = (fn) => { try { fn(); } catch (error) { if (!first_error) first_error = error; } };
  for (const directory of directories) {
    if (room_id) attempt(() => cleanup_room_checkpoints(join(directory, 'checkpoints'), room_id));
    attempt(() => cleanup_room(directory));
    attempt(() => remove_tree(service_drafts(home, directory)));
  }
  if (/^[A-Za-z0-9_-]+$/.test(room_id || ''))
    attempt(() => remove_tree(join(home, 'attachment-views', room_id)));
  if (dirname(folder) === resolve(home, 'launches')) attempt(() => remove_tree(folder));
  if (first_error) throw first_error;
}

/** Keep only the newest part of a log that grew past the limit; writers append, so they continue at its new end. */
function trim_log(path, limit = LOG_LIMIT_BYTES, keep = LOG_KEEP_BYTES) {
  if (!existsSync(path) || statSync(path).size <= limit) return false;
  const size = statSync(path).size, tail = Buffer.alloc(keep);
  const handle = openSync(path, 'r');
  try { readSync(handle, tail, 0, keep, size - keep); } finally { closeSync(handle); }
  // Start at a whole line so the kept part does not open mid-entry.
  writeFileSync(path, keep === storage_guard.LOG_TAIL ? tail : tail.subarray(tail.indexOf(10) + 1));
  return true;
}

/** Return execution IDs and live member folders whose files can still be used by the runner. */
export function execution_file_protection(directory, site_db, room) {
  const ids = new Set(), members = new Set(), sources = new Map();
  const remember = (child, parent) => {
    if (!sources.has(child)) sources.set(child, new Set());
    sources.get(child).add(parent);
  };
  let tracks_listeners = false;
  const runtime_path = join(directory, 'runtime.sqlite3');
  if (existsSync(runtime_path)) {
    const runtime = new DatabaseSync(runtime_path, { readOnly: true });
    try {
      const tables = new Set(runtime.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
      if (tables.has('free_deliveries')) for (const row of runtime.prepare('SELECT * FROM free_deliveries').all()) {
        ids.add(row.execution_id);
        if (LIVE.includes(row.status)) members.add(basename(member_drafts({ directory }, row.member)));
      }
      if (tables.has('metadata')) tracks_listeners = Boolean(runtime.prepare("SELECT 1 FROM metadata WHERE key='tracks-schedule-listeners'").get());
      if (tables.has('metadata')) for (const { key, value } of runtime.prepare(
        "SELECT key,value FROM metadata WHERE key LIKE 'lingering:%' OR key LIKE 'schedule-listener:%' OR key LIKE 'execution-source:%'").all()) {
        const [kind, id] = key.split(':');
        if (kind === 'execution-source') remember(Number(id), Number(value));
        else ids.add(kind === 'lingering' ? JSON.parse(value).execution_id : Number(id));
      }
    } finally { runtime.close(); }
  }
  if (site_db) {
    const tables = new Set(site_db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    for (const row of site_db.prepare("SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started')").all(room)) ids.add(row.id);
    if (tables.has('member_requests')) for (const row of site_db.prepare(
      "SELECT DISTINCT e.id FROM member_executions e JOIN member_requests r ON r.execution_id=e.id WHERE e.room_id=? AND e.status='failed' AND r.status='failed'").all(room)) ids.add(row.id);
    for (const [table, child, parent] of [['execution_followups','execution_id','source_id'],
      ['execution_schedules','execution_id','source_id'], ['execution_continuations','next_id','execution_id']]) {
      if (!tables.has(table)) continue;
      for (const row of site_db.prepare(`SELECT ${child} AS child, ${parent} AS parent FROM ${table} JOIN member_executions e ON e.id=${child} WHERE e.room_id=?`).all(room)) {
        if (row.parent) remember(row.child, row.parent);
      }
    }
    if (!tracks_listeners && tables.has('execution_background_tasks')) for (const row of site_db.prepare('SELECT execution_id,tasks FROM execution_background_tasks WHERE room_id=?').all(room)) {
      if (JSON.parse(row.tasks).some(task => task.kind === 'schedule' && !task.ended_at && !['completed','cancelled','failed'].includes(task.state))) ids.add(row.execution_id);
    }
  }
  // Set iteration visits newly added ancestors and terminates even for a cycle.
  for (const id of ids) for (const parent of sources.get(id) || []) ids.add(parent);
  return { ids, members };
}

/** Remove a room's per-execution files once they are a week old and no member's delivery still names the execution. */
function sweep_execution_files(directory, now, removed_logs, site_db, room) {
  if (!existsSync(directory)) return 0;
  const protected_files = execution_file_protection(directory, site_db, room);
  let removed = 0;
  // Credential and task files sit in each member's runtime folder (`members/<key>`), logs in the runtime directory.
  const members = join(directory, 'members');
  const folders = [directory];
  if (lstatSync(members, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(members, { withFileTypes: true })) {
      if (entry.isDirectory() && !protected_files.members.has(entry.name)) folders.push(join(members, entry.name));
    }
  }
  for (const folder of folders) for (const name of readdirSync(folder)) {
    const id = EXECUTION_FILE.exec(name)?.[1];
    if (!id) continue;
    const path = join(folder, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry?.isFile() || entry.nlink > 1) continue;
    if (protected_files.ids.has(Number(id))) continue;
    if (now - entry.mtimeMs < STALE_LAUNCH_MS) {
      if (name.endsWith('.log') && trim_log(path, storage_guard.LOG_TAIL, storage_guard.LOG_TAIL)) removed_logs.push(path);
      continue;
    }
    // A foreign or unavailable site cannot confirm the room's continuation ancestry.
    if (!site_db && /(?:^|-)free-/.test(name)) continue;
    rmSync(path, { force: true });
    removed += 1;
  }
  return removed;
}

// rmdir also checks emptiness at deletion time, preserving files created during inspection.
function prune_empty_orphan(path) {
  try {
    if (resolve(realpathSync.native(path)) !== resolve(path) || !lstatSync(path).isDirectory()) return false;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) prune_empty_orphan(join(path, entry.name));
    }
    rmdirSync(path);
    return true;
  } catch { return false; }
}

/** The newest change time of a launch folder's own records, which a pending launch still updates. */
function launch_touched(folder) {
  return Math.max(...[folder, join(folder, 'launch.json'), join(folder, 'config.json')].filter(existsSync).map(path => statSync(path).mtimeMs));
}

/**
 * Remove what no registered room uses: launch folders left by rooms deleted while the service was off, or launches
 * never confirmed, once they are a week old and no process holds them; answer drafts whose folder is gone; registered
 * rooms' task, credential and log files of executions that ended a week ago; and the oversized part of the service's logs. Registered rooms, settings and the local website's database are never touched.
 */
export function sweep_service_home(home, now = Date.now(), log = () => {}, orphan_only = false) {
  const registered = read_registry(home).map(path => dirname(resolve(path)));
  const launches = join(home, 'launches'), removed = { launches: [], drafts: [], logs: [], execution_files: 0, adapter_files: 0, failures: 0 };
  if (orphan_only) removed.freed_bytes = 0;
  const failed = (path, error) => { removed.failures++; log(path + ": " + error.message); };
  const resolved_home = resolve(home);
  if (!orphan_only && basename(resolved_home) === '.codiscuss') {
    try { removed.adapter_files = sweep_adapters(resolved_home, dirname(resolved_home)); } catch (error) { failed(resolved_home, error); }
  }
  for (const name of existsSync(launches) ? readdirSync(launches) : []) {
    const folder = join(launches, name);
    if (registered.includes(folder) || service_pid(folder) || service_pid(join(folder, 'runtime')) || now - launch_touched(folder) < STALE_LAUNCH_MS) continue;
    if (orphan_only) {
      try {
        if (resolve(realpathSync.native(folder)) !== resolve(folder)) continue;
        const records = readdirSync(folder, { withFileTypes: true });
        if (records.every(entry => entry.isFile() && ['config.json', 'launch.json'].includes(entry.name))) {
          for (const entry of records) {
            const path = join(folder, entry.name), stat = lstatSync(path);
            if (!stat.isFile() || stat.nlink !== 1) continue;
            unlinkSync(path);
            removed.freed_bytes += stat.size;
          }
        }
        if (prune_empty_orphan(folder)) removed.launches.push(name);
      } catch (error) { failed(folder, error); }
      continue;
    }
    try { remove_room_files(home, join(folder, 'config.json')); removed.launches.push(name); } catch (error) { failed(folder, error); }
  }
  // A draft folder is keyed by its room's data directory; one matching no remaining folder or registered room is orphaned.
  const live = new Set(), runtimes = new Map();
  for (const path of read_registry(home)) {
    const folder = dirname(resolve(path));
    for (const directory of [folder, join(folder, 'runtime')]) live.add(service_drafts(home, directory));
    try {
      const config = JSON.parse(readFileSync(path, 'utf8'));
      const directory = orphan_only
        ? resolve(folder, config.data_directory || 'discussion-' + config.room)
        : validate_config(config, folder).directory;
      live.add(service_drafts(home, directory));
      runtimes.set(resolve(directory), config);
    } catch (error) { failed(path, error); }
  }
  for (const [directory, config] of orphan_only ? [] : runtimes) {
    let db;
    try {
      const settings = join(home, 'local-settings.json');
      const port = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')).port || 8765 : 8765;
      const database = join(home, 'local', 'discuss.sqlite3');
      const site = new URL(config.site);
      if (site.hostname === 'localhost') site.hostname = '127.0.0.1';
      if (site.origin === 'http://127.0.0.1:' + port && existsSync(database)) db = new DatabaseSync(database, { readOnly: true });
      removed.execution_files += sweep_execution_files(directory, now, removed.logs, db, config.room);
    } catch (error) { failed(directory, error); }
    finally { db?.close(); }
  }
  for (const name of existsSync(launches) ? readdirSync(launches) : []) {
    for (const directory of [join(launches, name), join(launches, name, 'runtime')]) live.add(service_drafts(home, directory));
  }
  const drafts = drafts_root(home);
  for (const name of existsSync(drafts) ? readdirSync(drafts) : []) {
    if (live.has(join(drafts, name))) continue;
    if (orphan_only) {
      if (!removed.failures && prune_empty_orphan(join(drafts, name))) removed.drafts.push(name);
      continue;
    }
    try { remove_tree(join(drafts, name)); removed.drafts.push(name); }
    catch (error) { failed(join(drafts, name), error); }
  }
  if (orphan_only) return removed;
  for (const name of SERVICE_LOGS) {
    try { if (trim_log(join(home, name))) removed.logs.push(name); }
    catch (error) { failed(join(home, name), error); }
  }
  return removed;
}

/** Return the live service PID, or 0 when no service owns the home lock. */
export function service_pid(home) {
  const path = join(home, 'runner.lock');
  if (!existsSync(path)) return 0;
  const pid = Number(readFileSync(path, 'utf8'));
  try { process.kill(pid, 0); return pid; } catch (error) { return error.code === 'EPERM' ? pid : 0; }
}

/** Require a startup receipt from the current lock owner, not a previous process's status. */
export function service_ready(home, pid = service_pid(home)) {
  if (!pid) return false;
  try {
    const status = JSON.parse(readFileSync(join(home, 'status.json'), 'utf8'));
    return status.pid === pid && Boolean(status.updated_at) && status.ready !== false;
  } catch { return false; }
}

/** Foreground service loop; `start` runs this detached in the background. */
export async function run_service(home, output = () => {}) {
  assert_shared_home(home);
  ensure_global_experts_migrated(home);
  const release = acquire_lock(home);
  const log_line = message => {
    const line = `${new Date().toISOString()} ${message}`;
    appendFileSync(join(home, 'service.log'), `${line}\n`);
    output(line);
  };
  const service = new DiscussionService(home, undefined, log_line);
  service.push = true;
  const stop_path = join(home, 'stop.request');
  if (existsSync(stop_path)) unlinkSync(stop_path);
  let share_manager;
  let stopped = false, syncing = null, relaying = null, channels = null, direct = null, receiving = null, updating_pi = null, pi_checked = false;
  const relay_stop = new AbortController();
  const stop = () => { stopped = true; relay_stop.abort(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    share_manager = (await import('./share_service.mjs')).start_share_manager(home);
    log_line(`讨论服务已启动 pid=${process.pid}`);
    atomic_json(join(home, 'status.json'), { pid: process.pid, ready: true,
      updated_at: Math.floor(Date.now() / 1000), rooms: [] });
    // Loaded lazily: the relay runs launches, and the launch module itself depends on this one.
    const { relay_commands, sync_remote_launches } = await import('./remote_launch.mjs');
    if (existsSync(join(home, 'launch-settings.json')) && JSON.parse(readFileSync(join(home, 'launch-settings.json'), 'utf8')).steward?.adapter) {
      const { sync_steward_platform_skills } = await import('./steward.mjs');
      try { sync_steward_platform_skills(home); } catch (error) { log_line(error.message); }
    }
    const { start_relay_channels } = await import('./relay_channel.mjs');
    if ((await import('./admin_account.mjs')).remove_legacy_admin_accounts(home)) log_line('已删除旧版本明文保存的管理员密码文件 admin-accounts.json');
    const health = relay_health_writer(home);
    channels = start_relay_channels(home, { log: log_line, signal: relay_stop.signal, health });
    // A hosted account reached on its owner's domain answers external members here instead of over the relay (#5588).
    direct = (await import('./direct_entry.mjs')).direct_receiver(home, { log: log_line });
    direct.refresh();
    // Rooms on other computers this one was invited to: pull the requests named for its AI (runner/external_client.mjs).
    (await import('./external_client.mjs')).start_external_client(home, { log: log_line, signal: relay_stop.signal });
    // The owner's Weixin replies come back here and go to the room their notice came from.
    receiving = receive_replies(home, { on_reply: reply => service.weixin_reply(reply), on_moss: reply => service.moss_reply(reply),
      on_group: (channel, item) => service.moss_group_message(channel, item),
      log: log_line, signal: relay_stop.signal })
      .catch(error => log_line(`微信收件停止：${error.message}`));
    let synced_at = 0, channels_checked_at = 0, swept_at = 0, relay_failed_at = 0;
    // A long-poll of its own: the site answers as soon as another device relays a command, and the next claim starts
    // the moment one returns, so a device sending several commands never waits on the loop; a failure retries after the sync interval.
    // A claim that returned at once (no paired site, or a command already queued) goes back to the loop instead, so nothing spins.
    const start_relay = () => {
      let failed = false;
      const started = Date.now();
      relaying = relay_commands(home, { log: log_line, signal: relay_stop.signal, skip: channels.connected, health,
        on_failure: () => { failed = true; relay_failed_at = Date.now(); } })
        .catch(error => { failed = true; relay_failed_at = Date.now(); log_line(`远程命令检查失败：${error.message}`); })
        .finally(() => {
          relaying = null;
          if (!failed && !relay_stop.signal.aborted && !stopped && Date.now() - started >= RELAY_RESTART_MIN_MS) start_relay();
        });
    };
    while (!stopped && !existsSync(stop_path)) {
      try { await service.tick({ wait: false }); } catch (error) { log_line(`服务检查失败：${error.message}`); }
      try { service.monitor_storage(Date.now() - swept_at >= SWEEP_MS); } catch (error) { log_line(error.message); }
      if (Date.now() - swept_at >= SWEEP_MS) {
        swept_at = Date.now();
        try {
          const removed = sweep_service_home(home, Date.now(), log_line);
          if (removed.launches.length || removed.drafts.length || removed.logs.length || removed.execution_files || removed.adapter_files) {
            log_line(`清理本机文件：启动目录 ${removed.launches.length} 个，草稿 ${removed.drafts.length} 个，执行文件 ${removed.execution_files} 个，软件遗留项 ${removed.adapter_files} 个，日志 ${removed.logs.join('、') || '无'}`);
          }
        } catch (error) { log_line(`清理本机文件失败：${error.message}`); }
      }
      // Runs beside the room ticks: a slow remote site must not hold up local rooms.
      if (Date.now() - channels_checked_at >= REMOTE_SYNC_MS) {
        channels_checked_at = Date.now();
        try { channels.refresh(); } catch (error) { log_line(t('检查中转连接失败：{reason}', { reason: error.message })); }
      }
      if (!syncing && Date.now() - synced_at >= REMOTE_SYNC_MS) {
        synced_at = Date.now();
        direct.refresh();
        syncing = sync_remote_launches(home, { log: log_line, throttle: true, health }).catch(error => log_line(`远程启动检查失败：${error.message}`))
          .finally(() => { syncing = null; });
      }
      if (!relaying && Date.now() - relay_failed_at >= REMOTE_SYNC_MS) start_relay();
      try { health.flush(); } catch (error) { log_line(t('写中转状态失败：{reason}', { reason: error.message })); }
      // Pi, which runs model API members, is the release this codiscuss version pins; after a codiscuss upgrade pins
      // another, it is installed once, in the background. A release that fails its check is not switched to.
      if (!pi_checked && !process.env.CODISCUSS_PI_CLI) {
        pi_checked = true;
        if (pi_outdated(home)) updating_pi = install_pi(home, { signal: relay_stop.signal }).then(result => { if (result.updated) log_line(`Pi 已安装 ${result.version}`); })
          .catch(error => { if (!relay_stop.signal.aborted) log_line(`Pi 安装失败，继续使用当前版本：${error.message}`); }).finally(() => { updating_pi = null; });
      }
      await sleep(LOOP_MS);
    }
  } finally {
    relay_stop.abort();
    share_manager?.close();
    direct?.close();
    await Promise.all([syncing, relaying, channels?.done(), receiving, updating_pi]);
    await service.close();
    if (existsSync(stop_path)) unlinkSync(stop_path);
    log_line('讨论服务已停止');
    release();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

/** Start the detached service once; an already running service is reused. */
export async function start_service(home) {
  assert_shared_home(home);
  rmSync(join(home, STOPPED_MARKER), { force: true });
  const running = service_pid(home);
  if (service_ready(home, running)) return { running: true, ready: true, pid: running, started: false };
  mkdirSync(home, { recursive: true });
  let child, spawn_error;
  if (!running) {
    const stop_path = join(home, 'stop.request');
    if (existsSync(stop_path)) unlinkSync(stop_path);
    const log = openSync(join(home, 'service.log'), 'a');
    child = spawn(process.execPath, [SCRIPT, 'run'], { detached: true, windowsHide: true,
      stdio: ['ignore', log, log], env: { ...persisted_env(), DISCUSS_SERVICE_HOME: home } });
    closeSync(log);
    child.once('error', error => { spawn_error = error; });
    child.unref();
  }
  for (let waited = 0; waited < START_WAIT_MS; waited += 200) {
    const pid = service_pid(home);
    if (service_ready(home, pid)) {
      if (child && pid !== child.pid && child.exitCode === null) child.kill();
      return { running: true, ready: true, pid, started: pid === child?.pid };
    }
    if (spawn_error) throw spawn_error;
    await sleep(200);
  }
  throw new Error(`讨论服务尚未确认就绪，请查看 ${join(home, 'service.log')}`);
}

/**
 * This process's environment with the variables saved in the Windows registry (Machine, then User) laid over it, so a
 * service started or restarted from a terminal opened before `setx` still sees the new values. PATH is kept as
 * inherited; a variable only deleted from the registry is not removed. Other systems, or a failed read, keep it as is.
 */
export function persisted_env(env = process.env, read = read_persisted_env) {
  const merged = { ...env };
  for (const [key, value] of Object.entries(read())) {
    if (/^path$/i.test(key) || typeof value !== 'string') continue;
    for (const existing of Object.keys(merged)) if (existing.toLowerCase() === key.toLowerCase()) delete merged[existing];
    merged[key] = value;
  }
  return merged;
}

function read_persisted_env() {
  if (process.platform !== 'win32') return {};
  try {
    return JSON.parse(powershell("$r=@{}; foreach($s in 'Machine','User'){ $v=[Environment]::GetEnvironmentVariables($s);"
      + " foreach($k in $v.Keys){ $r[$k]=$v[$k] } }; $r | ConvertTo-Json -Compress") || '{}');
  } catch { return {}; }
}

/** Whether the user stopped the service on purpose, so the local supervisor must not bring it back. */
export function service_stopped_by_user(home) {
  return existsSync(join(home, STOPPED_MARKER));
}

/** Ask the service to pause its runs and exit, then wait for its lock to be released. */
async function stop_service(home) {
  if (!service_pid(home)) return { running: false };
  atomic_json(join(home, 'stop.request'), { requested_at: Math.floor(Date.now() / 1000) });
  for (let waited = 0; waited < STOP_WAIT_MS; waited += 500) {
    if (!service_pid(home)) return { running: false };
    await sleep(500);
  }
  throw new Error('讨论服务未在 60 秒内退出；请查看 service.log');
}

/** Report liveness with the last per-room result written by the service. */
function service_status(home) {
  const pid = service_pid(home);
  const path = join(home, 'status.json');
  const saved = pid && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const last = saved.pid === pid ? saved : {};
  return { running: Boolean(pid), ready: service_ready(home, pid), pid, home, drafts_root: drafts_root(home), configs: read_registry(home), updated_at: last.updated_at || 0, storage: last.storage || null, rooms: last.rooms || [] };
}

/** Open each registered site once in the default browser. */
function open_sites(home) {
  const sites = new Set();
  for (const path of read_registry(home)) {
    try { sites.add(load_config(path).site); } catch { /* status reports broken configs. */ }
  }
  for (const site of sites) {
    const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', site]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [site]];
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref();
  }
  return [...sites];
}

/** Create a Windows shortcut through WScript.Shell; values pass via env to avoid quoting. */
function write_shortcut(folder, action) {
  if (process.platform !== 'win32') throw new Error('快捷方式仅支持 Windows；其他系统请直接运行 start');
  const script = "$d=[Environment]::GetFolderPath($env:SC_FOLDER); $p=Join-Path $d $env:SC_NAME;"
    + " $s=(New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.TargetPath=$env:SC_TARGET;"
    + " $s.Arguments=$env:SC_ARGS; $s.WorkingDirectory=$env:SC_CWD; $s.WindowStyle=7;"
    + " $s.Description='AI CoDiscuss 讨论服务'; $s.Save(); Write-Output $p";
  return powershell(script, { SC_FOLDER: folder, SC_NAME: SHORTCUT_NAME, SC_TARGET: process.execPath,
    SC_ARGS: `"${SCRIPT}" ${action}`, SC_CWD: REPO_ROOT });
}

/** Remove the login autostart shortcut when present. */
function remove_shortcut(folder) {
  if (process.platform !== 'win32') throw new Error('开机自启仅支持 Windows');
  const script = "$p=Join-Path ([Environment]::GetFolderPath($env:SC_FOLDER)) $env:SC_NAME;"
    + " if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p }; Write-Output $p";
  return powershell(script, { SC_FOLDER: folder, SC_NAME: SHORTCUT_NAME });
}

/** Run one PowerShell snippet and return its single output line. */
function powershell(script, env) {
  const utf8 = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', utf8 + script],
    { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`PowerShell 执行失败：${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}

/** Dispatch one service command; installing shortcuts or registering never starts a discussion. */
export async function main(args = process.argv.slice(2), print = value => process.stdout.write(JSON.stringify(value) + '\n')) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: 'string' } } });
  const [command, option] = positionals;
  const home = service_home();
  assert_shared_home(home);
  const require_config = () => { if (!values.config) throw new Error('请用 --config 指定私有房间配置'); return values.config; };
  switch (command) {
    case 'run': return run_service(home);
    case 'start': return print(await start_service(home));
    case 'stop':
      atomic_json(join(home, STOPPED_MARKER), { stopped_at: Math.floor(Date.now() / 1000) });
      return print(await stop_service(home));
    case 'restart': await stop_service(home); return print(await start_service(home));
    case 'status': return print(service_status(home));
    case 'open': return print({ ...(await start_service(home)), opened: open_sites(home) });
    case 'list': return print({ home, configs: read_registry(home) });
    case 'add': { const config = register_room(home, require_config()); return print({ added: config.room, site: config.site }); }
    case 'remove': unregister_room(home, require_config()); return print({ removed: resolve(values.config) });
    case 'clean': return print(sweep_service_home(home));
    case 'shortcut': return print({ shortcut: write_shortcut('Desktop', 'open') });
    case 'autostart':
      if (option === 'on') return print({ autostart: write_shortcut('Startup', 'start') });
      if (option === 'off') return print({ removed: remove_shortcut('Startup') });
      throw new Error('用法: autostart on|off');
    default: throw new Error(USAGE);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
