/**
 * Line diffs of the files one execution changed, for the "edited N files +a -b" card on its message: each file's added
 * and removed line counts and a unified patch, measured against the file as it stood when the execution began (the
 * Git version when it was clean then). Node built-ins only; large or binary files report no lines.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';

// Files larger than this are listed without lines; patches are kept short enough to travel with the room.
// 1 MiB: the project's own largest sources (about 290 KB) still get lines (user 2026-11-17).
const MAX_DIFF_BYTES = 1024 * 1024;
const UTF16_BYTES_PER_UNIT = 2;
const MAX_PATCH_LINES = 400;
const MAX_TOTAL_PATCH_CHARS = 400 * 1024;
const MAX_FILES = 200;
// Keep the Myers trace under 8 MiB. Above this edit distance report only replacement counts.
const MAX_EDIT_DISTANCE = 1400;
const GIT_BLOB_BATCH_SIZE = 8;
const DIFF_FILE_BATCH_SIZE = 16;
const CONTEXT_LINES = 3;
const GIT_TIMEOUT_MS = 15_000;
const MAX_HASHED_BYTES = 5 * 1024 * 1024;
const MAX_SNAPSHOT_ENTRIES = 5_000;
const MAX_SNAPSHOT_BYTES = 200 * 1024 * 1024;
const MAX_SNAPSHOT_MS = 5_000;
const scan_limit = () => Object.assign(new Error('Workspace snapshot exceeded its scan limit'), { reason: 'scan_limit' });

/** Read exactly the regular file version whose size was charged to the scan. */
function read_snapshot_file(file, expected) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  const changed = () => Object.assign(new Error('Workspace file changed during capture'), { reason: 'changed_during_read' });
  const matches = stat => stat.isFile() && stat.dev === expected.dev && stat.ino === expected.ino
    && stat.size === expected.size && stat.mtimeMs === expected.mtimeMs && stat.ctimeMs === expected.ctimeMs;
  try {
    if (!matches(fstatSync(descriptor))) throw changed();
    const bytes = Buffer.allocUnsafe(expected.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset);
      if (!count) throw changed();
      offset += count;
    }
    if (!matches(fstatSync(descriptor))) throw changed();
    return bytes;
  } finally { closeSync(descriptor); }
}

/** A file's text, or a marker why it has no lines: missing, too large, or binary. */
function read_text(file, budget) {
  let stat;
  try { stat = statSync(file); } catch { return { missing: true }; }
  // Git lists a changed submodule by its directory; like anything else that is not a readable file it has no line diff
  // (reading it threw EISDIR, which failed every delivery in a project with a modified submodule, 2026-11-19 #5719).
  if (!stat.isFile()) return { skipped: 'binary' };
  if (stat.size > MAX_DIFF_BYTES) return { skipped: 'large' };
  // One UTF-8 input byte can produce at most one UTF-16 code unit, including replacement characters.
  let reserved = stat.size * UTF16_BYTES_PER_UNIT;
  budget?.reserve(reserved);
  try {
    let bytes;
    try { bytes = read_snapshot_file(file, stat); } catch (error) {
      if (error.reason === 'changed_during_read') throw error;
      return { skipped: 'binary' };
    }
    if (bytes.includes(0)) return { skipped: 'binary' };
    const text = bytes.toString('utf8');
    reserved -= text.length * UTF16_BYTES_PER_UNIT;
    return { text };
  } finally { budget?.release(reserved); }
}

/**
 * Keep the text of every file already changed when an execution begins (the snapshot's paths), so its diff counts only
 * what the execution itself did to it. The optional budget holds their UTF-16 payload until the baseline is discarded.
 * Files clean then are compared with Git at the end.
 * @returns {Map<string, {text?: string, missing?: boolean, skipped?: string}>}
 */
export function capture_base(directory, before, budget) {
  const base = new Map();
  if (!directory || !before) return base;
  const deadline = performance.now() + MAX_SNAPSHOT_MS;
  let bytes = 0;
  for (const path of before.keys()) {
    if (performance.now() >= deadline) throw scan_limit();
    const value = read_text(join(directory, path), budget);
    bytes += value.text?.length ?? 0;
    if (bytes > MAX_SNAPSHOT_BYTES) throw scan_limit();
    base.set(path, value);
  }
  return base;
}

/** The file as Git has it (the last commit), or missing when Git does not track it. */
function committed(directory, path) {
  const result = spawnSync('git', ['-C', directory, 'show', `HEAD:./${path}`], { maxBuffer: MAX_DIFF_BYTES * 2, windowsHide: true, timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0) return { missing: true };
  if (result.stdout.length > MAX_DIFF_BYTES) return { skipped: 'large' };
  return result.stdout.includes(0) ? { skipped: 'binary' } : { text: result.stdout.toString('utf8') };
}

/** Batch the HEAD object lookups, then read only blobs of a known, bounded size. */
function committed_files(directory, paths) {
  const result = new Map();
  const normal = paths.filter(path => !/[\r\n]/.test(path));
  for (const path of paths) if (/[\r\n]/.test(path)) result.set(path, committed(directory, path));
  if (!normal.length) return result;
  const refs = normal.map(path => `HEAD:./${path}`).join('\n') + '\n';
  const options = { windowsHide: true, timeout: GIT_TIMEOUT_MS };
  const checked = spawnSync('git', ['-C', directory, 'cat-file', '--batch-check'], { ...options, input: refs });
  if (checked.status !== 0) return result;
  const blobs = [];
  checked.stdout.toString('utf8').split('\n').forEach((line, index) => {
    const info = /^([a-f0-9]+) blob (\d+)$/.exec(line.trimEnd());
    if (!info) return;
    const path = normal[index], size = Number(info[2]);
    if (size > MAX_DIFF_BYTES) result.set(path, { skipped: 'large' });
    else blobs.push({ path, oid: info[1], size });
  });
  for (let index = 0; index < blobs.length; index += GIT_BLOB_BATCH_SIZE) {
    read_blob_batch(directory, blobs.slice(index, index + GIT_BLOB_BATCH_SIZE), options, result);
  }
  return result;
}

/** Decode each batch by byte length; text may itself contain newlines and binary bytes. */
function read_blob_batch(directory, blobs, options, result) {
  const { status, stdout } = spawnSync('git', ['-C', directory, 'cat-file', '--batch'], {
    ...options, input: blobs.map(blob => blob.oid).join('\n') + '\n',
    maxBuffer: GIT_BLOB_BATCH_SIZE * (MAX_DIFF_BYTES + 128),
  });
  if (status !== 0) return;
  let cursor = 0;
  for (const { path, oid, size } of blobs) {
    const header = stdout.indexOf(10, cursor);
    if (header < 0 || stdout.toString('ascii', cursor, header) !== `${oid} blob ${size}`) return;
    const end = header + 1 + size;
    if (stdout[end] !== 10) return;
    const bytes = stdout.subarray(header + 1, end);
    result.set(path, bytes.includes(0) ? { skipped: 'binary' } : { text: bytes.toString('utf8') });
    cursor = end + 1;
  }
}

const lines_of = (text) => (text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []);

/** Myers' shortest edit script between two line arrays, as ['=', '-', '+', line] steps; null once it grows too long. */
function edit_script(a, b) {
  const n = a.length, m = b.length, max = Math.min(n + m, MAX_EDIT_DISTANCE);
  if (Math.abs(n - m) > max) return null;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, d);
    }
  }
  return null;
}

function backtrack(trace, a, b, last) {
  const steps = [];
  let x = a.length, y = b.length;
  for (let d = last; d >= 0; d--) {
    const v = trace[d], k = x - y;
    const previous = k === -d || (k !== d && v[d + k - 1] < v[d + k + 1]) ? k + 1 : k - 1;
    const px = d === 0 ? 0 : v[d + previous], py = d === 0 ? 0 : px - previous;
    while (x > px && y > py) { steps.push(['=', a[x - 1]]); x--; y--; }
    if (d > 0) steps.push(x === px ? ['+', b[y - 1]] : ['-', a[x - 1]]);
    if (d > 0) { x = px; y = py; }
  }
  return steps.reverse();
}

/** Align the changed middle, or return only its replacement counts when alignment exceeds the budget. */
function steps_between(before, after) {
  const a = lines_of(before), b = lines_of(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const middle_a = a.slice(start, a.length - end), middle_b = b.slice(start, b.length - end);
  const middle = edit_script(middle_a, middle_b);
  if (!middle) return { added: middle_b.length, removed: middle_a.length, patch: '', truncated: true };
  if (!middle.length) return { added: 0, removed: 0, patch: '', truncated: false };
  const steps = [...a.slice(0, start).map(line => ['=', line]), ...middle, ...a.slice(a.length - end).map(line => ['=', line])];
  return { added: middle.filter(step => step[0] === '+').length, removed: middle.filter(step => step[0] === '-').length,
    ...patch_of(steps) };
}

/** Unified-diff hunks with a few lines of context, cut at MAX_PATCH_LINES. */
function patch_of(steps) {
  const lines = [];
  let old_line = 1, new_line = 1, truncated = false;
  const changed = steps.map(step => step[0] !== '=');
  for (let index = 0; index < steps.length;) {
    if (!changed[index]) { old_line++; new_line++; index++; continue; }
    const from = Math.max(0, index - CONTEXT_LINES);
    let to = index;
    // A hunk runs on while changes come within twice the context of each other.
    while (to < steps.length) {
      let next = to;
      while (next < steps.length && changed[next]) next++;
      let gap = next;
      while (gap < steps.length && !changed[gap] && gap - next < CONTEXT_LINES * 2) gap++;
      if (gap < steps.length && changed[gap]) { to = gap; continue; }
      to = Math.min(steps.length, next + CONTEXT_LINES);
      break;
    }
    const lead = index - from;
    let old_start = old_line - lead, new_start = new_line - lead, old_count = 0, new_count = 0;
    const body = [];
    for (let at = from; at < to; at++) {
      const [kind, text] = steps[at];
      if (lines.length + body.length < MAX_PATCH_LINES) body.push(`${kind === '=' ? ' ' : kind}${text}`);
      if (kind !== '+') old_count++;
      if (kind !== '-') new_count++;
    }
    for (let at = index; at < to; at++) {
      if (steps[at][0] !== '+') old_line++;
      if (steps[at][0] !== '-') new_line++;
    }
    lines.push(`@@ -${old_start},${old_count} +${new_start},${new_count} @@`, ...body);
    index = to;
    if (lines.length >= MAX_PATCH_LINES) { truncated = true; break; }
  }
  return { patch: lines.slice(0, MAX_PATCH_LINES).join('\n'), truncated: truncated || lines.length > MAX_PATCH_LINES };
}

/**
 * Each changed path's `{path, added, removed, patch, truncated}`, or `{path, skipped}` for a large or binary file.
 * @param {string} directory The working tree the paths are relative to.
 * @param {string[]} paths The paths the execution changed.
 * @param {Map} base What capture_base kept when the execution began.
 */
export function file_diffs(directory, paths, base = new Map()) {
  const results = [];
  let total = 0;
  for (const result of diff_batches(directory, paths.slice(0, MAX_FILES), base)) {
    if (result.patch && total + result.patch.length > MAX_TOTAL_PATCH_CHARS) {
      result.patch = '';
      result.truncated = true;
    }
    total += result.patch?.length || 0;
    results.push(result);
  }
  return results;
}

/** Keep only one batch of committed text in memory at a time. */
function* diff_batches(directory, paths, base) {
  for (let index = 0; index < paths.length; index += DIFF_FILE_BATCH_SIZE) {
    const batch = paths.slice(index, index + DIFF_FILE_BATCH_SIZE);
    const from_git = committed_files(directory, batch.filter(path => !base.has(path)));
    for (const path of batch) {
      const before = base.get(path) ?? from_git.get(path) ?? { missing: true };
      const after = read_text(join(directory, path));
      const skipped = before.skipped || after.skipped;
      if (skipped) yield { path, skipped };
      else yield { path, ...steps_between(before.text || '', after.text || ''),
        ...(before.missing ? { created: true } : {}), ...(after.missing ? { deleted: true } : {}) };
    }
  }
}

/** Identify a working directory consistently, so executions in the same cwd can be compared. */
export function cwd_key(directory) {
  if (!directory) return '';
  const path = resolve(directory).replaceAll('\\', '/');
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/**
 * Record each changed or untracked file's Git status and content hash in a Git working tree.
 * Returns null outside Git: free rooms then provide no automatic overlap detection.
 */
export function workspace_snapshot(directory) {
  if (!directory) return null;
  const deadline = performance.now() + MAX_SNAPSHOT_MS;
  const options = { encoding: 'utf8', windowsHide: true, timeout: MAX_SNAPSHOT_MS, killSignal: 'SIGKILL' };
  const prefix = spawnSync('git', ['-C', directory, 'rev-parse', '--show-prefix'], options);
  if (prefix.error?.code === 'ETIMEDOUT' || prefix.error?.code === 'ENOBUFS') throw scan_limit();
  if (prefix.status !== 0) return null;
  const folder = prefix.stdout.replace(/[\r\n]+$/, '');
  const remaining_ms = Math.ceil(deadline - performance.now());
  if (remaining_ms <= 0) throw scan_limit();
  const result = spawnSync('git', ['-C', directory, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
    { ...options, timeout: remaining_ms });
  if (result.error?.code === 'ETIMEDOUT' || result.error?.code === 'ENOBUFS') throw scan_limit();
  if (result.status !== 0) return null;
  const entries = new Map();
  const fields = result.stdout.split('\0').filter(Boolean);
  let hashed = 0;
  for (let index = 0; index < fields.length; index++) {
    if (entries.size >= MAX_SNAPSHOT_ENTRIES || performance.now() >= deadline) throw scan_limit();
    const status = fields[index].slice(0, 2), name = fields[index].slice(3);
    if (status[0] === 'R' || status[0] === 'C') index++; // The original path of a rename follows.
    if (!name.startsWith(folder)) continue;
    const path = name.slice(folder.length);
    let content = 'missing';
    try {
      const file = join(directory, path);
      const stat = statSync(file);
      if (stat.isFile() && stat.size <= MAX_HASHED_BYTES) {
        hashed += stat.size;
        if (hashed > MAX_SNAPSHOT_BYTES) throw scan_limit();
        content = createHash('sha256').update(read_snapshot_file(file, stat)).digest('hex');
      } else content = `size:${stat.size}`;
    } catch (error) {
      if (error.reason === 'scan_limit' || error.reason === 'changed_during_read') throw error;
      // Deleted files keep the marker.
    }
    entries.set(path, `${status}:${content}`);
  }
  if (performance.now() >= deadline) throw scan_limit();
  return entries;
}

/** Paths whose status or content differ between two snapshots of one working tree. */
export function changed_between(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter(path => before.get(path) !== after.get(path)).sort();
}

/**
 * The changed paths (relative, as git lists them) that the agent edited with its own tools, given the paths those tools
 * named, resolved against the execution working directory.
 */
export function edited_changes(changes, claimed, directory, platform = process.platform) {
  const paths = platform === 'win32' ? win32 : posix;
  const normal = path => {
    const absolute = paths.resolve(directory, path);
    return platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  const named = new Set([...claimed].map(normal));
  return changes.filter(path => named.has(normal(path)));
}
