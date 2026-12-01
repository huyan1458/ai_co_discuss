import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('worker failure rejects queued work, restarts on demand, and idle worker does not keep Node alive', async t => {
  const { directory } = fixture(t);
  const marker = join(directory, 'exited');
  const preload = join(directory, 'preload.mjs');
  const child = join(directory, 'child.mjs');
  const worker_url = new URL('../runner/workspace_worker.mjs', import.meta.url).href;
  writeFileSync(preload, [
    "import { parentPort, workerData } from 'node:worker_threads';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    'const marker = ' + JSON.stringify(marker) + ';',
    "if (workerData === 'codiscuss-workspace' && !existsSync(marker)) {",
    "  parentPort.once('message', () => { writeFileSync(marker, 'exited'); process.exit(71); });",
    '}',
  ].join('\n'));
  writeFileSync(child, [
    "import assert from 'node:assert/strict';",
    'import { capture_workspace, discard_workspace } from ' + JSON.stringify(worker_url) + ';',
    'const first = capture_workspace({ roots: [] }), second = capture_workspace({ roots: [] });',
    'for (const result of await Promise.allSettled([first, second])) {',
    "  assert.equal(result.status, 'rejected'); assert.match(result.reason.message, /exited with code 71/);",
    '}',
    'const { handle } = await capture_workspace({ roots: [] });',
    'assert.equal(typeof handle, "string");',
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
