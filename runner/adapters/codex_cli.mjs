/**
 * Codex CLI adapter: one headless turn per execution resuming the bound thread, under a per-run permission profile, run
 * through `codex app-server` by `codex_bridge.mjs` so the owner can interject mid-turn; the bridge prints the events
 * `codex exec --json` would. Its rollout files and app server also serve the Codex App adapter for sessions and models.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { cli_delivery } from './cli.mjs';
import { daemon_chat, daemon_link } from './codex_daemon.mjs';
import { BackgroundTasks, background_state, CALL_TIMEOUT_MS, launch_directory, log_entries, model_entry, json_line, not_sent,
  page_sessions, project_directory, prompt_title, query_catalog, remove_session_files, same_path, shell_written_paths, tree_killable, trim_preview } from './common.mjs';
import { codex_limits, describe_rollout, preview_rollout, rollout_desktop, scan_observation } from './codex_rollout.mjs';
import { log_scan } from './log_worker.mjs';
import { adapter_capabilities } from './profiles.mjs';

/** Codex exec may linger after its final event; the finished turn is already saved, so stop it to free the session. */
const CLI_EXIT_GRACE_MS = 1500;
const CODEX_PERMISSIONS_MIN_MINOR = 163;
const FORK_TIMEOUT_MS = 60_000;
const CODEX_BRIDGE = fileURLToPath(new URL('./codex_bridge.mjs', import.meta.url));

const WINDOWS_SANDBOX_VALUE = String.raw`sandbox\s*=\s*["'](?:elevated|unelevated)["']`;
const WINDOWS_SANDBOX_TOP_LEVEL = new RegExp(String.raw`^windows(?:\.|\s*=\s*\{[^}]*\b)${WINDOWS_SANDBOX_VALUE}`);
const WINDOWS_SANDBOX_IN_SECTION = new RegExp(`^${WINDOWS_SANDBOX_VALUE}`);
let sandbox_lookup = { key: '', missing: false };

/** Whether a config.toml text chooses a Windows sandbox: `[windows] sandbox = …`, `windows.sandbox = …` or an inline table. */
function chooses_windows_sandbox(text) {
  let section = '';
  for (const line of text.split(/\r?\n/).map(item => item.trim())) {
    const header = line.match(/^\[([^[\]]+)\]/);
    if (header) section = header[1].trim();
    else if (section === 'windows' ? WINDOWS_SANDBOX_IN_SECTION.test(line) : !section && WINDOWS_SANDBOX_TOP_LEVEL.test(line)) return true;
  }
  return false;
}

/**
 * Whether Codex on this Windows computer has no sandbox chosen: with none it refuses every command before starting it
 * (`rejected: blocked by policy`, tested 0.169.0 on 2026-11-18). Read again only when the file changes, as the room
 * runner asks often. Other systems have their own sandbox.
 */
export function codex_sandbox_missing(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return false;
  const path = join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  let key = `${path}:none`;
  try { key = `${path}:${statSync(path).mtimeMs}`; } catch { /* no config file: nothing chosen */ }
  if (key === sandbox_lookup.key) return sandbox_lookup.missing;
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { /* no config file: nothing chosen */ }
  sandbox_lookup = { key, missing: !chooses_windows_sandbox(text) };
  return sandbox_lookup.missing;
}

/** 全放开, or a hosted background instance where the sandbox cannot start: its limits rest on the task's rules alone. */
function runs_unsandboxed(config) {
  return config.project_access === 'full' || Boolean(adapter_capabilities('codex_cli').no_sandbox);
}

/**
 * The system-level rule of a thread that runs without a sandbox, or ''. It stays with the thread for good while the room's
 * access can change later, so it defers to what each task says.
 */
export function codex_developer_instructions() {
  return adapter_capabilities('codex_cli').no_sandbox
    ? '这台电脑的后台环境没有 Codex 沙箱，系统不会拦截写入。任务说明写明项目文件只读时，只读全靠你遵守：不要创建、修改或删除项目文件，也不要运行会改动项目的命令，只在草稿目录写文件。' : '';
}

/**
 * Why 只读 or 可写 cannot run on this computer, or ''. On a person's own computer nothing but the sandbox stands between
 * Codex and all of that person's files, so its absence is reported instead of quietly running with full access.
 */
export function codex_sandbox_refusal(config, platform = process.platform, env = process.env) {
  if (runs_unsandboxed(config) || ['auto', 'own'].includes(config.project_access) || !codex_sandbox_missing(platform, env)) return '';
  return '这台电脑的 Codex 还没有配置 Windows 沙箱，只读和可写权限无法生效，未交付任务。请在管理员终端运行 codex sandbox setup --elevated --current-user 配置沙箱，或把这位成员的项目权限改成“全放开”（Codex 将拥有当前 Windows 账号的全部权限）。';
}

/**
 * Build a per-invocation profile without inheriting a user's custom profile of the same name. The room's other project
 * directories (`task.extra_directories`) get their own read or write entry.
 */
export function codex_permissions(config, task, platform = process.platform) {
  // Running without approval or sandbox, there is no profile to build or check.
  if (runs_unsandboxed(config)) return { name: '', args: ['--dangerously-bypass-approvals-and-sandbox'] };
  const name = `codiscuss-${randomUUID()}`;
  // A taken-over manual member writes like 可写: its own config may sandbox read-only and then could not save its answer draft.
  const base = ['auto', 'own'].includes(config.project_access) || (project_directory(config) && config.project_access === 'write')
    ? ':workspace' : ':read-only';
  const drafts = resolve(task.draft_directory).replaceAll('\\', '/');
  const extras = Object.fromEntries((task.extra_directories || []).map(item => [resolve(item.path).replaceAll('\\', '/'), item.access]));
  // Only this member's own drafts folder is writable, but ':root' stays readable, so its software and commands can still
  // read other members' drafts and runtime folders (credentials included). A "none" entry does refuse those reads, but
  // Codex 0.169 on Windows writes it to disk as a lasting DENY for the CodexSandboxUsers group that every Codex sandbox
  // shares, which then locks other Codex members out of their own folders (tested 2026-11-15, 凭据文件隔离), so none
  // is added (必 10, review M3).
  // The expert's own knowledge is writable like its drafts, whatever its project access.
  const knowledge = task.knowledge_directory ? { [resolve(task.knowledge_directory).replaceAll('\\', '/')]: 'write' } : {};
  const protected_paths = Object.fromEntries((task.protected_workspace_paths || []).map(path => [path.replaceAll('\\', '/'), 'read']));
  const filesystem = { ':root': 'read', ...extras, [drafts]: 'write', ...knowledge, ...protected_paths };
  const rules = Object.entries(filesystem).map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(',');
  const profile = `{extends=${JSON.stringify(base)},filesystem={${rules}},network={enabled=true}}`;
  // The Windows sandbox account cannot write the user's TEMP, so PowerShell starts in ConstrainedLanguage and Codex's
  // UTF-8 output setup fails silently, garbling Chinese; a TEMP inside the writable drafts keeps FullLanguage.
  const temp_path = task.scratch_directory ? resolve(task.scratch_directory).replaceAll('\\', '/') : drafts;
  const temp = platform === 'win32' ? ['-c', `shell_environment_policy.set.TEMP=${JSON.stringify(temp_path)}`,
    '-c', `shell_environment_policy.set.TMP=${JSON.stringify(temp_path)}`] : [];
  // 自动 is what `codex exec --approve-for-me` sets (that flag is missing on `exec resume`): the model asks to escalate
  // and Codex's automatic review answers instead of a person (tested 0.163).
  const approval = config.project_access === 'auto' ? ['-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"']
    : ['-c', 'approval_policy="never"'];
  const defaults = task.protected_workspace_paths ? ['-c', 'project_doc_fallback_filenames=[]'] : [];
  return { name, args: ['-c', `default_permissions=${JSON.stringify(name)}`, '-c', `permissions.${name}=${profile}`, ...approval, ...temp, ...defaults] };
}

/** Read effective Codex config through its local CLI; no thread or model is started. */
/** End a private process and release inherited pipe handles without touching retained background work. */
function drain_codex_process(child) {
  if (child.lingers?.()) return;
  if (child.exitCode == null && child.signalCode == null) child.kill();
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
}

function read_codex_config(config, task, permissions, spawn_process) {
  return new Promise((resolve_config, reject) => {
    const child = tree_killable(spawn_process(config.executable, ['app-server', ...permissions.args], {
      cwd: launch_directory(config, task), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    }));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); lines.close(); drain_codex_process(child);
      if (error) reject(not_sent(error)); else resolve_config(value);
    };
    const timer = setTimeout(() => finish(new Error('Codex 权限配置检查超时，未交付讨论任务')), CALL_TIMEOUT_MS);
    const send = (id, method, params) => child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    child.once('error', error => finish(error));
    child.once('close', () => finish(new Error('Codex 无法读取权限配置，请使用支持 permission profiles 的 CLI')));
    child.stdin.on('error', error => finish(error));
    child.stderr.resume();
    try { task.on_process(child); }
    catch (error) { finish(error); return; }
    lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (![1, 2].includes(response.id)) return;
      if (response.error) return finish(new Error(`Codex 权限配置检查失败：${response.error.message}`));
      if (response.id === 1) {
        const version = response.result?.userAgent?.match(/\/(\d+)\.(\d+)\.\d+\b/);
        if (!version || (Number(version[1]) === 0 && Number(version[2]) < CODEX_PERMISSIONS_MIN_MINOR)) {
          return finish(new Error('本次权限配置需要 Codex CLI 0.163.0 或更新版本，未交付讨论任务'));
        }
        send(2, 'config/read', { cwd: launch_directory(config, task), includeLayers: false });
      }
      else finish(null, response.result?.config);
    });
    send(1, 'initialize', { clientInfo: { name: 'codiscuss', version: '0.1.0' } });
  });
}

/** Reject legacy overrides that would silently replace the requested filesystem policy. */
async function check_codex_permissions(config, task, permissions, spawn_process) {
  const effective = await read_codex_config(config, task, permissions, spawn_process).catch(error => { throw not_sent(error); });
  if (effective?.sandbox_mode != null || effective?.sandbox_workspace_write != null) {
    throw not_sent(new Error('Codex 配置含旧 sandbox_mode / sandbox_workspace_write，会覆盖本次权限；请移除旧配置后重试，未交付讨论任务'));
  }
  if (effective?.default_permissions !== permissions.name || !effective?.permissions?.[permissions.name]) {
    throw not_sent(new Error('Codex 未采用本次 permission profile，未交付讨论任务；请更新 CLI'));
  }
}

/**
 * One turn through `codex_bridge.mjs`, which runs `codex app-server` under the per-run permission profile and prints
 * `codex exec --json` events, so an interjection can enter the running turn. Every continuation names the exact bound
 * thread; 全放开 has no profile and opens the thread without sandbox or approval instead. The bridge selects this run's
 * profile by name when it opens the thread: a resumed thread otherwise keeps the permissions saved with it, and its
 * saved profile name, defined only for the run that wrote it, no longer loads (tested 0.174.0, §3.13-10).
 */
function invocation(config, binding, task) {
  const refusal = codex_sandbox_refusal(config);
  if (refusal) throw not_sent(new Error(refusal));
  const permissions = codex_permissions(config, task);
  const full = runs_unsandboxed(config);
  // The bridge sets these only when it starts a thread; the runner sends the member's prompt only for a new one.
  const developer_instructions = [codex_developer_instructions(), task.system_text || ''].filter(Boolean).join('\n\n');
  const input = `${JSON.stringify({ prompt: task.prompt, ...(task.on_followup ? { background: true } : {}), thread_id: binding.session_id || '', cwd: launch_directory(config, task),
    model: config.model || '', effort: config.effort || '', service_tier: config.service_tier || '', full,
    ...(permissions.name ? { permissions: permissions.name, ...(config.project_access === 'auto' ? { auto: true } : {}) } : {}),
    ...(developer_instructions ? { developer_instructions } : {}),
    ...(task.images?.length ? { images: task.images.map(image => image.path) } : {}) })}\n`;
  return { executable: process.execPath, args: [CODEX_BRIDGE, config.executable, ...(full ? [] : permissions.args)], input,
    steer: (text, interjection_id) => `${JSON.stringify({ steer: text, interjection_id })}\n`,
    ...(permissions.name ? { check: spawn_process => check_codex_permissions(config, task, permissions, spawn_process) } : {}) };
}

/** Keep the actual resume failure even when later model-refresh logs replace the diagnostic tail. */
function remember_writer_conflict(state, diagnostic) {
  if (/thread-store conflict:[\s\S]*already has an active writer/.test(diagnostic)) state.writer_conflict = true;
}

/** Keep the writer while owned work or a runner decision is outstanding. */
function background_event(state, event, task) {
  const child = state.child;
  if (!state.background) {
    state.background = new BackgroundTasks(task);
    state.active_background = new Set();
    child.lingers = () => !state.stopped && !state.error && child.exitCode === null && !child.signalCode
      && Boolean(state.active_background.size || state.followup_pending);
    child.linger = () => {
      if (!child.lingers() || child.stdin.destroyed || child.stdin.writableEnded) return false;
      child.stdin.write(JSON.stringify({ linger: true }) + '\n');
      return true;
    };
  }
  if (event.type === 'background.started') {
    state.active_background.add(event.id);
    state.background.set(event.id, { kind: event.kind, title: event.title, started_at: Date.now() });
  } else if (event.type === 'background.ended') {
    state.active_background.delete(event.id);
    state.followup_pending = event.pending;
    state.background.end(event.id, background_state(event.status));
  } else if (event.type === 'background.followup') {
    state.followup_pending = true;
    Promise.resolve().then(() => !state.stopped && task.on_followup(event.reports, child, { steer: true }))
      .catch(() => false).then(accepted => {
        if (state.stopped || child.stdin.destroyed || child.stdin.writableEnded) return;
        if (accepted === true) state.completed = false;
        child.stdin.write(JSON.stringify({ followup: accepted === 'keep' ? 'keep' : accepted === true }) + '\n');
        state.followup_pending = false;
      });
  }
}

/** Consume only documented lifecycle events, not text produced by agent tools. */
function lifecycle(state, event, task, bind) {
  if (event.type?.startsWith('background.') && task.on_followup) background_event(state, event, task);
  if (event.type === 'codiscuss.interjection_confirmed') task.on_diagnostic?.({ interjection_confirmed: event.interjection_id });
  if (event.type === 'thread.started') bind(event.thread_id);
  if (event.type === 'codiscuss.turn') task.on_recovery?.({ kind: 'codex_turn',
    thread_id: event.thread_id, turn_id: event.turn_id, rollout_path: event.rollout_path });
  if (event.type === 'turn.completed') {
    state.completed = true;
    if (event.waiting) {
      state.followup_pending = true;
      task.on_activity?.('waiting');
    }
    else state.finish_timer = setTimeout(() => {
      state.finished = true;
      if (!state.child.lingers?.()) {
        task.on_trace?.('kill_after_completed');
        drain_codex_process(state.child);
      }
    }, CLI_EXIT_GRACE_MS);
  }
  if (event.type === 'item.completed' && event.item?.type === 'command_execution') sandbox_start_failure(state, event.item);
  if (event.type === 'turn.failed') { state.error = event.error?.message || 'Codex CLI 执行失败'; state.failure_info = event.error; }
  if (event.type === 'error') { state.diagnostic = event.message || 'Codex CLI 返回错误'; if (!state.error) state.failure_info = event; }
  remember_writer_conflict(state, state.error || state.diagnostic);
}

/**
 * The Windows sandbox could not start any command (§3.13-8/9 of the communication notes): the turn then ends without
 * reading its task, so the room is told why instead of "ended without an answer". A command that ran clears it.
 */
function sandbox_start_failure(state, item) {
  if (item.exit_code === 0) state.command_ran = true;
  const reason = String(item.aggregated_output || '').match(/Failed to create unified exec process:\s*([^\r\n]+)/)?.[1];
  if (reason && !state.denial) state.denial = state.sandbox_denial = `的 Codex 沙箱无法启动命令（${reason.trim().slice(0, 120)}），读不到任务；可把项目权限改为“全放开”，或修复本机 Codex 沙箱`;
  if (state.command_ran && state.denial && state.denial === state.sandbox_denial) state.denial = '';
}

/** Classify only software-provided codes; text, unknown codes and conflicting fields stay unclassified. */
function failure_class(error, state = {}) {
  const info = state.failure_info || {};
  const classes = { usage_limit_exceeded: 'quota', usageLimitExceeded: 'quota', cyber_policy: 'policy_blocked' };
  const values = [info.codex_error_info, info.codexErrorInfo].filter(value => value !== undefined);
  const kinds = values.map(value => typeof value === 'string' && Object.hasOwn(classes, value) ? classes[value] : undefined);
  return kinds.length && kinds.every(kind => kind && kind === kinds[0]) ? { failure_class: kinds[0] } : {};
}

/** A thread another process writes to cannot be resumed here; retrying does not release it. */
function exit_error(state) {
  return state.writer_conflict ? `Codex 会话 ${state.session_id} 已被另一进程持有（active writer），CLI 无法接管。若为 App 中的聊天，请使用 Codex App 接入；独立 CLI 须使用未被占用的会话。重复点击重试不会解除占用` : '';
}

/** What `codex exec --json` events say the agent is doing, which tool it starts, and text it wrote to the user. */
const events = {
  phase(event) {
    if (event.type === 'turn.started') return 'thinking';
    const kind = event.item?.type;
    if (event.type === 'item.started') {
      return { command_execution: 'command', file_change: 'editing', mcp_tool_call: 'tool', web_search: 'tool', image_generation: 'tool', reasoning: 'thinking' }[kind] || '';
    }
    if (event.type === 'item.completed') return kind === 'agent_message' ? 'writing' : 'thinking';
    return '';
  },
  tool(event) {
    if (event.type !== 'item.started') return '';
    const kind = event.item?.type;
    if (kind === 'image_generation') return 'image_gen';
    return kind === 'mcp_tool_call' ? String(event.item.tool || '') : kind === 'web_search' ? 'web_search' : '';
  },
  call(event) { return event.type === 'item.started' && event.item?.type === 'image_generation' ? String(event.item.id || '') : ''; },
  note(event) { return event.type === 'item.completed' && event.item?.type === 'agent_message' ? String(event.item.text || '').trim() : ''; },
  edits(event) {
    if (event.type !== 'item.completed') return [];
    const item = event.item;
    if (!item || ['failed', 'declined'].includes(item.status)) return [];
    if (item.type === 'command_execution' && item.exit_code === 0) return shell_written_paths(item.command);
    if (item.type !== 'file_change') return [];
    return (item.changes || []).map(change => String(change?.path || '')).filter(Boolean);
  },
  timed_detail: true,
  detail: codex_detail,
};

// Codex runs each command through a shell wrapper; the page shows the command the agent wrote.
const SHELL_WRAPPER = /^"?[^"]*?(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?"?\s+(?:-Command|\/c|-lc|-c)\s+(["'])([\s\S]*)\1\s*$/i;

/** One `codex exec --json` event as execution-detail entries; an item keeps its id so its completion updates the start. */
function codex_detail(event) {
  if (event.type === 'item.delta' && event.item_id && typeof event.delta === 'string') {
    return [{ id: `item-${event.item_id}`, kind: 'message', append: event.delta }];
  }
  if (event.type === 'turn.failed') return [{ kind: 'error', body: String(event.error?.message || '本轮失败') }];
  const item = event.item;
  if (!item || !['item.started', 'item.updated', 'item.completed'].includes(event.type)) return [];
  const done = event.type === 'item.completed';
  const state = !done ? 'running' : item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0) ? 'failed' : 'done';
  const id = `item-${item.id}`;
  if (item.type === 'image_generation') {
    const { saved_path, revised_prompt, transparent_background, generation_id, failure } = item;
    return [{ id, kind: 'tool', title: 'image_gen', state: done && failure ? 'failed' : state,
      body: done ? JSON.stringify({ saved_path, revised_prompt, transparent_background, generation_id, failure }, null, 2) : undefined }];
  }
  if (item.type === 'agent_message' && done) return [{ id, kind: 'message', body: String(item.text || '') }];
  if (item.type === 'reasoning' && item.text) return [{ id, kind: 'thinking', body: String(item.text) }];
  if (item.type === 'command_execution') {
    const command = String(item.command || '');
    return [{ id, kind: 'command', full_title: command, title: command.match(SHELL_WRAPPER)?.[2] ?? command, state, body: done ? String(item.aggregated_output || '') : undefined }];
  }
  if (item.type === 'web_search') return [{ id, kind: 'search', title: String(item.query || ''), state }];
  if (item.type === 'file_change') return [{ id, kind: 'edit', title: (item.changes || []).map(change => change?.path).filter(Boolean).join('\n'), state,
    body: (item.changes || []).map(change => change?.diff).filter(Boolean).join('\n') || undefined }];
  if (item.type === 'mcp_tool_call') return [{ id, kind: 'tool', title: [item.server, item.tool].filter(Boolean).join('.'), state,
    body: done ? JSON.stringify(item.result ?? item.error ?? '', null, 1) : JSON.stringify(item.arguments ?? '', null, 1) }];
  if (item.type === 'todo_list') return [{ id, kind: 'plan', body: (item.items || []).map(step => `${step.completed ? '☑' : '☐'} ${step.text}`).join('\n') }];
  return [];
}

/** Compact a dormant Codex thread in place and wait for the compaction turn to finish. */
async function compact_codex_context(session_id, { profile, spawn_process = spawn, env = process.env, signal } = {}) {
  if (!session_id || !profile?.executable || profile.project_access === 'own') return { status: 'unsupported' };
  const live = await daemon_link(profile.executable, session_id, spawn_process);
  if (live) { live.close(); return { status: 'busy' }; }
  if (signal?.aborted) return { status: 'failed' };
  return new Promise(resolve_result => {
    const child = tree_killable(spawn_process(profile.executable, ['app-server'],
      { env, cwd: profile.cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false, compacted_turn = null;
    const finish = status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); lines.close(); drain_codex_process(child);
      signal?.removeEventListener('abort', abort);
      resolve_result({ status });
    };
    const abort = () => finish('failed');
    const timer = setTimeout(abort, FORK_TIMEOUT_MS);
    child.once('error', abort); child.once('close', abort); child.stdin.on('error', abort); child.stderr.resume();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.error && [1, 2, 3].includes(message.id)) return finish('failed');
      if (message.id === 1) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'thread/resume', params: { threadId: session_id, excludeTurns: true } });
      } else if (message.id === 2) {
        const thread = message.result?.thread;
        if (thread?.id !== session_id) return finish('failed');
        if (thread.status?.type === 'active') return finish('busy');
        send({ id: 3, method: 'thread/compact/start', params: { threadId: session_id } });
      } else if (message.params?.threadId === session_id) {
        const { turn, turnId, item } = message.params;
        if (message.method === 'thread/compacted' || (message.method === 'item/completed' && item?.type === 'contextCompaction')) compacted_turn = turnId;
        if (message.method === 'turn/completed') finish(turn?.status === 'completed' && compacted_turn === turn.id ? 'completed' : 'failed');
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codiscuss', version: '0.1.0' } } });
  });
}

const session_paths = new Map();

/** Where Codex saves generated images for this installation. */
function readonly_artifact_directories() {
  return [resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')];
}

/** Where Codex keeps one thread's rollout, or '' when this machine has none by that ID; shared by the App adapter. */
export function session_path(session_id, env = process.env, home = homedir()) {
  const sessions = join(env.CODEX_HOME || join(home, '.codex'), 'sessions');
  const key = JSON.stringify([sessions, session_id]);
  const cached = session_paths.get(key);
  if (cached) {
    try { if (statSync(cached).isFile()) return cached; } catch { /* Deleted or moved since discovery. */ }
    session_paths.delete(key);
  }
  if (!existsSync(sessions)) return '';
  const found = readdirSync(sessions, { recursive: true }).map(String).find(path => path.endsWith(`-${session_id}.jsonl`));
  if (!found) return '';
  const file = join(sessions, found);
  session_paths.set(key, file);
  return file;
}

/**
 * Remove a thread Codex stored on this machine: its rollout and writer lock. Its thread index, prompt history and own
 * databases (state, logs, history) are shared and held open while Codex runs; those are reported as kept.
 */
/** Every thread Codex keeps, its index, prompt history, memories, attachments, images, logs and databases; login and settings stay. */
export function codex_history({ env = process.env, home = homedir() } = {}) {
  const root = env.CODEX_HOME || join(home, '.codex');
  // The databases carry a version in their names (state_5, logs_2…), so they are matched by prefix.
  const databases = existsSync(root) ? readdirSync(root).filter(name => /^(state|logs|thread_history|memories)_\d+\.sqlite(-wal|-shm)?$/.test(name)) : [];
  return ['sessions', 'archived_sessions', 'thread-writer-locks', 'session_index.jsonl', 'history.jsonl', 'attachments', 'generated_images', 'log',
    ...databases].map(name => join(root, name));
}

export function remove_session(session_id, { env = process.env, home = homedir() } = {}) {
  const root = env.CODEX_HOME || join(home, '.codex');
  const removed = remove_session_files([session_path(session_id, env, home), join(root, 'thread-writer-locks', `${session_id}.lock`)]);
  return { removed, kept: ['shared_stores'] };
}

/** The names Codex gave its threads, from its index (`session_index.jsonl`; a later line replaces an earlier one). */
function thread_names(root) {
  const names = new Map();
  const index = join(root, 'session_index.jsonl');
  if (!existsSync(index)) return names;
  for (const entry of log_entries(index)) if (entry.id && entry.thread_name) names.set(entry.id, entry.thread_name);
  return names;
}

/** What a browsing window shows of one thread; null for a thread Codex started itself (a subagent, a review). */
function describe_thread({ file, updated_at, size }, names) {
  let meta;
  try { meta = describe_rollout(file, names); } catch { return null; }
  if (!meta) return null;
  return { id: meta.id, title: names.has(meta.id) ? String(meta.title || '') : prompt_title(meta.title), cwd: String(meta.cwd || ''), updated_at, size };
}

/**
 * One page of the threads Codex keeps on this machine, newest first, as its `/resume` lists them (rollout and index
 * layout read on 0.164; not an official interface; archived threads are not listed). `cwd` keeps one directory's threads.
 * Shared by the App adapter.
 */
export function list_sessions({ cwd = '', env = process.env, home = homedir(), ...page } = {}) {
  const root = env.CODEX_HOME || join(home, '.codex'), sessions = join(root, 'sessions');
  if (!existsSync(sessions)) return { sessions: [], next_offset: null };
  const files = [];
  for (const path of readdirSync(sessions, { recursive: true }).map(String)) {
    if (!/rollout-.*\.jsonl$/.test(path)) continue;
    try { const info = statSync(join(sessions, path)); files.push({ file: join(sessions, path), updated_at: info.mtime.toISOString(), size: info.size }); }
    catch { /* Removed while listing. */ }
  }
  files.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  const names = thread_names(root);
  const accept = found => (!cwd || same_path(found, cwd)) && (!page.accept || page.accept(found));
  return page_sessions(files, file => describe_thread(file, names), { ...page, accept });
}

/** The last messages of one thread, for the owner to recognise it before a member resumes it. Shared by the App adapter. */
export function preview_session(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, env, home);
  if (!file) throw new Error(`本机找不到 Codex 会话 ${session_id}`);
  const info = statSync(file);
  const described = describe_thread({ file, updated_at: info.mtime.toISOString(), size: info.size }, thread_names(env.CODEX_HOME || join(home, '.codex')));
  if (!described) throw new Error(`Codex 会话 ${session_id} 不是可续接的对话`);
  return { ...described, ...trim_preview(preview_rollout(file)) };
}

/** Ask Codex's app server to fork a thread, through `last_turn` when given; returns the new thread's ID. */
function codex_fork(profile, thread_id, last_turn, spawn_process) {
  return new Promise((resolve_fork, reject) => {
    const child = tree_killable(spawn_process(profile.executable, ['app-server'], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); lines.close(); drain_codex_process(child);
      if (error) reject(error); else resolve_fork(value);
    };
    const timer = setTimeout(() => finish(new Error('Codex 分叉会话超时')), FORK_TIMEOUT_MS);
    const send = value => child.stdin.write(`${JSON.stringify(value)}\n`);
    child.once('error', error => finish(error));
    child.once('close', () => finish(new Error('Codex app-server 未完成分叉就退出了')));
    child.stdin.on('error', error => finish(error));
    child.stderr.resume();
    const fork = access => send({ id: 2, method: 'thread/fork', params: { threadId: thread_id, excludeTurns: true, ...(last_turn ? { lastTurnId: last_turn } : {}), ...access } });
    let retried = false;
    lines.on('line', line => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      // Copying a borrowed thread has no delivery profile. Only retry a stale CoDiscuss-generated name, and do not
      // give the copy new privileges. The next delivery will select its own freshly generated profile.
      if (reply.id === 2 && !retried && /Could not load saved permission profile `codiscuss-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}`/i.test(reply.error?.message || '')) {
        retried = true;
        return fork({ sandbox: 'read-only', approvalPolicy: 'never' });
      }
      if (reply.error && [1, 2].includes(reply.id)) return finish(new Error(`Codex 分叉会话失败：${reply.error.message}`));
      if (reply.id === 1) {
        send({ method: 'initialized', params: {} });
        fork();
      } else if (reply.id === 2) {
        const id = reply.result?.thread?.id;
        finish(id ? null : new Error('Codex 分叉会话没有返回新会话 ID'), id);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codiscuss', version: '0.1.0' } } });
  });
}

/** Fork through the turn before the first marked one; a cut at the first turn starts anew. Shared by the App adapter. */
export async function branch(profile, session_id, markers, { always, env, home, spawn_process = spawn }) {
  const file = session_path(session_id, env, home);
  if (!file) throw new Error(`本机找不到 Codex 会话 ${session_id}`);
  const { turns, cut } = await log_scan('turns', file, markers);
  if (cut < 0 && !always) return null;
  if (cut === 0) return { session_id: '' };
  return { session_id: await codex_fork(profile, session_id, cut > 0 ? turns[cut - 1] : '', spawn_process) };
}

/** Whether the first rollout record identifies a desktop thread. */
export function desktop_thread(session_id, options = {}) {
  const file = session_path(session_id, options.env, options.home);
  return Boolean(file && rollout_desktop(file));
}

/** Use the worker when the metadata does not fit in one read. */
export async function resolve_desktop_thread(session_id, options = {}) {
  const file = session_path(session_id, options.env, options.home);
  if (!file) return false;
  return rollout_desktop(file, true) ?? await log_scan('desktop', file);
}

/** Whether Codex stored a thread by that ID on this machine. */
export function session_exists(session_id, { env = process.env, home = homedir() } = {}) {
  return Boolean(session_id && session_path(session_id, env, home));
}

/** The model and effort a thread last ran with, shared by the App adapter. */
export function session_settings(session_id, { env, home } = {}) {
  const file = session_path(session_id, env, home);
  return file ? scan_observation(file).settings : null;
}

/** Observe one rollout snapshot off the service thread. */
export async function codex_observe(session_id, { env, home, include_usage, log_path } = {}) {
  const file = session_path(session_id, env, home);
  return file ? log_scan('observe', file, { session_id, include_usage, log_path }) : { settings: null, usage: null };
}

/** Read the string keys of a TOML file by table; Codex settings need nothing richer. */
function toml_strings(text) {
  const tables = { '': {} };
  let table = '';
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/);
    if (header) { table = header[1].replaceAll('"', ''); tables[table] ||= {}; continue; }
    const pair = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
    if (pair) tables[table][pair[1]] = pair[2];
  }
  return tables;
}

/** Codex's user config: what it runs with when the card leaves model or effort empty. */
function defaults(profile, { env = process.env, home = homedir() } = {}) {
  try {
    const tables = toml_strings(readFileSync(join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), 'utf8'));
    const top = tables[''], chosen = top.profile ? tables[`profiles.${top.profile}`] || {} : {};
    return { model: chosen.model || top.model || '', effort: chosen.model_reasoning_effort || top.model_reasoning_effort || '', service_tier: chosen.service_tier || top.service_tier || '' };
  } catch { return { model: '', effort: '' }; }
}

/** Codex's catalog is paginated; initialize before querying and never create a thread or turn. */
function models(profile, options) {
  return query_catalog(profile, ['app-server', '--listen', 'stdio://'], (send, finish) => {
    const list = [];
    let request_id = 1;
    return {
      start: () => send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codiscuss', title: 'AI CoDiscuss', version: '0.2.1' } } }),
      line: line => {
        const reply = json_line(line);
        if (!reply || (reply.id !== 0 && reply.id !== request_id)) return;
        if (reply.error) return finish(new Error('Codex 模型目录查询失败，请检查 CLI 版本与登录'));
        if (reply.id === 0) {
          send({ method: 'initialized', params: {} });
          send({ id: request_id, method: 'model/list', params: { limit: 100, includeHidden: false } });
          return;
        }
        for (const model of reply.result?.data || []) {
          if (model.hidden) continue;
          const entry = model_entry(model.model || model.id, model.displayName,
            model.supportedReasoningEfforts?.map(item => item.reasoningEffort),
            Array.isArray(model.serviceTiers) ? model.serviceTiers.map(item => item?.id) : []);
          if (entry) list.push(model.isDefault ? { ...entry, is_default: true } : entry);
        }
        const cursor = reply.result?.nextCursor;
        if (cursor) send({ id: ++request_id, method: 'model/list', params: { limit: 100, includeHidden: false, cursor } });
        else finish(null, list);
      },
    };
  }, options);
}

/** Read Codex's enabled skills for this member's directory without creating a thread or starting a turn. */
export function codex_skills(profile, options = {}) {
  const cwd = profile.cwd || homedir();
  return query_catalog(profile, ['app-server', '--listen', 'stdio://'], (send, finish) => ({
    start: () => send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codiscuss', version: '0.2.1' } } }),
    line: line => {
      const reply = json_line(line);
      if (!reply || ![0, 1].includes(reply.id)) return;
      if (reply.error) return finish(new Error('Codex 技能目录查询失败，请检查 CLI 版本'));
      if (reply.id === 0) {
        send({ method: 'initialized', params: {} });
        send({ id: 1, method: 'skills/list', params: { cwds: [cwd], forceReload: true } });
        return;
      }
      const catalog = reply.result?.data?.[0];
      if (!Array.isArray(catalog?.skills)) return finish(new Error('Codex 未返回技能目录'));
      finish(null, catalog.skills.filter(skill => skill.enabled !== false).map(skill => ({
        id: skill.name, label: skill.interface?.displayName || skill.name, description: skill.description || '',
        prompt: `$${skill.name} `,
      })));
    },
  }), { ...options, cwd, catalog_label: '技能' });
}

/**
 * A private chat turn. When the owner keeps the bound session open with `codex --remote unix://`, the shared app-server
 * daemon holds it, so the turn runs there and shows in that window; otherwise it is a usual delivery, which reports an
 * active writer when the session is open in an ordinary terminal. The daemon is never started or stopped here.
 */
async function chat(config, binding, task, spawn_process, user_home) {
  const link = await daemon_link(config.executable, binding.session_id, spawn_process);
  if (!link) return codex_cli.deliver(config, binding, task, spawn_process, user_home);
  return daemon_chat(link, binding.session_id, task);
}

/** Use the standalone Windows sandbox for the native npm CLI, even when launched from the desktop app. */
function deliver(config, binding, task, spawn_process, user_home) {
  if (process.platform === 'win32' && /[\\/]@openai[\\/]codex-win32-(?:x64|arm64)[\\/]vendor[\\/][^\\/]+[\\/]bin[\\/]codex\.exe$/i.test(config.executable)) {
    const spawn_cli = spawn_process;
    spawn_process = (command, args, options) => {
      const env = { ...(options.env ?? process.env) };
      for (const name of Object.keys(env)) {
        if (name.toUpperCase() === 'CODEX_WINDOWS_REGISTERED_CORE') delete env[name];
      }
      return spawn_cli(command, args, { ...options, env });
    };
  }
  return cli_delivery(codex_cli, config, binding, task, spawn_process, user_home);
}

/** Recover only the recorded root turn in its thread. */
async function recover_turn(record) {
  const unknown = { status: 'unknown', exact: false };
  if (record?.kind !== 'codex_turn' || !record.thread_id || !record.turn_id) return unknown;
  const file = record.rollout_path || session_path(record.thread_id);
  return file ? log_scan('recover', file, { thread_id: record.thread_id, turn_id: record.turn_id }) : unknown;
}

/** Read the last model call from a rollout shared by the CLI and desktop app. */
export function codex_usage(session_id, { env, home, log_path } = {}) {
  const file = session_path(session_id, env, home);
  return file ? scan_observation(file, { session_id, log_path, include_usage: true, include_settings: false }).usage : null;
}

/** Ask the app-server for this account's current rate limits without starting a thread. */
export function codex_quota(profile, { env = process.env, spawn_process = spawn } = {}) {
  return query_catalog(profile, ['app-server', '--listen', 'stdio://'], (send, finish) => ({
    start: () => send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codiscuss', version: '0.1.0' } } }),
    line: line => {
      const reply = json_line(line);
      if (!reply || ![0, 1].includes(reply.id)) return;
      if (reply.error) return finish(null, null);
      if (reply.id === 1) {
        const result = reply.result;
        return finish(null, codex_limits(result?.rateLimits, result?.rateLimitResetCredits ?? result?.rateLimits?.rateLimitResetCredits));
      }
      send({ method: 'initialized', params: {} });
      send({ id: 1, method: 'account/rateLimits/read', params: {} });
    },
  }), { spawn: (exe, args, options) => spawn_process(exe || 'codex', args, { ...options, env }) }).catch(() => null);
}

/** Codex CLI's behaviour; its static facts are in profiles.mjs. */
export const codex_cli = {
  quota: codex_quota,
  readonly_artifact_directories,
  recover_turn, failure_class,
  id: 'codex_cli', catalog_source: 'codex-app-server',
  workspace_metadata: { files: ['AGENTS.md', 'AGENTS.override.md'], directories: ['.codex', '.agents'] },
  deliver,
  chat,
  invocation, lifecycle, exit_error, events,
  on_stderr: remember_writer_conflict,
  session: { compact: compact_codex_context, usage: codex_usage, observe: codex_observe, path: session_path, exists: session_exists, owns: (id, options) => session_exists(id, options) && !desktop_thread(id, options),
    resolve_owns: () => false, // For async adoption, let the desktop adapter check first; CLI is the fallback.
    branch, settings: session_settings, list: list_sessions, preview: preview_session, remove: remove_session, history: codex_history },
  models: { list: models, defaults },
  skills: codex_skills,
};
