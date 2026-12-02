import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

import { t } from './i18n.mjs';
import { mirror_high_sensitivity } from './patch_mirror.mjs';
import { room_directory_entries } from './project_files.mjs';
import { repo_excluded } from './repo_read.mjs';

const MAX_FILES = 20;
const MAX_ROOTS = 20;
const MAX_PATCH = 65536;
const MAX_TOTAL = 131072;
const MAX_FILE = 1048576;
const HASH = /^[a-f0-9]{64}$/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i;
const NO_NEWLINE = '\\ No newline at end of file';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hash = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const digest = value => hash(JSON.stringify(value));
const windows = process.platform === 'win32';

export function patch_error(code, status = 409, details = {}) {
  return Object.assign(new Error(t('补丁操作未完成：{code}', { code })), { code, status, http_status: status, details });
}

function require_patch(condition, code = 'invalid_patch') {
  if (!condition) throw patch_error(code, 400);
}

function text_bytes(bytes) {
  let text;
  try { text = decoder.decode(bytes); }
  catch { throw patch_error('not_utf8', 400); }
  require_patch(!CONTROL.test(text), 'binary_file');
  return text;
}

function safe_path(path) {
  require_patch(typeof path === 'string' && path.length > 0 && [...path].length <= 512
    && !/[\x00-\x1f\\:<>|"?*\x7f]/.test(path) && Buffer.from(path).toString() === path
    && path.split('/').every(part => part && !DEVICE.test(part.split('.')[0].trimEnd()) && !/[. ]$/.test(part)),
  'invalid_path');
  require_patch(!/(^|\/)\.codiscuss(\/|$)/i.test(path) && !repo_excluded(path), 'excluded');
}

function parse_headers(lines, { path, op }) {
  const old = 'a/' + path, next = 'b/' + path;
  if (lines[0] === 'diff --git ' + old + ' ' + next) lines.shift();
  if (lines[0] === (op === 'create' ? 'new file mode 100644' : op === 'delete' ? 'deleted file mode 100644' : '')) lines.shift();
  if (/^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64}(?: 100644)?$/.test(lines[0])) lines.shift();
  require_patch(lines.shift() === '--- ' + (op === 'create' ? '/dev/null' : old));
  require_patch(lines.shift() === '+++ ' + (op === 'delete' ? '/dev/null' : next));
}

function parse_hunks(lines) {
  const hunks = [];
  let cursor = 0, added = 0, removed = 0;
  while (cursor < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[cursor++]);
    require_patch(header);
    const [old, old_count, next, next_count] = header.slice(1).map(value => Number(value ?? 1));
    require_patch([old, old_count, next, next_count].every(Number.isSafeInteger));
    require_patch((old > 0 || !old_count) && (next > 0 || !next_count));
    const before = [], after = [];
    while (cursor < lines.length && !lines[cursor].startsWith('@@ ')) {
      const record = lines[cursor++], kind = record[0];
      require_patch(kind === ' ' || kind === '-' || kind === '+');
      const no_newline = lines[cursor] === NO_NEWLINE;
      if (no_newline) cursor++;
      const line = record.slice(1) + (no_newline ? '' : '\n');
      if (kind !== '+') before.push(line);
      if (kind !== '-') after.push(line);
      added += Number(kind === '+');
      removed += Number(kind === '-');
    }
    require_patch(before.length === old_count && after.length === next_count);
    hunks.push({ old: old - Number(old_count > 0), next: next - Number(next_count > 0), before, after });
  }
  return { hunks, added, removed };
}

function prepare_file(file) {
  require_patch(file && typeof file.patch === 'string' && ['create', 'modify', 'delete'].includes(file.op));
  safe_path(file.path);
  require_patch(file.op === 'create' ? file.base_sha256 === null : HASH.test(file.base_sha256 ?? ''));
  require_patch(file.op === 'delete' ? file.after_sha256 === null : HASH.test(file.after_sha256 ?? ''));
  require_patch(file.base_sha256 !== file.after_sha256 && file.patch.endsWith('\n'));
  const bytes = Buffer.from(file.patch);
  require_patch(bytes.length <= MAX_PATCH && text_bytes(bytes) === file.patch);
  const lines = file.patch.slice(0, -1).split('\n');
  parse_headers(lines, file);
  const { hunks, added, removed } = parse_hunks(lines);
  require_patch((file.op !== 'modify' || hunks.length > 0) && file.added === added && file.removed === removed);
  require_patch(hunks.every(hunk => (file.op !== 'create' || (!hunk.old && !hunk.before.length))
    && (file.op !== 'delete' || (!hunk.next && !hunk.after.length))));
  return { ...file, hunks, high_sensitivity: mirror_high_sensitivity(file.path) };
}

function prepare_files(files, patch_sha256) {
  require_patch(Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES);
  const parsed = files.map(prepare_file);
  const paths = new Set(parsed.map(file => file.path.toLowerCase()));
  require_patch(paths.size === parsed.length && [...paths].every(path => {
    const parts = path.split('/');
    return parts.every((_, index) => !index || !paths.has(parts.slice(0, index).join('/')));
  }), 'duplicate_path');
  require_patch(parsed.reduce((sum, file) => sum + Buffer.byteLength(file.patch), 0) <= MAX_TOTAL);
  require_patch(digest(parsed.map(f => [f.path, f.op, f.base_sha256, f.after_sha256, f.patch])) === patch_sha256, 'patch_hash_mismatch');
  return parsed;
}

/** Validate the complete proposal before inspecting any of its paths. */
export function prepare_proposal(proposal) {
  require_patch(proposal?.version === 1 && Number.isSafeInteger(proposal.root) && proposal.root >= 0 && proposal.root < MAX_ROOTS
    && typeof proposal.root_id === 'string' && /^[a-f0-9]{16}$/.test(proposal.root_id));
  return prepare_files(proposal.files, proposal.patch_sha256);
}

/** Apply exact old/new hunk coordinates and compare both byte digests. Null means absent. */
export function transform_patch(file, bytes, reverse = false) {
  const from = reverse ? file.after_sha256 : file.base_sha256;
  const to = reverse ? file.base_sha256 : file.after_sha256;
  if (hash(bytes) !== from) throw patch_error('modified');
  const lines = bytes === null ? [] : text_bytes(bytes).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let cursor = 0;
  const output = [];
  for (const hunk of file.hunks) {
    const [start, target, before, after] = reverse
      ? [hunk.next, hunk.old, hunk.after, hunk.before] : [hunk.old, hunk.next, hunk.before, hunk.after];
    if (start < cursor || start + before.length > lines.length || output.length + start - cursor !== target
        || before.some((line, index) => line !== lines[start + index])) throw patch_error('hunk_mismatch');
    for (; cursor < start; cursor++) output.push(lines[cursor]);
    for (const line of after) output.push(line);
    cursor += before.length;
  }
  for (; cursor < lines.length; cursor++) output.push(lines[cursor]);
  if (output.slice(0, -1).some(line => !line.endsWith('\n'))) throw patch_error('hunk_mismatch');
  const result = to === null ? null : Buffer.from(output.join(''));
  if ((result === null && output.length) || (result && result.length > MAX_FILE) || hash(result) !== to)
    throw patch_error('patch_hash_mismatch');
  return result;
}

const key = path => windows ? resolve(path).toLowerCase() : resolve(path);

/** Use only the server-bound directory, still configured writable in this room. */
export function patch_root(config, target) {
  if (typeof target !== 'string' || !isAbsolute(target) || (windows && !/^[a-z]:\\/i.test(resolve(target))))
    throw patch_error('invalid_root');
  const matches = room_directory_entries(config).filter(item => key(item.path) === key(target));
  if (!matches.length || matches.some(item => item.access === 'read')) throw patch_error('root_changed');
  const root = resolve(target);
  walk_parent(root, root, true);
  return root;
}

function inspect(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function canonical(path) {
  if (key(realpathSync.native(path)) !== key(path)) throw patch_error('path_alias');
}

function walk_parent(root, parent, strict = false) {
  const disk = parse(parent).root, missing = [];
  let ancestor = disk, parent_stat = inspect(disk);
  if (!parent_stat?.isDirectory()) throw patch_error('unsafe_parent');
  for (const part of parent.slice(disk.length).split(sep).filter(Boolean)) {
    const next = join(missing.at(-1) || ancestor, part);
    const stat = missing.length ? null : inspect(next);
    if (!stat && !strict && ancestor.length >= root.length) {
      missing.push(next);
      continue;
    }
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw patch_error('unsafe_parent');
    canonical(next);
    ancestor = next;
    parent_stat = stat;
  }
  return { ancestor, parent_stat, missing };
}

function location(root, relative) {
  const path = join(root, relative);
  const parent = walk_parent(root, dirname(path));
  const stat = parent.missing.length ? null : inspect(path);
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw patch_error('unsafe_file');
    canonical(path);
    if (stat.size > BigInt(MAX_FILE)) throw patch_error('too_large');
  }
  return { path, stat, ...parent };
}

const stamp = stat => stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join('/');
const identity = stat => stat && [stat.dev, stat.ino].map(String).join('/');

/** Read the exact bytes after refusing redirected or multiply linked files. */
export function patch_state(root, relative) {
  safe_path(relative);
  if (!isAbsolute(root)) throw patch_error('invalid_root');
  const entry = location(root, relative);
  const { path, stat } = entry;
  if (!stat) return { ...entry, bytes: null, sha: null };
  const fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW));
  try {
    if (stamp(stat) !== stamp(fstatSync(fd, { bigint: true }))) throw patch_error('modified');
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) throw patch_error('modified');
      offset += count;
    }
    const checked = location(root, relative);
    if (stamp(stat) !== stamp(checked.stat) || identity(entry.parent_stat) !== identity(checked.parent_stat)
        || stamp(stat) !== stamp(fstatSync(fd, { bigint: true }))) throw patch_error('modified');
    return { ...entry, bytes, sha: hash(bytes) };
  } finally { closeSync(fd); }
}

/** Replace a verified state via a sibling temp file, or remove a verified file. */
export function replace_patch_file(root, relative, current, bytes, mode) {
  const confirm = () => {
    const checked = patch_state(root, relative);
    if (current.sha !== checked.sha || stamp(current.stat) !== stamp(checked.stat)
        || identity(current.parent_stat) !== identity(checked.parent_stat)
        || current.missing.length !== checked.missing.length) throw patch_error('modified');
  };
  confirm();
  if (bytes === null) {
    if (current.stat) unlinkSync(current.path);
    return;
  }
  if (current.missing.length) current = create_patch_parents(root, relative, current);
  const temp = join(dirname(current.path), '.codiscuss-patch-' + randomUUID());
  const file_mode = mode ?? (current.stat ? Number(current.stat.mode & 0o777n) : 0o644);
  const fd = openSync(temp, 'wx', file_mode);
  try {
    try {
      writeFileSync(fd, bytes);
      if (!windows) fchmodSync(fd, file_mode);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    confirm();
    renameSync(temp, current.path);
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function create_patch_parents(root, relative, current, created = new Map()) {
  const ready = patch_state(root, relative);
  if (ready.stat || (ready.ancestor === current.ancestor
    ? identity(ready.parent_stat) !== identity(current.parent_stat)
    : created.get(key(ready.ancestor)) !== identity(ready.parent_stat))) throw patch_error('modified');
  current = ready;
  for (let index = 0; index < current.missing.length; index++) {
    const next = current.missing[index], checked = patch_state(root, relative);
    if (checked.stat || checked.missing[0] !== next
        || (!index && identity(current.parent_stat) !== identity(checked.parent_stat))) throw patch_error('modified');
    mkdirSync(next);
    created.set(key(next), identity(inspect(next)));
  }
  const checked = patch_state(root, relative);
  if (checked.stat || checked.missing.length) throw patch_error('modified');
  return checked;
}

function inspect_file(root, file, status) {
  try {
    const current = patch_state(root, file.path);
    const base = current.sha === file.base_sha256, after = current.sha === file.after_sha256;
    if (base && ['applied', 'reverting'].includes(status)) return { current };
    if (base && status !== 'applied') return { current, forward: transform_patch(file, current.bytes) };
    if (after && ['applying', 'applied', 'reverting'].includes(status)) return { current, reverse: transform_patch(file, current.bytes, true) };
    return { current, issue: 'modified', skippable: true };
  } catch (error) { return { issue: !error.code || error.code === 'modified' ? 'io_error' : error.code }; }
}

/** Build the revision and plan from disk without mutating anything. */
export function inspect_room_patch(config, proposal, { active_writers = [], rewind_pending = false } = {}) {
  active_writers = [...active_writers];
  const parsed = prepare_proposal(proposal);
  const root = patch_root(config, proposal.target_directory);
  const { execution_id, status, proposal_revision } = proposal;
  require_patch(Number.isSafeInteger(execution_id) && execution_id > 0 && Number.isSafeInteger(proposal_revision));
  const entries = parsed.map(file => ({ file, ...inspect_file(root, file, status) }));
  const public_files = parsed.map(({ path, op, high_sensitivity, added, removed }) => ({ path, op, high_sensitivity, added, removed }));
  const conflicts = entries.filter(entry => entry.issue).map(({ file, issue }) => ({ path: file.path, reason: issue }));
  const high_sensitivity_files = public_files.filter(file => file.high_sensitivity).map(file => file.path);
  const confirm_reasons = [...(high_sensitivity_files.length ? ['high_sensitivity'] : []), ...(active_writers.length ? ['active_writers'] : [])];
  const worktree_revision = digest([key(root), execution_id, proposal_revision, status, active_writers,
    entries.map(revision_entry)]);
  return { root, entries, check: { ok: true, execution_id, status, worktree_revision, proposal_revision, files: public_files,
    can_apply: !rewind_pending && !conflicts.length && ['proposed', 'reverted', 'applying'].includes(status),
    can_revert: !rewind_pending && ['applied', 'applying', 'reverting'].includes(status)
      && entries.every(entry => !entry.issue || entry.skippable),
    requires_confirm: !!confirm_reasons.length, confirm_reasons, high_sensitivity_files, active_writers, conflicts } };
}

function run_plan(plan, reverse) {
  const written = [];
  const parents = new Map();
  for (const entry of plan.entries) {
    const { file, current, issue } = entry;
    if (issue) continue;
    const bytes = reverse ? entry.reverse : entry.forward;
    if (bytes !== undefined) {
      const expected = bytes !== null && current.missing.length
        ? create_patch_parents(plan.root, file.path, current, parents) : current;
      replace_patch_file(plan.root, file.path, expected, bytes);
      written.push(file.path);
    }
  }
  for (const { file, issue } of plan.entries) {
    if (!issue && patch_state(plan.root, file.path).sha !== (reverse ? file.base_sha256 : file.after_sha256))
      throw patch_error('modified');
  }
  return written;
}

/** Coordinate the owner operation and keep applying state on any uncertain write/acknowledgement. */
export async function run_room_patch(input, { snapshot, action }) {
  const { op, revision, submission_id } = input;
  if (!['check', 'apply', 'revert'].includes(op)) throw patch_error('invalid_operation', 400);
  if (op !== 'check' && !revision) throw patch_error('revision_required', 400);
  const initial = await snapshot();
  if (op === 'check') return initial.check;
  const { check } = initial;
  if (revision !== check.worktree_revision || !(op === 'apply' ? check.can_apply : check.can_revert))
    throw patch_error('worktree_changed', 409, { conflicts: check.conflicts });
  const send = (verb, proposal_revision, details = {}) => action({ action: verb, proposal_revision, submission_id, ...details });
  if (op === 'apply') {
    let plan = initial;
    if (check.status !== 'applying') {
      const begun = await send('begin_apply', check.proposal_revision);
      plan = await snapshot();
      if (plan.check.status !== 'applying'
          || (begun?.proposal_revision && plan.check.proposal_revision !== begun.proposal_revision)) throw patch_error('proposal_changed');
      if (!plan.check.can_apply || plan.check.worktree_revision !== expected_after_begin(initial, plan, 'applying')) {
        await send('abort_apply', plan.check.proposal_revision);
        throw patch_error('worktree_changed', 409, { conflicts: plan.check.conflicts });
      }
    }
    const applied = run_plan(plan, false);
    const result = await send('complete_apply', plan.check.proposal_revision);
    return { ok: true, status: 'applied', applied, ...(result?.proposal ? { proposal: result.proposal } : {}) };
  }
  let plan = initial;
  if (check.status !== 'reverting') {
    const begun = await send('begin_revert', check.proposal_revision);
    try { plan = await snapshot(); }
    catch {
      await send('abort_revert', begun.proposal_revision);
      throw patch_error('worktree_changed', 409);
    }
    if (plan.check.status !== 'reverting' || plan.check.proposal_revision !== begun.proposal_revision)
      throw patch_error('proposal_changed');
    if (!plan.check.can_revert || plan.check.worktree_revision !== expected_after_begin(initial, plan, 'reverting')) {
      await send('abort_revert', plan.check.proposal_revision);
      throw patch_error('worktree_changed', 409, { conflicts: plan.check.conflicts });
    }
  }
  if (!plan.check.can_revert) throw patch_error('worktree_changed', 409, { conflicts: plan.check.conflicts });
  const restored = run_plan(plan, true);
  const skipped_modified = plan.check.conflicts;
  const result = await send('complete_revert', plan.check.proposal_revision, { skipped_modified });
  return { ok: true, status: 'reverted', restored, skipped_modified, ...(result?.proposal ? { proposal: result.proposal } : {}) };
}

function expected_after_begin(initial, { check }, status) {
  return digest([key(initial.root), check.execution_id, check.proposal_revision, status, initial.check.active_writers,
    initial.entries.map(revision_entry)]);
}

function revision_entry({ current, issue }) {
  return [current?.sha, stamp(current?.stat), identity(current?.parent_stat), current?.missing.length, issue];
}

/** Revalidate the persisted diff before adding a proposal to a rewind chain. */
export function rewind_patch_entries(config, proposal) {
  const files = prepare_files(proposal.files, proposal.patch_sha256);
  return { root: patch_root(config, proposal.target_directory), files };
}
