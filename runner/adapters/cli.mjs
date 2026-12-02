/**
 * One headless CLI turn, shared by the CLI adapters (Codex CLI, agy CLI). The adapter supplies what differs:
 * `invocation(config, binding, task, user_home)` → `{args, input?, check?, on_session?, executable?, steer?}`, `lifecycle(state, event, task, bind)`
 * for its documented events, `events` for progress (and optionally `events.edits(event)` for files edited with the agent's own tools), and optionally `on_stderr(state, text)` (setting `state.abandon` to a reason stops a CLI that waits before any turn, as not started) and `exit_error(state)`.
 * `executable` runs another program in place of the software (a bridge to it); `steer(text)` → the stdin line that passes
 * an interjection into the running turn, and with it stdin stays open after `input` and the delivery can be steered.
 */
import { soffice_env } from '../soffice.mjs';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { bind_access, cli_max_run_ms, cli_timeout_reason, launch_directory, not_sent, report_edits, track_edits, tree_killable } from './common.mjs';
import { adapter_capabilities } from './profiles.mjs';

/** Save the byte boundary before an invocation can append to its execution log. */
export function turn_log_offset(path) {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/** Read only complete events in the recorded invocation, excluding preceding attempts. */
export function turn_log_entries(record, kind) {
  if (record?.kind !== kind || !record.session_id || !record.log_path
    || !Number.isSafeInteger(record.offset) || record.offset < 0) return [];
  const file = openSync(record.log_path, 'r');
  try {
    const size = fstatSync(file).size - record.offset;
    if (size <= 0) return [];
    const bytes = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const count = readSync(file, bytes, read, size - read, record.offset + read);
      if (!count) return [];
      read += count;
    }
    const output = bytes.toString('utf8');
    if (!output.endsWith('\n')) return [];
    return output.split(/\r?\n/).filter(line => line.trimStart().startsWith('{')).map(line => JSON.parse(line))
      .filter(event => event.type !== 'codiscuss.stderr');
  } catch { return []; } finally { closeSync(file); }
}

const CLI_DIAGNOSTIC_CHARS = 1000;
// Immediate restarts of a CLI that failed before any turn ran, before the runner's slower retry takes over.
const CLI_START_RETRIES = 2;

/** Persist an emitted identity before the agent reads its execution credential file. */
function bind_cli_session(state, session_id, task) {
  if (typeof session_id !== 'string' || !session_id) throw new Error('CLI 未返回实际会话 ID');
  if (state.session_id && state.session_id !== session_id) throw new Error('CLI 返回的会话 ID 与绑定不符，已停止本次执行');
  task.on_binding(session_id);
  bind_access(task.access_path, session_id);
  state.session_id = session_id;
  state.initialized = true;
}

/** Record lifecycle events and tool commands with timestamps so slow stages can be located from the trace file. */
function trace_cli_event(event, task) {
  if (!task.on_trace) return;
  const item = event.item;
  const command = item?.command ? String(item.command).replace(/^.*?-Command\s+/, '').slice(0, 100) : '';
  const type = event.type ?? event.event ?? 'unknown';
  task.on_trace(item ? `${type}:${item.type}` : type, command ? { command } : {});
}

/** Distinguish process completion from successful CLI output and saved website work. */
function cli_exit_error(adapter, state, code, signal) {
  const own = adapter.exit_error?.(state);
  if (own) return own;
  if (state.error) return state.error;
  if (state.finished && state.completed) return '';
  if (code !== 0) return `CLI ${signal ? `被信号 ${signal} 终止` : `退出码 ${code}`}：${state.diagnostic}`;
  if (!state.initialized) return `CLI 未确认实际会话 ID：${state.diagnostic}`;
  if (!state.completed) return `CLI 未返回成功结束事件：${state.diagnostic}`;
  return '';
}

/** Parse UTF-8 JSON lines and retain diagnostics in the private task log. */
function monitor_cli(adapter, child, binding, task, restart) {
  const state = { child, session_id: binding.session_id || '', initialized: false, completed: false, error: '', diagnostic: '', responses: new Map(), pending_edits: new Map(), denials: [] };
  const log_path = resolve(task.directory, `${adapter.id}-${task.id}.log`);
  state.log_path = log_path;
  const recovery_log = adapter.recovery_log && task.on_recovery;
  if (recovery_log) state.log_offset = turn_log_offset(log_path);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const max_run_ms = cli_max_run_ms();
  track_edits(adapter, task);
  task.on_diagnostic?.({ timeout_limits: { total_ms: max_run_ms } });
  state.limit_timer = setTimeout(() => {
    task.on_diagnostic?.({ timeout_kind: 'total' });
    state.error = cli_timeout_reason(max_run_ms);
    child.kill();
  }, max_run_ms);
  const timed_detail = adapter.events.timed_detail;
  if (!recovery_log && !timed_detail) child.stdout.on('data', chunk => task.on_output(log_path, chunk));
  child.stderr.setEncoding('utf8');
  if (adapter.stderr_line) {
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', line => adapter.stderr_line(state, line));
  }
  // Stops the process without marking it stopped by the runner, so a restart is still allowed.
  const own_kill = child.kill.bind(child);
  // Plain text output (stderr, and stdout lines that are not JSON) goes to the adapter's `on_stderr`.
  const watch_text = text => {
    adapter.on_stderr?.(state, text);
    // `abandon`: the adapter saw the CLI wait before any turn for something no one does headless (a sign-in prompt).
    if (state.abandon && !state.error) { state.error = state.abandon; state.not_started = true; own_kill(); }
  };
  child.stderr.on('data', chunk => {
    watch_text(state.diagnostic + chunk);
    state.diagnostic = (state.diagnostic + chunk).slice(-CLI_DIAGNOSTIC_CHARS).trim();
    task.on_output(log_path, recovery_log ? `${JSON.stringify({ type: 'codiscuss.stderr', text: chunk })}\n` : chunk);
  });
  lines.on('line', line => {
    if (!line.trim()) return;
    // A diagnostic can arrive between stdout chunks, so log complete lines for read-only recovery.
    if (recovery_log && !timed_detail) task.on_output(log_path, `${line}\n`);
    let event;
    try { event = JSON.parse(line); }
    catch { if (timed_detail) task.on_output(log_path, line + '\n'); state.diagnostic = 'CLI 输出中存在无效 JSON，详情见本机日志'; adapter.stderr_line?.(state, line); watch_text(line); return; }
    if (timed_detail) task.on_output(log_path, JSON.stringify({ ...event, observed_at: new Date().toISOString() }) + '\n');
    trace_cli_event(event, task);
    const phase = adapter.events.phase(event);
    if (phase) task.on_activity?.(phase, adapter.events.tool(event), adapter.events.call?.(event));
    const note = adapter.events.note(event, state.responses);
    if (note) task.on_note?.(note);
    report_edits(adapter, event, task, state.pending_edits);
    try { adapter.lifecycle(state, event, task, session_id => bind_cli_session(state, session_id, task)); }
    catch (error) { state.error = error.message; child.kill(); }
  });
  child.once('close', (code, signal) => {
    clearTimeout(state.finish_timer);
    clearTimeout(state.limit_timer);
    task.on_trace?.('cli_closed', { code, signal, killed_after_completed: Boolean(state.finished) });
    if (!state.spawned) return;
    if (state.denials.length) task.on_denials?.(state.denials);
    const error = cli_exit_error(adapter, state, code, signal);
    // The adapter's classification of the failure (`quota` with when it resets); a lasting one is never started again,
    // unless the adapter marks it `restartable` (it may be passing), and is reported once the restarts are used up.
    const { restartable, ...failure } = error ? adapter.failure_class?.(error, state) || {} : {};
    if (error && state.not_started && !state.stopped && (!failure.failure_class || restartable) && restart?.()) return;
    // `not_started`: the adapter saw the CLI fail before any turn ran, so the runner may deliver the same task again.
    if (error) task.on_failure(error, { not_started: Boolean(state.not_started) && !failure.failure_class,
      ...(failure.failure_class ? { retryable: false } : {}), ...failure });
    else task.on_exit?.(state.denial);
  });
  return state;
}

/** Start one headless CLI turn as the adapter describes it; resolves once the process runs. */
export async function cli_delivery(adapter, config, binding, task, spawn_process, user_home) {
  if (binding.session_id) {
    try { bind_access(task.access_path, binding.session_id); }
    catch (error) { throw not_sent(error); }
  }
  let invocation;
  try { invocation = adapter.invocation(config, binding, task, user_home); }
  catch (error) { throw not_sent(error); }
  if (invocation.check) {
    task.on_trace?.('permission_check_start');
    await invocation.check(spawn_process);
    task.on_trace?.('permission_check_done');
  }
  if (task.before_model_start) {
    try { await task.before_model_start(); }
    catch (error) { throw not_sent(error); }
  }
  if (invocation.on_session) {
    const on_binding = task.on_binding;
    task = { ...task, on_binding: session_id => { invocation.on_session(session_id); on_binding(session_id); } };
  }
  let restarts = 0;
  // The process an interjection goes to: the first one, or the one a restart started in its place.
  let current;
  // A CLI that failed before any turn ran (agy's startup eligibility check on a dropped connection) starts again at
  // once, since nothing was done; a process the runner stopped is never restarted.
  const restart = () => {
    if (restarts >= CLI_START_RETRIES) return false;
    restarts += 1;
    task.on_trace?.('cli_restart', { attempt: restarts });
    task.on_diagnostic?.({ retry: { layer: 'adapter', state: 'started', attempt: restarts } });
    let launched;
    try { launched = launch(); }
    catch (error) { task.on_failure(error.message, { not_started: error.delivery_status === 'not_sent', retryable: error.delivery_status === 'not_sent' }); return true; }
    current = launched;
    launched.child.once('spawn', () => { launched.state.spawned = true; launched.send(); });
    launched.child.once('error', error => task.on_failure(error.message, { not_started: !launched.state.spawned }));
    return true;
  };
  const launch = () => {
    let child;
    try { child = spawn_process(invocation.executable || config.executable, invocation.args, {
      cwd: launch_directory(config, task), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...soffice_env(invocation.env ?? process.env), DISCUSS_ACCESS_FILE: task.access_path },
    }); } catch (error) { throw not_sent(error); }
    tree_killable(child);
    let state;
    try {
      state = monitor_cli(adapter, child, binding, task, restart);
      const kill = child.kill;
      child.kill = (...args) => { state.stopped = true; return kill(...args); };
      task.on_process(child);
    } catch (error) {
      // The child may already have read argv; stop its tree even if it never reached the runner's registry.
      child.once('error', () => {});
      try { child.kill(); } catch { /* Preserve the setup failure. */ }
      throw error;
    }
    const send = () => {
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') task.on_failure(error.message); });
      if (invocation.steer) child.stdin.write(invocation.input);
      else child.stdin.end(invocation.input);
      task.on_trace?.('prompt_sent');
    };
    return { child, state, send };
  };
  const first = launch();
  current = first;
  const { child, state } = first;
  await new Promise((resolve_spawn, reject) => {
    child.once('spawn', () => { state.spawned = true; task.on_trace?.('cli_spawned'); resolve_spawn(); });
    child.once('error', error => state.spawned ? task.on_failure(error.message) : reject(not_sent(error)));
  });
  first.send();
  const steer = invocation.steer && ((text, id) => steer_cli(current, invocation, task, text, id));
  return { session_id: state.session_id, status: 'accepted', capabilities: adapter_capabilities(adapter.id).delivery, ...(steer ? { steer } : {}) };
}

/**
 * Pass one interjection into a running CLI turn as the adapter's stdin line, and mark it in the log so the execution's
 * details show it where it happened. False when the turn already ended or the process is gone.
 */
function steer_cli({ child, state }, invocation, task, text, id) {
  if (state.completed || state.stopped || state.error || child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) return false;
  child.stdin.write(invocation.steer(text, id));
  task.on_output(state.log_path, `${JSON.stringify({ type: 'codiscuss.interjection', text })}\n`);
  return true;
}
