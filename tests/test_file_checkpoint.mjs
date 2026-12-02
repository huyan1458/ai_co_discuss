import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
  truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  cleanup_room_checkpoints, commit_execution_checkpoint, inspect_checkpoint_root, observe_checkpoint_write,
  prepare_checkpoint_base, prune_room_checkpoints,
  restore_rewound_checkpoints,
} from '../runner/file_checkpoint.mjs';

const ROOM = 'room';

function fixture(t) {
  const temp = resolve('.test-tmp');
  mkdirSync(temp, { recursive: true });
  const directory = mkdtempSync(join(temp, 'checkpoint-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'project'), storage = join(directory, 'checkpoints');
  mkdirSync(root);
  return { directory, root, storage, file: path => join(root, path),
    prepare: () => prepare_checkpoint_base(root),
    commit: (id, base, edited) => commit_execution_checkpoint(storage, ROOM, id, [{ base, edited }]),
    restore: ids => restore_rewound_checkpoints(storage, ROOM, ids),
  };
}

test('restores original binary and CRLF bytes, deletes only an attributed addition, and recreates a deletion', t => {
  const work = fixture(t);
  const original = Buffer.from([0xff, 0, 13, 10]);
  writeFileSync(work.file('old'), original, { mode: 0o640 });
  writeFileSync(work.file('deleted'), 'bring back');
  const base = work.prepare(), before_mode = statSync(work.file('old')).mode;
  writeFileSync(work.file('old'), 'changed');
  unlinkSync(work.file('deleted'));
  writeFileSync(work.file('new'), 'new');
  writeFileSync(work.file('unrelated'), 'leave alone');
  work.commit(1, base, ['old', 'new', 'deleted']);
  const result = work.restore([1]);
  assert.deepEqual(result.restored.map(item => item.path), ['old', 'new', 'deleted']);
  assert.deepEqual(result.skipped_modified, []);
  assert.deepEqual(readFileSync(work.file('old')), original);
  assert.equal(statSync(work.file('old')).mode, before_mode);
  assert.equal(existsSync(work.file('new')), false);
  assert.equal(readFileSync(work.file('deleted'), 'utf8'), 'bring back');
  assert.equal(readFileSync(work.file('unrelated'), 'utf8'), 'leave alone');
});

test('a later edit or recreation blocks rewind by raw byte comparison', t => {
  const work = fixture(t);
  writeFileSync(work.file('old'), 'before');
  writeFileSync(work.file('deleted'), 'before');
  const base = work.prepare();
  writeFileSync(work.file('old'), 'after\r\n');
  writeFileSync(work.file('new'), 'new');
  unlinkSync(work.file('deleted'));
  work.commit(1, base, ['old', 'new', 'deleted']);
  writeFileSync(work.file('old'), 'after\n');
  writeFileSync(work.file('new'), 'later');
  writeFileSync(work.file('deleted'), 'recreated');
  const result = work.restore([1]);
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.skipped_modified.map(({ path, reason }) => [path, reason]),
    [['old', 'modified'], ['new', 'modified'], ['deleted', 'modified']]);
  assert.equal(readFileSync(work.file('old'), 'utf8'), 'after\n');
  assert.equal(readFileSync(work.file('new'), 'utf8'), 'later');
  assert.equal(readFileSync(work.file('deleted'), 'utf8'), 'recreated');
});

test('chains out-of-order execution IDs but leaves paths with intervening edits untouched', t => {
  const work = fixture(t);
  const paths = ['continuous', 'intervening'];
  for (const path of paths) writeFileSync(work.file(path), 'before both');
  const first = work.prepare();
  for (const path of paths) writeFileSync(work.file(path), 'first');
  work.commit(1, first, paths);
  writeFileSync(work.file('intervening'), 'user edit');
  const second = work.prepare();
  for (const path of paths) writeFileSync(work.file(path), 'second');
  work.commit(2, second, paths);
  const result = work.restore([1, 2, 2]);
  assert.deepEqual(result.restored.map(item => item.path), ['continuous']);
  assert.deepEqual(result.skipped_modified.map(({ path, reason }) => [path, reason]), [['intervening', 'chain_mismatch']]);
  assert.equal(readFileSync(work.file('continuous'), 'utf8'), 'before both');
  assert.equal(readFileSync(work.file('intervening'), 'utf8'), 'second');
});

test('rewind leaves a later checkpoint untouched when an earlier execution lacked a baseline for its directory', t => {
  const work = fixture(t), extra = join(work.directory, 'extra');
  mkdirSync(extra);
  writeFileSync(work.file('main'), 'original');
  writeFileSync(join(extra, 'existing'), 'original');
  const main = work.prepare(), location = inspect_checkpoint_root(extra);
  writeFileSync(work.file('main'), 'first');
  writeFileSync(join(extra, 'existing'), 'first');
  writeFileSync(join(extra, 'added'), 'first');
  writeFileSync(join(extra, 'unobserved'), 'first');
  const manifest = commit_execution_checkpoint(work.storage, ROOM, 100, [
    { base: main, edited: ['main'] }, { location, edited: ['existing', 'added'], reason: 'baseline_quota' },
  ]);
  const paths = ['existing', 'added', 'unobserved'];
  const later_root = process.platform === 'win32' ? join(work.directory, 'EXTRA') : extra;
  const later = prepare_checkpoint_base(later_root);
  for (const path of paths) writeFileSync(join(extra, path), 'second');
  commit_execution_checkpoint(work.storage, ROOM, 101, [{ base: later, edited: paths }]);

  const result = work.restore([100, 101]);
  assert.deepEqual(result.restored.map(({ path }) => path), ['main']);
  assert.deepEqual(result.skipped_modified.map(({ path, reason }) => [path, reason]),
    paths.map(path => [path, 'baseline_quota']));
  assert.deepEqual(result.skipped_untracked, [{ execution_id: 100, reason: 'baseline_quota' }]);
  assert.equal(readFileSync(work.file('main'), 'utf8'), 'original');
  for (const path of paths) assert.equal(readFileSync(join(extra, path), 'utf8'), 'second');
  assert.deepEqual(manifest.unavailable, [{ root: extra, dev: String(location.stat.dev), ino: String(location.stat.ino),
    reason: 'baseline_quota', files: ['existing', 'added'].map(path => ({ path, skipped_reason: 'baseline_quota' })) }]);
});

test('an untouched degraded extra directory does not produce a skipped result', t => {
  const work = fixture(t), extra = join(work.directory, 'extra');
  mkdirSync(extra);
  writeFileSync(work.file('main'), 'original');
  const main = work.prepare();
  writeFileSync(work.file('main'), 'edited');
  const manifest = commit_execution_checkpoint(work.storage, ROOM, 1, [
    { base: main, edited: ['main'] }, { location: inspect_checkpoint_root(extra), edited: [], reason: 'scan_limit' },
  ]);
  assert.deepEqual(work.restore([1]), {
    restored: [{ root: work.root, path: 'main' }], skipped_modified: [], skipped_untracked: [],
  });
  assert.deepEqual(manifest.unavailable[0].files, []);
});

test('overlapping checkpoint roots use the most specific directory of the earlier execution', t => {
  const work = fixture(t), nested = work.file('nested'), safe = work.file('safe');
  mkdirSync(nested);
  mkdirSync(safe);
  const paths = ['outside', 'nested/child', 'safe/child'];
  for (const path of paths) writeFileSync(work.file(path), 'original');
  const nested_location = inspect_checkpoint_root(nested), safe_base = prepare_checkpoint_base(safe);
  for (const path of paths) writeFileSync(work.file(path), 'first');
  commit_execution_checkpoint(work.storage, ROOM, 1, [
    { location: inspect_checkpoint_root(work.root), edited: ['outside'], reason: 'scan_limit' },
    { location: nested_location, edited: [], reason: 'baseline_quota' }, { base: safe_base, edited: ['child'] },
  ]);
  const later = work.prepare();
  for (const path of paths) writeFileSync(work.file(path), 'second');
  work.commit(2, later, paths);
  const result = work.restore([1, 2]);
  assert.deepEqual(result.restored.map(({ path }) => path), ['safe/child']);
  assert.deepEqual(result.skipped_modified.map(({ path, reason }) => [path, reason]), [
    ['outside', 'scan_limit'], ['nested/child', 'baseline_quota'],
  ]);
  assert.equal(readFileSync(work.file('safe/child'), 'utf8'), 'original');
  assert.equal(readFileSync(work.file('nested/child'), 'utf8'), 'second');
});

test('an earlier unavailable child root blocks a later parent checkpoint for that child only', t => {
  const work = fixture(t), nested = work.file('nested');
  mkdirSync(nested);
  mkdirSync(work.file('nested-sibling'));
  const paths = ['nested/child', 'nested-sibling/other'];
  writeFileSync(work.file(paths[0]), 'after missed edit');
  writeFileSync(work.file(paths[1]), 'original');
  commit_execution_checkpoint(work.storage, ROOM, 1, [
    { base: work.prepare(), edited: [] }, { location: inspect_checkpoint_root(nested), reason: 'scan_limit' },
  ]);
  const later = work.prepare();
  for (const path of paths) writeFileSync(work.file(path), 'latest');
  work.commit(2, later, paths);

  const result = work.restore([1, 2]);
  assert.deepEqual(result.restored, [{ root: work.root, path: paths[1] }]);
  assert.deepEqual(result.skipped_modified, [{ root: work.root, path: paths[0], reason: 'scan_limit' }]);
  assert.equal(readFileSync(work.file(paths[0]), 'utf8'), 'latest');
  assert.equal(readFileSync(work.file(paths[1]), 'utf8'), 'original');
});

test('a relocated directory keeps the earlier missing baseline even at the path of a healthy root', t => {
  const work = fixture(t), extra = join(work.directory, 'x');
  mkdirSync(extra);
  writeFileSync(join(extra, 'file'), 'first');
  commit_execution_checkpoint(work.storage, ROOM, 1, [
    { base: work.prepare(), edited: [] }, { location: inspect_checkpoint_root(extra), reason: 'scan_limit' },
  ]);
  renameSync(work.root, join(work.directory, 'previous'));
  renameSync(extra, work.root);
  const later = work.prepare();
  writeFileSync(work.file('file'), 'latest');
  work.commit(2, later, ['file']);

  const result = work.restore([1, 2]);
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.skipped_modified, [{ root: work.root, path: 'file', reason: 'scan_limit' }]);
  assert.equal(readFileSync(work.file('file'), 'utf8'), 'latest');
});

for (const reason of ['scan_limit', 'checkpoint_unavailable']) {
  test(`rewind handles an earlier checkpoint with no directory information (${reason})`, t => {
    const work = fixture(t);
    if (reason === 'scan_limit') {
      // Older versions wrote the reason alone, without the location of the unavailable root.
      const manifest = commit_execution_checkpoint(work.storage, ROOM, 1, [{ reason }]);
      assert.deepEqual(manifest.unavailable, [reason]);
    }
    writeFileSync(work.file('file'), 'first');
    const later = work.prepare();
    writeFileSync(work.file('file'), 'second');
    work.commit(2, later, ['file']);
    const result = work.restore([1, 2]);
    assert.deepEqual(result.restored, []);
    assert.deepEqual(result.skipped_modified, [{ root: work.root, path: 'file', reason }]);
    assert.deepEqual(result.skipped_untracked, [{ execution_id: 1, reason }]);
    assert.equal(readFileSync(work.file('file'), 'utf8'), 'second');
  });
}

test('rejects traversal and junctions during capture and links introduced after commit', t => {
  const work = fixture(t);
  const outside = join(work.directory, 'outside');
  mkdirSync(outside);
  mkdirSync(work.file('inside'));
  writeFileSync(join(outside, 'file'), 'matching after');
  writeFileSync(work.file('inside/file'), 'before');
  symlinkSync(outside, work.file('link'), process.platform === 'win32' ? 'junction' : 'dir');
  const base = work.prepare();
  writeFileSync(work.file('inside/file'), 'matching after');
  const manifest = work.commit(1, base, ['../outside/file', 'link/file', 'inside/../inside/file', 'inside/file']);
  assert.deepEqual(manifest.roots[0].files.map(item => item.skipped_reason),
    ['outside_root', 'symlink', 'outside_root', undefined]);
  renameSync(work.file('inside'), work.file('moved'));
  symlinkSync(outside, work.file('inside'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = work.restore([1]);
  assert.deepEqual(result.restored, []);
  assert.equal(result.skipped_modified.find(item => item.path === 'inside/file').reason, 'symlink');
  assert.equal(readFileSync(join(outside, 'file'), 'utf8'), 'matching after');
  assert.equal(readFileSync(work.file('moved/file'), 'utf8'), 'matching after');
  assert.throws(() => cleanup_room_checkpoints(work.storage, '../outside'), /invalid_room/);
});

function git(root, args, input) {
  const result = spawnSync('git', ['-C', root, ...args], { input, windowsHide: true });
  assert.equal(result.status, 0, result.stderr?.toString() ?? String(result.error));
}

test('pins the original Git revision and preserves a clean CRLF checkout as raw bytes', t => {
  const work = fixture(t);
  git(work.root, ['init']);
  git(work.root, ['config', 'core.autocrlf', 'false']);
  git(work.root, ['fast-import', '--quiet'], [
    'commit refs/heads/checkpoint-fixture', 'committer Test <test@example.invalid> 1000000000 +0000',
    'data 4', 'seed', 'M 100644 inline .gitattributes', 'data 14', '*.txt eol=crlf',
    'M 100644 inline plain', 'data 4', 'base', 'M 100644 inline windows.txt', 'data 5', 'base\n', '', 'done', '',
  ].join('\n'));
  // In the isolated fixture, materialize the branch without switching the repository under test.
  git(work.root, ['symbolic-ref', 'HEAD', 'refs/heads/checkpoint-fixture']);
  git(work.root, ['read-tree', '-m', '-u', 'HEAD']);
  assert.equal(readFileSync(work.file('windows.txt'), 'utf8'), 'base\r\n');
  let retained = 0;
  const base = prepare_checkpoint_base(work.root, {
    reserve: bytes => { retained += bytes; }, release: bytes => { retained -= bytes; },
  });
  assert.equal(retained, Buffer.byteLength('base\r\n'));
  assert.equal(base.retained_bytes, retained);
  writeFileSync(work.file('plain'), 'new');
  writeFileSync(work.file('windows.txt'), 'new\r\n');
  git(work.root, ['symbolic-ref', 'HEAD', 'refs/heads/unborn-fixture']);
  work.commit(1, base, ['plain', 'windows.txt']);
  assert.deepEqual(work.restore([1]).restored.map(item => item.path), ['plain', 'windows.txt']);
  assert.equal(readFileSync(work.file('plain'), 'utf8'), 'base');
  assert.equal(readFileSync(work.file('windows.txt'), 'utf8'), 'base\r\n');
});

test('a file ignored at baseline cannot be mistaken for an addition after ignore rules change', t => {
  const work = fixture(t);
  git(work.root, ['init']);
  mkdirSync(work.file('ignored'));
  writeFileSync(work.file('.gitignore'), 'ignored/\n');
  writeFileSync(work.file('ignored/file'), 'already existed');
  const base = work.prepare();
  unlinkSync(work.file('.gitignore'));
  writeFileSync(work.file('ignored/file'), 'edited');
  work.commit(1, base, ['ignored/file']);
  assert.deepEqual(work.restore([1]).skipped_modified.map(item => item.reason), ['ignored_before']);
  assert.equal(readFileSync(work.file('ignored/file'), 'utf8'), 'edited');
});

test('Git checkpoint inventory rejects oversized commit trees and indexes before reserving file content', t => {
  const work = fixture(t);
  git(work.root, ['init']);
  git(work.root, ['fast-import', '--quiet'], [
    'blob', 'mark :1', 'data 1', 'a',
    'commit refs/heads/checkpoint-fixture', 'committer Test <test@example.invalid> 1000000000 +0000',
    'data 4', 'seed',
    ...Array.from({ length: 5_001 }, (_, index) => `M 100644 :1 file-${index}`), '', 'done', '',
  ].join('\n'));
  writeFileSync(work.file('untracked'), 'before');
  let reserved = 0;
  const prepare = () => prepare_checkpoint_base(work.root, { reserve: bytes => { reserved += bytes; } });
  git(work.root, ['symbolic-ref', 'HEAD', 'refs/heads/checkpoint-fixture']);
  assert.throws(prepare, { reason: 'scan_limit' });
  git(work.root, ['symbolic-ref', 'HEAD', 'refs/heads/unborn-fixture']);
  git(work.root, ['read-tree', 'refs/heads/checkpoint-fixture']);
  assert.throws(prepare, { reason: 'scan_limit' });
  assert.equal(reserved, 0);
});

test('Git checkpoints reject excess bytes and fail closed with a corrupt index or branch', t => {
  const work = fixture(t);
  git(work.root, ['init']);
  const large = work.file('large');
  writeFileSync(large, '');
  truncateSync(large, 200 * 1024 * 1024 + 1);
  assert.throws(work.prepare, { reason: 'scan_limit' });
  unlinkSync(large);
  writeFileSync(work.file('small'), 'original');
  writeFileSync(work.file('.git/index'), 'corrupt');
  assert.throws(work.prepare, { reason: 'io_error' });
  unlinkSync(work.file('.git/index'));
  git(work.root, ['symbolic-ref', 'HEAD', 'refs/heads/checkpoint-fixture']);
  writeFileSync(work.file('.git/refs/heads/checkpoint-fixture'), 'corrupt');
  assert.throws(work.prepare, { reason: 'io_error' });
  assert.equal(readFileSync(work.file('small'), 'utf8'), 'original');
});

test('the 10 MiB boundary excludes both oversized baselines and oversized final files', t => {
  const work = fixture(t);
  const at_limit = Buffer.alloc(10 * 1024 * 1024);
  writeFileSync(work.file('large_before'), at_limit);
  const base = work.prepare();
  writeFileSync(work.file('large_before'), 'after');
  writeFileSync(work.file('large_after'), at_limit);
  work.commit(1, base, ['large_before', 'large_after']);
  assert.deepEqual(work.restore([1]).skipped_modified.map(item => item.reason), ['too_large', 'too_large']);
  assert.equal(readFileSync(work.file('large_before'), 'utf8'), 'after');
  assert.equal(statSync(work.file('large_after')).size, at_limit.length);
});

test('evicts oldest IDs by count and stored bytes and cleans only the selected room', t => {
  const work = fixture(t), base = work.prepare();
  const room = join(work.storage, ROOM);
  for (let id = 1; id <= 51; id++) work.commit(id, base, []);
  assert.equal(readdirSync(room).length, 50);
  assert.equal(existsSync(join(room, '1')), false);
  assert.equal(existsSync(join(room, '2')), true);
  const newest = statSync(join(room, '51', 'manifest.json')).size;
  assert.equal(prune_room_checkpoints(work.storage, ROOM, { max_bytes: newest }).length, 49);
  assert.deepEqual(readdirSync(room), ['51']);
  assert.deepEqual(work.restore([1]).skipped_untracked, [{ execution_id: 1, reason: 'checkpoint_unavailable' }]);
  commit_execution_checkpoint(work.storage, 'other', 1, []);
  cleanup_room_checkpoints(work.storage, ROOM);
  assert.equal(existsSync(room), false);
  assert.equal(existsSync(join(work.storage, 'other', '1')), true);
});

test('lightweight root identity rejects linked ancestors and invalidates observations after root replacement', t => {
  const work = fixture(t);
  const parent = work.file('parent'), original = join(parent, 'project');
  mkdirSync(original, { recursive: true });
  writeFileSync(join(original, 'text.txt'), 'original\r\n');
  const root = inspect_checkpoint_root(original);
  assert.deepEqual(root, { root: original, stat: { dev: statSync(original, { bigint: true }).dev,
    ino: statSync(original, { bigint: true }).ino } });
  assert.match(observe_checkpoint_write(root, 'text.txt'), /^[0-9a-f]{64}$/);
  assert.equal(inspect_checkpoint_root(join(original, 'missing')), null);
  assert.equal(inspect_checkpoint_root(join(original, 'text.txt')), null);

  const relocated = work.file('relocated');
  renameSync(parent, relocated);
  symlinkSync(relocated, parent, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(inspect_checkpoint_root(original), null);
  assert.equal(observe_checkpoint_write(root, 'text.txt'), undefined);
  assert.throws(() => prepare_checkpoint_base(original), /symlink/);
  assert.equal(readFileSync(join(relocated, 'project', 'text.txt'), 'utf8'), 'original\r\n');
});

test('tainted paths are not used as rollback baselines even with matching observations', t => {
  const work = fixture(t);
  writeFileSync(work.file('overlap.txt'), 'overlapping write already happened\r\n');
  writeFileSync(work.file('safe.txt'), 'original\r\n');
  const base = work.prepare();
  writeFileSync(work.file('overlap.txt'), 'latest write\r\n');
  writeFileSync(work.file('safe.txt'), 'new\r\n');
  const edited = ['overlap.txt', 'safe.txt'];
  const observed = new Map(edited.map(path => [path, observe_checkpoint_write(base, path)]));
  const tainted = process.platform === 'win32' ? new Set(['OVERLAP.TXT']) : ['overlap.txt'];
  const manifest = commit_execution_checkpoint(work.storage, ROOM, 1, [{ base, edited, observed, tainted }]);
  assert.deepEqual(manifest.roots[0].files[0], { path: 'overlap.txt', skipped_reason: 'changed_during_read' });
  const result = work.restore([1]);
  assert.deepEqual(result.restored.map(item => item.path), ['safe.txt']);
  assert.deepEqual(result.skipped_modified.map(({ path, reason }) => [path, reason]), [['overlap.txt', 'changed_during_read']]);
  assert.equal(readFileSync(work.file('overlap.txt'), 'utf8'), 'latest write\r\n');
  assert.equal(readFileSync(work.file('safe.txt'), 'utf8'), 'original\r\n');
});
