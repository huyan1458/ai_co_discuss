import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

import { rollout_desktop, scan_observation, scan_recovery, scan_turns } from './codex_rollout.mjs';

const operations = { desktop: rollout_desktop, observe: scan_observation, recover: scan_recovery, turns: scan_turns };
const worker_role = 'codiscuss-rollout';
let active, closing;

if (!isMainThread && workerData === worker_role) {
  parentPort.on('message', ({ id, operation, args }) => {
    try { parentPort.postMessage({ id, value: operations[operation](...args) }); }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
  });
}

function finish_worker(state, error) {
  if (active === state) active = null;
  for (const { reject } of state.pending.values()) reject(error);
  state.pending.clear();
}

function start_worker() {
  const thread = new Worker(new URL(import.meta.url), {
    workerData: worker_role,
    execArgv: [],
  });
  const state = { thread, pending: new Map(), next_id: 0 };
  thread.on('message', ({ id, value, error }) => {
    const request = state.pending.get(id);
    if (!request) return;
    state.pending.delete(id);
    if (!state.pending.size) thread.unref();
    if (error !== undefined) request.reject(new Error(error));
    else request.resolve(value);
  });
  thread.once('error', error => finish_worker(state, error));
  thread.once('exit', code => finish_worker(state, new Error('Log worker exited (' + code + ')')));
  thread.unref();
  return state;
}

/** Send only paths, small options and results across threads. An idle worker does not keep Node alive. */
export async function log_scan(operation, ...args) {
  if (closing) await closing;
  const state = active ||= start_worker();
  return new Promise((resolve, reject) => {
    const id = ++state.next_id;
    state.pending.set(id, { resolve, reject });
    state.thread.ref();
    try { state.thread.postMessage({ id, operation, args }); }
    catch (error) {
      state.pending.delete(id);
      if (!state.pending.size) state.thread.unref();
      reject(error);
    }
  });
}

/** Stop the current worker and reject in-flight scans. Repeated calls await the same shutdown. */
export async function close_log_worker() {
  if (closing) return closing;
  if (!active) return;
  const state = active;
  finish_worker(state, new Error('Log worker closed'));
  closing = state.thread.terminate().then(() => {}, () => {}).finally(() => { closing = null; });
  return closing;
}

