/**
 * The adapter layer's only entry for the rest of the runner. Each supported software has two parts:
 *
 * - its static facts in `profiles.mjs` (label, platform, config fields, efforts, access levels, capabilities), plain data
 *   the web page reads as well;
 * - its behaviour in its own module, a descriptor with the same shape for every software:
 *   - `deliver(config, binding, task, spawn_process, user_home)` → `{session_id, status, capabilities, steer?}`, where
 *     `capabilities` `{stoppable, progress, ends?}` says what this one delivery can do (`ends`: a turn it can neither stop
 *     nor follow is still watched, and `task.on_turn_end()` reports when it ended, saying nothing about an answer; the
 *     runner uses it only to tell the site a voided turn is over), and `steer(text)` (when the running
 *     software can take an interjection without ending its turn) passes one in, resolving false once the turn is over.
 *     Follow-ups (续报): when background work the turn launched (a sub-agent, a background command, a monitor) reports and
 *     the software starts a new turn on it, the adapter calls `task.on_followup(reports, handle, {steer})` (`reports`
 *     `[{id, status, summary}]`, `handle` the one it passed to `on_process`, or null; `steer`: whether that turn can still
 *     take an interjection) and holds that turn's output until it resolves to one of three answers: `true`, the turn
 *     belongs to a live execution (the same one, or a follow-up the runner opened for a completed one) and is followed as
 *     usual through the same callbacks; `'keep'` (truthy, so compare exactly), this report opens nothing (it only says
 *     work was stopped or killed, or the site could not be reached) but the rest of the listed work is still followed:
 *     neither the process nor the watch ends; `false`, stop following and release (the execution was stopped, or the
 *     member works on something else). A follow-up whose turn ends unanswered is ended quietly by the runner. A handle that can outlive a completed execution only for such
 *     work has `lingers()` (pure: only background work keeps it going) and `linger()` (the runner, once it knows the
 *     execution completed, asks this instead of stopping it; true keeps it, now following only the reports of the work
 *     already listed); its `kill()` then ends that following (and a process with it). The runner counts a kept handle
 *     as a writer of the member's session and stops it, waiting for `close`, before anything resumes that session. An
 *     adapter that does neither does not support follow-ups, and such reports are lost. Schedules: where a schedule the
 *     member set in its own software is seen to fire (profile `schedule_reports`), the adapter calls
 *     `task.on_schedule_listener(active)` retains the original task files while an idle schedule listener holds them.
 *     `task.on_schedule({id, schedule, prompt, set_at}, handle)` (`set_at`: when the schedule was set, ms) with the latest
 *     room task's callbacks and follows that turn only on `true` (the runner opened a scheduled execution for a host);
 *     `'drop'` forgets that schedule (set before the owner's last stop), `'stop'` ends its listening, anything else
 *     leaves the turn unfollowed. A fire while a room turn is followed belongs to that execution and is not asked about;
 *   - `session`: `{path, exists, branch, settings}` for the software's own session store, or null; with `list(options)`
 *     and `preview(session_id, options)` when its stored conversations can be browsed (see `software_sessions`);
 *   - `models`: `{list, effort?, defaults}` read from the installed software, or null when it is chosen inside the App;
 *   - optional `session.usage(session_id, {log_path, profile, home, env})` → `{context?, account?}` read after a turn from the
 *     software's session store or the turn's process log (`log_path`, may be ''): `context` `{used, window}` (tokens the
 *     session's context holds after its last model call, and the model's window; window 0 when unknown), `account` an
 *     account quota (below) when the turn's output carried one, `turn` `{input, cache_read, cache_write, output}` the
 *     tokens this turn's model calls took in all (input not read from cache, cache reads, cache writes, output with
 *     reasoning), summed over the calls of this execution only; null or a missing field when it cannot tell;
 *   - optional `quota(profile, {home, env, spawn_process})` → account quota read without an agent turn, or null;
 *     an account quota is `{windows: [{kind, minutes, used, resets_at, group}], balance?}`: `kind` `five_hour`,
 *     `seven_day` or `other`, `minutes` the window length (0 unknown), `used` the fraction used (0..1), `resets_at` Unix
 *     seconds (0 unknown), `group` the software's own name for the models sharing it ('' when one group), `models` the
 *     model ID prefixes in that group (empty when it applies to every model);
 *     `balance` `{amount, currency}` (strings) for a prepaid model API, `plan` (string) and `reset_credits`
 *     `{available}` (integer) when the software reports them;
 *   - optional `skills(profile, options)` lists installed skills `{id, label, description, prompt}` without a model turn;
 *   - optional `chat(config, binding, task, spawn_process, user_home)` for a private chat turn whose software a usual
 *     delivery cannot follow (an App, an open window, the model API): same result as `deliver`, and it reports through
 *     the task's callbacks — `on_note(text)` for each remark (the last is the reply), `on_exit()` or `on_failure(reason)`
 *     at the end (`on_exit(reason)` when the turn ended unfinished but should not be retried, such as an interrupted or
 *     closed window or a refused operation: the runner then neither captures the last remark nor retries), `on_process(handle)` with `kill()` when it can stop (`handle.stop_on_shutdown = false` when only the owner's stop may
 *     run it, not the runner's shutdown), `on_output(path, line)` for its process log;
 *   - optional `recover_turn(record)` reads a delivery recorded by `task.on_recovery(record)` and returns
 *     `{status: 'completed'|'interrupted'|'failed'|'unknown', exact, text?, denied?}` without invoking software;
 *   - optional `receipt(config, id)` for deliveries confirmed later (`status: 'sidecar_pending'`),
 *     `into_window(profile, binding)` (this delivery goes into the member's own open window), `cleanup(directory)`
 *     (remove what a deleted room left in the software) and `sweep(service_home, user_home)` (back up and remove retired
 *     artifacts from earlier versions).
 *
 * `adapter_of` merges the two. The room runner, launch settings and the website use these, never a software name
 * (AGENTS.md red line 9).
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { t } from '../i18n.mjs';
import { antigravity } from './antigravity_app.mjs';
import { antigravity_cli } from './antigravity_cli.mjs';
import { api } from './api.mjs';
import { claude } from './claude.mjs';
import { codebuddy } from './codebuddy.mjs';
import { codex } from './codex_app.mjs';
import { codex_cli } from './codex_cli.mjs';
import { grok_cli } from './grok_cli.mjs';
import { deepseek_harness } from './deepseek_harness.mjs';
import { execution_marker, MODEL_PATTERN, not_sent, project_skill_directories } from './common.mjs';
import { adapter_capabilities, adapter_profile, ADAPTER_IDS, lockdown_support, quota_account, takes_images, uses_configured_model } from './profiles.mjs';

export { close_log_worker } from './log_worker.mjs';
export { execution_marker, project_skill_directories };
export { adapter_capabilities as capabilities_of, lockdown_support, takes_images };

export const ADAPTERS = Object.fromEntries([codex_cli, codex, claude, codebuddy, antigravity_cli, antigravity, grok_cli, deepseek_harness, api]
  .map(behaviour => [behaviour.id, { ...adapter_profile(behaviour.id), ...behaviour }]));
const SESSION_PATTERN = /^[0-9A-Za-z_-]{8,128}$/;

/** The descriptor of a configured adapter, or null for a value this version does not support. */
export function adapter_of(id) { return ADAPTERS[id] || null; }

/** Check the configured file against the adapter's supported Windows entry points. */
export function valid_software_executable(id, path) {
  if (!path || !statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  if (process.platform !== 'win32') return true;
  const extension = extname(path).toLowerCase();
  return extension === '.exe' || (extension === '.cmd' && adapter_profile(id)?.setup_probe?.allow_cmd === true);
}

/** Local artifact roots this adapter can expose as read-only file inputs. */
export function readonly_artifact_directories(profile) {
  const adapter = adapter_of(profile?.adapter);
  return adapter?.capabilities.native_image_gen ? adapter.readonly_artifact_directories?.() || [] : [];
}

/** Return stop support for a prospective delivery using its configured profile and session binding. */
export function preflight_stoppable(profile, binding = {}) {
  return adapter_of(profile.adapter)?.preflight_stoppable?.(profile, binding)
    ?? adapter_capabilities(profile.adapter).delivery.stoppable;
}

/** Read one recorded delivery's outcome without starting software; missing or unreadable evidence is unknown. */
export async function recover_turn(adapter_id, record) {
  try {
    return await adapter_of(adapter_id)?.recover_turn?.(record) || { status: 'unknown', exact: false };
  } catch { return { status: 'unknown', exact: false }; }
}

/**
 * Which adapter holds an existing conversation of the software a manual member registered with (`client`): the one
 * whose store owns it, else the CLI that would resume it. '' when no adapter takes over that software.
 */
export function adoption_adapter(client, session_id, options = {}) {
  const candidates = Object.values(ADAPTERS).filter(adapter => adapter.client === client && adapter.adopt);
  return (candidates.find(adapter => adapter.session?.owns?.(session_id, options))
    || candidates.find(adapter => adapter.kind === 'cli') || candidates[0])?.id || '';
}

/** Resolve session ownership, offloading large metadata reads when the adapter supports it. */
export async function resolve_adoption_adapter(client, session_id, options = {}) {
  const candidates = Object.values(ADAPTERS).filter(adapter => adapter.client === client && adapter.adopt);
  for (const adapter of candidates) {
    const owns = adapter.session?.resolve_owns || adapter.session?.owns;
    if (await owns?.(session_id, options)) return adapter.id;
  }
  return (candidates.find(adapter => adapter.kind === 'cli') || candidates[0])?.id || '';
}

/** Check one configured software member: a supported adapter, its installed software located, and what it alone requires. */
export function validate_participant(participant) {
  const adapter = adapter_of(participant.adapter);
  if (!adapter) throw new Error(`适配器只能为 ${ADAPTER_IDS.join('/')}`);
  if (adapter.location === 'executable' && !existsSync(participant.executable ?? '')) throw new Error('请指定实际原生可执行文件');
  adapter.validate?.(participant);
}

/** Remove what a deleted room's members left inside their software, e.g. agy's session records and legacy projects. */
export function cleanup_room(directory) {
  for (const adapter of Object.values(ADAPTERS)) adapter.cleanup?.(directory);
}

/** Back up and remove retired adapter artifacts left by earlier versions, without touching user-owned software state. */
export function sweep_adapters(service_home, user_home) {
  return Object.values(ADAPTERS).reduce((count, adapter) => count + (adapter.sweep?.(service_home, user_home) || 0), 0);
}

/** Deliver one task through its member's adapter; only allowlisted adapters run. */
export async function deliver_task(config, binding, task, spawn_process = spawn, user_home = homedir()) {
  const adapter = adapter_of(config.adapter);
  if (!adapter) throw new Error('不支持的软件适配器');
  if (task.shared_group_workspace) {
    try { task = { ...task, protected_workspace_paths: prepare_group_workspace(config.cwd) }; }
    catch (error) { throw not_sent(error); }
  }
  const spawn_child = task.child_environment ? with_child_environment(spawn_process, task.child_environment) : spawn_process;
  // A private chat turn (`task.chat`) goes through the adapter's own `chat` when it has one, else as a usual delivery.
  if (task.chat && adapter.chat) return adapter.chat(config, binding, task, spawn_child, user_home);
  return adapter.deliver(config, binding, task, spawn_child, user_home);
}

/** Discard only adapter metadata before it can be loaded in a later group turn, including after a software switch. */
function prepare_group_workspace(directory) {
  const metadata = Object.values(ADAPTERS).map(adapter => adapter.workspace_metadata).filter(Boolean);
  const directories = new Set(metadata.flatMap(item => item.directories));
  const names = new Set([...metadata.flatMap(item => item.files), ...directories].map(name => name.toLowerCase()));
  const root = realpathSync(directory);
  if (root !== join(realpathSync(dirname(directory)), basename(directory))) {
    throw new Error(t('群工作目录不能指向其他位置。'));
  }
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop();
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      const folder = entry.isDirectory();
      const reserved = names.has(entry.name.toLowerCase());
      if (folder && realpathSync(path) !== path) {
        if (reserved) throw new Error(t('群工作目录不能指向其他位置。'));
        continue;
      }
      if (reserved && folder && parent === root && directories.has(entry.name) && readdirSync(path).length === 0) continue;
      if (reserved) rmSync(path, { recursive: folder, force: true });
      else if (folder) pending.push(path);
    }
  }
  // Existing empty directories let the native Windows sandbox attach its read-only ACLs.
  return [...directories].map(name => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  });
}

/**
 * Apply task-scoped environment values at spawn time. Null removes an inherited name.
 * Never attach the resolved values to the task or to adapter diagnostics.
 */
export function with_child_environment(spawn_process, resolve_environment) {
  return (command, args, options = {}) => {
    const env = { ...(options.env || process.env) };
    for (const [name, value] of Object.entries(resolve_environment())) {
      if (process.platform === 'win32') {
        for (const key of Object.keys(env)) if (key.toUpperCase() === name.toUpperCase()) delete env[key];
      }
      if (value == null) delete env[name];
      else env[name] = value;
    }
    return spawn_process(command, args, { ...options, env });
  };
}

/** A delivery's later receipt (`status: 'sidecar_pending'`), or null while none has arrived. */
export function delivery_receipt(config, id) {
  return adapter_of(config.adapter)?.receipt?.(config, id) ?? null;
}

/** Read a persisted delivery, including the delivery names written by the pre-capability runner. */
export function stored_delivery(value) {
  const legacy = { process: { stoppable: true, progress: true }, api: { stoppable: true, progress: true },
    window: { stoppable: false, progress: false }, app: { stoppable: false, progress: false }, sidecar: { stoppable: false, progress: false } };
  return Object.hasOwn(legacy, value) ? legacy[value] : JSON.parse(value);
}

// What one execution-detail answer carries: the latest entries, each body cut to a readable length.
const DETAIL_ENTRY_LIMIT = 300;
const DETAIL_BODY_LIMIT = 4000;

/**
 * What an agent did in one execution, rebuilt from the raw event log its adapter's process wrote: messages, commands
 * with their output, searches, edits and tool calls in order. Each adapter's `events.detail(event)` turns one event into
 * entries `{id?, kind, title?, body?, append?, state?, at?, ended_at?}`; an entry with a known id updates the earlier
 * one in place (a command's result fills in its start), `append` extends its body. `at` / `ended_at` are ISO times, given
 * only by software whose log carries them; without them no step time shows. Returns null when the adapter keeps no such log.
 */
export function execution_details(adapter_id, text) {
  const adapter = adapter_of(adapter_id);
  if (!adapter) return null;
  const detail = adapter.events?.detail || (() => []);
  const entries = new Map();
  for (const line of text.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    // The runner marks where an interjection went into the turn; it reads the same for every software.
    // An adapter without a CLI stream logs ready entries (`codiscuss.entry`); the same reader shows them.
    const parts = event.type === 'codiscuss.interjection' ? [{ kind: 'interjection', body: String(event.text || '') }]
      : event.type === 'codiscuss.entry' ? [event.entry || {}] : detail(event);
    for (const { append, ...fields } of parts || []) {
      const id = fields.id ?? `entry-${entries.size}`;
      const entry = { ...entries.get(id), ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)), id };
      if (event.observed_at && fields.state === 'running') entry.at ||= event.observed_at;
      if (event.observed_at && ['done', 'failed'].includes(fields.state)) entry.ended_at ||= event.observed_at;
      if (append) entry.body = (entry.body || '') + append;
      entries.set(id, entry);
    }
  }
  const all = [...entries.values()].filter(entry => entry.kind);
  return { total: all.length, entries: all.slice(-DETAIL_ENTRY_LIMIT).map(entry => entry.body?.length > DETAIL_BODY_LIMIT
    ? { ...entry, body: entry.body.slice(0, DETAIL_BODY_LIMIT), truncated: true } : entry) };
}

/** Adapters whose sessions this machine can cut or branch; the website lists taken-back executions only for these. */
export const BRANCHABLE_ADAPTERS = Object.values(ADAPTERS).filter(adapter => adapter.session?.branch).map(adapter => adapter.id);

/** Whether a session exists on this machine, e.g. to tell if a pending Claude fork already happened. */
export function session_exists(adapter_id, session_id, options = {}) {
  return Boolean(adapter_of(adapter_id)?.session?.exists(session_id, options));
}

/**
 * Remove one session a destroyed room created, with every copy its software keeps that this adapter knows of.
 *
 * @param {string} adapter_id The member's software.
 * @param {string} session_id The session the room's member was bound to; the caller has ruled out borrowed or shared ones.
 * @param {object} options `env` and `home` of the software's user.
 * @returns {{state: 'deleted'|'kept'|'failed'|'unsupported', removed: number, kept: string[], reason?: string}}
 *   `kept` names stores the software holds open and this machine leaves alone; `unsupported` when the software keeps
 *   its sessions where this adapter cannot remove them.
 */
/**
 * Remove every conversation each software keeps for this user (a hosted account destroying all its rooms), leaving
 * login and settings. Returns `{removed, failed: [path]}`; a path a running program still holds is failed.
 */
export function wipe_software_histories(options = {}) {
  const paths = [...new Set(Object.values(ADAPTERS).flatMap(adapter => adapter.session?.history?.(options) || []))];
  const failed = [];
  let removed = 0;
  for (const path of paths.filter(existsSync)) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Checked below. */ }
    if (existsSync(path)) failed.push(path); else removed += 1;
  }
  return { removed, failed };
}

/** The software that holds a session by that ID on this machine, trying `preferred` first; null when none does. */
export function session_holder(session_id, preferred, options = {}) {
  const ids = [preferred, ...Object.keys(ADAPTERS).filter(id => id !== preferred)].filter(Boolean);
  return ids.find(id => ADAPTERS[id]?.session?.remove && ADAPTERS[id].session.exists(session_id, options)) || null;
}

export function remove_session(adapter_id, session_id, options = {}) {
  const session = adapter_of(adapter_id)?.session;
  if (!session?.remove) return { state: 'unsupported', removed: 0, kept: [] };
  if (!session.exists(session_id, options)) return { state: 'deleted', removed: 0, kept: [] };
  // A conversation of the software's own window (a Codex desktop thread, say) is the user's, never the room's.
  if (!(session.owns || session.exists)(session_id, options)) return { state: 'kept', removed: 0, kept: [], reason: 'not_owned' };
  try {
    const result = session.remove(session_id, options);
    if (session.exists(session_id, options)) return { state: 'failed', removed: result.removed, kept: result.kept, reason: 'still_exists' };
    return { state: 'deleted', ...result };
  } catch (error) {
    return { state: 'failed', removed: 0, kept: [], reason: error.message };
  }
}

/**
 * Branch a session before the first of some taken-back executions it contains, leaving the original untouched.
 *
 * @param {object} profile The member's local software profile (`adapter`, `executable`).
 * @param {string} session_id The session the member is bound to.
 * @param {number[]} executions Execution IDs whose turns the branch must not contain.
 * @param {object} options `always` branches even when none of them is in the session (a forked room needs its own copy).
 * @returns {Promise<null|{session_id: string, fork?: {from: string, at: string}}>} null when nothing needs cutting;
 *   an empty session_id starts a new conversation; `fork` asks Claude's next turn to fork into session_id.
 */
export async function branch_session(profile, session_id, executions, { always = false, env = process.env, home = homedir(), spawn_process = spawn } = {}) {
  const branch = adapter_of(profile.adapter)?.session?.branch;
  if (!branch) throw new Error(`${profile.adapter} 的会话不能由本机截断`);
  return branch(profile, session_id, executions.map(execution_marker), { always, env, home, spawn_process });
}

/** Resolve the explicit model this delivery uses, or a confirmed ID of its actual bound session. */
export function delivery_model_identity(profile, binding, { inbox = false, observed, default_model = () => '' } = {}) {
  const facts = adapter_profile(profile?.adapter);
  if (!facts) return null;
  const session_only = !uses_configured_model(profile, { inbox });
  if (!session_only && profile.model) return { id: profile.model, source: 'configured' };
  if (binding.session_id && observed?.session_id === binding.session_id && observed.adapter === profile.adapter && observed.actual_model)
    return { id: observed.actual_model, source: 'session' };
  const model = !session_only && !binding.session_id && !binding.fork ? default_model(profile) : '';
  return model ? { id: model, source: 'default' } : null;
}

/**
 * The model and effort a delivery with this profile asks the software for, '' where it asks for none: an App chooses
 * its model in its own chat, and software without effort levels takes none. What actually ran is `session_settings`.
 */
export function chosen_settings(profile) {
  const facts = adapter_profile(profile?.adapter);
  if (!facts || facts.kind === 'app') return { model: '', effort: '' };
  return { model: String(profile.model || ''), effort: facts.efforts ? String(profile.effort || '') : '' };
}

/**
 * The model and effort a session last ran with, read from the software's own session store; no AI turn is started.
 * These are each software's internal formats, so anything unreadable yields empty strings rather than an error.
 */
export function session_settings(adapter_id, session_id, options = {}) {
  const none = { model: '', effort: '' };
  if (typeof session_id !== 'string' || !SESSION_PATTERN.test(session_id)) return none;
  try { return adapter_of(adapter_id)?.session?.settings(session_id, options) || none; }
  catch { return none; }
}

/**
 * One page of the conversations a software keeps on this machine, newest first, for the owner to pick one a member
 * resumes: `{available, sessions: [{id, title, cwd, updated_at, size}], next_offset}`. Options: `cwd` (one directory's
 * only), `query` (title, directory or ID contains it), `offset` (a previous page's `next_offset`), `accept(cwd)` (what
 * the asker may see). `available` is false for software whose conversations this machine cannot list
 * (its profile has no `browse_sessions`). No AI turn is started.
 */
export function software_sessions(adapter_id, options = {}) {
  const list = adapter_of(adapter_id)?.session?.list;
  return list ? { available: true, ...list(options) } : { available: false, sessions: [], next_offset: null };
}

/**
 * The end of one stored conversation: `{id, title, cwd, updated_at, size, messages: [{role, text, at, cut?}], truncated}`,
 * with the software's injected context left out. Throws when the software cannot be browsed or holds no such conversation.
 */
export function session_preview(adapter_id, session_id, options = {}) {
  const adapter = adapter_of(adapter_id);
  if (!adapter?.session?.preview) throw new Error(`${adapter?.label || adapter_id} 的历史会话不能在这里浏览`);
  if (typeof session_id !== 'string' || !SESSION_PATTERN.test(session_id)) throw new Error('会话 ID 格式不正确');
  return adapter.session.preview(session_id, options);
}

/**
 * What a session's context holds after a turn and any account quota that turn's output carried (see `session.usage`),
 * normalized; null when the adapter cannot tell. Internal formats: anything unreadable yields null, never an error.
 */
export function session_usage(adapter_id, session_id, options = {}) {
  const read = adapter_of(adapter_id)?.session?.usage;
  if (!read || typeof session_id !== 'string' || !SESSION_PATTERN.test(session_id)) return null;
  try { return checked_usage(read(session_id, options)); }
  catch { return null; }
}

/** Read settings and optional normalized usage from one snapshot where the adapter supports it. */
export async function observe_session(adapter_id, session_id, options = {}) {
  const none = { settings: { model: '', effort: '' }, usage: null };
  try {
    if (typeof session_id !== 'string' || !SESSION_PATTERN.test(session_id)) return none;
    const observe = adapter_of(adapter_id)?.session?.observe;
    if (observe) {
      const { settings, usage } = await observe(session_id, options);
      return { settings: settings || none.settings, usage: checked_usage(usage) };
    }
    return { settings: session_settings(adapter_id, session_id, options),
      usage: options.include_usage ? session_usage(adapter_id, session_id, options) : null };
  } catch { return none; }
}

const QUOTA_DEDUP_MS = 30_000;
const QUOTA_LEASE_MS = 60_000;
const QUOTA_JOIN_INTERVAL_MS = 150;
const quota_readers = new WeakMap();

/** Coordinate one read across the per-room runners and short-lived local/relay commands. */
async function shared_quota_read(key, read, options, adapter) {
  const db = new DatabaseSync(join(options.service_home, 'quota-reads.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS quota_reads (account TEXT PRIMARY KEY, nonce TEXT, until_ms INTEGER, pending INTEGER, reading TEXT)`);
    const account = createHash('sha256').update(key).digest('hex'), nonce = randomUUID(), now = Date.now();
    const claimed = db.prepare(`INSERT INTO quota_reads VALUES (?, ?, ?, 1, NULL)
      ON CONFLICT(account) DO UPDATE SET nonce=excluded.nonce, until_ms=excluded.until_ms, pending=1, reading=NULL
      WHERE quota_reads.until_ms <= ?`).run(account, nonce, now + QUOTA_LEASE_MS, now).changes;
    if (claimed) {
      const value = await read();
      const cooldown = value ? QUOTA_DEDUP_MS : Math.max(QUOTA_DEDUP_MS, adapter.quota_failure_cooldown_ms || 0);
      db.prepare('UPDATE quota_reads SET until_ms=?, pending=0, reading=? WHERE account=? AND nonce=?')
        .run(Date.now() + cooldown, JSON.stringify(value), account, nonce);
      return value;
    }
    const row = db.prepare('SELECT * FROM quota_reads WHERE account=?');
    const active = row.get(account);
    if (!active?.pending) {
      options.on_skip?.();
      return null;
    }
    while (Date.now() < active.until_ms) {
      await delay(QUOTA_JOIN_INTERVAL_MS);
      const current = row.get(account);
      if (current?.nonce !== active.nonce) break;
      if (!current.pending) return checked_quota(JSON.parse(current.reading));
    }
    return null;
  } finally { db.close(); }
}

/** Share an active read per account. A cooldown hit never returns a previous reading as fresh. */
export async function account_quota(profile, options = {}) {
  const adapter = adapter_of(profile?.adapter);
  if (!adapter?.quota) return null;
  const reader = options.run || options.spawn_process || options.spawn || options.fetch_impl || account_quota;
  const read = () => Promise.resolve().then(() => adapter.quota(profile, options)).then(checked_quota).catch(() => null);
  const key = JSON.stringify([quota_account(profile), options.service_home || '', adapter.quota_identity?.(profile, options) || '']);
  if (options.service_home && !options.fetch_impl) {
    try { return await shared_quota_read(key, read, options, adapter); } catch { return null; }
  }
  if (!quota_readers.has(reader)) quota_readers.set(reader, new Map());
  const quota_reads = quota_readers.get(reader);
  const previous = quota_reads.get(key);
  if (previous?.pending) return previous.pending;
  if (previous?.until > Date.now()) {
    options.on_skip?.();
    return null;
  }
  const pending = read();
  const entry = { pending };
  quota_reads.set(key, entry);
  try { return await pending; }
  finally {
    entry.pending = null;
    entry.until = Date.now() + QUOTA_DEDUP_MS;
  }
}

/** Whether a profile's account quota can be read without an agent turn, so the runner refreshes it on its own. */
export function reads_quota(profile) { return Boolean(adapter_of(profile?.adapter)?.quota); }

const QUOTA_KINDS = ['five_hour', 'seven_day', 'other'];
const whole = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

function checked_usage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const used = whole(usage.context?.used);
  const context = used ? { used, window: whole(usage.context.window) } : null;
  const account = checked_quota(usage.account);
  const turn = checked_turn(usage.turn);
  return context || account || turn ? { ...(context && { context }), ...(account && { account }), ...(turn && { turn }) } : null;
}

function checked_turn(turn) {
  if (!turn || typeof turn !== 'object') return null;
  const counts = Object.fromEntries(['input', 'cache_read', 'cache_write', 'output'].map(key => [key, whole(turn[key])]));
  return Object.values(counts).some(Boolean) ? counts : null;
}

function checked_quota(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const windows = (Array.isArray(quota.windows) ? quota.windows : []).filter(item => Number.isFinite(item?.used)).map(item => ({
    kind: QUOTA_KINDS.includes(item.kind) ? item.kind : 'other', minutes: whole(item.minutes),
    used: Math.min(Math.max(item.used, 0), 1), resets_at: whole(item.resets_at), group: String(item.group || '').slice(0, 80),
    models: (Array.isArray(item.models) ? item.models : []).filter(model => typeof model === 'string').map(model => model.slice(0, 60)).slice(0, 20),
  })).sort((left, right) => (left.minutes || Infinity) - (right.minutes || Infinity)).slice(0, 8);
  const balance = quota.balance && typeof quota.balance.amount === 'string'
    ? { amount: quota.balance.amount.slice(0, 32), currency: String(quota.balance.currency || '').slice(0, 8) } : null;
  const plan = typeof quota.plan === 'string' ? quota.plan.trim().slice(0, 64) : '';
  const available = quota.reset_credits?.available;
  const reset_credits = Number.isInteger(available) && available >= 0 && available <= 10_000 ? { available } : null;
  const label = typeof quota.label === 'string' ? [...quota.label.trim()].slice(0, 40).join('') : '';
  return windows.length || balance
    ? { windows, ...(balance && { balance }), ...(plan && { plan }), ...(reset_credits && { reset_credits }), ...(label && { label }) }
    : null;
}

/** Public model metadata only; failures leave the original-software default available to the UI. */
export async function software_models(profile, options = {}) {
  const adapter = adapter_of(profile.adapter);
  const result = { adapter: profile.adapter, models: [], source: adapter?.catalog_source || 'original-software' };
  if (!adapter?.models) return { ...result, error: '此入口的模型在原软件内设置' };
  if (typeof profile.executable !== 'string' || !isAbsolute(profile.executable)) return { ...result, error: '请先配置 CLI 的完整路径，再读取模型列表' };
  try {
    const models = (await adapter.models.list(profile, options)).filter(Boolean);
    result.models = [...new Map(models.map(model => [model.id, model])).values()];
    if (!result.models.length) result.error = '软件未返回可选模型，请检查版本、登录与网络；仍可使用软件默认模型';
  } catch (error) { result.error = error.message; }
  return result;
}

/** The effort levels the software offers for the selected model, where it can tell without an agent turn. */
export async function software_effort(profile, options = {}) {
  const effort = adapter_of(profile.adapter)?.models?.effort;
  if (!effort || !isAbsolute(profile.executable || '') || (profile.model && !MODEL_PATTERN.test(profile.model))) return { error: '无法读取所选模型的思考档位' };
  try { return { levels: await effort(profile, options) }; }
  catch { return { error: '无法读取原生思考档位；保留 CLI 默认值，或检查软件版本后重试' }; }
}

/** What a CLI runs with when the card leaves model or effort empty. */
export async function software_defaults(profile, options = {}) {
  return (await adapter_of(profile.adapter)?.models?.defaults(profile, options)) || { model: '', effort: '' };
}

/** A cheap marker of the software's default-model setting, so a cached default is read again after the user changes it. */
export function software_defaults_stamp(profile) {
  return adapter_of(profile.adapter)?.models?.defaults_stamp?.(profile) || '';
}

/** List only skills the member's own adapter can discover; an unsupported source is not an empty catalog. */
export async function software_skills(profile, options = {}) {
  const read = adapter_of(profile.adapter)?.skills;
  if (!read) return { available: false, reason: '此接入方式暂不支持读取本机技能', skills: [] };
  const skills = await read(profile, options);
  // Native catalogs can contain a project and a user copy with the same invocation name; keep the first (higher priority).
  const unique = new Map();
  for (const skill of skills) if (!unique.has(skill.id)) unique.set(skill.id, skill);
  return { available: true, skills: [...unique.values()] };
}
