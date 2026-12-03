/** DeepSeek Harness: one native headless turn per process, with persisted session IDs. */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { t } from '../i18n.mjs';
import { cli_delivery } from './cli.mjs';

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const AUTH_ERRORS = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH']);
// @deepseek-ai/dsh 0.2.2-rc.3 package.json engines.node.
const MIN_NPM_NODE = [24, 9, 0];

/** Run the official npm entry on Windows without interpreting the shim or task through cmd.exe. */
function launch_command(executable, args) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) return { args };
  const entry = join(dirname(executable), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!existsSync(entry)) throw new Error(t('找不到 dsh.cmd 对应的官方 npm 入口，请重新安装 @deepseek-ai/dsh'));
  const version = process.versions.node;
  const [major, minor] = version.split('.').map(Number);
  const [min_major, min_minor] = MIN_NPM_NODE;
  if (major < min_major || (major === min_major && minor < min_minor))
    throw new Error(t('DeepSeek Harness 需要 Node.js {minimum} 或更新版本，当前共议使用的是 {version}', { minimum: MIN_NPM_NODE.join('.'), version }));
  return { executable: process.execPath, args: [entry, ...args] };
}

/** Grant only the tested permission preset. Carry prompt text verbatim over stdin. */
function invocation(config, binding, task) {
  if (config.project_access !== 'full') throw new Error(t('DeepSeek Harness 需要显式选择全放开权限'));
  const args = ['--profile', 'headless', '--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never'];
  if (binding.session_id) {
    if (!SESSION_ID.test(binding.session_id)) throw new Error(t('DeepSeek Harness 会话 ID 无效'));
    args.push('--session-id', binding.session_id);
  }
  return { ...launch_command(config.executable, [...args, '-']), input: task.prompt };
}

/** Bind the opening session and trust only its successful final event for auto-capture. */
function lifecycle(state, event, task, bind) {
  if (state.stopped || state.error) return;
  if (event.type === 'session') {
    if (state.initialized || typeof event.sessionId !== 'string' || !SESSION_ID.test(event.sessionId)
      || (state.session_id && state.session_id !== event.sessionId))
      throw new Error(t('DeepSeek Harness 未确认预期的会话 ID'));
    bind(event.sessionId);
  } else if (event.type === 'error') {
    state.error = event.message || t('DeepSeek Harness 执行失败');
  } else if (event.type === 'final') {
    if (state.completed || !state.initialized || event.sessionId !== state.session_id)
      throw new Error(t('DeepSeek Harness 未确认预期的会话 ID'));
    if (event.reason?.kind !== 'completed' || typeof event.text !== 'string') {
      const error = event.reason?.error;
      state.dsh_code = error?.code;
      state.error = error?.message || t('DeepSeek Harness 回合未正常结束（{reason}）', { reason: event.reason?.kind || 'unknown' });
      return;
    }
    state.completed = true;
    if (event.text.trim()) task.on_note?.(event.text);
  }
}

/** Map native progress and correlate tool result cards by their call ID. */
const events = {
  timed_detail: true,
  phase: event => event.type === 'tool_call' ? (event.tool === 'pwsh' || event.tool === 'bash' ? 'command' : 'tool')
    : event.type === 'status' && event.phase === 'step_start' ? 'thinking'
    : ({ thinking: 'thinking', text: 'writing' }[event.type] || ''),
  tool: event => event.type === 'tool_call' ? event.tool || '' : '',
  note: () => '',
  detail(event) {
    if (['text', 'thinking'].includes(event.type) && typeof event.text === 'string')
      return [{ kind: event.type === 'text' ? 'message' : 'thinking', body: event.text }];
    if (event.type === 'tool_call' && event.callId) {
      const kind = events.phase(event);
      return [{ id: event.callId, kind, title: kind === 'command' ? event.input?.command || event.tool : event.tool, state: 'running' }];
    }
    if (event.type === 'tool_result' && event.callId)
      return [{ id: event.callId, state: event.status === 'error' ? 'failed' : 'done', body: event.result || '' }];
    if (event.type === 'error' || (event.type === 'final' && event.reason?.kind === 'error'))
      return [{ kind: 'error', body: event.message || event.reason?.error?.message || '' }];
    return [];
  },
};

/** Classify stable provider errors. Upstream-server failures use the ordinary execution failure path. */
function failure_class(_reason, state) {
  if (AUTH_ERRORS.has(state.dsh_code)) return { failure_class: 'auth' };
  if (state.dsh_code === 'RATE_LIMIT') return { failure_class: 'quota' };
  return {};
}

/** Deliver using the shared process lifecycle and Windows process-tree stop. */
function deliver(config, binding, task, spawn_process) {
  let final_text;
  return cli_delivery(deepseek_harness, config, binding, {
    ...task,
    on_note: text => { final_text = text; },
    on_exit: denial => {
      if (final_text) task.on_note?.(final_text);
      task.on_exit?.(denial);
    },
  }, spawn_process);
}

export const deepseek_harness = { id: 'deepseek_harness', deliver, invocation, lifecycle, events, failure_class };
