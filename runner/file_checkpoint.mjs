import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { patch_state, replace_patch_file, rewind_patch_entries, transform_patch } from './patch_apply.mjs';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROOM_BYTES = 200 * 1024 * 1024;
const MAX_ROOM_CHECKPOINTS = 50;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const MAX_SCAN_ENTRIES = 5_000;
const MAX_SCAN_MS = 5_000;
const WINDOWS = process.platform === 'win32';
const MANIFEST = 'manifest.json';
const SHA256 = /^[a-f0-9]{64}$/;
const GIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GIT_PATH_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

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

function read_state(file, charge) {
  const stat = inspect(file);
  if (!stat) return { sha: null, stat };
  if (!stat.isFile()) throw failed('not_file');
  if (stat.size >= MAX_FILE_BYTES) throw failed('too_large');
  charge?.(Number(stat.size));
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

function scan_time(scan) {
  const remaining = Math.ceil(scan.deadline - performance.now());
  if (remaining <= 0) throw failed('scan_limit');
  return remaining;
}

function git(root, args, scan) {
  const result = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    windowsHide: true, timeout: scan ? scan_time(scan) : GIT_TIMEOUT_MS,
    maxBuffer: scan ? MAX_GIT_OUTPUT_BYTES : MAX_FILE_BYTES, killSignal: 'SIGKILL',
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  if (scan) {
    scan_time(scan);
    if (['ETIMEDOUT', 'ENOBUFS'].includes(result.error?.code)) throw failed('scan_limit');
  }
  return result;
}

function has_git_marker(root, scan) {
  const ceiling = new Set((process.env.GIT_CEILING_DIRECTORIES || '').split(delimiter)
    .filter(isAbsolute).map(path => path_key(resolve(path))));
  for (let directory = root; ; directory = dirname(directory)) {
    scan_time(scan);
    if (directory !== root && ceiling.has(path_key(directory))) return false;
    if (lstat(join(directory, '.git'))) return true;
    if (directory === dirname(directory)) return false;
  }
}

function git_worktree(root, scan) {
  const result = git(root, ['rev-parse', '--is-inside-work-tree', '--show-prefix'], scan);
  if (result.status === 0 && !result.stderr.length) {
    const [inside, prefix] = result.stdout.toString('utf8').split(/\r?\n/);
    if (inside !== 'true') throw failed('io_error');
    if (!prefix) return true;
    // Git cannot list ignored subtrees relative to a working root that itself is ignored by an enclosing repository.
    const ignored = git(root, ['check-ignore', '--quiet', '--', '.'], scan);
    if (!ignored.error && !ignored.stderr.length && [0, 1].includes(ignored.status)) return ignored.status === 1;
    throw failed('io_error');
  }
  const undiscovered = result.error?.code === 'ENOENT' ||
    (result.status === 128 && /^fatal: not a git repository \(or any of the parent directories\)/.test(result.stderr.toString('utf8')));
  if (undiscovered && !process.env.GIT_DIR && !has_git_marker(root, scan)) return false;
  throw failed('io_error');
}

function* git_entries(root, args, scan) {
  const { status, stdout, stderr, error } = git(root, args, scan);
  if (error || status !== 0 || stderr.length) throw failed('io_error');
  for (let offset = 0; offset < stdout.length;) {
    scan_time(scan);
    const end = stdout.indexOf(0, offset);
    if (end <= offset) throw failed('io_error');
    yield GIT_PATH_DECODER.decode(stdout.subarray(offset, end));
    offset = end + 1;
  }
}

function count_git_path(scan, path) {
  scan.paths.add(path_key(path.replace(/\/$/, '')));
  if (scan.paths.size > MAX_SCAN_ENTRIES) throw failed('scan_limit');
}

function unborn_head(root, scan) {
  const symbolic = git(root, ['symbolic-ref', '--quiet', 'HEAD'], scan);
  const ref = symbolic.stdout?.toString('utf8').trim();
  if (symbolic.error || symbolic.status !== 0 || symbolic.stderr.length || !ref?.startsWith('refs/')) return false;
  // rev-parse also reports a missing HEAD for a broken ref. for-each-ref warns on the broken ref.
  const lookup = git(root, ['for-each-ref', '--format=%(refname)', '--', ref], scan);
  return !lookup.error && lookup.status === 0 && !lookup.stderr.length && !lookup.stdout.toString('utf8').split('\n').includes(ref);
}

function committed_blobs(root, scan) {
  const result = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], scan);
  const blobs = new Map();
  if (result.status === 1 && !result.stderr.length && !result.stdout.length && unborn_head(root, scan)) return { blobs };
  const head = result.stdout?.toString('ascii').trim();
  if (result.error || result.status !== 0 || result.stderr.length || !GIT_OID.test(head)) throw failed('io_error');
  for (const entry of git_entries(root, ['ls-tree', '-r', '-z', head, '--', '.'], scan)) {
    const match = /^(\d{6}) (?:blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !GIT_OID.test(match[2])) throw failed('io_error');
    const [, mode, oid, path] = match;
    count_git_path(scan, path);
    if (mode === '100644' || mode === '100755') blobs.set(path_key(path), oid);
  }
  return { blobs, object_hash: head.length === 40 ? 'sha1' : 'sha256' };
}

function file_baseline(base, path, git_base, scan, reservation) {
  let reserved = 0, retained = false;
  try {
    const { bytes, sha, stat } = read_state(join(base.root, path), size => {
      scan.read_bytes += size;
      if (scan.read_bytes > MAX_ROOM_BYTES) throw failed('scan_limit');
      reservation?.reserve(size);
      reserved = size;
    });
    if (!stat) return null;
    const before = { sha, mode: Number(stat.mode & 0o777n) };
    const oid = git_base.blobs.get(path_key(path));
    if (oid && createHash(git_base.object_hash).update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === oid) {
      return { ...before, ref: oid };
    }
    // A clean Git checkout can differ from its blob due to CRLF, working-tree encoding or filters.
    base.retained_bytes += bytes.length;
    retained = true;
    return { ...before, bytes };
  } finally {
    if (!retained && reserved) reservation?.release(reserved);
  }
}

function store_baseline(base, path, git_base, scan, reservation) {
  try {
    const before = file_baseline(base, path, git_base, scan, reservation);
    if (before) base.entries.set(path_key(path), before);
  } catch (error) {
    if (error.reason === 'scan_limit' || error.reason === 'baseline_quota') throw error;
    base.entries.set(path_key(path), { reason: reason_of(error) });
  }
}

function inventory_size(scan, stat) {
  if (stat?.isFile()) scan.bytes += Number(stat.size);
  if (scan.bytes > MAX_ROOM_BYTES) throw failed('scan_limit');
}

function inventory_git_file(base, path, scan) {
  scan_time(scan);
  let stat;
  try { stat = inspect(join(base.root, path)); }
  catch (error) {
    base.entries.set(path_key(path), { reason: reason_of(error) });
    return false;
  }
  inventory_size(scan, stat);
  return true;
}

function inventory_git_baseline(base, scan) {
  const visible = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'];
  const seen = new Set(), files = [];
  for (const path of git_entries(base.root, visible, scan)) {
    count_git_path(scan, path);
    if (seen.has(path)) continue;
    seen.add(path);
    if (path.endsWith('/')) {
      base.entries.set(path_key(path.slice(0, -1)), { reason: 'nested_repository' });
      continue;
    }
    try { relative_file(path); } catch { continue; }
    files.push(path);
  }
  // An ignore-rule change must not turn a previously ignored file into an addition.
  const ignored = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', '.'];
  for (const path of git_entries(base.root, ignored, scan)) {
    count_git_path(scan, path);
    base.entries.set(path_key(path.replace(/\/$/, '')), { reason: 'ignored_before' });
  }
  return files.filter(path => inventory_git_file(base, path, scan));
}

function inventory_baseline(base, directory, scan) {
  let paths;
  try {
    if (!inspect(join(base.root, directory))?.isDirectory()) throw failed('not_directory');
    paths = opendirSync(join(base.root, directory));
  } catch (error) {
    base.entries.set(path_key(directory), { reason: reason_of(error) });
    return;
  }
  try {
    for (let entry; (entry = paths.readSync());) {
      scan_time(scan);
      if (++scan.entries > MAX_SCAN_ENTRIES) throw failed('scan_limit');
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      try { relative_file(path); } catch { continue; }
      if (entry.isDirectory()) {
        base.entries.set(path_key(path), { reason: 'not_file', directory: true });
        scan.directories.push(path);
      } else {
        if (entry.isFile()) inventory_size(scan, lstat(join(base.root, path)));
        scan.files.push(path);
      }
    }
  } finally { paths.closeSync(); }
}

function inventory_filesystem(base, scan) {
  while (scan.directories.length) {
    scan_time(scan);
    inventory_baseline(base, scan.directories.pop(), scan);
  }
  return scan.files;
}

/** Inspect a writable root without collecting a baseline, for immediate write observations. */
export function inspect_checkpoint_root(directory) {
  if (!directory) return null;
  try {
    const root = resolve(directory), stat = inspect(root);
    return stat?.isDirectory() ? { root, stat: { dev: stat.dev, ino: stat.ino } } : null;
  } catch { return null; }
}

/** Capture one writable root before delivery. The caller owns reservations still held after return or failure. */
export function prepare_checkpoint_base(directory, reservation) {
  const scan = { entries: 0, bytes: 0, read_bytes: 0, deadline: performance.now() + MAX_SCAN_MS,
    directories: [''], files: [], paths: new Set() };
  const root = resolve(directory), stat = inspect(root);
  if (!stat?.isDirectory()) throw failed('not_directory');
  const base = { root, stat, entries: new Map(), retained_bytes: 0 };
  const in_git = git_worktree(root, scan);
  const files = in_git ? inventory_git_baseline(base, scan) : inventory_filesystem(base, scan);
  const git_base = in_git ? committed_blobs(root, scan) : { blobs: new Map() };
  for (const path of files) {
    scan_time(scan);
    store_baseline(base, path, git_base, scan, reservation);
  }
  scan_time(scan);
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
  const result = before.bytes ? null : git(base.root, ['cat-file', 'blob', before.ref]);
  const bytes = before.bytes ?? (result?.status === 0 && !result.error ? result.stdout : null);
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

function checkpoint_location({ root, stat }) {
  return { root, dev: String(stat.dev), ino: String(stat.ino) };
}

function unavailable_root({ location, directory, edited = [], reason }) {
  const identity = location ? checkpoint_location(location) : directory && { root: resolve(directory) };
  if (!identity) return reason;
  const unique = new Map([...edited].map(path => [path_key(path), path]));
  const files = [...unique.values()].map(path => ({ path, skipped_reason: reason }));
  return { ...identity, reason, files };
}

/** Persist attributed edits for roots with a base, and record the scope of roots without one. */
export function commit_execution_checkpoint(checkpoints, room, execution_id, roots) {
  const directory = room_directory(checkpoints, room);
  const destination = join(directory, String(execution_number(execution_id)));
  inspect(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (inspect(destination)) return read_manifest(destination);
  const stage = join(directory, `.${randomUUID()}`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    const manifest = { execution_id, roots: roots.filter(item => item.base).map(item => ({
      ...checkpoint_location(item.base), files: checkpoint_files(stage, item),
    })) };
    const unavailable = roots.filter(item => !item.base && item.reason).map(unavailable_root);
    if (unavailable.length) manifest.unavailable = unavailable;
    writeFileSync(join(stage, MANIFEST), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    try { renameSync(stage, destination); }
    catch (error) {
      if (inspect(destination)?.isDirectory()) return read_manifest(destination);
      throw error;
    }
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
  if (chain.some(item => item.proposal_file)) return restore_mixed_chain(chain);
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

function rewind_returns_to(history, original) {
  let sha = original;
  for (const { entry } of history) {
    if (entry.after_sha256 !== sha || entry.skipped_reason) return false;
    sha = entry.before_sha256;
    if (sha === original) return true;
  }
  return false;
}

function restore_mixed_chain(chain) {
  const local = chain.filter(item => !item.proposal_file);
  const external = chain.filter(item => item.proposal_file);
  const { location, entry } = external[0];
  for (const item of local) {
    if (item.entry.skipped_reason) throw failed(item.entry.skipped_reason);
    verify_root(item.location);
    project_path(item.location.root, item.entry.path);
  }
  const current = patch_state(location.root, entry.path);
  let bytes = current.bytes, sha = current.sha, mode;
  // The two histories have independent clocks. The byte digests fix their
  // interleaving, while applied_seq fixes the order of delayed external writes.
  while (local.length || external.length) {
    const lc = local[0]?.entry, ec = external[0]?.entry;
    const matches_local = !!lc && lc.after_sha256 === sha;
    const matches_external = !!ec && ec.after_sha256 === sha;
    if (!matches_local && !matches_external) throw failed('chain_mismatch');
    // When both can start, consume the history that can return to this hash
    // before taking the other one (including create-then-delete cycles).
    const local_first = matches_local && (!matches_external || rewind_returns_to(local, sha));
    if (matches_local && matches_external && !local_first && !rewind_returns_to(external, sha))
      throw failed('chain_mismatch');
    if (!local_first) {
      const item = external.shift();
      bytes = transform_patch(item.proposal_file, bytes, true);
      sha = ec.before_sha256;
    } else {
      const item = local.shift();
      bytes = prior_blob(item.directory, lc);
      sha = lc.before_sha256;
      mode = lc.before_mode;
    }
  }
  replace_patch_file(location.root, entry.path, current, bytes, mode);
}

function append_proposals(chains, proposals, config) {
  const sorted = [...proposals].sort((left, right) => right.applied_seq - left.applied_seq);
  let previous = Infinity;
  for (const proposal of sorted) {
    const { execution_id, applied_seq } = proposal;
    if (!Number.isSafeInteger(applied_seq) || applied_seq < 1 || applied_seq >= previous) throw failed('chain_mismatch');
    previous = applied_seq;
    const { root, files } = rewind_patch_entries(config, proposal);
    for (const file of files) {
      const entry = { path: file.path, before_sha256: file.base_sha256, after_sha256: file.after_sha256 };
      const path = path_key(join(root, relative_file(file.path)));
      if (!chains.has(path)) chains.set(path, []);
      chains.get(path).push({ execution_id, location: { root }, entry, proposal_file: file });
    }
  }
}

function append_chain(chains, directory, execution_id, location, entry) {
  // Invalid paths are reported but cannot participate in a chain for a valid file.
  let key;
  try { key = path_key(join(location.root, relative_file(entry.path))); }
  catch { key = JSON.stringify([location.root, entry.path]); }
  if (!chains.has(key)) chains.set(key, []);
  chains.get(key).push({ directory, execution_id, entry, location });
}

function load_chain(directory, execution_id, chains) {
  const manifest = read_manifest(directory);
  const unavailable = manifest.unavailable ?? [];
  const locations = [...manifest.roots, ...unavailable.filter(item => typeof item !== 'string')];
  if (locations.some(location => !isAbsolute(location.root) || !Array.isArray(location.files))) throw failed('io_error');
  for (const location of locations) {
    for (const entry of location.files) {
      append_chain(chains, directory, execution_id, location, entry);
    }
  }
  if (!unavailable.length) return null;
  const unknown = unavailable.find(item => typeof item === 'string');
  const reported = unknown ?? unavailable.find(item => item.files.length)?.reason;
  // Match a path against the most specific root configured for this execution.
  const scopes = locations.map(({ root, dev, ino, reason }) => ({ path: path_key(resolve(root)), dev, ino, reason }))
    .sort((left, right) => right.path.length - left.path.length);
  return { execution_id, unknown, reported, scopes };
}

function scope_reason(scopes, file) {
  return scopes.find(({ path }) => file === path || file.startsWith(path.endsWith(sep) ? path : path + sep))?.reason;
}

function relocated_scope_reason(scopes, chain) {
  for (const { location, entry } of chain) {
    const { dev, ino } = location;
    if (dev === undefined || ino === undefined) continue;
    const anchor = scopes.find(scope => scope.dev === dev && scope.ino === ino);
    if (!anchor || anchor.path === path_key(resolve(location.root))) continue;
    // Use the original path to select its most specific scope after a directory move.
    const file = path_key(join(anchor.path, relative_file(entry.path)));
    const reason = scope_reason(scopes, file);
    if (reason) return reason;
  }
  return null;
}

function earlier_gap(file, chain, gaps) {
  for (const { execution_id, unknown, scopes = [] } of gaps) {
    if (execution_id >= chain[0].execution_id && !chain.some(item => item.proposal_file)) continue;
    const reason = scope_reason(scopes, file) || relocated_scope_reason(scopes, chain);
    if (reason) return reason;
    if (unknown && !chain.some(item => item.execution_id === execution_id && !item.entry.skipped_reason)) return unknown;
  }
  return null;
}

/** Restore requested executions in reverse numeric order. Missing checkpoints are reported separately. */
export function restore_rewound_checkpoints(checkpoints, room, execution_ids, { proposals = [], config } = {}) {
  const directory = room_directory(checkpoints, room), chains = new Map(), gaps = [];
  const result = { restored: [], skipped_modified: [], skipped_untracked: [] };
  const proposed = new Set(proposals.map(item => item.execution_id));
  for (const id of [...new Set(execution_ids.map(execution_number))].sort((left, right) => right - left)) {
    if (proposed.has(id)) continue; // An external execution has no local checkpoint.
    let gap;
    try {
      gap = load_chain(join(directory, String(id)), id, chains);
    } catch (error) {
      const reason = reason_of(error);
      gap = { execution_id: id, unknown: reason, reported: reason };
    }
    if (!gap) continue;
    gaps.push(gap);
    if (gap.reported) result.skipped_untracked.push({ execution_id: id, reason: gap.reported });
  }
  append_proposals(chains, proposals, config);
  for (const [file, chain] of chains) {
    const { location, entry } = chain[0], item = { root: location.root, path: entry.path };
    try {
      const reason = earlier_gap(file, chain, gaps);
      if (reason) throw failed(reason);
      restore_chain(chain);
      result.restored.push(item);
    }
    catch (error) { result.skipped_modified.push({ ...item, reason: error.http_status ? error.code : reason_of(error) }); }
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
