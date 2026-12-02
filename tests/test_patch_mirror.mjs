import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { execute_tool, participant_tools } from '../runner/adapters/api.mjs';
import { external_route, proxy_request } from '../runner/external_client.mjs';
import { mirror_file, mirror_pin, mirror_proposal, mirror_pull, mirror_rm, mirror_status } from '../runner/patch_mirror.mjs';
import { prepare_proposal, transform_patch, inspect_room_patch } from '../runner/patch_apply.mjs';
import { byte_hash, repo_pull, repo_stat, REPO_PULL_CHUNK, REPO_PULL_LIMIT } from '../runner/repo_read.mjs';
import { b_runner_delivery, create_room, external_signer, invite_proof, machine_identity, public_machine, python_command, register_room_config,
  relay_call, run_codiscuss, site_json, start_fake_relay, start_python_site, temp_home } from './external_harness.mjs';

process.env.CODISCUSS_LANG = 'zh-CN';
const ROOT_ID = '0123456789abcdef';
const BASE = Buffer.from('\uFEFFfirst\r\nunchanged\nlast');

function init_project(path) {
  mkdirSync(path);
  execFileSync('git', ['init', '-q'], { cwd: path, windowsHide: true });
}

function fixture(t) {
  const home = temp_home(t, 'mirror');
  const source = join(home, 'remote'), draft = join(home, 'drafts');
  init_project(source);
  mkdirSync(draft);
  const calls = [];
  const call = async (op, options) => {
    calls.push({ op, ...options });
    const result = op === 'pull' ? await repo_pull(source, options.path, options) : await repo_stat(source, options.files);
    if (!result.ok) throw new Error(result.detail ?? result.reason);
    return { ...result, root: options.root, root_id: ROOT_ID, ...(op === 'pull' ? { read_id: 12 } : {}) };
  };
  return { source, draft, calls, call };
}

test('pull transports exact chunks and stat does not probe excluded paths', async t => {
  const { source, draft, calls, call } = fixture(t);
  const bytes = Buffer.from('\uFEFF' + 'a'.repeat(REPO_PULL_CHUNK - 4) + '中文\r\nend');
  writeFileSync(join(source, 'long.txt'), bytes);
  const result = await mirror_pull(draft, { root: 0, paths: ['long.txt'] }, call);
  assert.deepEqual(readFileSync(join(result.directory, 'long.txt')), bytes);
  assert.deepEqual(calls.map(item => [item.offset, item.read_id, item.sha256]), [
    [0, undefined, undefined], [REPO_PULL_CHUNK, 12, byte_hash(bytes)],
  ]);
  const excluded = [{ path: '.env', base_sha256: byte_hash('secret') }];
  assert.deepEqual((await repo_stat(join(source, 'does-not-exist'), excluded)).results, [{ path: '.env', status: 'excluded' }]);
  writeFileSync(join(source, '.env'), 'secret');
  const checked = await repo_stat(source, [...excluded, { path: 'long.txt', base_sha256: byte_hash(bytes) }]);
  assert.deepEqual(checked.results, [{ path: '.env', status: 'excluded' }, { path: 'long.txt', status: 'unchanged' }]);
});

test('adopt untracked drafts, generate exact BOM/CRLF/non-LF records, and reject drift', async t => {
  const { source, draft, call } = fixture(t);
  writeFileSync(join(source, 'edit.txt'), BASE);
  const next = '\uFEFFupdated\r\nunchanged\nend';
  mirror_file(draft, '0/edit.txt', () => next);
  await mirror_pull(draft, { root: 0, paths: ['edit.txt'] }, call);
  assert.equal(mirror_file(draft, '0/edit.txt'), next);
  assert.deepEqual(mirror_status(draft).roots[0].files, [{ path: 'edit.txt', op: 'modify' }]);
  const proposal = await mirror_proposal(draft, {}, call);
  const [file] = proposal.files;
  assert.equal(file.base_sha256, byte_hash(BASE));
  assert.equal(file.after_sha256, byte_hash(next));
  assert.ok(file.patch.includes('-\uFEFFfirst\r\n'));
  assert.ok(file.patch.includes('+\uFEFFupdated\r\n'));
  assert.ok(file.patch.includes('+end\n\\ No newline at end of file\n'));
  assert.equal(proposal.patch_sha256, byte_hash(JSON.stringify([[file.path, file.op, file.base_sha256, file.after_sha256, file.patch]])));
  const patch_file = join(draft, 'provided.diff');
  writeFileSync(patch_file, file.patch);
  assert.deepEqual(await mirror_proposal(draft, { root: 0, patch_file }, call), proposal);
  await assert.rejects(mirror_proposal(draft, {}, async (...input) => ({ ...await call(...input), root_id: 'fedcba9876543210' })), /目录已经改变/);
  writeFileSync(join(source, 'edit.txt'), 'foreign edit');
  await assert.rejects(mirror_proposal(draft, {}, call), /远端文件已改变/);
  await assert.rejects(mirror_pull(draft, { root: 0, paths: ['edit.txt'], refresh: true }, call), /都已修改/);
  assert.equal(mirror_file(draft, '0/edit.txt'), next);
});

test('refresh advances the mirror base when v1 is applied, so the next edit can be proposed as v2', async t => {
  const { source, draft, call } = fixture(t);
  const path = join(source, 'edit.txt'), options = { root: 0, paths: ['edit.txt'] };
  writeFileSync(path, 'base\n');
  await mirror_pull(draft, options, call);
  mirror_file(draft, '0/edit.txt', () => 'v1\n');
  const [v1] = prepare_proposal(await mirror_proposal(draft, {}, call));
  assert.equal(v1.base_sha256, byte_hash('base\n'));
  writeFileSync(path, transform_patch(v1, readFileSync(path)));
  assert.equal(readFileSync(path, 'utf8'), 'v1\n');
  await mirror_pull(draft, { ...options, refresh: true }, call);
  assert.deepEqual(mirror_status(draft).roots[0].files, [{ path: 'edit.txt', op: 'unchanged' }]);
  mirror_file(draft, '0/edit.txt', text => text + 'v2\n');
  const v2 = (await mirror_proposal(draft, {}, call)).files[0];
  assert.equal(v2.base_sha256, v1.after_sha256);
  assert.equal(v2.after_sha256, byte_hash('v1\nv2\n'));
});

test('separated edits on a 2000-line file produce two small byte-exact hunks', async t => {
  const { source, draft, call } = fixture(t);
  const rows = Array.from({ length: 2000 }, (_, index) => String(index).padStart(4, '0') + ' shared content\r\n');
  const before = Buffer.from('\uFEFF' + rows.join('').trimEnd());
  rows[0] = 'different first line\r\n';
  rows[1999] = 'different final line';
  const after = Buffer.from('\uFEFF' + rows.join(''));
  writeFileSync(join(source, 'long.txt'), before);
  await mirror_pull(draft, { root: 0, paths: ['long.txt'] }, call);
  mirror_file(draft, '0/long.txt', () => after.toString('utf8'));
  const body = await mirror_proposal(draft, {}, call);
  const [file] = prepare_proposal(body);
  assert.equal((file.patch.match(/^@@ /gm) || []).length, 2);
  assert.deepEqual([file.added, file.removed], [2, 2]);
  assert.ok(Buffer.byteLength(file.patch) < 1024);
  assert.ok(!file.patch.includes('1000 shared content'));
  assert.deepEqual(transform_patch(file, before), after);
  assert.deepEqual(transform_patch(file, after, true), before);
});

test('empty creation/deletion are distinct from absence, and a missed pull cannot overwrite', async t => {
  const { source, draft, call } = fixture(t);
  writeFileSync(join(source, 'empty-old.txt'), '');
  await mirror_pull(draft, { root: 0, paths: ['empty-old.txt'] }, call);
  mirror_rm(draft, { root: 0, path: 'empty-old.txt' });
  mirror_file(draft, '0/empty-new.txt', () => '');
  const proposal = await mirror_proposal(draft, {}, call);
  assert.deepEqual(proposal.files.map(file => [file.path, file.op, file.base_sha256, file.after_sha256]), [
    ['empty-new.txt', 'create', null, byte_hash('')], ['empty-old.txt', 'delete', byte_hash(''), null],
  ]);
  writeFileSync(join(source, 'empty-new.txt'), '');
  await assert.rejects(mirror_proposal(draft, {}, call), /未先拉取.*empty-new/);
});

test('reject oversize, non-text, mode changes, renames, unsafe names and case collisions', async t => {
  const { source, draft, call } = fixture(t);
  for (const [path, bytes, reason] of [
    ['large.txt', Buffer.alloc(REPO_PULL_LIMIT + 1, 65), 'too_large'],
    ['binary.txt', Buffer.from([0, 0x41]), 'binary_file'],
    ['legacy.txt', Buffer.from([0xc0, 0xaf]), 'not_utf8'],
    ['utf16.txt', Buffer.from([0xff, 0xfe, 0x41, 0]), 'not_utf8'],
  ]) {
    writeFileSync(join(source, path), bytes);
    assert.equal((await repo_pull(source, path)).reason, reason);
  }
  mirror_pin(draft, 0, ROOT_ID);
  for (const path of ['../outside', 'x:stream', 'AUX.txt', 'CON .ext', 'x./file', '.git/config', '.codiscuss/log', '.env'])
    assert.throws(() => mirror_file(draft, '0/' + path, () => 'x'), /路径/);
  mirror_file(draft, '0/Name.txt', () => 'one');
  assert.throws(() => mirror_file(draft, '0/name.txt', () => 'two'), /重名路径|不是普通文件/);
  mirror_file(draft, '0/oversize.txt', () => 'a'.repeat(65536));
  await assert.rejects(mirror_proposal(draft, {}, call), /超过单文件/);
  const patch_file = join(draft, 'provided.diff');
  for (const patch of [
    'diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n',
    'diff --git a/a b/a\nnew file mode 100755\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+a\n',
    'diff --git a/a b/a\nGIT binary patch\nliteral 2\n',
  ]) {
    writeFileSync(patch_file, patch);
    await assert.rejects(mirror_proposal(draft, { root: 0, patch_file }, call), /标准文本|模式变更/);
  }
});

test('invitation quota spans all mirror roots and rejects before writing the extra file', t => {
  const { draft } = fixture(t);
  const large = 'a'.repeat(REPO_PULL_LIMIT);
  for (let index = 0; index < 8; index++) mirror_file(draft, `${index % 2}/large-${index}`, () => large);
  assert.throws(() => mirror_file(draft, '1/excess', () => 'x'), /50 个文件、8 MiB/);
  for (let index = 0; index < 8; index++) mirror_rm(draft, { root: index % 2, path: `large-${index}` });
  for (let index = 0; index < 50; index++) mirror_file(draft, `${index % 2}/small-${index}`, () => '');
  assert.throws(() => mirror_file(draft, '1/excess', () => ''), /50 个文件、8 MiB/);
  assert.equal(mirror_status(draft).roots.flatMap(root => root.files).length, 50);
});

test('canonicalizes the invitation root while rejecting redirected descendants', async t => {
  const { source, draft, call } = fixture(t);
  const alias = join(source, 'draft-alias');
  symlinkSync(draft, alias, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(source, 'AGENTS.md'), 'old\n');
  const pulled = await mirror_pull(alias, { root: 0, paths: ['AGENTS.md'] }, call);
  mirror_file(alias, '0/AGENTS.md', () => 'new\n');
  mirror_file(alias, '0/private/CLAUDE.md', () => 'rules\n');
  mirror_file(alias, '0/.codex/settings.txt', () => 'settings\n');
  const proposal = await mirror_proposal(alias, {}, call);
  const parsed = inspect_room_patch({ cwd: source }, { ...proposal, execution_id: 1,
    proposal_revision: 1, target_directory: source, status: 'proposed' });
  assert.deepEqual(parsed.check.high_sensitivity_files, ['.codex/settings.txt', 'AGENTS.md', 'private/CLAUDE.md']);
  assert.ok(proposal.files.every(file => file.high_sensitivity));
  symlinkSync(source, join(pulled.directory, 'other'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => mirror_file(alias, '0/other/AGENTS.md'), /普通文件或目录/);
});

test('mirror operations never follow a symlink or junction to another directory', async t => {
  const { source, draft, call } = fixture(t);
  mkdirSync(join(draft, 'mirror'));
  symlinkSync(source, join(draft, 'mirror', '0'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(source, 'safe'), 'original');
  assert.throws(() => mirror_file(draft, '0/safe', () => 'overwrite'), /不是普通文件或目录/);
  await assert.rejects(mirror_pull(draft, { root: 0, paths: ['safe'] }, call), /不是普通文件或目录/);
  assert.equal(readFileSync(join(source, 'safe'), 'utf8'), 'original');
});

test('API tool definitions keep proposal reads internal and external file tools off the host filesystem', async t => {
  const { draft, source } = fixture(t);
  const context = { external_access: {}, external_open_level: 'read', draft_directory: draft };
  const definitions = participant_tools(context);
  const names = definitions.map(tool => tool.name);
  for (const name of ['repo_pull', 'repo_rm', 'repo_status', 'read', 'edit', 'write']) assert.ok(names.includes(name));
  for (const name of ['bash', 'git', 'glob', 'read_proposal']) assert.ok(!names.includes(name));
  assert.ok(participant_tools({}).some(tool => tool.name === 'read_proposal'));
  const write = arguments_ => execute_tool(context, { name: 'write', arguments: arguments_ }, definitions);
  assert.ok((await write({ file_path: join(source, 'target'), content: 'x' })).result.error);
  assert.ok((await write({ file_path: '0/draft.txt', content: 'text' })).result.ok);
  const body = { text: 'answer', summary: 'summary', reply_to: 4, awaiting_user: true, also_request_ids: [5],
    execution_id: 4, submission_id: 'stable-id', proposal: { version: 1 } };
  assert.deepEqual(external_route('room1', 'POST', '/api/rooms/room1/messages', body).body, body);
  assert.equal(external_route('room1', 'GET', '/api/rooms/room1/executions/4/proposal/diff?path=x').path,
    '/api/external/rooms/room1/executions/4/proposal/diff?path=x');
});

test('relay verifies pull head and writes one successful read and the full stat path list', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-patch-gateway-'));
  const site = await start_python_site(t, home);
  const relay = await start_fake_relay(t);
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  const link = await machine_identity(home, relay.url);
  relay.deliver = await b_runner_delivery(home, relay.url);
  relay.machines = [public_machine(link)];
  const room = await create_room(site.url);
  const project = join(home, 'project'), extra = join(home, 'extra');
  init_project(project);
  init_project(extra);
  const bytes = Buffer.from('x'.repeat(REPO_PULL_CHUNK + 1));
  writeFileSync(join(extra, 'big.txt'), bytes);
  register_room_config(home, { site: site.url, room: room.room.id, token: room.owner, cwd: project, extra_directories: [{ path: extra, access: 'read' }] });
  const input = join(home, 'invite.json');
  writeFileSync(input, JSON.stringify({ room_id: room.room.id, token: room.owner, level: 'read', site_url: relay.url, folders: [1] }));
  const invite = await run_codiscuss(home, ['launch', 'room-invite', '--file', input]);
  assert.equal(invite.status, 0, invite.stderr);
  const machine = { id: link.id, public_key: link.public_key };
  const signer = await external_signer(link.id);
  const accepted = await relay_call(relay.url, machine, { action: 'external-redeem', payload: { public_key: signer.public_key,
    proof: invite_proof(invite.json.code, link.id, signer.raw), label: 'test', platform: 'Claude', adapter: 'claude' } },
  { signer, as: 'proof', route: 'pair' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const call = payload => relay_call(relay.url, machine, { action: 'external-repo', room: room.room.id,
    payload: { ...payload, token: accepted.body.token } }, { signer, as: 'external' });
  const listing = await call({ op: 'ls' });
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  const directory = listing.body.directories.find(item => item.name === 'extra');
  assert.ok(directory, JSON.stringify(listing.body));
  const root = directory.root;
  const pull = { op: 'pull', root, path: 'big.txt' };
  const invalid = await call({ ...pull, offset: REPO_PULL_CHUNK, sha256: byte_hash(bytes), read_id: 999999 });
  assert.equal(invalid.status, 403, JSON.stringify(invalid.body));
  assert.equal(invalid.body.code, 'missing_pull_head');
  const first = await call(pull);
  assert.equal(first.status, 200, JSON.stringify({ status: first.status, reason: first.body.reason }));
  assert.match(first.body.root_id, /^[0-9a-f]{16}$/);
  const next = await call({ ...pull, offset: first.body.next_offset, sha256: first.body.sha256, read_id: first.body.read_id });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.deepEqual(Buffer.concat([first, next].map(part => Buffer.from(part.body.data_base64, 'base64'))), bytes);
  const stat = await call({ op: 'stat', root, files: [{ path: '.env', base_sha256: null }, { path: 'big.txt', base_sha256: first.body.sha256 }] });
  assert.deepEqual(stat.body.results, [{ path: '.env', status: 'excluded' }, { path: 'big.txt', status: 'unchanged' }]);
  const list = await site_json(site.url, `${room.path}/external-members`, { token: room.owner });
  const id = list.body.members[0].member_id;
  const audit = await site_json(site.url, `${room.path}/external-members/${id}/reads?limit=20`, { token: room.owner });
  const reads = audit.body.reads;
  const successes = reads.filter(row => row.op === 'pull' && row.allowed);
  assert.equal(successes.length, 1);
  assert.equal(successes[0].bytes, bytes.length);
  assert.deepEqual(reads.find(row => row.op === 'stat').paths, ['.env', 'big.txt']);
  await external_cli_roundtrip(t, { home, room, site, extra, input });
});

async function external_cli_roundtrip(t, { home, room, site, extra, input }) {
  const remote = join(extra, 'edit.txt');
  writeFileSync(remote, BASE);
  const borrowed = temp_home(t, 'patch-client');
  writeFileSync(join(borrowed, 'local-settings.json'), JSON.stringify({ python: python_command() }));
  const invite = await run_codiscuss(home, ['launch', 'room-invite', '--file', input]);
  assert.equal(invite.status, 0, invite.stderr);
  const joining = await run_codiscuss(borrowed, ['join', invite.json.url, '--adapter', 'claude', '--json']);
  assert.equal(joining.status, 0, joining.stderr);
  const record = joining.json.record;
  const access = { transport: 'external', room: room.room.id, record: record.id, site: record.site, member: record.member };
  assert.equal((await room.say('提案测试', { to: [record.member] })).status, 201);
  const claimed = await proxy_request(borrowed, { access, method: 'POST',
    path: `/api/external/rooms/${access.room}/claim`, body: { client_id: randomUUID() } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  access.execution_id = claimed.body.id;
  const credential = join(borrowed, 'access.json');
  writeFileSync(credential, JSON.stringify(access));
  const cli = args => run_codiscuss(borrowed, args, { env: { DISCUSS_ACCESS_FILE: credential } });
  const pull = await cli(['repo', 'pull', 'edit.txt', '--root', '0']);
  assert.equal(pull.status, 0, pull.stderr);
  const updated = '\uFEFFchanged\r\nunchanged\nlast';
  writeFileSync(join(pull.json.directory, 'edit.txt'), updated);
  const post = await cli(['message', 'post', '--body', '保留原始字节', '--summary', '修改首行', '--changes']);
  assert.equal(post.status, 0, post.stderr + post.stdout);
  assert.deepEqual(readFileSync(remote), BASE);
  const answer = post.json.data.message;
  writeFileSync(remote, updated);
  for (const identity of [[], ['--submission-id', answer.submission_id]]) {
    const retry = await cli(['message', 'post', '--body', '保留原始字节', '--summary', '修改首行', '--changes', ...identity]);
    assert.equal(retry.status, 0, retry.stderr + retry.stdout);
    assert.equal(retry.json.data.message.id, answer.id);
    assert.equal(retry.json.data.recovered, true);
  }
  const changed = await cli(['message', 'post', '--body', '新答案', '--changes', '--submission-id', answer.submission_id]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Submission ID belongs to a different answer/);
  const review = await cli(['execution', 'proposal', '--diff', '--path', 'edit.txt']);
  assert.equal(review.status, 0, review.stderr + review.stdout);
  assert.ok(JSON.stringify(review.json).includes(byte_hash(updated)) || JSON.stringify(review.json).includes('changed'));
  assert.ok(!JSON.stringify(review.json).includes('target_directory'));
  const projection = await site_json(site.url, `${room.path}/executions/${access.execution_id}/proposal`, { token: room.owner });
  assert.equal(projection.status, 200, JSON.stringify(projection.body));
  assert.deepEqual(readFileSync(remote), Buffer.from(updated));
}
