import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROOM_BYTES = 200 * 1024 * 1024;
const MAX_ROOM_CHECKPOINTS = 50;
const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const WINDOWS = process.platform === 'win32';
const MANIFEST = 'manifest.json';
const SHA256 = /^[a-f0-9]{64}$/;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const path_key = path => WINDOWS ? path.toLowerCase() : path;
const failed = reason => Object.assign(new Error(reason), { reason });
const reason_of = error => error.reason ?? 'io_error';

function relative_file(path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || /[\\:\0]/.test(path)) {
    throw failed('outside_root');
  }
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'
      || (WINDOWS && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))) {
    throw failed('outside_root');
  }
  return path;
}

function lstat(file) {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function same_inode(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino;
}

function same_version(left, right) {
  return same_inode(left, right) && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** Inspect each component from the volume root. A link or junction is never followed deliberately. */
function inspect(absolute) {
  const volume = parse(absolute).root;
  const parts = absolute.slice(volume.length).split(sep).filter(Boolean);
  let current = volume, stat = lstat(volume);
  for (const part of parts) {
    if (!stat) return null;
    if (!stat.isDirectory()) throw failed('not_directory');
    current = join(current, part);
    stat = lstat(current);
    if (stat?.isSymbolicLink()) throw failed('symlink');
  }
  return stat;
}

function read_state(file) {
  const stat = inspect(file);
  if (!stat) return { sha: null, stat };
  if (!stat.isFile()) throw failed('not_file');
  if (stat.size >= MAX_FILE_BYTES) throw failed('too_large');
  const descriptor = openSync(file, 'r');
  try {
    if (!same_version(stat, fstatSync(descriptor, { bigint: true }))) throw failed('changed_during_read');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset);
      if (!count) break;
      offset += count;
    }
    if (offset !== bytes.length || !same_version(stat, inspect(file))
        || !same_version(stat, fstatSync(descriptor, { bigint: true }))) throw failed('changed_during_read');
    return { bytes, sha: sha256(bytes), stat };
  } finally { closeSync(descriptor); }
}

function project_path(root, path) {
  const file = join(root, relative_file(path));
  // Windows short-name aliases must not bypass the baseline inventory or the .git exclusion.
  if (WINDOWS) {
    let current = file;
    while (!inspect(current)) {
      const parent = dirname(current);
      if (parent === current) throw failed('root_changed');
      current = parent;
    }
    const canonical = realpathSync.native(current);
    if (path_key(canonical) !== path_key(current)) throw failed('path_alias');
  }
  return file;
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], {
    windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
  return result.status === 0 ? result.stdout : null;
}

function committed_blobs(root) {
  const head = git(root, ['rev-parse', '--verify', 'HEAD'])?.toString('ascii').trim();
  const blobs = new Map();
  if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return { blobs };
  const tree = git(root, ['ls-tree', '-r', '-z', head, '--', '.']);
  for (const entry of tree?.toString('utf8').split('\0') ?? []) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (match) blobs.set(path_key(match[2]), { oid: match[1], ref: `${head}:./${match[2]}` });
  }
  return { blobs, object_hash: head.length === 40 ? 'sha1' : 'sha256' };
}

function file_baseline(base, path, git_base) {
  const { bytes, sha, stat } = read_state(join(base.root, path));
  if (!stat) return null;
  const before = { sha, mode: Number(stat.mode & 0o777n) };
  const blob = git_base.blobs.get(path_key(path));
  if (blob && createHash(git_base.object_hash).update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blob.oid) {
    return { ...before, ref: blob.ref };
  }
  // A clean Git checkout can differ from its blob due to CRLF, working-tree encoding or filters.
  if (base.retained_bytes + bytes.length > MAX_ROOM_BYTES) throw failed('baseline_quota');
  base.retained_bytes += bytes.length;
  return { ...before, bytes };
}

function store_baseline(base, path, git_base) {
  try {
    const before = file_baseline(base, path, git_base);
    if (before) base.entries.set(path_key(path), before);
  } catch (error) { base.entries.set(path_key(path), { reason: reason_of(error) }); }
}

function scan_git_baseline(base, git_base) {
  const visible = git(base.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']);
  const ignored = git(base.root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', '.']);
  if (!visible || !ignored) return false;
  // Keep ignored names/subtrees as unavailable, so an ignore-rule change cannot turn a prior file into an addition.
  for (const nested of ignored.toString('utf8').split('\0')) {
    if (nested) base.entries.set(path_key(nested.replace(/\/$/, '')), { reason: 'ignored_before' });
  }
  for (const path of new Set(visible.toString('utf8').split('\0'))) {
    if (!path) continue;
    if (path.endsWith('/')) {
      base.entries.set(path_key(path.slice(0, -1)), { reason: 'nested_repository' });
      continue;
    }
    try { relative_file(path); } catch { continue; }
    store_baseline(base, path, git_base);
  }
  return true;
}

function scan_baseline(base, directory, git_base) {
  let paths;
  try {
    if (!inspect(join(base.root, directory))?.isDirectory()) throw failed('not_directory');
    paths = readdirSync(join(base.root, directory), { withFileTypes: true });
  } catch (error) {
    base.entries.set(path_key(directory), { reason: reason_of(error) });
    return;
  }
  for (const entry of paths) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    try { relative_file(path); } catch { continue; }
    if (entry.isDirectory()) {
      base.entries.set(path_key(path), { reason: 'not_file', directory: true });
      scan_baseline(base, path, git_base);
    } else store_baseline(base, path, git_base);
  }
}

/** Inspect a writable root without collecting a baseline, for immediate write observations. */
export function inspect_checkpoint_root(directory) {
  if (!directory) return null;
  try {
    const root = resolve(directory), stat = inspect(root);
    return stat?.isDirectory() ? { root, stat: { dev: stat.dev, ino: stat.ino } } : null;
  } catch { return null; }
}

/** Capture one execution's writable root before delivery. The opaque baseline stays in memory until commit. */
export function prepare_checkpoint_base(directory) {
  const root = resolve(directory), stat = inspect(root);
  if (!stat?.isDirectory()) throw failed('not_directory');
  const base = { root, stat, entries: new Map(), retained_bytes: 0 };
  const git_base = committed_blobs(root);
  if (!scan_git_baseline(base, git_base)) scan_baseline(base, '', git_base);
  return base;
}

function before_at(base, path) {
  let parent = dirname(path).split(sep).join('/');
  while (parent !== '.') {
    const ancestor = base.entries.get(path_key(parent));
    if (ancestor && !ancestor.directory) throw failed(ancestor.reason ?? 'not_directory');
    parent = dirname(parent).split(sep).join('/');
  }
  if (base.entries.has('')) throw failed(base.entries.get('').reason);
  const before = base.entries.get(path_key(path));
  if (before?.reason) throw failed(before.reason);
  if (!before) return null;
  const bytes = before.bytes ?? git(base.root, ['show', before.ref]);
  if (!bytes || sha256(bytes) !== before.sha) throw failed('baseline_unavailable');
  return { ...before, bytes };
}

function room_directory(checkpoints, room) {
  if (typeof room !== 'string' || !/^[a-z0-9_-]+$/i.test(room)) throw failed('invalid_room');
  relative_file(room);
  return join(resolve(checkpoints), room);
}

function execution_number(id) {
  if (!Number.isSafeInteger(id) || id < 1) throw failed('invalid_execution');
  return id;
}

/** Capture the bytes visible when an attributed file tool reports completion. */
export function observe_checkpoint_write(base, path) {
  try {
    if (!same_inode(base.stat, inspect(base.root))) return undefined;
    return read_state(project_path(base.root, path)).sha;
  } catch { return undefined; }
}

function put_file(stage, base, path, observed, tainted) {
  if (tainted?.has(path_key(path))) return { path, skipped_reason: 'changed_during_read' };
  try {
    if (!same_inode(base.stat, inspect(base.root))) throw failed('root_changed');
    const file = project_path(base.root, path);
    const before = before_at(base, path), after = read_state(file);
    if (observed && (!observed.has(path) || observed.get(path) !== after.sha)) throw failed('changed_after_edit');
    if ((before?.sha ?? null) === after.sha) return null;
    if (before) {
      const blob = join(stage, `${before.sha}.gz`);
      if (!lstat(blob)) writeFileSync(blob, gzipSync(before.bytes), { flag: 'wx', mode: 0o600 });
    }
    return { path, existed_before: Boolean(before), before_sha256: before?.sha ?? null,
      before_mode: before?.mode ?? null, after_sha256: after.sha };
  } catch (error) { return { path, skipped_reason: reason_of(error) }; }
}

/** Persist attributed edits, recording tainted paths without taking a potentially unsafe baseline. */
function checkpoint_files(stage, { base, edited, observed, tainted }) {
  const excluded = tainted && new Set([...tainted].map(path_key));
  const unique = new Map([...edited].map(path => [path_key(path), path]));
  return [...unique.values()].map(path => put_file(stage, base, path, observed, excluded)).filter(Boolean);
}

/** Persist only attributed edits. Pass [{ base, edited: string[] }] for the execution's writable roots. */
export function commit_execution_checkpoint(checkpoints, room, execution_id, roots) {
  const directory = room_directory(checkpoints, room);
  const destination = join(directory, String(execution_number(execution_id)));
  inspect(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (inspect(destination)) return read_manifest(destination);
  const stage = join(directory, `.${randomUUID()}`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    const manifest = { execution_id, roots: roots.map(item => ({
      root: item.base.root, dev: String(item.base.stat.dev), ino: String(item.base.stat.ino),
      files: checkpoint_files(stage, item),
    })) };
    writeFileSync(join(stage, MANIFEST), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    renameSync(stage, destination);
    prune_room_checkpoints(checkpoints, room);
    return manifest;
  } finally {
    if (inspect(stage)?.isDirectory()) rmSync(stage, { recursive: true, force: true });
  }
}

function read_manifest(directory) {
  const file = join(directory, MANIFEST);
  if (!inspect(file)?.isFile()) throw failed('checkpoint_unavailable');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function prior_blob(directory, entry) {
  if (!entry.existed_before) return null;
  if (!SHA256.test(entry.before_sha256)) throw failed('baseline_unavailable');
  const file = join(directory, `${entry.before_sha256}.gz`);
  if (!inspect(file)?.isFile()) throw failed('baseline_unavailable');
  const bytes = gunzipSync(readFileSync(file), { maxOutputLength: MAX_FILE_BYTES - 1 });
  if (sha256(bytes) !== entry.before_sha256) throw failed('baseline_unavailable');
  return bytes;
}

function verify_root({ root, dev, ino }) {
  const stat = inspect(root);
  if (!stat?.isDirectory() || String(stat.dev) !== dev || String(stat.ino) !== ino) throw failed('root_changed');
}

function confirm_current(file, current, location) {
  verify_root(location);
  const checked = read_state(file);
  if (checked.sha !== current.sha || (current.stat && !same_version(current.stat, checked.stat))) {
    throw failed('modified');
  }
}

function replace_file(location, file, current, bytes, mode) {
  if (bytes === null) {
    if (current.stat) {
      confirm_current(file, current, location);
      unlinkSync(file);
    }
    return;
  }
  const parent = dirname(file);
  if (!inspect(parent)?.isDirectory()) throw failed('missing_parent');
  const temporary = join(parent, `.codiscuss-restore-${randomUUID()}`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(descriptor, bytes);
      fchmodSync(descriptor, mode);
    } finally { closeSync(descriptor); }
    confirm_current(file, current, location);
    renameSync(temporary, file);
  } finally {
    if (inspect(temporary)?.isFile()) unlinkSync(temporary);
  }
}

function restore_chain(chain) {
  const newest = chain[0], oldest = chain.at(-1);
  for (const { entry, location } of chain) {
    if (entry.skipped_reason) throw failed(entry.skipped_reason);
    verify_root(location);
  }
  const file = project_path(newest.location.root, newest.entry.path);
  for (let index = 1; index < chain.length; index++) {
    if (chain[index - 1].entry.before_sha256 !== chain[index].entry.after_sha256) throw failed('chain_mismatch');
  }
  const current = read_state(file);
  if (current.sha !== newest.entry.after_sha256) throw failed('modified');
  const bytes = prior_blob(oldest.directory, oldest.entry);
  replace_file(newest.location, file, current, bytes, oldest.entry.before_mode);
}

function load_chain(directory, chains) {
  const manifest = read_manifest(directory);
  for (const location of manifest.roots) {
    for (const entry of location.files) {
      // Invalid paths are reported but cannot participate in a chain for a valid file.
      let key;
      try { key = path_key(join(location.root, relative_file(entry.path))); }
      catch { key = JSON.stringify([location.root, entry.path]); }
      if (!chains.has(key)) chains.set(key, []);
      chains.get(key).push({ directory, entry, location });
    }
  }
}

/** Restore requested executions in reverse numeric order. Missing checkpoints are reported separately. */
export function restore_rewound_checkpoints(checkpoints, room, execution_ids) {
  const directory = room_directory(checkpoints, room), chains = new Map();
  const result = { restored: [], skipped_modified: [], skipped_untracked: [] };
  for (const id of [...new Set(execution_ids.map(execution_number))].sort((left, right) => right - left)) {
    try { load_chain(join(directory, String(id)), chains); }
    catch (error) { result.skipped_untracked.push({ execution_id: id, reason: reason_of(error) }); }
  }
  for (const chain of chains.values()) {
    const { location, entry } = chain[0], item = { root: location.root, path: entry.path };
    try { restore_chain(chain); result.restored.push(item); }
    catch (error) { result.skipped_modified.push({ ...item, reason: reason_of(error) }); }
  }
  return result;
}

/** Evict oldest execution IDs until the room fits both count and on-disk payload limits. */
export function prune_room_checkpoints(checkpoints, room, { max_count = MAX_ROOM_CHECKPOINTS, max_bytes = MAX_ROOM_BYTES } = {}) {
  const directory = room_directory(checkpoints, room);
  if (!inspect(directory)?.isDirectory()) return [];
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name) && Number.isSafeInteger(Number(entry.name)))
    .map(entry => ({ id: Number(entry.name), path: join(directory, entry.name) }))
    .sort((left, right) => left.id - right.id);
  let total = 0;
  for (const entry of entries) {
    if (!inspect(entry.path)?.isDirectory()) throw failed('not_directory');
    entry.bytes = readdirSync(entry.path).reduce((sum, name) => sum + Number(lstat(join(entry.path, name))?.size ?? 0), 0);
    total += entry.bytes;
  }
  const evicted = [];
  while (entries.length && (entries.length > max_count || total > max_bytes)) {
    const entry = entries.shift();
    if (!inspect(entry.path)?.isDirectory()) throw failed('not_directory');
    rmSync(entry.path, { recursive: true });
    total -= entry.bytes;
    evicted.push(entry.id);
  }
  return evicted;
}

/** Clear only this room's private checkpoint directory. */
export function cleanup_room_checkpoints(checkpoints, room) {
  const directory = room_directory(checkpoints, room);
  if (inspect(directory)?.isDirectory()) rmSync(directory, { recursive: true });
}
