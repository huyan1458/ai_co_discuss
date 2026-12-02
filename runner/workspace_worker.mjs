import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parentPort, threadId, Worker, workerData } from 'node:worker_threads';

import { commit_execution_checkpoint, inspect_checkpoint_root, prepare_checkpoint_base } from './file_checkpoint.mjs';
import { capture_base, changed_between, cwd_key, edited_changes, file_diffs, workspace_snapshot } from './file_diff.mjs';

const WORKER_ROLE = 'codiscuss-workspace';
const MAX_CHANGES = 200;
const BUDGET_BLOCK_BYTES = 1024 * 1024;
const BUDGET_BLOCKS = 512;
const budget_slots = workerData?.role === WORKER_ROLE ? workerData.slots
  : new Int32Array(new SharedArrayBuffer(BUDGET_BLOCKS * Int32Array.BYTES_PER_ELEMENT));
const workers = new Map();
const owners = new Map();
const commits = new Map();
const terminations = new Set();
let closing;
let request_id = 0;

// Each slot identifies its owner in one atomic operation, so a worker can die at any point during a claim.
class WorkspaceBudget {
  #blocks = [];
  #bytes = 0;

  #trim_blocks(count) {
    while (this.#blocks.length > count) Atomics.store(budget_slots, this.#blocks.pop(), 0);
  }

  #reserve(bytes) {
    const prior = this.#blocks.length;
    const required = Math.ceil((this.#bytes + bytes) / BUDGET_BLOCK_BYTES);
    for (let slot = 0; slot < budget_slots.length && this.#blocks.length < required; slot++) {
      if (Atomics.compareExchange(budget_slots, slot, 0, threadId) === 0) this.#blocks.push(slot);
    }
    if (this.#blocks.length < required) {
      this.#trim_blocks(prior);
      throw Object.assign(new Error('Workspace baseline budget exhausted'), { reason: 'baseline_quota' });
    }
    this.#bytes += bytes;
  }

  /** Create a ledger for a single capture branch so it can be discarded independently. */
  branch() {
    let held = 0;
    const release = bytes => {
      held -= bytes;
      this.#bytes -= bytes;
      this.#trim_blocks(Math.ceil(this.#bytes / BUDGET_BLOCK_BYTES));
    };
    return { reserve: bytes => { this.#reserve(bytes); held += bytes; }, release, clear: () => release(held) };
  }
}

function capture_tree({ directory, writable, checkpoint }, budget) {
  if (!directory || !writable) return { directory };
  const diff_budget = budget.branch(), checkpoint_budget = budget.branch();
  const checkpoint_location = checkpoint ? inspect_checkpoint_root(directory) : null;
  let before, base, checkpoint_base, diff_reason, checkpoint_reason;
  try {
    before = workspace_snapshot(directory);
    base = capture_base(directory, before, diff_budget);
  } catch (error) {
    before = null;
    diff_budget.clear();
    diff_reason = error.reason || 'unavailable';
  }
  if (checkpoint) {
    try { checkpoint_base = prepare_checkpoint_base(directory, checkpoint_budget); }
    catch (error) {
      checkpoint_budget.clear();
      checkpoint_reason = ['scan_limit', 'baseline_quota'].includes(error.reason) ? error.reason : 'unavailable';
    }
  }
  if (!before && checkpoint_reason === 'scan_limit') diff_reason ||= 'scan_limit';
  return { directory, before, base, checkpoint_base, checkpoint_location, diff_reason, checkpoint_reason,
    release: () => { diff_budget.clear(); checkpoint_budget.clear(); } };
}

function release_tree(tree) {
  if (!tree?.release) return;
  tree.before = tree.base = tree.checkpoint_base = null;
  tree.release();
}

function release_trees(trees) {
  for (const tree of trees.values()) release_tree(tree);
}

function capture_state(handles, { roots }, budget) {
  const trees = new Map();
  try {
    for (const root of roots) {
      release_tree(trees.get(root.key));
      trees.set(root.key, capture_tree(root, budget));
    }
    const value = { handle: randomUUID(), roots: capture_metadata(trees) };
    handles.set(value.handle, trees);
    return value;
  } catch (error) {
    release_trees(trees);
    throw error;
  }
}

function capture_metadata(trees) {
  return Object.fromEntries([...trees].map(([key, tree]) => {
    const { directory, before, checkpoint_base, checkpoint_location, diff_reason, checkpoint_reason } = tree;
    const checkpoint_root = checkpoint_base
      ? { root: checkpoint_base.root, stat: { dev: checkpoint_base.stat.dev, ino: checkpoint_base.stat.ino } }
      : null;
    return [key, { directory, has_before: Boolean(before), checkpoint_root,
      ...(diff_reason ? { diff_reason } : {}), ...(checkpoint_reason ? { checkpoint_reason, checkpoint_location } : {}) }];
  }));
}

const path_key = path => process.platform === 'win32' ? path.toLowerCase() : path;

/** Normalize explicit edits into the same room paths as Git, without accepting paths outside the root. */
function overlap_paths(directory, prefix, paths) {
  if (!directory) return [];
  return paths.flatMap(path => {
    if (typeof path !== 'string' || !path) return [];
    const name = relative(directory, resolve(directory, path));
    if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) return [];
    return [prefix + name.split(sep).join('/')];
  });
}

function observed_tree(tree, prefix, overlaps, key) {
  let after, diff_reason = tree?.diff_reason;
  if (tree?.before) {
    try {
      after = workspace_snapshot(tree.directory);
      if (!after) diff_reason = 'unavailable';
    } catch (error) { diff_reason = error.reason || 'unavailable'; }
  }
  const paths = after ? changed_between(tree.before, after).map(path => prefix + path) : [];
  const tainted = overlap_paths(tree?.directory, prefix, overlaps);
  const seen = new Set(paths.map(path_key));
  for (const path of tainted) {
    const key = path_key(path);
    if (!seen.has(key)) { paths.push(path); seen.add(key); }
  }
  return { tree, prefix, observed: Boolean(after), paths, tainted, key, diff_reason };
}

function collect_diffs(observations, edited) {
  return observations.flatMap(({ tree, prefix, paths, observed }) => {
    if (!observed) return [];
    const names = edited.filter(path => prefix ? path.startsWith(prefix) : paths.includes(path))
      .map(path => path.slice(prefix.length));
    try {
      return file_diffs(tree.directory, names, tree.base).map(item => ({ ...item, path: prefix + item.path }));
    } catch { return []; } // A card can still list the names if patches are unavailable.
  });
}

function diff_state(trees, { main_key = trees.keys().next().value, extra_keys = [], edited, tainted = {},
  provisional = false, diagnostics }) {
  const main = trees.get(main_key);
  const overlaps_for = key => Object.hasOwn(tainted, key) ? tainted[key] : [];
  const observations = [observed_tree(main, '', overlaps_for(main_key), main_key), ...extra_keys.flatMap(spec => {
    const key = typeof spec === 'string' ? spec : spec.key;
    const tree = trees.get(key);
    return tree ? [observed_tree(tree, spec.prefix ?? (cwd_key(tree.directory) + '/'), overlaps_for(key), key)] : [];
  })];
  const issues = observations.flatMap(({ key, diff_reason }) => diff_reason ? [{ root: key, operation: 'diff', reason: diff_reason }] : []);
  const evidence = { ...diagnostics };
  if (issues.length) {
    const by_issue = new Map([...(diagnostics?.workspace_issues ?? []), ...issues]
      .map(issue => [JSON.stringify([issue.root, issue.operation, issue.reason]), issue]));
    evidence.workspace_issues = [...by_issue.values()];
  }
  const overlaps = new Set(observations.flatMap(item => item.tainted.map(path_key)));
  if (!overlaps.size && !observations.some(item => item.observed)) return evidence.workspace_issues?.length ? { diagnostics: evidence } : null;
  const all = observations.flatMap(item => item.paths);
  const observed = [...new Set(all)];
  const attributed = new Set(edited_changes(observed, edited ?? [], main?.directory));
  for (const path of observed) if (overlaps.has(path_key(path))) attributed.add(path);
  const changes = [...attributed, ...observed.filter(path => !attributed.has(path))].slice(0, MAX_CHANGES);
  const tracked = edited != null || overlaps.size > 0;
  const owned = changes.filter(path => attributed.has(path));
  const diffs = collect_diffs(observations, owned.filter(path => !overlaps.has(path_key(path))));
  return { changes, ...(tracked ? { edited: owned } : {}), ...(diffs.length ? { diffs } : {}),
    diagnostics: { ...evidence, file_attribution: { tracked, provisional, omitted: all.length - changes.length } } };
}

function commit_state(trees, { checkpoints_dir, room, execution_id, roots }) {
  const attributed = roots.map(({ key, edited, observed, tainted, directory, location, reason }) => {
    const tree = trees?.get(key);
    return tree?.checkpoint_base ? { base: tree.checkpoint_base, edited, observed: observed && new Map(observed), tainted }
      : { directory: directory ?? tree?.directory, location: location ?? tree?.checkpoint_location, edited,
        reason: tree?.checkpoint_reason || reason || (trees ? 'baseline_unavailable' : 'workspace_handle_unavailable') };
  });
  try {
    const manifest = commit_execution_checkpoint(checkpoints_dir, room, execution_id, attributed);
    return { committed: true, manifest };
  } catch (error) { return { committed: false, reason: error.reason || error.code || 'io_error' }; }
}

function run_worker(port) {
  const handles = new Map();
  const budget = new WorkspaceBudget();
  // Synchronous handlers drain the MessagePort in FIFO order, so discard runs after already queued work.
  port.on('message', ({ id, op, input }) => {
    let value;
    try {
      value = process_request(op, input, handles, budget);
      port.postMessage({ id, value });
    } catch (error) {
      if (op === 'capture' && value) discard_state(handles, value.handle);
      port.postMessage({ id, error: error.message });
    }
  });
}

function discard_state(handles, handle) {
  const trees = handles.get(handle);
  handles.delete(handle);
  if (trees) release_trees(trees);
}

function process_request(op, input, handles, budget) {
  if (op === 'capture') return capture_state(handles, input, budget);
  if (op === 'discard') return discard_state(handles, input);
  const trees = handles.get(input.handle);
  if (op === 'commit') return commit_state(trees, input);
  if (!trees) throw new Error('Workspace handle unavailable');
  if (op === 'diff') return diff_state(trees, input);
  throw new Error('Unknown workspace request');
}

function fail_worker(state, error) {
  if (workers.get(state.room) === state) workers.delete(state.room);
  for (const handle of state.handles) owners.delete(handle);
  state.handles.clear();
  for (const { reject } of state.pending.values()) reject(error);
  state.pending.clear();
}

function start_worker(room) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { role: WORKER_ROLE, slots: budget_slots } });
  const owner = worker.threadId;
  const state = { room, worker, pending: new Map(), handles: new Set(), captures: 0 };
  worker.on('message', ({ id, value, error }) => {
    const pending = state.pending.get(id);
    if (!pending) return;
    state.pending.delete(id);
    if (!state.pending.size) worker.unref();
    if (error !== undefined) pending.reject(new Error(error));
    else pending.resolve(value);
  });
  worker.on('error', error => {
    fail_worker(state, new Error('Workspace worker failed: ' + error.message, { cause: error }));
    terminate_worker(state);
  });
  worker.on('exit', code => {
    // A rejected request or an error event can arrive before the worker has stopped using its blocks.
    for (let slot = 0; slot < budget_slots.length; slot++) Atomics.compareExchange(budget_slots, slot, owner, 0);
    fail_worker(state, new Error('Workspace worker exited with code ' + code));
  });
  worker.unref();
  return state;
}

function room_worker(room) {
  if (!workers.has(room)) workers.set(room, start_worker(room));
  return workers.get(room);
}

function retire_worker(state) {
  if (workers.get(state.room) !== state || state.handles.size || state.captures || state.pending.size) return;
  workers.delete(state.room);
  terminate_worker(state);
}

function terminate_worker(state) {
  if (state.termination) return;
  const done = state.termination = state.worker.terminate().then(() => undefined);
  terminations.add(done);
  done.then(() => terminations.delete(done), () => terminations.delete(done));
}

function request(state, op, input, signal) {
  const id = ++request_id;
  const abort = () => {
    if (workers.get(state.room) !== state || !state.pending.has(id)) return;
    fail_worker(state, signal.reason);
    terminate_worker(state);
  };
  const response = new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    signal?.addEventListener('abort', abort, { once: true });
    state.worker.ref(); // An awaited request can finish even when it is the only live work.
    try { state.worker.postMessage({ id, op, input }); }
    catch (error) {
      state.pending.delete(id);
      if (!state.pending.size) state.worker.unref();
      reject(error);
    }
  });
  return signal ? response.finally(() => signal.removeEventListener('abort', abort)) : response;
}

/** Capture baselines. Aborting an outstanding capture retires the worker that owns that request. */
export async function capture_workspace({ roots, room = '', signal }) {
  signal?.throwIfAborted();
  if (closing) throw new Error('Workspace worker closed');
  const state = room_worker(room);
  state.captures++;
  try {
    const value = await request(state, 'capture', { roots }, signal);
    if (workers.get(room) !== state) throw new Error('Workspace worker closed');
    owners.set(value.handle, state);
    state.handles.add(value.handle);
    return value;
  } finally {
    state.captures--;
    retire_worker(state);
  }
}

/** Read a diff without consuming its baseline. tainted maps root keys to relative or absolute edited paths. */
export async function diff_workspace(input) {
  const state = owners.get(input.handle);
  if (!state) throw new Error('Workspace handle unavailable');
  return request(state, 'diff', input);
}

async function commit_with_recovery(state, input) {
  if (state) {
    try { return await request(state, 'commit', input); }
    catch (error) { if (workers.get(state.room) === state) throw error; }
  }
  if (closing) return { committed: false, reason: 'workspace_handle_unavailable' };
  const replacement = room_worker(state?.room ?? input.workspace_room ?? input.room);
  // The old worker may have published the checkpoint before losing its reply. Publishing is idempotent.
  try { return await request(replacement, 'commit', { ...input, handle: null }); }
  finally { retire_worker(replacement); }
}

/** Share a checkpoint write and record unavailable roots if the baseline worker has been lost. */
export function commit_workspace_checkpoint(input) {
  const state = owners.get(input.handle);
  const directory = resolve(input.checkpoints_dir, String(input.room));
  const key = JSON.stringify([process.platform === 'win32' ? directory.toLowerCase() : directory, input.execution_id]);
  if (commits.has(key)) return commits.get(key);
  const commit = commit_with_recovery(state, input).finally(() => commits.delete(key));
  commits.set(key, commit);
  return commit;
}

/** Drop a handle after work already queued for it, or do nothing if it no longer exists. */
export async function discard_workspace(handle) {
  const state = owners.get(handle);
  if (!state) return;
  owners.delete(handle);
  try { await request(state, 'discard', handle); }
  catch { /* Terminating the worker already released its handles. */ }
  finally {
    state.handles.delete(handle);
    retire_worker(state);
  }
}

/** Close every room's worker and wait for its budget blocks to be released. */
export function close_workspace_worker() {
  if (closing) return closing;
  for (const state of workers.values()) {
    fail_worker(state, new Error('Workspace worker closed'));
    terminate_worker(state);
  }
  const finished = Promise.allSettled(terminations).then(() => undefined).finally(() => {
    if (closing === finished) closing = undefined;
  });
  closing = finished;
  return finished;
}

if (parentPort && workerData?.role === WORKER_ROLE) run_worker(parentPort);
