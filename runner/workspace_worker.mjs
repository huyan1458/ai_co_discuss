import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parentPort, Worker, workerData } from 'node:worker_threads';

import { commit_execution_checkpoint, prepare_checkpoint_base } from './file_checkpoint.mjs';
import { capture_base, changed_between, cwd_key, edited_changes, file_diffs, workspace_snapshot } from './file_diff.mjs';

const WORKER_ROLE = 'codiscuss-workspace';
const MAX_CHANGES = 200;
let active;
let closing;
let request_id = 0;

function capture_tree({ directory, writable, checkpoint }) {
  const before = writable ? workspace_snapshot(directory) : null;
  let checkpoint_base;
  if (directory && writable && checkpoint) {
    try { checkpoint_base = prepare_checkpoint_base(directory); } catch { /* No safe baseline. */ }
  }
  return { directory, before, base: capture_base(directory, before), checkpoint_base };
}

function capture_state(handles, { roots }) {
  const trees = new Map(roots.map(root => [root.key, capture_tree(root)]));
  const metadata = Object.fromEntries([...trees].map(([key, { directory, before, checkpoint_base }]) => {
    const checkpoint_root = checkpoint_base
      ? { root: checkpoint_base.root, stat: { dev: checkpoint_base.stat.dev, ino: checkpoint_base.stat.ino } }
      : null;
    return [key, { directory, has_before: Boolean(before), checkpoint_root }];
  }));
  const handle = randomUUID();
  handles.set(handle, trees);
  return { handle, roots: metadata };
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

function observed_tree(tree, prefix, overlaps) {
  const after = tree?.before ? workspace_snapshot(tree.directory) : null;
  const paths = after ? changed_between(tree.before, after).map(path => prefix + path) : [];
  const tainted = overlap_paths(tree?.directory, prefix, overlaps);
  const seen = new Set(paths.map(path_key));
  for (const path of tainted) {
    const key = path_key(path);
    if (!seen.has(key)) { paths.push(path); seen.add(key); }
  }
  return { tree, prefix, observed: Boolean(after), paths, tainted };
}

function collect_diffs(observations, edited) {
  return observations.flatMap(({ tree, prefix, paths }) => {
    if (!tree) return [];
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
  const observations = [observed_tree(main, '', overlaps_for(main_key)), ...extra_keys.flatMap(spec => {
    const key = typeof spec === 'string' ? spec : spec.key;
    const tree = trees.get(key);
    return tree ? [observed_tree(tree, spec.prefix ?? (cwd_key(tree.directory) + '/'), overlaps_for(key))] : [];
  })];
  const overlaps = new Set(observations.flatMap(item => item.tainted.map(path_key)));
  if (!overlaps.size && !observations.some(item => item.observed)) return null;
  const all = observations.flatMap(item => item.paths);
  const observed = [...new Set(all)];
  const attributed = new Set(edited_changes(observed, edited ?? [], main?.directory));
  for (const path of observed) if (overlaps.has(path_key(path))) attributed.add(path);
  const changes = [...attributed, ...observed.filter(path => !attributed.has(path))].slice(0, MAX_CHANGES);
  const tracked = edited != null || overlaps.size > 0;
  const owned = changes.filter(path => attributed.has(path));
  const diffs = collect_diffs(observations, owned.filter(path => !overlaps.has(path_key(path))));
  return { changes, ...(tracked ? { edited: owned } : {}), ...(diffs.length ? { diffs } : {}),
    diagnostics: { ...diagnostics, file_attribution: { tracked, provisional, omitted: all.length - changes.length } } };
}

function commit_state(trees, { checkpoints_dir, room, execution_id, roots }) {
  const attributed = roots.map(({ key, edited, observed, tainted }) => ({
    base: trees.get(key)?.checkpoint_base, edited, observed: observed && new Map(observed), tainted,
  }));
  if (attributed.some(item => !item.base)) return { committed: false, reason: 'baseline_unavailable' };
  try {
    const manifest = commit_execution_checkpoint(checkpoints_dir, room, execution_id, attributed);
    return { committed: true, manifest };
  } catch (error) { return { committed: false, reason: error.reason || error.code || 'io_error' }; }
}

function run_worker(port) {
  const handles = new Map();
  // Synchronous handlers drain the MessagePort in FIFO order, so discard runs after already queued work.
  port.on('message', ({ id, op, input }) => {
    try {
      const value = process_request(op, input, handles);
      port.postMessage({ id, value });
    } catch (error) { port.postMessage({ id, error: error.message }); }
  });
}

function process_request(op, input, handles) {
  if (op === 'capture') return capture_state(handles, input);
  if (op === 'discard') { handles.delete(input); return; }
  const trees = handles.get(input.handle);
  if (!trees) {
    if (op === 'commit') return { committed: false, reason: 'workspace_handle_unavailable' };
    throw new Error('Workspace handle unavailable');
  }
  if (op === 'diff') return diff_state(trees, input);
  if (op === 'commit') return commit_state(trees, input);
  throw new Error('Unknown workspace request');
}

function fail_worker(state, error) {
  if (active === state) active = undefined;
  for (const { reject } of state.pending.values()) reject(error);
  state.pending.clear();
}

function start_worker() {
  const worker = new Worker(new URL(import.meta.url), { workerData: WORKER_ROLE });
  const state = { worker, pending: new Map(), commits: new Map() };
  worker.on('message', ({ id, value, error }) => {
    const pending = state.pending.get(id);
    if (!pending) return;
    state.pending.delete(id);
    if (!state.pending.size) worker.unref();
    if (error !== undefined) pending.reject(new Error(error));
    else pending.resolve(value);
  });
  worker.on('error', error => fail_worker(state, new Error('Workspace worker failed: ' + error.message, { cause: error })));
  worker.on('exit', code => fail_worker(state, new Error('Workspace worker exited with code ' + code)));
  worker.unref();
  return state;
}

function request(state, op, input) {
  return new Promise((resolve, reject) => {
    const id = ++request_id;
    state.pending.set(id, { resolve, reject });
    state.worker.ref(); // An awaited request can finish even when it is the only live work.
    try { state.worker.postMessage({ id, op, input }); }
    catch (error) {
      state.pending.delete(id);
      if (!state.pending.size) state.worker.unref();
      reject(error);
    }
  });
}

/** Capture baselines on the worker and return only a handle and per-root observation metadata. */
export async function capture_workspace({ roots }) {
  if (closing) await closing;
  return request(active ??= start_worker(), 'capture', { roots });
}

/** Read a diff without consuming its baseline. tainted maps root keys to relative or absolute edited paths. */
export async function diff_workspace(input) {
  if (!active) throw new Error('Workspace handle unavailable');
  return request(active, 'diff', input);
}

/** Share an in-flight checkpoint for the same destination, without consuming its baseline. */
export function commit_workspace_checkpoint(input) {
  if (!active) return Promise.resolve({ committed: false, reason: 'workspace_handle_unavailable' });
  const { commits } = active;
  const directory = resolve(input.checkpoints_dir, String(input.room));
  const key = JSON.stringify([process.platform === 'win32' ? directory.toLowerCase() : directory, input.execution_id]);
  if (commits.has(key)) return commits.get(key);
  const commit = request(active, 'commit', input).finally(() => commits.delete(key));
  commits.set(key, commit);
  return commit;
}

/** Drop a handle after work already queued for it, or do nothing if it no longer exists. */
export async function discard_workspace(handle) {
  try { if (active) await request(active, 'discard', handle); }
  catch { /* Terminating the worker already released its handles. */ }
}

/** Close the current worker, rejecting pending work whose result was not received. */
export function close_workspace_worker() {
  if (!active) return closing ?? Promise.resolve();
  const state = active;
  fail_worker(state, new Error('Workspace worker closed'));
  const finished = state.worker.terminate().then(() => undefined).finally(() => {
    if (closing === finished) closing = undefined;
  });
  closing = finished;
  return finished;
}

if (parentPort && workerData === WORKER_ROLE) run_worker(parentPort);
