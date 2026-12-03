/** Grok Build 2.x. Run one native headless turn in a process with its own daemon. */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

import { t } from '../i18n.mjs';
import { cli_delivery, turn_log_entries } from './cli.mjs';
import { DENIAL_FIELD, json_line, MAX_DENIALS, MODEL_PATTERN, model_entry, page_sessions, query_catalog, same_path, tree_killable, trim_preview } from './common.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SIGNED_OUT = /\b(?:not signed in|not authenticated|authentication required)\b/i;
const STARTED = new Set(['thought', 'text', 'tool_call', 'usage']);
const START_FLAGS = ['--no-leader', '--no-auto-update'];
const NATIVE_TIMEOUT_MS = 45_000;
const EXPORT_LIMIT = 2 * 1024 * 1024;
const RECOVERY_KIND = 'grok_process';

/** Use an exact UUID and stdin so Grok never treats task text as flags or exposes it in argv. */
function invocation(config, binding, task) {
  if (config.project_access !== 'full') throw new Error(t('Grok Build CLI 需要显式选择全放开权限'));
  const args = [...START_FLAGS, '--sandbox', 'disabled', '--always-approve', '-p', '--output-format', 'streaming-json'];
  const source = binding.fork?.from || binding.session_id;
  if ((source || binding.fork) && !UUID.test(source)) throw new Error(t('Grok 会话 ID 必须是 UUID'));
  if (config.model) args.push('--model', config.model);
  if (task.system_text) args.push('--rules', task.system_text);
  if (source) args.push('--resume', source);
  if (!source) args.push('--session-id', task.grok_session);
  if (binding.fork) args.push('--fork-session');
  return { args, input: task.prompt };
}

/** Choose the new ID before launch so the same ID can be checked at the end of the stream. */
function deliver(config, binding, task, spawn_process, user_home) {
  // 2.0.9's agent-host refuses --session-id with --fork-session. The fork returns its own UUID.
  if (binding.fork) return cli_delivery(grok_cli, config, { ...binding, session_id: '' },
    { ...task, grok_fork_source: binding.fork.from }, spawn_process, user_home);
  const grok_session = binding.session_id || randomUUID();
  if (!UUID.test(grok_session)) throw new Error(t('Grok 会话 ID 必须是 UUID'));
  return cli_delivery(grok_cli, config, binding, { ...task, grok_session }, spawn_process, user_home);
}

/** Recognize the native terminal event. Missing or unsuccessful completion cannot capture an answer. */
function lifecycle(state, event, task, bind) {
  if (state.stopped) return;
  track_refusal(state, event);
  if (event.type === 'error' || (event.type === 'end' && event.error)) {
    state.error = String(event.message || event.error?.message || event.error || t('Grok 执行失败'));
    return;
  }
  if (event.type === 'end') {
    const confirmed = task.grok_fork_source
      ? UUID.test(event.sessionId) && event.sessionId.toLowerCase() !== task.grok_fork_source.toLowerCase()
      : event.sessionId === task.grok_session;
    if (!confirmed) {
      throw new Error(t('Grok 没有确认预期的会话 ID'));
    }
    if (event.stopReason !== 'end_turn') {
      state.error = t('Grok 回合未正常结束（{reason}）', { reason: event.stopReason || 'unknown' });
      return;
    }
    if (!state.initialized) bind_recoverable(state, event.sessionId, task, bind);
    state.completed = true;
    const text = state.responses.get('text')?.trim();
    if (text) task.on_note?.(text);
  } else if (!task.grok_fork_source && !state.initialized && STARTED.has(event.type)) {
    bind_recoverable(state, task.grok_session, task, bind);
  }
}

/** Only Grok's explicit rejected marker is a permission denial. Match it to the original tool call. */
function track_refusal(state, event) {
  if (event.type === 'tool_call' && event.toolCallId) {
    (state.grok_tools ??= new Map()).set(event.toolCallId, event);
  }
  if (!is_refusal(event) || state.denials.length >= MAX_DENIALS) return;
  const call = state.grok_tools?.get(event.toolCallId);
  const tool = String(call?.toolName || call?.title || 'tool').slice(0, DENIAL_FIELD);
  const detail = String(call?.rawInput?.command || call?.rawInput?.path || tool).slice(0, DENIAL_FIELD);
  if (!state.denials.some(item => item.detail === detail)) state.denials.push({ tool, detail });
}

const is_refusal = event => event.type === 'tool_call_update' && event.rawOutput?.rejected === true;

/** Save the byte range and native ID of this invocation for read-only restart recovery. */
function bind_recoverable(state, id, task, bind) {
  bind(id);
  task.on_recovery?.({ kind: RECOVERY_KIND, session_id: id, log_path: state.log_path, offset: state.log_offset });
}

/** Restore only a uniquely terminated invocation with the same native session ID. */
function recover_turn(record) {
  const entries = turn_log_entries(record, RECOVERY_KIND);
  const terminal = entries.filter(entry => entry.type === 'end' || entry.type === 'error');
  const end = terminal[0];
  if (terminal.length !== 1 || entries.at(-1) !== end || end.type !== 'end' || end.sessionId !== record.session_id)
    return { status: 'unknown', exact: false };
  if (end.stopReason !== 'end_turn' || end.error) return { status: 'failed', exact: true };
  const responses = new Map();
  for (const entry of entries) note(entry, responses);
  return { status: 'completed', exact: true, text: responses.get('text')?.trim() || '', denied: entries.some(is_refusal) };
}

/** Aggregate text chunks and reset after an intermediate model response that runs tools. */
function note(event, responses) {
  if (event.type === 'text' && typeof event.data === 'string') {
    responses.set('text', (responses.get('text') || '') + event.data);
  }
  if (event.type === 'tool_call' || (event.type === 'usage' && event.stopReason === 'tool_use')) responses.delete('text');
}

/** Turn the native JSON lines into the runner's generic progress and detail events. */
const events = {
  phase: event => event.type === 'tool_call' && event.kind === 'execute' ? 'command'
    : ({ thought: 'thinking', text: 'writing', tool_call: 'tool', plan: 'thinking' }[event.type] || ''),
  tool: event => event.type === 'tool_call' ? event.toolName || '' : '',
  note,
  timed_detail: true,
  detail(event) {
    if (['text', 'thought'].includes(event.type) && typeof event.data === 'string')
      return [{ kind: event.type === 'text' ? 'message' : 'thinking', body: event.data }];
    if (['tool_call', 'tool_call_update'].includes(event.type) && event.toolCallId) {
      const kind = event.type === 'tool_call' ? (event.kind === 'execute' ? 'command' : 'tool') : undefined;
      const command = kind === 'command' && typeof event.rawInput?.command === 'string' ? event.rawInput.command : '';
      return [{ id: event.toolCallId, kind, title: command || event.title,
        state: event.status === 'completed' ? 'done' : event.status === 'failed' ? 'failed' : 'running' }];
    }
    if (event.type === 'error') return [{ kind: 'error', body: String(event.message || '') }];
    return [];
  },
};

/** Locate the Unified CLI's session directory without reading its account configuration. */
function sessions_root({ env = process.env, home = homedir() } = {}) {
  return join(env.GROK_HOME || join(home, '.grok'), 'agent-host', 'sessions');
}

function session_directory(id, options) {
  return UUID.test(id) ? join(sessions_root(options), id) : '';
}

/** Grok Build 2.0.9's agent-host creates this database for the actual session, including a native fork. */
function session_exists(id, options) {
  const directory = session_directory(id, options);
  return Boolean(directory && existsSync(join(directory, 'session.sqlite')));
}

/** Accept only the native metadata of an unarchived session with one unambiguous workspace. */
function history_entry(id, options) {
  const directory = session_directory(id, options);
  if (!directory) return null;
  const meta = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));
  if (meta.schemaVersion !== 1 || meta.sessionId !== id || meta.isArchived !== false
    || meta.workspacePaths?.length !== 1 || typeof meta.workspacePaths[0] !== 'string'
    || !isAbsolute(meta.workspacePaths[0]) || !Number.isFinite(meta.updatedAtMs)) return null;
  const cwd = realpathSync(meta.workspacePaths[0]);
  const size = statSync(join(directory, 'session.sqlite')).size;
  return { id, title: typeof meta.title === 'string' ? meta.title : '', cwd, updated_at: new Date(meta.updatedAtMs).toISOString(), size };
}

/** Filter by canonical workspace and the caller's project boundary before returning any metadata. */
function list_sessions({ cwd = '', accept, ...options } = {}) {
  const root = sessions_root(options);
  const ids = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(file => file.isDirectory()).map(file => file.name) : [];
  const entries = ids.flatMap(id => { try { return history_entry(id, options) || []; } catch { return []; } })
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  const workspace = cwd ? realpathSync(cwd) : '';
  return page_sessions(entries, entry => entry, { ...options,
    accept: found => (!workspace || same_path(workspace, found)) && (!accept || accept(found)) });
}

/** Read the official Markdown export from the standard installed executable, with a bounded preview. */
function preview_session(id, options = {}) {
  const entry = history_entry(id, options);
  if (!entry) throw new Error(t('找不到目录归属明确的 Grok 会话'));
  const exe = join(options.home || homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
  const raw = execFileSync(exe, [...START_FLAGS, 'export', id], {
    cwd: entry.cwd, env: options.env, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: EXPORT_LIMIT,
  });
  const parts = raw.split(/^## (User|Assistant)\r?$/m);
  const messages = [];
  for (let index = 1; index + 1 < parts.length; index += 2) {
    const text = parts[index + 1].trim();
    if (text) messages.push({ role: parts[index] === 'User' ? 'user' : 'assistant', text, at: '' });
  }
  return { ...entry, ...trim_preview(messages) };
}

/** Run the native slash command and accept only its completion event and a successful exit. */
async function compact_session(id, { profile, signal, spawn_process = spawn } = {}) {
  if (!UUID.test(id) || !profile?.executable || profile.project_access !== 'full') return { status: 'unsupported' };
  if (signal?.aborted) return { status: 'failed' };
  return new Promise(resolve => {
    const child = tree_killable(spawn_process(profile.executable,
      [...START_FLAGS, '--sandbox', 'disabled', '--resume', id, '-p', '--output-format', 'streaming-json'],
      { cwd: profile.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    let compacted = false, ended = false, failed = false;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const abort = () => { failed = true; child.kill(); };
    const timer = setTimeout(abort, NATIVE_TIMEOUT_MS);
    child.stderr.resume();
    lines.on('line', line => {
      const event = json_line(line);
      if (event?.type === 'auto_compact_completed') compacted = true;
      if (event?.type === 'end') ended = event.sessionId === id && event.stopReason === 'end_turn' && !event.error;
    });
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ status: !failed && code === 0 && compacted && ended ? 'completed' : 'failed' });
    });
    if (signal?.aborted) abort();
    child.stdin.end('/compact');
  });
}

/** Read the actual model from the 2.0.9 session marker. It does not provide the effective reasoning effort. */
function session_settings(id, options) {
  const directory = session_directory(id, options);
  const file = directory && join(directory, 'grok-session-model');
  const model = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  return { model: MODEL_PATTERN.test(model) ? model : '', effort: '' };
}

/** Use only the complete, exact invocation's final totals. The per-session SQLite ledger is cumulative. */
function session_usage(id, { log_path = '' } = {}) {
  if (!log_path || !existsSync(log_path)) return null;
  const end = readFileSync(log_path, 'utf8').trimEnd().split(/\r?\n/).map(json_line).filter(Boolean).at(-1);
  if (end?.type !== 'end' || end.sessionId !== id || end.stopReason !== 'end_turn'
    || end.error || end.usage_is_incomplete || !end.usage) return null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } = end.usage;
  const turn = { input: count(input_tokens), cache_read: count(cache_read_input_tokens),
    cache_write: count(cache_creation_input_tokens), output: count(output_tokens) };
  const calls = Object.values(end.modelUsage || {}).map(model => model?.modelCalls);
  const used = turn.input + turn.cache_read + turn.cache_write;
  // A multi-call turn's sum is not the size of the last prompt. The window limit is not in this event.
  return { turn, ...(calls.length === 1 && calls[0] === 1 && used ? { context: { used, window: 0 } } : {}) };
}

/** Fork a latest session or make a fresh session for a historical room branch. Never copy later turns. */
function branch(_profile, session_id, markers, { always }) {
  if (!always) return null;
  if (markers.length) return { session_id: '' };
  if (!UUID.test(session_id)) throw new Error(t('Grok 会话 ID 必须是 UUID'));
  return { session_id: randomUUID(), fork: { from: session_id } };
}

/** The CLI can exit zero while printing an anonymous placeholder catalog. Discard it. */
function models(profile, options) {
  return query_catalog(profile, [...START_FLAGS, 'models'], () => {
    const list = [];
    let signed_out = false;
    let in_list = false;
    return { start() {}, complete: () => signed_out ? [] : list, line(line) {
      if (SIGNED_OUT.test(line)) signed_out = true;
      if (line.trim() === 'Available models:') in_list = true;
      const match = in_list && /^[ \t]+[-*] (\S+?)(?: \(default\))?\s*$/.exec(line);
      if (match && MODEL_PATTERN.test(match[1])) list.push(model_entry(match[1]));
    } };
  }, options);
}

/** Read the official account endpoint through the CLI without a model turn. Free reports no period length. */
function quota(profile, options = {}) {
  return query_catalog(profile, [...START_FLAGS, 'usage', '--json'], () => {
    const lines = [];
    return { start() {}, line: line => lines.push(line), complete() {
      const value = json_line(lines.join('\n'));
      if (value?.status !== 'ok' || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
      const reset = Date.parse(value.resetsAt || '');
      return { plan: typeof value.plan === 'string' ? value.plan : '',
        windows: [{ kind: 'other', minutes: 0, used: value.usedPercent / 100,
          resets_at: Number.isFinite(reset) && reset > 0 ? Math.floor(reset / 1000) : 0 }] };
    } };
  }, { ...options, spawn: options.spawn_process || options.spawn });
}

export const grok_cli = {
  id: 'grok_cli', deliver, invocation, lifecycle, events, recover_turn, recovery_log: true, models: { list: models },
  session: { exists: session_exists, branch, settings: session_settings, usage: session_usage,
    list: list_sessions, preview: preview_session, compact: compact_session },
  quota,
  failure_class: reason => SIGNED_OUT.test(reason) || /"http_status"\s*:\s*401\b/.test(reason) ? { failure_class: 'auth' } : {},
};
