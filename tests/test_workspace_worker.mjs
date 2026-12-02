import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { observe_checkpoint_write, restore_rewound_checkpoints } from '../runner/file_checkpoint.mjs';
import { cwd_key } from '../runner/file_diff.mjs';
import {
  capture_workspace, close_workspace_worker, commit_workspace_checkpoint, diff_workspace, discard_workspace,
} from '../runner/workspace_worker.mjs';

const ROOM = 'room';
const CHILD_TIMEOUT_MS = 10_000;
const SAMPLE_INTERVAL_MS = 10;
const MAX_SAMPLE_GAP_MS = 200;
const LARGE_FILE_COUNT = 384;
const LARGE_FILE_BYTES = 256 * 1024;
const exec_file = promisify(execFile);

function fixture(t) {
  const temp = resolve('.test-tmp');
  mkdirSync(temp, { recursive: true });
  const directory = mkdtempSync(join(temp, 'workspace-worker-'));
  const main = join(directory, 'main'), extra = join(directory, 'extra');
  const checkpoints_dir = join(directory, 'checkpoints');
  mkdirSync(main);
  mkdirSync(extra);
  t.after(async () => {
    await close_workspace_worker();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, main, extra, checkpoints_dir };
}

function git_init(directory) {
  const result = spawnSync('git', ['init', '--quiet', directory], { windowsHide: true });
  assert.equal(result.status, 0, result.stderr?.toString() ?? String(result.error));
}

function root(key, directory, checkpoint = false, writable = true) {
  return { key, directory, writable, checkpoint };
}

test('worker retains its baseline across provisional diff, final diff, and idempotent checkpoints', async t => {
  const { main, checkpoints_dir } = fixture(t);
  git_init(main);
  const file = join(main, 'text.txt');
  writeFileSync(file, 'start\r\n');
  const { handle, roots } = await capture_workspace({ roots: [root('main', main, true)] });
  assert.deepEqual(Object.keys(roots.main).sort(), ['checkpoint_root', 'directory', 'has_before']);
  assert.equal(roots.main.has_before, true);
  assert.equal(roots.main.checkpoint_root.root, main);
  const diff = { handle, main_key: 'main', edited: [file], diagnostics: { sample: true } };
  writeFileSync(file, 'start\r\nfirst\r\n');
  const interim = await diff_workspace({ ...diff, provisional: true });
  assert.deepEqual(interim.edited, ['text.txt']);
  assert.equal(interim.diffs[0].added, 1);
  assert.deepEqual(interim.diagnostics, { sample: true, file_attribution: { tracked: true, provisional: true, omitted: 0 } });
  writeFileSync(file, 'start\r\nfirst\r\nsecond\r\n');
  const final = await diff_workspace({ ...diff, provisional: false });
  assert.equal(final.diffs[0].added, 2);
  assert.equal(final.diagnostics.file_attribution.provisional, false);

  const digest = observe_checkpoint_write(roots.main.checkpoint_root, 'text.txt');
  assert.match(digest, /^[a-f0-9]{64}$/);
  const input = { handle, checkpoints_dir, room: ROOM, execution_id: 8,
    roots: [{ key: 'main', edited: ['text.txt'], observed: [['text.txt', digest]] }] };
  const first = commit_workspace_checkpoint(input);
  assert.equal(commit_workspace_checkpoint(input), first);
  const committed = await first;
  assert.equal(committed.committed, true);
  writeFileSync(file, 'later (not part of this checkpoint)');
  assert.deepEqual(await commit_workspace_checkpoint(input), committed);
  writeFileSync(file, 'start\r\nfirst\r\nsecond\r\n');
  assert.deepEqual(restore_rewound_checkpoints(checkpoints_dir, ROOM, [8]).restored, [{ root: main, path: 'text.txt' }]);
  assert.equal(readFileSync(file, 'utf8'), 'start\r\n');
  const pending = diff_workspace(diff);
  await discard_workspace(handle);
  assert.deepEqual((await pending).changes, []);
  await discard_workspace(handle);
  await discard_workspace('invalid');
  await assert.rejects(diff_workspace(diff), /handle unavailable/i);
});

test('extra paths retain canonical prefixes, and null is distinct from tracked zero edits', async t => {
  const { main, extra } = fixture(t);
  git_init(main);
  git_init(extra);
  const extra_file = join(extra, 'extra.txt');
  const prefix = cwd_key(extra) + '/';
  const { handle } = await capture_workspace({ roots: [root('main', main), root('extra', extra)] });
  writeFileSync(join(main, 'main.txt'), 'main\n');
  writeFileSync(extra_file, 'extra\n');
  const input = { handle, main_key: 'main', extra_keys: [{ key: 'extra', directory: extra, prefix }] };
  const untracked = await diff_workspace({ ...input, edited: null });
  const tracked = await diff_workspace({ ...input, edited: [] });
  assert.deepEqual(untracked.changes, ['main.txt', prefix + 'extra.txt']);
  assert.equal('edited' in untracked, false);
  assert.equal(untracked.diagnostics.file_attribution.tracked, false);
  assert.deepEqual(tracked.changes, untracked.changes);
  assert.deepEqual(tracked.edited, []);
  assert.equal(tracked.diagnostics.file_attribution.tracked, true);
  const attributed = await diff_workspace({ ...input, edited: [extra_file] });
  assert.deepEqual(attributed.changes, [prefix + 'extra.txt', 'main.txt']);
  assert.deepEqual(attributed.edited, [prefix + 'extra.txt']);
  assert.deepEqual(attributed.diffs.map(({ path, added }) => [path, added]), [[prefix + 'extra.txt', 1]]);
});

test('edits already in the captured baseline retain attribution in both roots, but never produce a patch', async t => {
  const { main, extra, checkpoints_dir } = fixture(t);
  git_init(main);
  git_init(extra);
  const path = 'overlap.txt', prefix = cwd_key(extra) + '/';
  const requested = [root('main', main, true), root('extra', extra, true)];
  for (const { directory } of requested) writeFileSync(join(directory, path), 'already edited\n');
  const { handle, roots } = await capture_workspace({ roots: requested });
  const input = { handle, main_key: 'main', extra_keys: [{ key: 'extra', directory: extra, prefix }] };
  assert.deepEqual((await diff_workspace({ ...input, edited: [] })).changes, []);
  const tainted = {
    main: ['./' + path, join(main, path), '../outside.txt'],
    extra: [join(extra, path), process.platform === 'win32' ? path.toUpperCase() : path],
  };
  const expected = [path, prefix + path];
  const final = await diff_workspace({ ...input, edited: [path], tainted, provisional: false });
  assert.deepEqual(final.changes, expected);
  assert.deepEqual(final.edited, expected);
  assert.equal(final.diffs, undefined);
  assert.deepEqual(final.diagnostics.file_attribution, { tracked: true, provisional: false, omitted: 0 });
  const result = await commit_workspace_checkpoint({ handle, checkpoints_dir, room: ROOM, execution_id: 10,
    roots: requested.map(({ key }) => ({ key, edited: [path], tainted: [path],
      observed: [[path, observe_checkpoint_write(roots[key].checkpoint_root, path)]] })) });
  assert.equal(result.committed, true);
  assert.deepEqual(result.manifest.roots.map(item => item.files),
    expected.map(() => [{ path, skipped_reason: 'changed_during_read' }]));

  writeFileSync(join(main, path), 'edited again\n');
  const with_git_change = await diff_workspace({ ...input, tainted });
  assert.deepEqual(with_git_change.changes, expected);
  assert.deepEqual(with_git_change.edited, expected);
  assert.equal(with_git_change.diffs, undefined);
  assert.equal(with_git_change.diagnostics.file_attribution.omitted, 0);
});

test('read-only Git and writable non-Git roots do not produce a Git report', async t => {
  const { directory, main, extra, checkpoints_dir } = fixture(t);
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = directory;
  t.after(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  git_init(extra);
  const { handle, roots } = await capture_workspace({ roots: [root('main', main, true), root('extra', extra, true, false)] });
  assert.equal(roots.main.has_before, false);
  assert.equal(roots.extra.has_before, false);
  assert.equal(roots.extra.checkpoint_root, null);
  assert.equal(await diff_workspace({ handle, main_key: 'main', extra_keys: ['extra'] }), null);
  const path = 'overlap.txt';
  writeFileSync(join(main, path), 'already edited');
  const diff = await diff_workspace({ handle, main_key: 'main', extra_keys: ['extra'], tainted: { main: [path] } });
  assert.deepEqual(diff.changes, [path]);
  assert.deepEqual(diff.edited, [path]);
  assert.equal(diff.diffs, undefined);
  const result = await commit_workspace_checkpoint({ handle, checkpoints_dir, room: ROOM, execution_id: 9,
    roots: [{ key: 'main', edited: [path], tainted: [path] }] });
  assert.deepEqual(result.manifest.roots[0].files, [{ path, skipped_reason: 'changed_during_read' }]);
});

test('oversized non-Git roots do not hide other roots or masquerade as a complete checkpoint', async t => {
  const { directory, main, extra, checkpoints_dir } = fixture(t);
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = directory;
  t.after(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  git_init(main);
  const large = join(extra, 'large.bin');
  writeFileSync(large, '');
  truncateSync(large, 201 * 1024 * 1024);
  const small = join(main, 'small.txt');
  writeFileSync(small, 'before');
  const { handle, roots } = await capture_workspace({ room: ROOM, roots: [
    root('main', main, true), root('extra:0', extra, true), root('read-only', extra, true, false),
  ] });
  assert.ok(roots.main.checkpoint_root);
  assert.equal(roots['extra:0'].checkpoint_reason, 'scan_limit');
  assert.equal(roots['extra:0'].checkpoint_root, null);
  assert.equal(roots['extra:0'].checkpoint_location.root, extra);
  assert.equal(roots['read-only'].checkpoint_reason, undefined);
  writeFileSync(small, 'after');
  const workspace_issues = [
    { root: 'extra:0', operation: 'checkpoint', reason: 'scan_limit' },
    { root: 'extra:0', operation: 'diff', reason: 'scan_limit' },
  ];
  const diff = await diff_workspace({ handle, extra_keys: ['extra:0'], edited: [small], diagnostics: { workspace_issues } });
  assert.deepEqual(diff.changes, ['small.txt']);
  assert.deepEqual(diff.diagnostics.workspace_issues, workspace_issues);
  const result = await commit_workspace_checkpoint({ handle, checkpoints_dir, room: ROOM, execution_id: 12,
    roots: [{ key: 'main', edited: ['small.txt'] }, { key: 'extra:0' }] });
  assert.equal(result.committed, true);
  const location = roots['extra:0'].checkpoint_location;
  assert.deepEqual(result.manifest.unavailable, [{ root: extra, dev: String(location.stat.dev), ino: String(location.stat.ino),
    reason: 'scan_limit', files: [] }]);
  const rewind = restore_rewound_checkpoints(checkpoints_dir, ROOM, [12]);
  assert.deepEqual(rewind.skipped_untracked, []);
  assert.equal(readFileSync(small, 'utf8'), 'before');
});

test('live baselines share an across-room budget and release it on discard or close', async t => {
  const { directory, main, extra, checkpoints_dir } = fixture(t);
  const preload = join(directory, 'small-budget.mjs');
  const child = join(directory, 'shared-budget.mjs');
  const worker_url = new URL('../runner/workspace_worker.mjs', import.meta.url).href;
  git_init(main);
  const bytes = Buffer.alloc(512 * 1024, 'x');
  for (const name of ['first.txt', 'second.txt']) writeFileSync(join(main, name), bytes);
  for (const name of ['first.bin', 'second.bin']) writeFileSync(join(extra, name), Buffer.alloc(2 * bytes.length));
  writeFileSync(preload, [
    "import { workerData } from 'node:worker_threads';",
    // Simulate other workers holding all except 4 MiB to keep the fixture small.
    "if (workerData?.role === 'codiscuss-workspace') {",
    '  for (let slot = 4; slot < workerData.slots.length; slot++) Atomics.store(workerData.slots, slot, -1);',
    '}',
  ].join('\n'));
  writeFileSync(child, [
    "import assert from 'node:assert/strict';",
    'import { capture_workspace, close_workspace_worker, commit_workspace_checkpoint, discard_workspace } from '
      + JSON.stringify(worker_url) + ';',
    'const main = ' + JSON.stringify(main) + ', extra = ' + JSON.stringify(extra) + ';',
    'process.env.GIT_CEILING_DIRECTORIES = ' + JSON.stringify(directory) + ';',
    "const capture = (room, directory = main, writable = true) => capture_workspace({ room, roots: [{ key: 'main', directory, writable, checkpoint: true }] });",
    "const read_only = await capture('read-only', main, false);",
    'assert.equal(read_only.roots.main.checkpoint_root, null);',
    'assert.equal(read_only.roots.main.checkpoint_reason, undefined);',
    "const first = await capture('first');",
    'assert.equal(first.roots.main.has_before, true); assert.ok(first.roots.main.checkpoint_root);',
    "const too_large = await capture('non-git', extra);",
    "assert.equal(too_large.roots.main.checkpoint_reason, 'baseline_quota');",
    "const partial = await capture('partial');",
    "assert.equal(partial.roots.main.diff_reason, 'baseline_quota'); assert.ok(partial.roots.main.checkpoint_root);",
    "const skipped = await capture('saturated');",
    "assert.equal(skipped.roots.main.diff_reason, 'baseline_quota');",
    "assert.equal(skipped.roots.main.checkpoint_reason, 'baseline_quota');",
    'const result = await commit_workspace_checkpoint({ handle: skipped.handle, checkpoints_dir: '
      + JSON.stringify(checkpoints_dir) + ", room: 'saturated', execution_id: 1, roots: [{ key: 'main', edited: ['new.txt'] }] });",
    'const location = skipped.roots.main.checkpoint_location;',
    'assert.deepEqual(result.manifest, { execution_id: 1, roots: [], unavailable: [{ root: location.root,'
      + ' dev: String(location.stat.dev), ino: String(location.stat.ino), reason: "baseline_quota",'
      + ' files: [{ path: "new.txt", skipped_reason: "baseline_quota" }] }] });',
    'await discard_workspace(first.handle); await discard_workspace(first.handle);',
    "const recovered = await capture('recovered');",
    'assert.equal(recovered.roots.main.has_before, true); assert.ok(recovered.roots.main.checkpoint_root);',
    'await close_workspace_worker();',
    "const restarted = await capture('restarted');",
    'assert.equal(restarted.roots.main.has_before, true); assert.ok(restarted.roots.main.checkpoint_root);',
    'await close_workspace_worker();',
  ].join('\n'));
  await exec_file(process.execPath, ['--import', pathToFileURL(preload).href, child], { timeout: CHILD_TIMEOUT_MS });
});

test('a timed-out capture retires only its active worker generation', async t => {
  const { directory, main, checkpoints_dir } = fixture(t);
  const preload = join(directory, 'slow-room.mjs');
  const child = join(directory, 'parallel-rooms.mjs');
  const worker_url = new URL('../runner/workspace_worker.mjs', import.meta.url).href;
  git_init(main);
  writeFileSync(join(main, 'text.txt'), 'before\n');
  writeFileSync(preload, [
    "import { BroadcastChannel, parentPort, workerData } from 'node:worker_threads';",
    "if (workerData?.role === 'codiscuss-workspace') parentPort.on('message', ({ input, op }) => {",
    "  if (op !== 'capture' || input.roots[0]?.key !== 'blocked') return;",
    "  const channel = new BroadcastChannel('workspace-timeout');",
    "  channel.postMessage('blocked'); channel.close();",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
    '});',
  ].join('\n'));
  writeFileSync(child, [
    "import assert from 'node:assert/strict';",
    "import { BroadcastChannel } from 'node:worker_threads';",
    'import { capture_workspace, close_workspace_worker, commit_workspace_checkpoint, diff_workspace, discard_workspace } from '
      + JSON.stringify(worker_url) + ';',
    'const directory = ' + JSON.stringify(main) + ', checkpoints_dir = ' + JSON.stringify(checkpoints_dir) + ';',
    "const capture = (room, signal) => capture_workspace({ room, signal, roots: [{ key: 'main', directory, writable: true, checkpoint: true }] });",
    "const channel = new BroadcastChannel('workspace-timeout');",
    'const blocked = new Promise(resolve => { channel.onmessage = event => resolve(event.data); });',
    'const completed = new AbortController(), timed_out = new AbortController(), queued = new AbortController();',
    "const old = await capture('slow', completed.signal);",
    "const capture_pending = capture_workspace({ room: 'slow', signal: timed_out.signal, roots: [{ key: 'blocked' }] });",
    "assert.equal(await blocked, 'blocked'); channel.close();",
    "const fast = await capture('fast');",
    'const pending_diff = diff_workspace({ handle: old.handle });',
    "const queued_capture = capture('slow', queued.signal);",
    "const timeout = new Error('test capture timed out');",
    'const expected = Promise.all([capture_pending, pending_diff, queued_capture].map(pending => assert.rejects(pending, timeout)));',
    'completed.abort();',
    'timed_out.abort(timeout);',
    'await expected;',
    "const next_capture = capture('slow');",
    'queued.abort();',
    'await discard_workspace(old.handle);',
    'const next = await next_capture;',
    'assert.equal(next.roots.main.has_before, true);',
    'assert.deepEqual((await diff_workspace({ handle: next.handle })).changes, []);',
    'assert.deepEqual((await diff_workspace({ handle: fast.handle })).changes, []);',
    'await assert.rejects(diff_workspace({ handle: old.handle }), /handle unavailable/i);',
    'const location = old.roots.main.checkpoint_root;',
    'const fallback = await commit_workspace_checkpoint({ handle: old.handle, checkpoints_dir, room: "checkpoint-room",'
      + ' workspace_room: "slow", execution_id: 1, roots: [{ key: "main", directory, location, edited: ["text.txt"] }] });',
    'assert.deepEqual(fallback.manifest, { execution_id: 1, roots: [], unavailable: [{ root: location.root,'
      + ' dev: String(location.stat.dev), ino: String(location.stat.ino), reason: "workspace_handle_unavailable",'
      + ' files: [{ path: "text.txt", skipped_reason: "workspace_handle_unavailable" }] }] });',
    'const closing = close_workspace_worker();',
    "const late = assert.rejects(capture('slow'), /worker closed/i);",
    'await Promise.all([closing, late]);',
  ].join('\n'));
  await exec_file(process.execPath, ['--import', pathToFileURL(preload).href, child], { timeout: CHILD_TIMEOUT_MS });
});

test('worker failure rejects queued work, restarts on demand, and idle worker does not keep Node alive', async t => {
  const { directory, main } = fixture(t);
  const preload = join(directory, 'preload.mjs');
  const child = join(directory, 'child.mjs');
  const worker_url = new URL('../runner/workspace_worker.mjs', import.meta.url).href;
  git_init(main);
  writeFileSync(join(main, 'text.txt'), Buffer.alloc(512 * 1024, 'x'));
  writeFileSync(preload, [
    "import { parentPort, workerData } from 'node:worker_threads';",
    "if (workerData?.role === 'codiscuss-workspace') {",
    '  for (let slot = 1; slot < workerData.slots.length; slot++) Atomics.store(workerData.slots, slot, -1);',
    "  parentPort.on('message', ({ op }) => { if (op === 'diff') process.exit(71); });",
    '}',
  ].join('\n'));
  writeFileSync(child, [
    "import assert from 'node:assert/strict';",
    'import { capture_workspace, diff_workspace, discard_workspace } from ' + JSON.stringify(worker_url) + ';',
    'const roots = [{ key: "main", writable: true, directory: ' + JSON.stringify(main) + ' }];',
    'const prior = await capture_workspace({ roots });',
    'assert.equal(prior.roots.main.has_before, true);',
    'const first = diff_workspace({ handle: prior.handle }), second = capture_workspace({ roots });',
    'for (const result of await Promise.allSettled([first, second])) {',
    "  assert.equal(result.status, 'rejected'); assert.match(result.reason.message, /exited with code 71/);",
    '}',
    'const { handle, roots: captured } = await capture_workspace({ roots });',
    'assert.equal(captured.main.has_before, true);',
    'await discard_workspace(handle);',
    // Deliberately no close: the parent enforces the exit deadline.
  ].join('\n'));
  await exec_file(process.execPath, ['--import', pathToFileURL(preload).href, child], { timeout: CHILD_TIMEOUT_MS });
});

test('large workspace capture leaves main-thread timers responsive', async t => {
  const { main } = fixture(t);
  git_init(main);
  const bytes = Buffer.alloc(LARGE_FILE_BYTES, 'a');
  for (let index = 0; index < LARGE_FILE_COUNT; index++) writeFileSync(join(main, 'file-' + index), bytes);
  let samples = 0, max_gap = 0, last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max_gap = Math.max(max_gap, now - last);
    last = now;
    samples++;
  }, SAMPLE_INTERVAL_MS);
  let result;
  const started = performance.now();
  try { result = await capture_workspace({ roots: [root('main', main, true)] }); }
  finally {
    clearInterval(timer);
    max_gap = Math.max(max_gap, performance.now() - last);
  }
  await discard_workspace(result.handle);
  assert.equal(result.roots.main.has_before, true);
  assert.ok(result.roots.main.checkpoint_root);
  t.diagnostic('96 MiB: capture ' + (performance.now() - started).toFixed(1)
    + ' ms, samples ' + samples + ', max gap ' + max_gap.toFixed(1) + ' ms');
  assert.ok(samples >= 2, 'main thread did not see two timer ticks during capture');
  assert.ok(max_gap < MAX_SAMPLE_GAP_MS, 'main thread timer gap was ' + max_gap.toFixed(1) + ' ms');
});
