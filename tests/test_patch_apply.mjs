import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { commit_execution_checkpoint, prepare_checkpoint_base, restore_rewound_checkpoints } from '../runner/file_checkpoint.mjs';
import { inspect_room_patch, prepare_proposal, run_room_patch } from '../runner/patch_apply.mjs';
import { relayed_command, ROOM_ACTIONS, run_launch_command } from '../runner/remote_launch.mjs';

const sha = value => value === null ? null : createHash('sha256').update(value).digest('hex');
const state = result => result.check;
const hunk = (path, before, after) => {
  const op = before === null ? 'create' : after === null ? 'delete' : 'modify';
  const marker = '\\ No newline at end of file\n';
  const records = (prefix, text) => (text?.match(/[^\n]*\n|[^\n]+$/g) || [])
    .map(line => prefix + line + (line.endsWith('\n') ? '' : '\n' + marker));
  const removed = records('-', before), added = records('+', after);
  const rows = '--- ' + (op === 'create' ? '/dev/null' : 'a/' + path)
    + '\n+++ ' + (op === 'delete' ? '/dev/null' : 'b/' + path) + '\n';
  const range = n => n ? '1,' + n : '0,0';
  const patch = rows + (added.length || removed.length
    ? '@@ -' + range(removed.length) + ' +' + range(added.length) + ' @@\n' + removed.join('') + added.join('') : '');
  return { path, op, base_sha256: sha(before), after_sha256: sha(after), patch, added: added.length, removed: removed.length };
};

function fixture(t) {
  const temp = resolve('.test-tmp');
  mkdirSync(temp, { recursive: true });
  const home = mkdtempSync(join(temp, 'patch-')), root = join(home, 'project');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(root);
  return { root, home, config: { cwd: root }, file: path => join(root, path) };
}

function proposal(root, files, fields = {}) {
  return { execution_id: 8, version: 1, root: 0, root_id: '0'.repeat(16), status: 'proposed', proposal_revision: 1,
    target_directory: root, files, patch_sha256: sha(JSON.stringify(files.map(f => [f.path, f.op, f.base_sha256, f.after_sha256, f.patch]))), ...fields };
}

function operations(config, record, faults = {}) {
  const events = [];
  const snapshot = () => inspect_room_patch(config, record, { active_writers: faults.active_writers });
  let revert_from;
  const action = async body => {
    if (body.action === "begin_revert") revert_from = record.status;
    assert.equal(body.proposal_revision, record.proposal_revision);
    events.push(body.action);
    if (faults[body.action]) await faults[body.action]();
    record.status = { begin_apply: 'applying', complete_apply: 'applied', begin_revert: 'reverting', complete_revert: 'reverted', abort_revert: revert_from, abort_apply: 'proposed' }[body.action];
    return { ...record, proposal_revision: ++record.proposal_revision };
  };
  return { events, snapshot, run: (op, revision) => run_room_patch({ op, revision }, { snapshot, action }) };
}

test('creates, modifies and deletes without Git and reverses exact BOM, CRLF and unterminated bytes', async t => {
  const { root, config, file } = fixture(t);
  const before = '\uFEFF旧\r\nline\nlast', after = '\uFEFF新\r\nline\nchanged';
  writeFileSync(file('notes.txt'), before);
  writeFileSync(file('old.txt'), '');
  const record = proposal(root, [hunk('notes.txt', before, after), hunk('nested/new.txt', null, 'created\r\n'),
    hunk('nested/empty.txt', null, ''), hunk('old.txt', '', null)]);
  const { run, events } = operations(config, record);
  const checked = await run('check');
  assert.equal(checked.can_apply, true);
  assert.equal(checked.requires_confirm, false);
  await run('apply', checked.worktree_revision);
  assert.deepEqual(readFileSync(file('notes.txt')), Buffer.from(after));
  assert.deepEqual(readFileSync(file('nested/new.txt')), Buffer.from('created\r\n'));
  assert.deepEqual(readFileSync(file('nested/empty.txt')), Buffer.alloc(0));
  assert.equal(existsSync(file('old.txt')), false);
  assert.equal(existsSync(file('.git')), false);
  await run('revert', (await run('check')).worktree_revision);
  assert.deepEqual(readFileSync(file('notes.txt')), Buffer.from(before));
  assert.equal(existsSync(file('nested/new.txt')), false);
  assert.equal(existsSync(file('nested/empty.txt')), false);
  assert.deepEqual(readFileSync(file('old.txt')), Buffer.alloc(0));
  assert.deepEqual(events, ['begin_apply', 'complete_apply', 'begin_revert', 'complete_revert']);
});

test('checks byte state and status revisions before applying or reverting, and skips manual edits on revert', async t => {
  const { root, config, file } = fixture(t);
  const record = proposal(root, [hunk('package.json', null, '{}\n'), hunk('manual.txt', null, 'new\n')]);
  const { run, events } = operations(config, record);
  const checked = await run('check');
  assert.equal(checked.requires_confirm, true);
  assert.deepEqual(checked.high_sensitivity_files, ['package.json']);
  await assert.rejects(run('apply'), { http_status: 400 });
  record.proposal_revision++;
  await assert.rejects(run('apply', checked.worktree_revision), { http_status: 409 });
  await run('apply', (await run('check')).worktree_revision);
  const revert_revision = (await run('check')).worktree_revision;
  writeFileSync(file('manual.txt'), 'mine\n');
  await assert.rejects(run('revert', revert_revision), { http_status: 409 });
  const reverted = await run('revert', (await run('check')).worktree_revision);
  assert.deepEqual(reverted.skipped_modified, [{ path: 'manual.txt', reason: 'modified' }]);
  assert.equal(readFileSync(file('manual.txt'), 'utf8'), 'mine\n');
  assert.equal(existsSync(file('package.json')), false);
  assert.deepEqual(events, ['begin_apply', 'complete_apply', 'begin_revert', 'complete_revert']);
});

test('recovers an applying proposal to either endpoint and preserves a third hash', async t => {
  const { root, config, file } = fixture(t);
  const files = [hunk('one.txt', null, 'one\n'), hunk('two.txt', null, 'two\n')];
  const record = proposal(root, files, { status: 'applying' });
  writeFileSync(file('one.txt'), 'one\n');
  const { run, events } = operations(config, record);
  const checked = await run('check');
  assert.equal(checked.can_apply && checked.can_revert, true);
  await run('apply', checked.worktree_revision);
  assert.equal(readFileSync(file('two.txt'), 'utf8'), 'two\n');
  assert.deepEqual(events, ['complete_apply']);
  record.status = 'applying';
  rmSync(file('two.txt'));
  await run('revert', (await run('check')).worktree_revision);
  assert.equal(existsSync(file('one.txt')), false);
  record.status = 'applying';
  writeFileSync(file('one.txt'), 'mine\n');
  writeFileSync(file('two.txt'), 'two\n');
  const conflict = await run('check');
  assert.equal(conflict.can_apply, false);
  assert.equal(conflict.can_revert, true);
  const reverted = await run('revert', conflict.worktree_revision);
  assert.deepEqual(reverted.restored, ['two.txt']);
  assert.deepEqual(reverted.skipped_modified, [{ path: 'one.txt', reason: 'modified' }]);
  assert.equal(readFileSync(file('one.txt'), 'utf8'), 'mine\n');
  assert.equal(existsSync(file('two.txt')), false);
  assert.equal(record.status, 'reverted');
});

test('recovers a partial revert without reopening the apply direction', async t => {
  const { root, config, file } = fixture(t);
  const record = proposal(root, [hunk('one.txt', 'base', 'first'), hunk('two.txt', null, 'second')], { status: 'reverting' });
  writeFileSync(file('one.txt'), 'base');
  writeFileSync(file('two.txt'), 'second');
  const { run, events } = operations(config, record);
  const checked = await run('check');
  assert.equal(checked.can_apply, false);
  assert.equal(checked.can_revert, true);
  assert.deepEqual(checked.conflicts, []);
  assert.deepEqual((await run('revert', checked.worktree_revision)).restored, ['two.txt']);
  assert.deepEqual(events, ['complete_revert']);
  assert.equal(readFileSync(file('one.txt'), 'utf8'), 'base');
  assert.equal(existsSync(file('two.txt')), false);
});
test('a transient read failure after reserving revert never completes it, and a retry restores the file', async t => {
  const { root, config, file } = fixture(t);
  const path = file('note.txt'), record = proposal(root, [hunk('note.txt', 'base', 'applied')], { status: 'applied' });
  writeFileSync(path, 'applied');
  let denied = false;
  const open = fs.openSync, mock = t.mock.method(fs, 'openSync', (target, ...args) => {
    if (denied && target === path) throw Object.assign(new Error('File temporarily unavailable'), { code: 'EACCES' });
    return open(target, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const { run, events } = operations(config, record, { begin_revert: () => { if (events.length === 1) denied = true; } });
  const checked = await run('check');
  assert.equal(checked.can_revert, true);
  await assert.rejects(run('revert', checked.worktree_revision), { code: 'worktree_changed' });
  assert.equal(record.status, 'applied');
  const blocked = await run('check');
  assert.equal(blocked.can_revert, false);
  assert.deepEqual(blocked.conflicts, [{ path: 'note.txt', reason: 'EACCES' }]);
  await assert.rejects(run('revert', blocked.worktree_revision), { code: 'worktree_changed' });
  assert.deepEqual(events, ['begin_revert', 'abort_revert']);
  denied = false;
  assert.equal(readFileSync(path, 'utf8'), 'applied');
  const result = await run('revert', (await run('check')).worktree_revision);
  assert.deepEqual(result.restored, ['note.txt']);
  assert.deepEqual(result.skipped_modified, []);
  assert.deepEqual(events, ['begin_revert', 'abort_revert', 'begin_revert', 'complete_revert']);
  assert.equal(readFileSync(path, 'utf8'), 'base');
});

test('revert aborts if a writer or file changes in the reservation round trip', async t => {
  for (const change of ['bytes', 'writer']) {
    const { root, config, file } = fixture(t);
    const path = file('note.txt'), record = proposal(root, [hunk('note.txt', 'base', 'applied')], { status: 'applied' });
    writeFileSync(path, 'applied');
    const faults = { active_writers: [], begin_revert: () => {
      if (change === 'bytes') writeFileSync(path, 'someone else wrote');
      else faults.active_writers.push('other');
    } };
    const { run, events } = operations(config, record, faults);
    await assert.rejects(run('revert', (await run('check')).worktree_revision), { code: 'worktree_changed' });
    assert.deepEqual(events, ['begin_revert', 'abort_revert']);
    assert.equal(record.status, 'applied');
    assert.equal(readFileSync(path, 'utf8'), change === 'bytes' ? 'someone else wrote' : 'applied');
  }
});

test('detects writer and byte changes in the begin round trip without committing disk changes', async t => {
  const { root, config, file } = fixture(t);
  const record = proposal(root, [hunk('one.txt', null, 'one\n'), hunk('two.txt', null, 'two\n')]);
  const faults = { active_writers: ['local'], begin_apply: () => writeFileSync(file('two.txt'), 'mine\n') };
  const { run, events } = operations(config, record, faults);
  const checked = await run('check');
  assert.deepEqual(checked.confirm_reasons, ['active_writers']);
  await assert.rejects(run('apply', checked.worktree_revision), { http_status: 409 });
  assert.equal(existsSync(file('one.txt')), false);
  assert.equal(readFileSync(file('two.txt'), 'utf8'), 'mine\n');
  assert.deepEqual(events, ['begin_apply', 'abort_apply']);
});

test('rejects excluded or duplicate paths, mode headers, binary bytes, invalid hashes and offset hunks', t => {
  const { root, config, file } = fixture(t);
  for (const path of ['.env', '.git/config', 'nested/.codiscuss/file', '../other', '/absolute', 'a:stream', 'aux.txt', 'dir./file', 'x '])
    assert.throws(() => prepare_proposal(proposal(root, [hunk(path, null, 'x')])), { http_status: 400 });
  assert.throws(() => prepare_proposal(proposal(root, [hunk('a', null, 'x'), hunk('A', null, 'y')])), { http_status: 400 });
  const sample = hunk('one.txt', 'before\n', 'after\n'), wrap = patch => proposal(root, [{ ...sample, patch }]);
  for (const prefix of ['rename from old\nrename to one.txt\n', 'old mode 100644\nnew mode 100755\n', 'GIT binary patch\n'])
    assert.throws(() => prepare_proposal(wrap(prefix + sample.patch)), { http_status: 400 });
  assert.throws(() => prepare_proposal(wrap(sample.patch + '\0')), { http_status: 400 });
  assert.throws(() => prepare_proposal(proposal(root, [sample], { patch_sha256: '0'.repeat(64) })), { code: 'patch_hash_mismatch' });
  writeFileSync(file('one.txt'), 'before\n');
  assert.equal(state(inspect_room_patch(config, wrap(sample.patch.replace('@@ -1,1', '@@ -2,1')))).conflicts[0].reason, 'hunk_mismatch');
});

test('will not follow redirected ancestors or hard links or write into a read-only registered root', t => {
  const { home, root, config, file } = fixture(t);
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'base\n');
  symlinkSync(outside, file('redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(join(outside, 'secret'), file('hard'));
  const record = proposal(root, [hunk('redirect/secret', 'base\n', 'after\n'), hunk('hard', 'base\n', 'after\n')]);
  assert.deepEqual(state(inspect_room_patch(config, record)).conflicts.map(item => item.reason), ['unsafe_parent', 'unsafe_file']);
  assert.throws(() => inspect_room_patch({ cwd: { path: root, access: 'read' } }, record), { code: 'root_changed' });
  assert.throws(() => inspect_room_patch({ cwd: outside }, record), { code: 'root_changed' });
  assert.throws(() => inspect_room_patch({ cwd: file('redirect') }, proposal(file('redirect'), [hunk('secret', 'base\n', 'after\n')])),
    { code: 'unsafe_parent' });
});

test('rejects a Windows 8.3 alias instead of writing through the alternate name',
  { skip: process.platform !== 'win32' }, t => {
    const { root, config, file } = fixture(t);
    const long = 'Long directory for alias';
    mkdirSync(file(long));
    writeFileSync(file(long + '/notes.txt'), 'base\n');
    const listing = spawnSync('cmd.exe', ['/d', '/c', 'dir', '/x', root], { encoding: 'utf8' });
    const alias = /(\S+~\d+)\s+Long directory for alias\s*$/im.exec(listing.stdout || '')?.[1];
    if (!alias) return t.skip('8.3 aliases are unavailable in the test volume');
    const record = proposal(root, [hunk(alias + '/notes.txt', 'base\n', 'after\n')]);
    assert.equal(state(inspect_room_patch(config, record)).conflicts[0].reason, 'path_alias');
  });

test('room rewind interleaves local snapshots and delayed proposals in disk order', t => {
  const { home, root, config, file } = fixture(t);
  const storage = join(home, 'checkpoints'), room = 'room', name = 'one.txt';
  const early = proposal(root, [hunk(name, 'first\n', 'second\n')], { execution_id: 90, applied_seq: 21 });
  const late = proposal(root, [hunk(name, 'third\n', 'fourth\n')], { execution_id: 10, applied_seq: 30 });
  writeFileSync(file(name), 'second\n');
  const base = prepare_checkpoint_base(root);
  writeFileSync(file(name), 'third\n');
  commit_execution_checkpoint(storage, room, 55, [{ base, edited: [name] }]);
  writeFileSync(file(name), 'fourth\n');
  const restored = restore_rewound_checkpoints(storage, room, [10, 55, 90], { config, proposals: [early, late] });
  assert.equal(restored.restored.length, 1);
  assert.equal(readFileSync(file(name), 'utf8'), 'first\n');
  writeFileSync(file(name), 'manual\n');
  const skipped = restore_rewound_checkpoints(storage, room, [10, 55, 90], { config, proposals: [early, late] });
  assert.equal(skipped.skipped_modified.length, 1);
  assert.equal(readFileSync(file(name), 'utf8'), 'manual\n');
});

test('room rewind resolves local create-delete cycles before an external deletion with the same final hash', t => {
  const { home, root, config, file } = fixture(t);
  const storage = join(home, 'checkpoints'), room = 'room', name = 'one.txt';
  const deletion = proposal(root, [hunk(name, 'original\n', null)], { execution_id: 8, applied_seq: 19 });
  const empty = prepare_checkpoint_base(root);
  writeFileSync(file(name), 'temporary');
  commit_execution_checkpoint(storage, room, 9, [{ base: empty, edited: [name] }]);
  const temporary = prepare_checkpoint_base(root);
  rmSync(file(name));
  commit_execution_checkpoint(storage, room, 10, [{ base: temporary, edited: [name] }]);
  const result = restore_rewound_checkpoints(storage, room, [8, 9, 10], { config, proposals: [deletion] });
  assert.equal(result.restored.length, 1);
  assert.deepEqual(result.skipped_modified, []);
  assert.equal(readFileSync(file(name), 'utf8'), 'original\n');
});

test('paired action pins site and refuses a member credential, and CLI rejects any task credential before use', () => {
  assert.ok(ROOM_ACTIONS.has('room-patch'));
  const payload = { site: 'https://ignored.invalid', room_id: 'room', op: 'apply', execution_id: 8, revision: 'revision' };
  const paired = relayed_command('https://paired.example', 'room-patch', payload);
  assert.deepEqual(paired.input, { ...payload, site: 'https://paired.example', entry: 'web' });
  const denied = relayed_command('https://paired.example', 'room-patch', { ...payload, access_file: 'not-opened' });
  assert.equal(denied.member_credential, true);
  assert.equal('access_file' in denied.input, false);
  const cli = spawnSync(process.execPath, ['runner/codiscuss.mjs', 'patch', 'check', '--access-file', 'not-opened'],
    { encoding: 'utf8', env: { ...process.env, CODISCUSS_LANG: 'zh-CN' } });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /execution proposal/);
});

test('paired subprocess preserves owner, project and guest gates and revision status codes', async t => {
  const { home, root, file } = fixture(t);
  const service = join(home, 'service');
  mkdirSync(service);
  const room = 'room', token = 'stub-owner', path = 'one.txt';
  const record = proposal(root, [hunk(path, null, 'after\n')], { message_id: 21 });
  const endpoint = '/executions/8/proposal';
  let guest = false, withdrawn = false;
  const site = createServer(async (request, response) => {
    const payload = async () => JSON.parse(await Array.fromAsync(request).then(parts => Buffer.concat(parts).toString()));
    let result = {};
    if (request.headers['x-discussion-token'] !== token) response.statusCode = 403;
    else if (request.url.endsWith('/inbox')) result = { executions: [], file_rewinds: [] };
    else if (request.url.endsWith('/guest')) result = { phase: guest ? 'active' : 'none', mode: 'conservative' };
    else if (request.url.endsWith('/messages/21')) result = { id: 21, withdrawn: withdrawn ? 'owner' : '' };
    else if (request.url.endsWith(endpoint) && request.method === 'GET') result = record;
    else if (request.url.endsWith(endpoint)) {
      const data = await payload();
      if (data.proposal_revision !== record.proposal_revision) response.statusCode = 409;
      else {
        record.status = { begin_apply: 'applying', complete_apply: 'applied', begin_revert: 'reverting', complete_revert: 'reverted' }[data.action];
        result = { proposal_revision: ++record.proposal_revision, status: record.status };
      }
    } else response.statusCode = 404;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(result));
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const previous = process.env.DISCUSS_SERVICE_HOME;
  process.env.DISCUSS_SERVICE_HOME = service;
  t.after(() => {
    if (previous === undefined) delete process.env.DISCUSS_SERVICE_HOME;
    else process.env.DISCUSS_SERVICE_HOME = previous;
  });
  const origin = 'http://127.0.0.1:' + site.address().port, config = join(service, 'launch.json');
  writeFileSync(config, JSON.stringify({ site: origin, room, token, cwd: root, directory: join(service, 'runtime') }));
  writeFileSync(join(service, 'rooms.json'), JSON.stringify({ configs: [config] }));
  const ask = (op, revision, credential = token) => run_launch_command({
    ...relayed_command(origin, 'room-patch', { room_id: room, execution_id: 8, token: credential, op, revision }),
    device: 'paired-test',
  });
  assert.equal((await ask('check', undefined, 'member')).status, 403);
  assert.equal((await ask('check')).status, 403);
  writeFileSync(join(service, 'launch-projects.json'), JSON.stringify({ projects: [{ path: root, name: 'test' }] }));
  assert.equal((await ask('apply')).status, 400);
  assert.equal((await ask('apply', 'stale')).status, 409);
  const checked = await ask('check');
  assert.equal(checked.status, 200);
  assert.equal((await ask('apply', checked.body.worktree_revision)).status, 200);
  assert.equal(readFileSync(file(path), 'utf8'), 'after\n');
  const revert = await ask('check');
  guest = true;
  assert.equal((await ask('revert', revert.body.worktree_revision)).status, 403);
  guest = false;
  withdrawn = true;
  assert.equal((await ask('revert', revert.body.worktree_revision)).status, 409);
  assert.equal(readFileSync(file(path), 'utf8'), 'after\n');
  withdrawn = false;
  assert.equal((await ask('revert', revert.body.worktree_revision)).status, 200);
  assert.equal(existsSync(file(path)), false);
});
