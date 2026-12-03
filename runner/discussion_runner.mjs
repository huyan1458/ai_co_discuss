/** Shared room configuration, local bindings and the unified request runner CLI. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { drafts_root } from './account_space.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { adapter_of, capabilities_of, close_log_worker, validate_participant } from './adapters/index.mjs';
import { adapter_profile, MAX_API_MAX_REQUESTS, same_session_family } from './adapters/profiles.mjs';
import { read_api_key } from './discussion_api.mjs';
import { close_workspace_worker } from './workspace_worker.mjs';
import { access_levels, PROJECT_ACCESS, READ_RULE } from './expert_prompts.mjs';
import { validate_scheduler } from './scheduler.mjs';
import { bind_room_workflow } from './workflows.mjs';
import { site_fetch } from './entry_client.mjs';
import { t } from './i18n.mjs';

const POLL_MS = 2000;
// A room's members work in its main project directory and at most this many extra ones.
export const MAX_EXTRA_DIRECTORIES = 8;
let rg_available;
/**
 * Windows PowerShell mis-decodes UTF-8 files, so point the AI at rg when its commands can run it; free rooms and
 * discussions share it. Codex CLI puts its own bundled rg on its commands' PATH (tested 0.163), even where this
 * machine's PATH has none; other software gets the rule only when rg is installed here.
 */
export function read_rule(adapter) {
  if (process.platform !== 'win32') return '';
  rg_available ??= spawnSync('rg', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  return rg_available || capabilities_of(adapter).ripgrep ? READ_RULE : '';
}

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
/** The shared prompt for rounds bridged without named follow-ups: experts answer and question each other. */
export function peer_round_question(round) {
  return `第 ${round} 轮：先读取上一轮其他专家的最新回答，回应你不同意或需要补充的观点；被其他专家 @ 提问时优先回答，也可以 @ 某位专家提出问题。`;
}

/** Explicit per-room configuration is the only source of software paths and capabilities. */
export function load_config(path) {
  return validate_config(JSON.parse(readFileSync(path, 'utf8')), dirname(resolve(path)));
}

/** Keep service-managed answers outside all room credentials, logs and databases. */
export function service_drafts(home, directory) {
  return join(drafts_root(home), room_draft_key(directory));
}

/** Stable room key across project data directory changes. */
export function room_draft_key(directory) {
  return createHash('sha256').update(resolve(directory)).digest('hex');
}

/** Validate a launch draft with the same rules as a registered room configuration. */
export function validate_config(input, base_directory) {
  const config = structuredClone(input);
  config.project = config.cli_project || config.project || REPO_ROOT;
  const url = new URL(config.site);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('站点必须是无路径和凭据的 HTTP(S) 根地址');
  if (!/^[A-Za-z0-9_-]+$/.test(config.room ?? '') || typeof config.token !== 'string' || config.token.length < 32) throw new Error('缺少房间及本房间凭据');
  if (!config.project || !existsSync(join(config.project, 'runner', 'discuss.py'))) throw new Error('cli_project 必须指向 AI CoDiscuss 项目；省略时默认使用本仓库');
  // A free room of manual members runs here only for smart scheduling or a preset project directory, which need no local software.
  if (!config.participants || (!Object.keys(config.participants).length && !(config.scheduler || config.cwd))) throw new Error('请配置本机参与软件');
  // Drawing is the room's switch now; a room made while a member's own card named an image model keeps drawing on.
  if (config.image_generation === undefined && Object.values(config.participants || {}).some(item => item?.image_model)) config.image_generation = true;
  Object.assign(config, room_media_fields(config));
  for (const participant of Object.values(config.participants)) {
    delete participant.image_model;
    const api = adapter_profile(participant.adapter)?.kind === 'api';
    if (api) {
      read_api_key(config.api_home, participant);
      for (const field of ['project_id', 'executable']) delete participant[field];
      // A level carried over from a CLI's settings is dropped; one the API profile offers goes to Pi.
      if (!adapter_profile(participant.adapter).efforts.includes(participant.effort)) delete participant.effort;
    }
    participant.cwd = participant.cwd ?? config.cwd;
    if (participant.cwd && Array.isArray(config.extra_directories) && config.extra_directories.some(item =>
      item?.access === 'read' && typeof item.path === 'string' && overlapping_directories(item.path, participant.cwd))) participant.project_access = 'read';
    participant.project_name = participant.project_name ?? config.discussion_project;
    participant.project_access = participant.project_access || config.project_access || 'read';
    // `own` is set only when the service takes over a manual member: it keeps its own session's permissions.
    if (![...PROJECT_ACCESS, 'own'].includes(participant.project_access)) throw new Error('project_access 只能为 read、write、auto 或 full');
    if (participant.project_access !== 'own' && !access_levels(participant.adapter).includes(participant.project_access)) {
      const hint = adapter_profile(participant.adapter)?.unsupported_hints?.[participant.project_access];
      throw new Error(hint ? t(hint) : t('该软件不支持此项目权限档位'));
    }
    if (participant.cwd && !statSync(participant.cwd).isDirectory()) throw new Error('cwd 必须是已有本机目录');
    if (!api) validate_participant(participant);
  }
  // Every room is a free-collaboration room; a configuration without member credentials predates it and is not run.
  if (![undefined, 'free'].includes(config.mode)) throw new Error('房间模式只能为 free');
  if (Object.keys(config.participants).some(name => typeof config.members?.[name]?.token !== 'string' || config.members[name].token.length < 32)) {
    throw new Error('房间配置须为每位成员保存成员凭证；旧版配置请重新接入房间');
  }
  if (config.extra_directories !== undefined) check_extra_directories(config.cwd, config.extra_directories, { exists: false });
  // A bound workflow only names a folder and which member plays which card; its content is read at each execution.
  if (config.workflow) config.workflow = bind_room_workflow({}, config.workflow).workflow;
  // How many model requests an API member's execution may make; absent means the adapter's default.
  if (config.api_max_requests !== undefined && !(Number.isInteger(config.api_max_requests)
    && config.api_max_requests >= 0 && config.api_max_requests <= MAX_API_MAX_REQUESTS)) throw new Error(`api_max_requests 须为 0–${MAX_API_MAX_REQUESTS} 的整数，0 表示不限`);
  // Smart scheduling is optional; without it every decision stays with the host.
  if (config.scheduler) config.scheduler = validate_scheduler(config.api_home, config.scheduler);
  return { ...config, mode: 'free', site: url.origin, project: resolve(config.project), directory: resolve(config.data_directory || join(base_directory, `discussion-${config.room}`)) };
}

/** Validate only the supplied room media fields, retaining the legacy enable flag. */
export function room_media_fields(input) {
  const patch = {};
  for (const field of ['image_generation', 'video_generation', 'model_generation']) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== 'boolean') throw new Error(t('{field} 须为 true 或 false', { field }));
    patch[field] = input[field];
  }
  if (input.image_mode !== undefined) {
    if (!['api', 'codex', 'both'].includes(input.image_mode)) throw new Error(t('image_mode 须为 api、codex 或 both'));
    patch.image_mode = input.image_mode;
  }
  return patch;
}

/** Whether one directory is the other or lies inside it; Windows paths compare without case. */
export function overlapping_directories(left, right) {
  const [a, b] = [left, right].map(path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  const inside = (outer, inner) => { const rest = relative(outer, inner); return !rest.startsWith('..') && !isAbsolute(rest); };
  return inside(a, b) || inside(b, a);
}

/**
 * Check a room's extra project directories: existing folders given as absolute paths, added to a main directory, and
 * none inside another (a folder inside one already shared adds nothing and would be watched twice).
 * @param {string} cwd - the room's main project directory.
 * @param {unknown} directories - the extra directories as given.
 * @param {{exists?: boolean}} options - `exists: false` skips the existence check, so a saved room whose folder was
 *   later moved still loads (its members then work without it).
 * @returns {string[]} the directories, unchanged.
 */
export function check_extra_directories(cwd, directories, { exists = true } = {}) {
  if (!Array.isArray(directories) || directories.length > MAX_EXTRA_DIRECTORIES) throw new Error(`extra_directories 须为最多 ${MAX_EXTRA_DIRECTORIES} 个目录的列表`);
  if (directories.length && !cwd) throw new Error('添加其他项目目录前须先指定房间的项目目录');
  const seen = cwd ? [cwd] : [];
  for (const entry of directories) {
    const directory = typeof entry === 'string' ? entry : entry?.path;
    if (typeof entry !== 'string' && !['read', 'write'].includes(entry?.access)) throw new Error('项目目录权限须为 read 或 write');
    if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('项目目录须为完整绝对路径');
    if (exists && (!existsSync(directory) || !statSync(directory).isDirectory())) throw new Error(`项目目录 ${directory} 在本机不存在或不是文件夹`);
    const overlap = seen.find(other => overlapping_directories(other, directory));
    if (overlap) throw new Error(`项目目录 ${directory} 与 ${overlap} 重复或互相包含`);
    seen.push(directory);
  }
  return directories;
}

/** Send exactly one bounded website request; never follow redirects with a capability. */
export async function api(config, tail, body, token = config.token) {
  const response = await site_fetch(`${config.site}/api/rooms/${config.room}${tail}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'X-Discussion-Token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  // A classified refusal keeps its code (e.g. `schedule_stopped`), so the caller can tell it apart without reading prose.
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${result.error || '请求失败'}`),
    { status: response.status, ...(result.code ? { code: result.code } : {}),
      ...(Array.isArray(result.message_ids) ? { message_ids: result.message_ids } : {}) });
  return result;
}

/** Persistent software bindings and room metadata. */
export class DiscussionStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'runtime.sqlite3'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bindings(participant TEXT PRIMARY KEY,session_id TEXT NOT NULL);`);
  }
  /** Keep local bindings in their original room. */
  scope(config) {
    const scope = `${config.site}/${config.room}`;
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='scope'").get()?.value;
    if (previous && previous !== scope) throw new Error('数据目录已绑定另一站点或房间；请选择独立目录');
    this.db.prepare("INSERT INTO metadata VALUES ('scope',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(scope);
  }
  /** Do not silently reuse a conversation after its software project or cwd changes. */
  context(config, allow_codex_switch = false) {
    const entries = Object.entries(config.participants).sort(([left], [right]) => left.localeCompare(right))
      .map(([name, item]) => [name, item.adapter, item.project_id || '', item.project_name || '',
        item.cwd ? resolve(item.cwd) : '', item.workdir ? resolve(item.workdir) : '', item.session_id || '']);
    const context = JSON.stringify(entries);
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='context'").get()?.value;
    if (previous === context) return;
    if (previous && previous !== context) {
      const before = JSON.parse(previous);
      const allowed = allow_codex_switch && before.length === entries.length && before.every((item, index) => {
        const next = entries[index];
        if (JSON.stringify(item) === JSON.stringify(next)) return true;
        const session = this.binding(item[0]).session_id || item[6];
        // A member working in a copy of its invited conversation keeps naming the original, so that may stay as it was.
        return item[0] === next[0] && same_session_family(item[1], next[1])
          && (next[6] === item[6] || session && next[6] === session && (!item[6] || item[6] === session))
          && JSON.stringify(item.slice(2, 6)) === JSON.stringify(next.slice(2, 6));
      });
      // Experts invited during a run only add entries; every existing binding must stay as it was.
      const added = before.every(item => entries.some(next => JSON.stringify(next) === JSON.stringify(item)));
      if (!allowed && !added) throw new Error('已绑定会话的项目、cwd 或身份配置发生变化；请暂停并使用独立运行目录重新接入');
    }
    this.db.prepare("INSERT INTO metadata VALUES ('context',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(context);
  }
  /** Resolve actual session bindings without reading unrelated conversations. */
  binding(participant) { return this.db.prepare('SELECT session_id FROM bindings WHERE participant=?').get(participant) || {}; }
  /** Commit a returned session before later notifications can use it. */
  bind(participant, session_id) { this.db.prepare('INSERT INTO bindings VALUES (?,?) ON CONFLICT(participant) DO UPDATE SET session_id=excluded.session_id').run(participant, session_id); }
  /** Release this instance's database connection. */
  close() { this.db.close(); }
}

/** Hold one PID lock per runtime directory, without taking over a live owner. */
export function acquire_lock(directory) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'runner.lock');
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8'));
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
    if (alive) throw new Error('此目录已有通知程序运行；不重复启动');
    unlinkSync(path);
  }
  writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
  return () => { if (existsSync(path) && readFileSync(path, 'utf8') === String(process.pid)) unlinkSync(path); };
}

/** Pause the active discussion before its local consumer exits. */
export async function pause_if_running(config) {
  const latest = await api(config, '/discussion');
  if (latest.session?.status === 'active') await api(config, '/discussion', { action: 'pause', revision: latest.revision });
}

/** Start or resume the room's discussion with a freshly read control revision. */
async function start_discussion(config, minutes_value) {
  const room = await api(config, '');
  const current = await api(config, '/discussion');
  if (current.session?.status === 'active') return;
  const minutes = Number(minutes_value ?? current.session?.limits.max_minutes ?? room.limits?.max_minutes ?? 0);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error('总时长或 --minutes 须在 [0,1440]，0 表示不限时长');
  if (!config.members?.[room.host]?.token) throw new Error('缺少主持人成员凭据；请重新接入房间后开启讨论');
  if (current.session) {
    if (minutes_value !== undefined) await api(config, '/limits', { max_minutes: minutes, revision: current.revision });
    const latest = await api(config, '/discussion');
    return api(config, '/discussion', { action: 'resume', revision: latest.revision });
  }
  return api(config, '/discussion', { action: 'start', revision: current.revision, goal: room.goal,
    named_followup: Boolean(room.named_followup), limits: { max_minutes: minutes,
      max_rounds: room.limits?.max_rounds ?? 0, execution_minutes: room.limits?.execution_minutes ?? 0 } });
}

/** Run an explicitly configured room; install and status never start a discussion. */
export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: 'string' }, once: { type: 'boolean' }, minutes: { type: 'string' },
  } });
  if (!values.config || !['watch', 'start', 'status', 'pause', 'setup-sidecar'].includes(positionals[0])) {
    throw new Error('用法: discussion_runner.mjs watch|start|status|pause|setup-sidecar --config 私有配置.json [--minutes 60] [--once]');
  }
  const config = load_config(values.config);
  if (positionals[0] === 'setup-sidecar') {
    for (const participant of Object.values(config.participants)) {
      const setup = adapter_of(participant.adapter)?.setup;
      if (setup) process.stdout.write(JSON.stringify(setup(participant)) + '\n');
    }
    return;
  }
  const run = await api(config, '/discussion');
  if (positionals[0] === 'status') { process.stdout.write(JSON.stringify(run) + '\n'); return; }
  if (positionals[0] === 'pause') { await api(config, '/discussion', { action: 'pause', revision: run.revision }); return; }
  const release = acquire_lock(config.directory);
  const store = new DiscussionStore(config.directory);
  const { FreeRoomRunner } = await import('./free_runner.mjs');
  const runner = new FreeRoomRunner(config, store);
  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    store.context(config);
    store.scope(config);
    if (positionals[0] === 'start') await start_discussion(config, values.minutes);
    do {
      try { if (await runner.tick() === false) break; }
      catch (error) { process.stderr.write(JSON.stringify({ error: error.message }) + '\n'); if (values.once) throw error; }
      if (!values.once && !stopped) await sleep(POLL_MS);
    } while (!values.once && !stopped);
  } finally {
    if (stopped) {
      try { await pause_if_running(config); }
      catch (error) { process.stderr.write(`停止回执未确认；租约到期后拒绝写入：${error.message}\n`); }
    }
    await runner.stop_children();
    await Promise.all([close_workspace_worker(), close_log_worker()]);
    store.close(); release();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
