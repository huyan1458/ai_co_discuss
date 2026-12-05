import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, existsSync, symlinkSync, truncateSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createServer as http_server, request as http_request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { find_soffice, soffice_env } from '../runner/soffice.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { create_panel } from '../runner/admin_panel.mjs';
import { account_roots, open_local_file, project_preview_reader, adopt_member_profile, adopt_workflow, host_control, borrowed_session, cached_software_defaults, cached_software_models, expert_presets, save_expert_presets, check_or_save_workflow, join_workflow, launch_discussion, leave_sub_workflow, launch_settings, room_configuration, room_files, room_media, room_models, room_page, room_member, room_member_access, room_member_model, room_settings, room_skills, room_workflow, save_launch_projects, save_launch_settings, validate_preset } from '../runner/discussion_launch.mjs';
import { get_workflow, list_workflows, save_workflow } from '../runner/workflows.mjs';
import { builtin_room_templates, default_room_template, read_room_templates, room_templates_command } from '../runner/room_templates.mjs';
// Saves that replace a saved workflow on purpose; a save naming the version it edited is tested on its own.
const REPLACE = { overwrite: true };
import { API_PROVIDERS, save_api_key } from '../runner/discussion_api.mjs';
import { PAGE_FILE_MAX_BYTES, project_html_kind, read_project_files } from '../runner/project_files.mjs';
import { api, DiscussionStore, load_config } from '../runner/discussion_runner.mjs';
import { ATTACHMENT_MAX_BYTES, create_cache_lease, download_cached_attachment } from '../runner/attachment_cache.mjs';
import { FreeRoomRunner, free_task_files, request_attachments, stat_delivered_files, user_request_texts } from '../runner/free_runner.mjs';
import { DiscussionService, read_registry } from '../runner/discussion_service.mjs';
import { HOST_MODEL_RULES, host_model_rules } from '../runner/adapters/profiles.mjs';
import { host_permissions } from '../runner/host_permissions.mjs';
import { save_site_connection } from '../runner/discussion_local.mjs';
import { software_models, software_skills } from '../runner/adapters/index.mjs';
import { device_command, pairing_passkey_challenge, pairing_proof, start_pairing } from '../runner/device_auth.mjs';
import { software_device, software_passkey } from './passkey_authenticator.mjs';
import { remote_execution_details } from '../runner/discussion_launch.mjs';
import { experience_entries_revision } from '../runner/host_experience.mjs';
import { record_wakeup_text } from '../runner/wakeup_text.mjs';

/** Pair a software browser with this computer the way a phone does after scanning the code. */
async function pair_test_device(home, machine_id) {
  const device = await software_device(machine_id);
  const { code } = start_pairing(home, { site: 'https://site.test' });
  const passkey = software_passkey('site.test').create(pairing_passkey_challenge(code, device.public_key), 'https://site.test');
  const answer = await device_command(home, { site: 'https://site.test', machine_id, device_id: null }, 'device-pair',
    { public_key: device.public_key, label: 'test', proof: pairing_proof(code, machine_id, device.public_key), passkey });
  assert.equal(answer.status, 200, answer.body.error);
  return device;
}
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Simulate the software control stream, recording every request and process cleanup. */
function catalog_process(on_request = () => {}) {
  const child = new EventEmitter(), requests = [], invocations = [];
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null)); };
  let pending = '';
  child.stdin.on('data', chunk => {
    pending += chunk;
    while (pending.includes('\n')) {
      const end = pending.indexOf('\n'), request = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1); requests.push(request);
      queueMicrotask(() => on_request(request, child));
    }
  });
  return { child, requests, invocations, spawn: (...args) => { invocations.push(args); return child; } };
}

test('model discovery initializes Codex and reads every catalog page without creating a turn', async () => {
  const f = catalog_process((request, child) => {
    let result;
    if (request.method === 'initialize') result = {};
    else if (request.method === 'model/list') result = request.params.cursor
      ? { data: [{ model: 'second', displayName: 'Second', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] }
      : { data: [{ model: 'first', displayName: 'First', isDefault: true, serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
        { model: 'hidden', hidden: true }], nextCursor: 'page-2' };
    if (result) child.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
  });
  const result = await software_models({ adapter: 'codex_cli', executable: process.execPath }, f);
  assert.deepEqual(result, { adapter: 'codex_cli', source: 'codex-app-server', models: [
    { id: 'first', label: 'First', efforts: ['high'], service_tiers: ['priority', 'ultrafast'], is_default: true }, { id: 'second', label: 'Second', efforts: ['low'], service_tiers: [] }] });
  assert.deepEqual(f.requests.map(row => row.method), ['initialize', 'initialized', 'model/list', 'model/list']);
  assert.equal(f.child.killed, true);
  assert.equal(f.invocations[0][2].shell, false);
});

test('skill catalogs use native discovery in the member directory without a model turn', async () => {
  const codex = catalog_process((request, child) => {
    const result = request.method === 'initialize' ? {} : request.method === 'skills/list' ? { data: [{ skills: [
      { name: 'review', description: 'project', enabled: true }, { name: 'review', description: 'user', enabled: true },
      { name: 'disabled', enabled: false },
    ] }] } : null;
    if (result) child.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
  });
  const skills = await software_skills({ adapter: 'codex_cli', executable: process.execPath, cwd: ROOT }, codex);
  assert.deepEqual(skills.skills, [{ id: 'review', label: 'review', description: 'project', prompt: '$review ' }]);
  assert.deepEqual(codex.requests.map(row => row.method), ['initialize', 'initialized', 'skills/list']);
  assert.deepEqual(codex.requests.at(-1).params.cwds, [ROOT]);
  assert.equal(codex.invocations[0][2].cwd, ROOT);
  assert.equal(codex.child.killed, true);
  const claude = catalog_process((request, child) => child.stdout.write(`${JSON.stringify({ type: 'control_response', response: {
    subtype: 'success', request_id: request.request_id, response: { commands: [
      { name: 'compact', builtin: true }, { name: 'plugin:review', description: 'Review changes' },
    ] },
  } })}\n`));
  const native = await software_skills({ adapter: 'claude', executable: process.execPath, cwd: ROOT }, claude);
  assert.deepEqual(native.skills, [{ id: 'plugin:review', label: 'plugin:review', description: 'Review changes', prompt: '/plugin:review ' }]);
  assert.equal(claude.requests.length, 1);
  assert.equal(claude.requests[0].request.subtype, 'initialize');
  assert.ok(claude.invocations[0][1].includes('{"disableAllHooks":true}'));
  assert.equal(claude.child.killed, true);
  assert.equal((await software_skills({ adapter: 'api' })).available, false);
});

test('agy skill discovery reads local manifests, filters excluded skills and prefers project copies', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-skills-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = join(home, 'project'), global = join(home, '.gemini', 'config');
  mkdirSync(join(project, '.git'), { recursive: true });
  const write_skill = (directory, name, description) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nDo not expose this body.`);
  };
  write_skill(join(global, 'skills', 'review'), 'review', 'personal');
  write_skill(join(project, '.agents', 'skills', 'review'), 'review', '>\n  Project review\n  across lines');
  write_skill(join(home, 'shared', 'nested', 'report'), 'report', 'Shared report');
  write_skill(join(home, 'shared', 'hidden'), 'hidden', 'Excluded');
  writeFileSync(join(global, 'skills.json'), JSON.stringify({ entries: [{ path: join(home, 'shared'), include_only: ['nested/report', 'hidden'], exclude: ['hidden'] }] }));
  const result = await software_skills({ adapter: 'antigravity_cli', cwd: project }, { home });
  assert.deepEqual(result.skills.map(skill => [skill.id, skill.description]), [['review', 'Project review across lines'], ['report', 'Shared report']]);
  assert.doesNotMatch(JSON.stringify(result), /Do not expose this body/);
});

test('agy default model is run once a day, not on every room read, and read again on retry', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-defaults-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let runs = 0, setting = '';
  const stamp = () => setting;
  const query = async () => { runs++; return { model: 'gemini-test-high', effort: '' }; };
  const profile = { adapter: 'antigravity_cli', executable: join(home, 'agy.exe') };
  assert.equal((await cached_software_defaults(home, profile, { query, stamp })).model, 'gemini-test-high');
  assert.equal((await cached_software_defaults(home, profile, { query, stamp })).model, 'gemini-test-high');
  assert.equal(runs, 1);
  // agy updating itself changes the executable, which must not start another run.
  writeFileSync(profile.executable, 'updated');
  await cached_software_defaults(home, profile, { query, stamp });
  assert.equal(runs, 1);
  await cached_software_defaults(home, profile, { query, stamp, refresh: true });
  assert.equal(runs, 2);
  // Choosing another default model in agy's own settings reads it again at once.
  setting = 'Gemini 4 Carbon (High)';
  await cached_software_defaults(home, profile, { query, stamp });
  await cached_software_defaults(home, profile, { query, stamp });
  assert.equal(runs, 3);
  // A run that cannot sign in keeps the last good answer and is not repeated on the next read.
  const failing = async () => { runs++; return { model: '', effort: '' }; };
  assert.equal((await cached_software_defaults(home, profile, { query: failing, stamp, refresh: true })).model, 'gemini-test-high');
  assert.equal((await cached_software_defaults(home, profile, { query: failing, stamp })).model, 'gemini-test-high');
  assert.equal(runs, 4);
  // Software that reads its own settings file is never cached, so a changed setting shows at once.
  await cached_software_defaults(home, { adapter: 'claude', executable: profile.executable }, { query });
  await cached_software_defaults(home, { adapter: 'claude', executable: profile.executable }, { query });
  assert.equal(runs, 6);
});

test('paused room path correction is authenticated, versioned and adopted before an explicit restart', async t => {
  let service;
  t.after(() => service?.close());
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: f.input.participants });
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  const calls = [];
  service = new DiscussionService(f.home, (current, store) => new FreeRoomRunner(current, store,
    async (profile, binding, task) => { calls.push({ executable: profile.executable, session_id: binding.session_id });
      const child = Object.assign(new EventEmitter(), { kill() { this.emit('close'); return true; } });
      task.on_process(child);
      return { status: 'accepted', session_id: 'original-host' }; }));
  await service.tick();
  await assert.rejects(room_configuration(f.home, input), /先暂停/);
  let discussion = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'pause', revision: discussion.revision });
  await service.tick();
  await assert.rejects(room_configuration(f.home, { ...input, token: 'wrong-owner' }), /403/);
  const before = await room_configuration(f.home, input);
  assert.doesNotMatch(JSON.stringify(before), new RegExp(config.token));
  const replacement = join(f.directory, 'replacement.exe');
  writeFileSync(replacement, 'not executed by this test');
  const corrected = { ...input, version: before.version, session_revision: before.session_revision,
    participants: { Codex: { executable: replacement } } };
  await assert.rejects(room_configuration(f.home, { ...corrected, version: 'stale' }), /已变化/);
  await assert.rejects(room_configuration(f.home, { ...corrected, participants: { Codex: { session_id: 'other-chat' } } }), /本场修正仅支持/);
  writeFileSync(join(f.home, 'runner.lock'), String(process.pid));
  let checking;
  const interval = setInterval(() => { checking = service.tick(); }, 100);
  let saved;
  try { saved = await room_configuration(f.home, corrected); }
  // Clearing the timer does not finish its in-flight paused-room check.
  finally { clearInterval(interval); await checking; }
  assert.equal(saved.applied, true, 'the resident service confirms the corrected config');
  assert.equal((await api(config, '/discussion')).session.status, 'paused');
  assert.equal(calls.length, 1, 'saving a path must not dispatch AI');
  assert.deepEqual(launch_settings(f.home).participants, f.input.participants);
  const worker = service.workers.get(launched.config_path);
  assert.equal(worker.store.binding('Codex').session_id, 'original-host');
  assert.equal(worker.config.participants.Codex.executable, replacement);
  await launch_discussion(f.home, f.input, f.options);
  assert.equal(load_config(launched.config_path).participants.Codex.executable, replacement, 'an original launch retry must not undo the correction');
  discussion = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'resume', revision: discussion.revision });
  await service.tick();
  assert.deepEqual(calls.at(-1), { executable: replacement, session_id: 'original-host' });
});

test('paused Codex switches App and CLI with the same room and session, without dispatching on save', async t => {
  let service;
  t.after(() => service?.close());
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path), calls = [];
  const input = { site: f.site, room_id: config.room, token: config.token };
  service = new DiscussionService(f.home, (current, store) => new FreeRoomRunner(current, store,
    // A stoppable stand-in: this test is about switching entrypoints, not the wait after voiding software the runner cannot stop.
    async (profile, binding, task) => { calls.push([profile.adapter, binding.session_id]);
      const child = Object.assign(new EventEmitter(), { kill() { this.emit('close'); return true; } });
      task.on_process(child);
      return { status: 'accepted', session_id: 'original-host', capabilities: { stoppable: true, progress: true } }; }));
  await service.tick();
  let discussion = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'pause', revision: discussion.revision });
  await service.tick();
  writeFileSync(join(f.home, 'runner.lock'), String(process.pid));
  const before = await api(config, '');
  for (const adapter of ['codex', 'codex_cli']) {
    const current = await room_configuration(f.home, input);
    const count = calls.length;
    let checking;
    const interval = setInterval(() => { checking = service.tick(); }, 100);
    let saved;
    try { saved = await room_configuration(f.home, { ...input, version: current.version,
      session_revision: current.session_revision, participants: { Codex: { adapter } } }); }
    // A concurrent tick only joins the old check; drain it before resuming the room.
    finally { clearInterval(interval); await checking; }
    assert.equal(saved.applied, true, 'the resident service confirms the corrected config');
    assert.equal(calls.length, count, 'saving an entrypoint must not start AI');
    assert.equal(saved.participants.Codex.adapter, adapter);
    assert.equal(service.workers.get(launched.config_path).store.binding('Codex').session_id, 'original-host');
    assert.equal(load_config(launched.config_path).participants.Codex.session_id, 'original-host');
    const room = await api(config, '');
    assert.equal(room.session.status, 'paused');
    assert.equal(room.session.id, before.session.id);
    assert.deepEqual(room.current_turn, before.current_turn);
    discussion = await api(config, '/discussion');
    await api(config, '/discussion', { action: 'resume', revision: discussion.revision });
    await service.tick();
    assert.equal(calls.length, count + 1, 'resuming dispatches exactly one new request');
    assert.deepEqual(calls.at(-1), [adapter, 'original-host']);
    discussion = await api(config, '/discussion');
    await api(config, '/discussion', { action: 'pause', revision: discussion.revision });
    await service.tick();
  }
});

test('local room-config route edits only the authorized paused room and reports an offline worker honestly', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path);
  const discussion = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'pause', revision: discussion.revision });
  const input = { room_id: config.room, token: config.token };
  const headers = { 'X-CoDiscuss-Local': '1', Origin: f.site };
  const read = await request(f.site, '/api/local/room-config', input, headers);
  assert.equal(read.status, 200);
  assert.equal((await request(f.site, '/api/local/room-config', { ...input, token: 'wrong' }, headers)).status, 400);
  const saved = await request(f.site, '/api/local/room-config', { ...input, version: read.body.version,
    session_revision: read.body.session_revision, participants: { Codex: { executable: process.execPath } } }, headers);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.applied, false);
  assert.equal((await api(config, '/discussion')).session.status, 'paused');
});

/** Run the real website in a temporary database; no actual AI software is invoked. */
async function fixture(t, local_launch = true, entry_key = '') {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-launch-'));
  const home = join(directory, 'service');
  const protection = entry_key ? { DISCUSS_ENTRY_KEY_FILE: join(directory, 'entry.json') } : {};
  if (entry_key) writeFileSync(protection.DISCUSS_ENTRY_KEY_FILE, JSON.stringify({ key: entry_key }));
  const script = 'import sys; from backend.server import DiscussionServer,init_database; '
    + 'init_database(sys.argv[1],seed=False); '
    + `server=DiscussionServer(('127.0.0.1',0),sys.argv[1],local_launch=${local_launch ? 'True' : 'False'});\n`
    + `while server.server_port <= 10080:\n server.server_close(); server=DiscussionServer(('127.0.0.1',0),sys.argv[1],local_launch=${local_launch ? 'True' : 'False'})\n`
    + 'print(server.server_port,flush=True); '
    + 'server.serve_forever()';
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', script, join(directory, 'site.sqlite3')],
    { cwd: ROOT, windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home, ...protection }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => { child.kill(); await closed; rmSync(directory, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(String(data).trim().split(' ').map(Number)));
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors)));
  });
  const site = `http://127.0.0.1:${port[0]}`;
  const participants = { Codex: { adapter: 'codex_cli', executable: process.execPath }, Claude: { adapter: 'claude', executable: process.execPath } };
  const input = { site, entry: 'web', participants,
    room: { title: '隔离启动验证', host: 'Codex', experts: { Codex: 'cli', Claude: 'cli' },
      limits: { max_rounds: 3, max_minutes: 15 }, submission_id: randomUUID() } };
  const starts = [];
  const options = { start_service: async value => { starts.push(value); return { running: true }; } };
  return { directory, home, site, input, options, starts };
}

/** Read/write the real API, retaining structured failures for assertions. */
async function request(site, path, body, headers = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = http_request(site + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers } }, response => {
      let output = '';
      response.on('data', chunk => { output += chunk; });
      response.on('end', () => { try { resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(output) }); } catch (error) { reject(error); } });
    });
    outgoing.on('error', reject);
    outgoing.end(text);
  });
}

test('wakeup text uses execution details but only the room owner can read it', async t => {
  const f = await fixture(t);
  const config = load_config((await launch_discussion(f.home, f.input, f.options)).config_path);
  const route = '/api/local/execution-details';
  const local = { 'X-CoDiscuss-Local': '1' };
  const raw = '  原始唤醒文本\n含第二行和空白\n';
  mkdirSync(config.directory, { recursive: true });
  record_wakeup_text(config.directory, 'free-12', raw);
  record_wakeup_text(config.directory, 'chat-12', '不同的私聊轮次');
  const input = { room_id: config.room, execution_id: 12, wakeup_text: true };
  const owner = { ...input, token: config.token };
  const result = await request(f.site, route, owner, local);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { wakeup_text: raw });
  assert.match(result.headers['cache-control'], /no-store/);
  assert.deepEqual((await request(f.site, route, { ...owner, chat_id: 12 }, local)).body, { wakeup_text: '不同的私聊轮次' });
  assert.deepEqual((await request(f.site, route, { ...owner, execution_id: 13 }, local)).body, { wakeup_text: null });
  assert.ok(!Object.hasOwn((await request(f.site, route, { ...owner, wakeup_text: false }, local)).body, 'wakeup_text'));
  for (const member of ['Codex', 'Claude']) {
    const token = config.members[member].token;
    assert.equal((await request(f.site, route, { ...input, token }, local)).status, 403);
    assert.equal((await request(f.site, route, input, { ...local, 'X-Discussion-Token': token })).status, 403);
    assert.equal((await request(f.site, route, owner, { ...local, 'X-Discussion-Token': token })).status, 403);
    await assert.rejects(remote_execution_details(f.home, { ...input, site: f.site, token }), /403/);
  }
  assert.equal((await request(f.site, route, owner, { ...local, 'X-CoDiscuss-Acting-Member': 'Claude' })).status, 403);
  await assert.rejects(remote_execution_details(f.home, { ...input, site: f.site, _moss_owner: true }), /控制凭据/);
  assert.deepEqual(await remote_execution_details(f.home, { ...owner, site: f.site }), { wakeup_text: raw });
});

test('project cloud upload returns a pollable task and checks the project and room owner', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'notes.txt'), 'cloud fixture');
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const route = '/api/local/project-files/cloud', local = { 'X-CoDiscuss-Local': '1' };
  const input = { room: config.room, root: 0, path: 'notes.txt', kind: 'file' };
  assert.equal((await request(f.site, route, input)).status, 403);
  assert.equal((await request(f.site, route, { ...input, path: '../outside' }, local)).status, 400);
  const denied = await request(f.site, route, { ...input, token: config.members.Codex.token }, local);
  assert.equal(denied.status, 400);
  assert.match(denied.body.error, /403/);
  const { status, body } = await request(f.site, route, input, local);
  assert.equal(status, 200, JSON.stringify(body));
  assert.match(body.task_id, /^[a-f0-9]{32}$/);
  assert.equal(body.status, 'running');
  let result;
  for (let attempt = 0; attempt < 20; attempt++) {
    result = await request(f.site, `${route}/${body.task_id}`, undefined, local);
    if (result.body.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, 'failed');
  assert.match(result.body.error, /未配置|not configured/);
  const alias = await request(f.site, '/api/local/project-cloud-status', { task_id: body.task_id }, local);
  assert.deepEqual(alias.body, result.body);
  const paired = 'https://paired.example.invalid', proof = 'b'.repeat(64);
  writeFileSync(join(f.home, 'site-connections.json'), JSON.stringify({ sites: { [paired]: { bridge_hash: createHash('sha256').update(proof).digest('hex') } } }));
  const headers = { ...local, 'X-CoDiscuss-Bridge-Site': paired };
  const polling = `${route}/${body.task_id}`;
  assert.equal((await request(f.site, polling, undefined, { ...headers, 'X-CoDiscuss-Bridge': 'c'.repeat(64) })).status, 403);
  assert.deepEqual((await request(f.site, polling, undefined, { ...headers, 'X-CoDiscuss-Bridge': proof })).body, result.body);
  assert.equal((await request(f.site, `${route}/${'f'.repeat(32)}`, undefined, local)).status, 404);
  const reserve = { room: config.room, root: 0, path: '', name: 'notes.txt', size: 13, content_type: 'text/plain', submission_id: 'inbound-fixture' };
  assert.equal((await request(f.site, `${route}-upload`, { ...reserve, path: '../outside' }, local)).status, 400);
  assert.equal((await request(f.site, `${route}-upload`, reserve, local)).status, 409, 'permission checked and request reached the unconfigured storage backend');
  const { room_cloud_land } = await import('../runner/discussion_launch.mjs');
  const landing = { room: config.room, root: 0, path: '' }, id = 'a'.repeat(32);
  for (const removed of [{ attachment_id: id }, { attachment_id: id, attachment_room: 'other' }, { cloud_file_id: id }]) {
    await assert.rejects(room_cloud_land(f.home, { ...landing, ...removed, site: f.site, token: config.token }),
      /没有这项云空间上传任务|No such cloud storage upload task/);
  }
});

test('project cloud folder sends a readable ZIP to COS and deletes its temporary archive', async t => {
  const { cloud_project_source, upload_cloud_project } = await import('../runner/project_cloud.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-project-cloud-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = join(directory, '项目'), home = join(directory, 'private');
  mkdirSync(join(folder, '空目录'), { recursive: true });
  mkdirSync(home);
  const content = '初始文件不应删掉';
  writeFileSync(join(folder, '文件.txt'), content);
  const source = cloud_project_source(directory, '项目', 'folder');
  const room = 'abc123', token = 'room-stub', site = 'http://example.invalid', id = 'a'.repeat(32), cloud_id = 'b'.repeat(32);
  const calls = [], stages = [];
  const ctx = { room, token, site, id, source, root: 1 };
  const result = await upload_cloud_project(home, ctx, {
    progress: (stage, value) => stages.push([stage, value]),
    fetch_site: async (url, init) => {
      calls.push(url);
      assert.equal(new Headers(init.headers).get('X-Discussion-Token'), token);
      if (url.endsWith('/complete')) return Response.json({ cloud_file: { id: cloud_id, stored: true } });
      assert.deepEqual(JSON.parse(init.body), { file_name: '项目.zip', size: statSync(join(home, readdirSync(home)[0], 'project.zip')).size,
        content_type: 'application/zip', source_kind: 'project_folder', source_ref: '1:项目', submission_id: id });
      return Response.json({ cloud_file: { id: cloud_id }, upload: { url: 'https://cos.example.invalid', fields: { key: 'fixture-key' } } });
    },
    fetch_cos: async (url, init) => {
      calls.push(url);
      assert.equal(init.headers, undefined);
      assert.equal(init.body.get('key'), 'fixture-key');
      const raw = Buffer.from(await init.body.get('file').arrayBuffer());
      const zip = join(directory, 'test.zip');
      writeFileSync(zip, raw);
      const script = 'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.namelist(),z.read(next(n for n in z.namelist() if n.endswith(".txt"))).decode()]))';
      const decoded = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', script, zip], { encoding: 'utf8', windowsHide: true });
      assert.equal(decoded.status, 0, decoded.stderr);
      const [names, extracted] = JSON.parse(decoded.stdout);
      assert.deepEqual(names.sort(), ['文件.txt', '空目录/']);
      assert.equal(extracted, content);
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, { id: cloud_id, stored: true });
  assert.deepEqual(calls, [`${site}/api/rooms/${room}/cloud-files`, 'https://cos.example.invalid/', `${site}/api/rooms/${room}/cloud-files/${cloud_id}/complete`]);
  assert.deepEqual(stages.map(([stage]) => stage), ['packing', 'uploading', 'verifying']);
  assert.deepEqual(readdirSync(home), []);
  assert.equal(readFileSync(join(folder, '文件.txt'), 'utf8'), content);
});

test('project cloud outbound reuses the stored version and reserves again when the source changes', async t => {
  const { cloud_project_source, upload_cloud_project } = await import('../runner/project_cloud.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-cloud-outbound-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'nested'));
  const outputs = [];
  const records = new Map();
  const transfer = {
    fetch_site: async (url, init) => {
      if (url.endsWith('/complete')) {
        const record = [...records.values()].find(value => url.endsWith(`/${value.id}/complete`));
        record.stored = true;
        return Response.json({ cloud_file: record });
      }
      const { submission_id, purpose, source_version, source_ref, source_kind } = JSON.parse(init.body);
      assert.match(submission_id, /^[a-f0-9]{64}$/);
      assert.equal(purpose, 'outbound');
      assert.ok(source_version);
      const prior = records.get(submission_id);
      if (prior) {
        assert.deepEqual([source_version, source_ref, source_kind], [prior.source_version, prior.source_ref, prior.source_kind]);
        return Response.json({ cloud_file: prior, upload: null });
      }
      const cloud_file = { id: String(records.size + 1).padStart(32, '0'), source_version, source_ref, source_kind };
      records.set(submission_id, cloud_file);
      return Response.json({ cloud_file, upload: { url: 'https://cos.example.invalid', fields: {} } });
    },
    fetch_cos: async (_url, { body }) => {
      outputs.push(await body.get('file').arrayBuffer());
      return new Response(null, { status: 204 });
    },
  };
  for (const [path, kind] of [['notes.txt', 'file'], ['nested', 'folder']]) {
    const contents = kind === 'folder' ? join(directory, path, 'notes.txt') : join(directory, path);
    writeFileSync(contents, 'first version');
    const run = (id, spelling = path) => upload_cloud_project(directory, {
      id, site: 'http://example.invalid', room: 'abc123', token: 'test-room', root: 0, purpose: 'outbound',
      source: cloud_project_source(directory, spelling, kind),
    }, transfer);
    const first = await run('1'.repeat(32));
    assert.deepEqual(await run('2'.repeat(32), `./${path}`), first);
    writeFileSync(contents, 'second and longer version');
    const changed = await run('3'.repeat(32));
    assert.notEqual(changed.source_version, first.source_version);
    assert.notEqual(changed.id, first.id);
  }
  assert.equal(records.size, 4);
  assert.equal(outputs.length, 4);
});

test('project cloud landing validates the destination and only releases completed inbound transfers', async t => {
  const { cloud_landing_target, land_cloud_project, read_cloud_inbound, reserve_cloud_inbound } = await import('../runner/project_cloud.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-cloud-landing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'private'), project = join(directory, 'project'), dest = join(project, 'dest');
  mkdirSync(home); mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'notes.txt'), 'old');
  assert.throws(() => cloud_landing_target(project, '../private', []));
  assert.throws(() => cloud_landing_target(project, 'dest', [dest]));
  const target = cloud_landing_target(project, 'dest', []), id = 'a'.repeat(32);
  const request = { id, site: 'http://127.0.0.1', room: 'abc123', token: 'fixture-token', target };
  const meta = { id, purpose: 'inbound', file_name: 'notes.txt', size: 3 };
  const calls = [];
  const fetch_site = async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1);
    calls.push(endpoint);
    assert.equal(new Headers(init.headers).get('X-Discussion-Token'), 'fixture-token');
    if (endpoint === 'cloud-files') {
      assert.deepEqual(JSON.parse(init.body), { file_name: 'notes.txt', size: 3, content_type: 'text/plain', source_kind: 'project_file',
        source_ref: '0:dest/notes.txt', submission_id: 'fixture-submission', purpose: 'inbound' });
      return Response.json({ cloud_file: meta, upload: { url: 'https://cos.example.invalid/upload', fields: { key: 'stub' } } });
    }
    if (endpoint === 'complete') return Response.json({ cloud_file: meta });
    if (endpoint === 'content') return Response.json({ url: 'https://cos.example.invalid/download', size: 3 });
    if (endpoint === 'release') return Response.json({ released: true });
    assert.fail(`Unexpected landing request ${url}`);
  };
  const reserved = await reserve_cloud_inbound(home, { ...request, root: 0, name: 'notes.txt', size: 3, content_type: 'text/plain', submission_id: 'fixture-submission' }, { fetch_site });
  assert.equal(reserved.task_id, id);
  const receipt = read_cloud_inbound(home, { ...request, task_id: id });
  assert.equal(receipt.folder, target.folder);
  assert.ok(!JSON.stringify(receipt).includes('fixture-token'));
  assert.throws(() => read_cloud_inbound(home, { ...request, room: 'other', task_id: id }));
  const fetch_cos = async (url, init) => { assert.equal(init.headers, undefined); return new Response('new'); };
  const inbound = { ...request, inbound_id: id, original: receipt };
  await assert.rejects(land_cloud_project(inbound, { fetch_site, fetch_cos: async () => new Response('x') }));
  assert.deepEqual(readdirSync(dest), ['notes.txt']);
  assert.ok(!calls.includes('release'));
  assert.deepEqual(await land_cloud_project(inbound, { fetch_site, fetch_cos }), { path: 'dest/notes (1).txt' });
  assert.equal(readFileSync(join(dest, 'notes.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(dest, 'notes (1).txt'), 'utf8'), 'new');
  assert.equal(calls.at(-1), 'release');
  assert.deepEqual(readdirSync(dest).sort(), ['notes (1).txt', 'notes.txt']);
  assert.equal(calls.filter(item => item === 'release').length, 1);
});

test('project cloud relay can only address submit and status routes', async t => {
  const { answer_request, room_api } = await import('../runner/relay_channel.mjs');
  const { machine_link, machine_links, relay_cipher, relayed_command, seal } = await import('../runner/remote_launch.mjs');
  const { gunzipSync } = await import('node:zlib');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-project-cloud-relay-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = '/api/local/project-files/cloud', id = 'a'.repeat(32), site = 'https://example.invalid';
  const requests = [];
  const fetcher = async (url, init) => { requests.push([new URL(url).pathname, init.method, init.headers['X-CoDiscuss-Local']]); return Response.json({ task_id: id }); };
  for (const [route, method] of [[path, 'GET'], [`${path}/../files`, 'POST'], [`${path}/${id}`, 'POST'], ['/api/local/project-files', 'POST']]) {
    assert.equal((await room_api(home, site, { path: route, method }, { fetcher })).status, 400);
  }
  assert.equal((await room_api(home, site, { path, method: 'POST', body: { room: 'abc123' } }, { fetcher })).status, 200);
  assert.equal((await room_api(home, site, { path: `${path}/${id}` }, { fetcher })).status, 200);
  assert.deepEqual(requests, [[path, 'POST', '1'], [`${path}/${id}`, 'GET', '1']]);

  machine_link(home, site);
  const link = machine_links(home).sites[site];
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const key = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), link.public_key);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const device = await pair_test_device(home, link.id);
  const actions = { 'project-cloud': { room: 'abc123', root: 0, path: 'notes.txt', kind: 'file' },
    'project-cloud-upload': { room: 'abc123', path: '', name: 'notes.txt', size: 3 }, 'project-cloud-land': { room: 'abc123', task_id: id },
    'project-cloud-status': { task_id: id } };
  for (const [action, payload] of Object.entries(actions)) {
    const request_id = randomUUID();
    const sealed = await seal(key, await device.seal(request_id, { action, payload, target: 'computer' }), request_id);
    const response = await answer_request(home, site, link, { id: request_id, envelope: { ...sealed, key: { kty, crv, x, y } } }, { fetcher });
    const { iv, data } = response.envelope;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64'), additionalData: Buffer.from(`${request_id}:response`) }, key, Buffer.from(data, 'base64'));
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(plain))), { status: 200, body: { task_id: id } });
  }
  assert.deepEqual(requests.slice(2), [[path, 'POST', '1'], [`${path}-upload`, 'POST', '1'], [`${path}-land`, 'POST', '1'], [`${path}/${id}`, 'GET', '1']]);
  // A signed queued command uses the launch allowlist when the live channel is unavailable.
  assert.deepEqual(relayed_command(site, 'project-cloud', { ...actions['project-cloud'], site: 'https://other.invalid', access_file: 'ignored' }).input,
    { ...actions['project-cloud'], site, entry: 'web' });
  assert.deepEqual(relayed_command(site, 'project-cloud-status', actions['project-cloud-status']).input, { task_id: id });
  for (const action of ['project-cloud-upload', 'project-cloud-land'])
    assert.deepEqual(relayed_command(site, action, actions[action]).input, { ...actions[action], site, entry: 'web' });
});

test('local project upload writes nested files atomically and protects the local boundary', async t => {
  if (existsSync('/.dockerenv') || existsSync('/run/.containerenv') ||
      (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return t.skip('requires local desktop capability');
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(project);
  const readonly = join(f.directory, 'readonly');
  mkdirSync(readonly);
  save_launch_projects(f.home, { projects: [{ name: 'Read only', path: readonly }] });
  symlinkSync(f.directory, join(project, 'outside'), 'junction');
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project, extra_directories: [{ path: readonly, access: 'read' }] }, f.options);
  const config = load_config(launched.config_path);
  const { room, members } = config;
  const send = (fields, headers = {}, body = 'payload') => {
    const params = new URLSearchParams({ room_id: room, root: 0, name: '子目录/你好.txt', ...fields });
    return fetch(f.site + '/api/local/project-upload?' + params, {
      method: 'POST', headers: { 'X-CoDiscuss-Local': '1', 'Content-Type': 'application/octet-stream', ...headers }, body });
  };
  assert.equal((await send({}, { 'Forwarded': 'for=192.0.2.1' })).status, 403);
  for (const header of ['X-Forwarded-Proto', 'X-Forwarded-Host', 'X-Real-IP', 'Via']) {
    assert.equal((await send({}, { [header]: 'proxy' })).status, 403);
  }
  const account_id = account_roots(f.home).find(item => item.path === readonly).id;
  for (const root of [1, account_id]) {
    const refused = await send({ root });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, 'project_read_only');
  }
  assert.equal((await send({}, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await send({}, { 'X-CoDiscuss-Local': '0' })).status, 403);
  assert.ok((await send({}, { 'X-Discussion-Token': members.Codex.token })).status >= 400);
  for (const name of ['../escaped.txt', '/abs.txt', 'outside/escaped.txt']) assert.equal((await send({ name })).status, 400);
  assert.equal((await send({})).status, 201);
  assert.equal((await send({})).status, 409);
  assert.equal((await send({ conflict: 'replace' }, {}, 'new')).status, 201);
  assert.equal((await send({ conflict: 'keep_both' })).status, 201);
  assert.equal((await send({ name: '子目录', conflict: 'replace' })).status, 400);
  assert.equal(readFileSync(join(project, '子目录', '你好.txt'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(join(project, '子目录')).sort(), ['你好 (1).txt', '你好.txt']);
  save_launch_projects(f.home, { projects: [{ name: 'Project', path: project }] });
  const project_id = account_roots(f.home).find(item => item.path === project).id;
  const checked = await room_files(f.home, { site: f.site, room_id: room, token: config.token, op: 'stat-batch', include_entries: true,
    items: [{ root: project_id, path: '子目录/你好.txt' }, { root: project_id, path: '子目录' },
      { root: project_id, path: '子目录/不存在' }, { root: 'unknown-id', path: '子目录' },
      { root: project_id, path: 'outside' }] });
  assert.deepEqual(checked.items.map(item => item?.kind ?? null), ['file', 'directory', null, null, 'unavailable']);
});

test('ordinary wake attachments use local cache and fall back to verified streamed bytes', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path);
  const bytes = Buffer.alloc(1024 * 1024 + 11, 42);
  const params = new URLSearchParams({ actor: '用户', file_name: 'fixture.bin', submission_id: randomUUID() });
  const upload = await fetch(f.site + '/api/rooms/' + config.room + '/attachments?' + params, {
    method: 'POST', headers: { 'X-Discussion-Token': config.token }, body: bytes });
  assert.equal(upload.status, 201);
  const { attachment } = await upload.json();
  const sent = await api(config, '/messages', { author: '用户', text: '测试', attachment_ids: [attachment.id], submission_id: randomUUID() });
  const execution = { id: 987, requests: [{ message_id: sent.message.id }] };
  const leased = create_cache_lease({ api_home: f.home }, randomUUID().replaceAll('-', ''));
  const [cached] = await request_attachments({ ...config, api_home: f.home }, execution, f.directory, leased.lease);
  assert.match(cached.path, /attachment-cache/);
  assert.deepEqual(readFileSync(cached.path), bytes);
  assert.equal(existsSync(join(f.directory, 'free-987-files')), false);
  const cache_index = new DatabaseSync(join(f.home, 'attachment-cache', '.index.sqlite3'));
  try {
    assert.equal(cache_index.prepare('SELECT lease FROM pins WHERE id=?').get(attachment.id).lease, leased.lease);
  } finally { cache_index.close(); }
  const [fallback] = await request_attachments(config, execution, f.directory, false);
  assert.match(fallback.path, /free-987-files/);
  assert.deepEqual(readFileSync(fallback.path), bytes);
  const database = new DatabaseSync(join(f.directory, 'site.sqlite3'));
  try { database.prepare('UPDATE attachments SET sha256 = ? WHERE id = ?').run('0'.repeat(64), attachment.id); }
  finally { database.close(); }
  const [bad] = await request_attachments(config, { ...execution, id: 988 }, f.directory, false);
  assert.equal(bad.path, '');
  assert.ok(bad.error);
  assert.deepEqual(readdirSync(join(f.directory, 'free-988-files')), []);
});

test('ordinary wake attachment above the object limit reaches the leased local cache', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-large-attachment-'));
  const config = { room: 'fake', directory, api_home: directory, token: 'fixture-token' };
  const file = { id: 'a'.repeat(32), file_name: 'large.bin', size: ATTACHMENT_MAX_BYTES + 1 };
  const lease = create_cache_lease(config, 'b'.repeat(32));
  const path = join(directory, 'attachment-cache', file.id, file.file_name);
  const requests = [];
  let cache_full = false;
  mkdirSync(dirname(path));
  // Exercise the declared boundary without writing multiple GiB to the test disk.
  const server = http_server(async (req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/cache')) {
      const units = [];
      for await (const chunk of req) units.push(chunk);
      if (req.headers['x-discussion-token'] !== config.token || JSON.parse(Buffer.concat(units)).lease !== lease.lease) {
        res.writeHead(403).end('{}');
        return;
      }
      if (cache_full) {
        res.writeHead(409).end(JSON.stringify({ error: '缓存中的旧附件仍在使用，请稍后重试' }));
        return;
      }
      res.end(JSON.stringify({ cached: true, size: file.size, path: join(realpathSync(directory), 'attachment-cache', file.id, file.file_name) }));
    } else if (req.url.includes('/attachments?')) res.end(JSON.stringify({ attachments: [file] }));
    else res.writeHead(500).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  config.site = 'http://127.0.0.1:' + server.address().port;
  const [entry] = await request_attachments(config, { id: 7, requests: [{ message_id: 2 }] }, directory, lease.lease);
  assert.equal(entry.path, join(realpathSync(directory), 'attachment-cache', file.id, file.file_name), entry.error);
  assert.deepEqual(requests, ['/api/rooms/fake/attachments?message_id=2', `/api/rooms/fake/attachments/${file.id}/cache`]);
  assert.equal(existsSync(join(directory, 'free-7-files')), false);
  requests.length = 0;
  cache_full = true;
  const [rejected] = await request_attachments(config, { id: 8, requests: [{ message_id: 2 }] }, directory, lease.lease);
  assert.equal(rejected.path, '');
  assert.ok(rejected.error);
  assert.deepEqual(requests, ['/api/rooms/fake/attachments?message_id=2', `/api/rooms/fake/attachments/${file.id}/cache`]);
  assert.equal(existsSync(join(directory, 'free-8-files')), false);
});

test('protected attachment cache worker uses the configured instance home for its handshake', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-protected-cache-'));
  const key = 'e'.repeat(64), challenge = 'a'.repeat(32);
  const sign = (kind, nonce) => createHmac('sha256', Buffer.from(key, 'hex')).update(`${kind}|${nonce}`).digest('hex');
  const file = { id: 'b'.repeat(32), file_name: 'protected.txt', size: 1 };
  const requests = [];
  const server = http_server((req, res) => {
    requests.push(req.url);
    if (req.url === '/_instance/hello') {
      res.writeHead(204, { 'X-CoDiscuss-Nonce': challenge, 'X-CoDiscuss-Proof': sign('instance', req.headers['x-codiscuss-nonce']) }).end();
    } else if (req.headers['x-codiscuss-entry'] === sign('entry', challenge)) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        cached: true, size: file.size, path: join(realpathSync(home), 'attachment-cache', file.id, file.file_name),
      }));
    } else res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'no handshake' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }); });
  const { port } = server.address();
  mkdirSync(join(home, 'local'));
  writeFileSync(join(home, 'local', 'site-key.json'), JSON.stringify({ key }));
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port }));
  const result = await download_cached_attachment({ api_home: home, site: `http://127.0.0.1:${port}`, room: 'fixture', token: 'fixture-token' }, file);
  assert.equal(result.cached, true);
  assert.deepEqual(requests, ['/_instance/hello', `/api/rooms/fixture/attachments/${file.id}/cache`]);
});

test('ordinary attachment stream resets its idle clock when bytes arrive and can be cancelled', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-attachment-idle-'));
  const data = Buffer.from('abcdefg');
  const file = { id: 'file', file_name: 'sample.txt', size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  const server = http_server((req, res) => {
    if (req.url.endsWith('/content')) {
      res.writeHead(200, { 'Content-Length': data.length });
      res.flushHeaders();
      let index = 0;
      const writes = setInterval(() => {
        res.write(data.subarray(index, ++index));
        if (index === data.length) res.end();
      }, 80);
      res.once('close', () => clearInterval(writes));
    } else res.end(JSON.stringify({ attachments: [file] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  const config = { site: 'http://127.0.0.1:' + server.address().port, room: 'fake', directory, token: 'fixture-token' };
  const execution = { id: 1, requests: [{ message_id: 2 }] };
  const [saved] = await request_attachments(config, execution, directory, false, { idle_ms: 350 });
  assert.ok(saved.path, saved.error);
  assert.deepEqual(readFileSync(saved.path), data);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 175);
  try {
    const [stopped] = await request_attachments(config, { ...execution, id: 3 }, directory, false, { idle_ms: 350, signal: abort.signal });
    assert.equal(stopped.path, '');
    assert.ok(stopped.error);
    assert.deepEqual(readdirSync(join(directory, 'free-3-files')), []);
  } finally { clearTimeout(timer); }
});

test('ordinary wake attachment falls back through the cache worker on an older server returning 404', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-attachment-compat-'));
  const bytes = Buffer.from('verified old-site attachment');
  const file = { id: 'd'.repeat(32), file_name: 'old.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const config = { room: 'old', directory, api_home: directory, token: 'fixture-token' };
  const lease = create_cache_lease(config, 'c'.repeat(32));
  const requests = [];
  const server = http_server((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('/cache')) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '地址不存在' }));
    } else if (req.url.endsWith('/content')) {
      res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
    } else res.end(JSON.stringify({ attachments: [file] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  config.site = 'http://127.0.0.1:' + server.address().port;
  const [entry] = await request_attachments(config, { id: 9, requests: [{ message_id: 2 }] }, directory, lease.lease);
  assert.match(entry.path, /attachment-cache/);
  assert.deepEqual(readFileSync(entry.path), bytes);
  assert.deepEqual(requests.map(path => path.split('/').at(-1)), ['attachments?message_id=2', 'cache', 'content']);
  assert.equal(existsSync(join(directory, 'free-9-files')), false);
});

test('open local files checks paths and file types before spawning the desktop launcher', async t => {
  if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return t.skip('desktop actions are disabled in containers');
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    const display = process.env.DISPLAY;
    process.env.DISPLAY = ':99';
    t.after(() => { if (display === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = display; });
  }
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  const folder = '资料 文件夹';
  const file = folder + '/一 & 二.txt';
  mkdirSync(join(project, folder), { recursive: true });
  writeFileSync(join(project, file), 'text file');
  writeFileSync(join(project, 'run.CmD'), '');
  writeFileSync(join(project, folder + '.bat'), '');
  writeFileSync(join(project, 'README'), '');
  mkdirSync(join(project, 'Example.app'));
  symlinkSync(f.directory, join(project, 'outside'), 'junction');
  save_launch_projects(f.home, { projects: [{ path: project, name: '测试' }] });
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token, path: file, action: 'open' };
  const target = realpathSync(join(project, file));
  const calls = [];
  let exit_code = 0;
  const spawn_process = (...call) => {
    calls.push(call);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => { child.emit('spawn'); child.emit('exit', exit_code); });
    return child;
  };
  const run = (patch, platform = process.platform) => open_local_file(f.home, { ...input, ...patch }, { platform, spawn_process });
  const attachment_id = 'f'.repeat(32);
  const cached = join(f.home, 'attachment-cache', attachment_id);
  mkdirSync(cached, { recursive: true });
  writeFileSync(join(cached, 'report.txt'), 'cached');
  writeFileSync(join(cached, 'run.cmd'), 'cached');
  const attachment = { attachment_id, attachment_file_name: 'report.txt', action: 'open' };
  const from_cache = overrides => open_local_file(f.home, { ...attachment, ...overrides }, { platform: 'win32', spawn_process });
  assert.deepEqual(await from_cache(), { ok: true, action: 'open', path: realpathSync(join(cached, 'report.txt')) });
  await assert.rejects(from_cache({ attachment_file_name: 'run.cmd' }), { code: 'local_file_executable' });
  assert.equal((await from_cache({ attachment_file_name: 'run.cmd', action: 'reveal' })).path, realpathSync(join(cached, 'run.cmd')));
  await assert.rejects(from_cache({ attachment_file_name: '../report.txt' }), { code: 'local_file_path' });
  symlinkSync(project, join(f.home, 'attachment-cache', 'e'.repeat(32)), 'junction');
  await assert.rejects(from_cache({ attachment_id: 'e'.repeat(32), attachment_file_name: 'run.CmD' }), { code: 'local_file_path' });
  calls.length = 0;
  const roots = await room_files(f.home, { ...input, op: 'roots' }, { local_paths: true });
  assert.equal(roots.projects[0].path, project);
  const properties = { ...input, op: 'properties', paths: [file, 'run.CmD'] };
  assert.equal((await room_files(f.home, properties, { local_paths: true })).local_path, realpathSync(project));
  assert.equal((await room_files(f.home, { ...properties, paths: [file] }, { local_paths: true })).local_path, target);
  assert.equal((await room_files(f.home, properties, { local_paths: true, remote: true })).local_path, undefined);
  assert.equal((await room_files(f.home, { ...input, op: 'roots' }, { local_paths: true, remote: true })).projects[0].path, undefined);
  await assert.rejects(run({ path: '../elsewhere' }), { code: 'local_file_path' });
  await assert.rejects(run({ path: 'outside' }), { code: 'local_file_path' });
  await assert.rejects(run({ path: 'missing' }), { http_status: 404 });
  await assert.rejects(run({ path: 'run.CmD' }), { code: 'local_file_executable' });
  await assert.rejects(run({ path: 'Example.app' }, 'darwin'), { code: 'local_file_executable' });
  await assert.rejects(run({ root: 99 }), { code: 'local_file_path' });
  await assert.rejects(run({ path: 'README' }, 'win32'), { code: 'local_file_no_extension' });
  for (const path of ['run.CmD.', 'run.CmD ', folder + './text.txt']) {
    await assert.rejects(run({ path }, 'win32'), { code: 'local_file_path' });
  }
  await assert.rejects(run({ action: 'delete' }), { code: 'local_file_action' });
  await assert.rejects(run({ token: config.members.Codex.token }), /403/);
  if (process.platform !== 'win32') {
    chmodSync(join(project, file), 0o700);
    await assert.rejects(run({}), { code: 'local_file_executable' });
    chmodSync(join(project, file), 0o600);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await run({}, 'win32'), { ok: true, action: 'open' });
  assert.equal(calls[0][0], 'powershell.exe');
  assert.equal(Boolean(calls[0][2].detached), false);
  assert.ok(!calls[0][1].join(' ').includes(target));
  assert.equal(calls[0][2].env.CODISCUSS_OPEN_PATH, target);
  await run({ action: 'reveal' }, 'win32');
  assert.equal(calls[1][0], 'powershell.exe');
  assert.equal(calls[1][1][0], '-STA');
  assert.ok(!calls[1][1].join(' ').includes(target));
  assert.equal(calls[1][2].env.CODISCUSS_OPEN_PATH, target);
  await run({ action: 'reveal', path: 'run.CmD' }, 'darwin');
  assert.deepEqual(calls[2].slice(0, 2), ['open', ['-R', realpathSync(join(project, 'run.CmD'))]]);
  await run({ root: account_roots(f.home)[0].id, path: '', action: 'open' }, 'darwin');
  assert.deepEqual(calls[3].slice(0, 2), ['open', [realpathSync(project)]]);
  await run({ action: 'reveal' }, 'linux');
  assert.deepEqual(calls[4].slice(0, 2), ['xdg-open', [dirname(target)]]);
  await run({ path: folder }, 'win32');
  assert.equal(calls[5][0], 'powershell.exe');
  assert.equal(calls[5][2].env.CODISCUSS_OPEN_PATH, realpathSync(join(project, folder)));
  exit_code = 1;
  for (const platform of ['win32', 'darwin', 'linux']) {
    await assert.rejects(run({}, platform), { code: 'local_file_launcher' });
  }
  assert.ok(calls.every(([, , options]) => options.shell === false));

  // Exercise the real Python-to-Node route without ever opening a window.
  const headers = { 'X-CoDiscuss-Local': '1' }, body = { room_id: config.room, action: 'open' };
  assert.equal((await request(f.site, '/api/local/settings', undefined, headers)).body.local_open, true);
  for (const [path, status, code] of [['run.CmD', 400, 'local_file_executable'], ['missing', 404, 'local_file_missing']]) {
    const failure = await request(f.site, '/api/local/open-file', { ...body, path }, headers);
    assert.equal(failure.status, status, JSON.stringify(failure.body));
    assert.equal(failure.body.code, code);
  }
});

test('open local files rejects remote and non-isolated hosted accounts', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-open-file-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = { action: 'open' };
  await assert.rejects(open_local_file(home, input, { remote: true }), { http_status: 403 });
  const isolated = process.env.CODISCUSS_ISOLATED_ACCOUNT;
  try {
    process.env.CODISCUSS_ISOLATED_ACCOUNT = '1';
    await assert.rejects(open_local_file(home, input), { http_status: 403 });
  } finally {
    if (isolated === undefined) delete process.env.CODISCUSS_ISOLATED_ACCOUNT;
    else process.env.CODISCUSS_ISOLATED_ACCOUNT = isolated;
  }
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ projects_root: join(home, 'projects') }));
  await assert.rejects(open_local_file(home, input), { http_status: 403 });
  const { computer_command } = await import('../runner/relay_channel.mjs');
  const { relayed_command } = await import('../runner/remote_launch.mjs');
  assert.throws(() => computer_command(home, 'https://paired.test', 'open-file', input), /不能经其他设备执行/);
  assert.throws(() => relayed_command('https://paired.test', 'open-file', input), /不能经其他设备执行/);
});

test('paired large videos wait for explicit load and large downloads use signed temporary links', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const calls = [], mib = 1024 * 1024;
  let cloudFailure = false;
  const state = { remote_rooms: true, object_threshold_mib: 20, object_storage: true };
  const { attachment_markup, requested_attachment_url, attachment_range_reader } = runInNewContext(
    section('function attachment_markup(', 'async function read_zip_directory(') +
    section('function large_relay_attachment(', 'async function relay_room_range(') +
    section('function relay_whole_file_limit(', '\n}') + '\n}' +
    '({ attachment_markup, requested_attachment_url, attachment_range_reader })', {
    state, SHARE: false, ROUND_MEDIA_HEIGHT: '', RELAY_CACHE_LIMIT: 200 * mib, OBJECT_MAX_BYTES: 2048 * mib,
    relay_files: new Map(), files_by_blob: () => true, opened_on_this_computer: () => false, customElements: { get() {} },
    escape_html: String, t: String, attachment_size: String, attachment_preview_attributes: () => '',
    attachment_download_attributes: () => '', attachment_data_attributes: () => '', attachment_actions: () => '', attachment_local_title: () => '',
    relay_file_url: async path => { calls.push(['relay', path]); return 'blob:relay'; },
    relay_room_range: async (path, begin, end) => [path, begin, end],
    request_json: async (path, body) => {
      calls.push([path, body !== undefined]);
      if (cloudFailure) throw Object.assign(new Error('cloud quota exceeded'), { status: 409 });
      return body ? { status: 'completed', cloud_file: { id: 'temp' } } : { url: 'https://storage.example/signed' };
    },
  });
  const file = { id: 'attachment', room_id: 'room', file_name: 'clip.mp4', content_type: 'video/mp4', size: 30 * mib };
  const clip = attachment_markup([file]);
  assert.match(clip, /data-attachment-load/);
  assert.match(clip, /preload="none"/);
  assert.doesNotMatch(clip, /data-relay-src|<video[^>]*\ssrc=/);
  assert.match(attachment_markup([{ ...file, size: mib }]), /data-relay-src/);
  assert.equal(calls.length, 0);
  assert.equal(await requested_attachment_url(file, '/content', true), 'https://storage.example/signed');
  assert.deepEqual(calls, [
    ['/api/rooms/room/attachments/attachment/cloud-copy?purpose=outbound', true],
    ['/api/rooms/room/cloud-files/temp/content?link=1&download=1', false],
  ]);
  state.object_storage = false;
  assert.equal(await requested_attachment_url(file, '/content'), 'blob:relay');
  assert.deepEqual(calls.at(-1), ['relay', '/content']);
  await assert.rejects(requested_attachment_url({ ...file, size: 201 * mib }, '/content'), /本地网页下载/);
  const pdf = attachment_range_reader({ ...file, content_type: 'application/pdf', size: 201 * mib });
  assert.equal(pdf.length, 201 * mib);
  assert.deepEqual(await pdf.read(0, 128), ['/api/rooms/room/attachments/attachment/content', 0, 128]);
  state.object_storage = true;
  cloudFailure = true;
  assert.equal(await requested_attachment_url(file, '/content'), 'blob:relay');
  assert.deepEqual(calls.slice(-2), [
    ['/api/rooms/room/attachments/attachment/cloud-copy?purpose=outbound', true], ['relay', '/content'],
  ]);
  await assert.rejects(requested_attachment_url({ ...file, size: 2049 * mib }, '/content'), /本地网页下载/);
});

test('hosted attachments prefer cloud for large files and keep small files on HTTP unless requested', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const mib = 1024 * 1024, calls = [];
  const state = { remote_rooms: false, entry_account: 'hosted', object_threshold_mib: 20, object_storage: true };
  let fail = false;
  const { attachment_url, attachment_download_link, can_cloud_load_attachment, attachment_relay_fallback, attachment_preview_download_url } = runInNewContext(
    section('function attachment_download_link(', 'function attachment_download_attributes(') +
    section('async function attachment_url(', 'async function relay_room_range(') +
    '({ attachment_url, attachment_download_link, can_cloud_load_attachment, attachment_relay_fallback, attachment_preview_download_url })', {
      state, SHARE: false, OBJECT_MAX_BYTES: 2048 * mib, opened_on_this_computer: () => false,
      files_by_blob: () => state.remote_rooms, location: { origin: 'https://hosted.example' }, URL, t: String,
      CLOUD_SWITCH: Symbol(), abort_relay_file() {}, backfill_attachment_image: (_file, _path, url) => url,
      request_json: async (route, body, access_token) => {
        assert.equal(access_token, false, 'outbound requests use the browser session, not a remembered room credential');
        calls.push(route);
        if (fail) throw new Error('cloud unavailable');
        return body ? { status: 'completed', cloud_file: { id: 'temp' } } : { url: 'https://storage.example/signed' };
      },
    });
  const small = { id: 'clip', room_id: 'room', file_name: 'clip.mp4', size: mib };
  const large = { ...small, size: 30 * mib };
  const path = '/api/rooms/room/attachments/clip/content';
  const signed = 'https://storage.example/signed';
  assert.equal(await attachment_url(small), path);
  assert.equal(attachment_download_link(small)['data-relay-href'], path);
  assert.equal(attachment_download_link(small)['data-attachment-id'], small.id, 'direct media links retain cloud action metadata');
  assert.equal(calls.length, 0);
  assert.equal(can_cloud_load_attachment(small), true);
  assert.equal(await attachment_url(small, { via_cloud: true }), signed);
  assert.equal(attachment_download_link(large)['data-relay-href'], path, 'plain clicks are intercepted for large downloads');
  assert.equal(await attachment_url(large, { download: true }), signed);
  assert.equal(calls.at(-1), '/api/rooms/room/cloud-files/temp/content?link=1&download=1');
  const preview_url = await attachment_url(large);
  assert.equal(preview_url, signed);
  assert.equal(calls.at(-1), '/api/rooms/room/cloud-files/temp/content?link=1&download=0');
  assert.equal(await attachment_preview_download_url(large, preview_url), signed);
  assert.equal(calls.at(-1), '/api/rooms/room/cloud-files/temp/content?link=1&download=1');
  const before_local_save = calls.length;
  assert.equal(attachment_preview_download_url(large, 'blob:cached'), 'blob:cached');
  assert.equal(attachment_preview_download_url(large, 'https://hosted.example/content'), 'https://hosted.example/content');
  assert.equal(calls.length, before_local_save);
  assert.equal(await attachment_relay_fallback(large, signed)(), path);
  fail = true;
  await assert.rejects(attachment_preview_download_url(large, preview_url), /cloud unavailable/);
  assert.equal(await attachment_url(large), path);
  assert.equal(await attachment_url(large, { download: true }), path + '?download=1');
  state.object_storage = false;
  assert.equal(await attachment_url(large), path);

  fail = false;
  state.object_storage = true;
  state.entry_account = '';
  state.admin = { logged_in: false };
  const before_owner = calls.length;
  assert.equal(can_cloud_load_attachment(small), false);
  assert.equal(attachment_download_link(large)['data-relay-href'], undefined);
  assert.equal(await attachment_url(large), path);
  assert.equal(await attachment_url(large, { download: true }), path + '?download=1');
  await assert.rejects(attachment_url(small, { via_cloud: true }), /需要管理员登录/);
  assert.equal(calls.length, before_owner, 'only a room credential cannot start an outbound cloud copy');

  state.admin.logged_in = true;
  assert.equal(can_cloud_load_attachment(small), true);
  assert.equal(await attachment_url(large), signed);
});

function attachment_test_clock() {
  let now = 0, serial = 0;
  const timers = new Map();
  const clock = {
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { timers.set(++serial, { fn, delay, at: now + delay }); return serial; },
    clearTimeout(id) { timers.delete(id); },
  };
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.at;
      timers.delete(id);
      timer.fn();
    }
    now = end;
  }
  return { clock, timers, advance };
}

function adaptive_attachment_fixture() {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const policy = source.slice(source.indexOf('const CLOUD_LOAD_HINT_MS'), source.indexOf('/** Read hosted downloads'));
  const { clock, advance } = attachment_test_clock();
  const state = { remote_rooms: true }, switches = [], notices = [], traces = [];
  const queue = source.slice(source.indexOf('function queue_relay_file('), source.indexOf('// An image a project Markdown'));
  const { attachment_switch, attachment_first_hint, cloud_saves_enough, attachment_network_window, keep_attachment_direct_rate: record, queue_relay_file } = runInNewContext(
    policy + queue + '({ attachment_switch, attachment_first_hint, cloud_saves_enough, attachment_network_window, keep_attachment_direct_rate, queue_relay_file })', {
      ...clock, state, room_site: () => 'https://test', relay_file_running: { original: 0, thumbnail: 0 }, relay_file_queue: [],
      RELAY_FILE_CONCURRENCY: 2, RELAY_THUMBNAIL_CONCURRENCY: 1, RELAY_URGENT_PARTS: 3, RELAY_EXPECTED_PART_BYTES: 700 * 1024,
      can_cloud_load_attachment: () => true, cloud_copied: new Set(), notify: (...notice) => notices.push(notice), t: String,
      console: { debug: (_label, detail) => traces.push(detail) },
    });
  const begin = (name, size = 8 * 1024 * 1024, options, direction = 'read') => {
    const transfer = attachment_switch({ size }, direction, () => switches.push(name), options);
    transfer.preflight();
    return transfer;
  };
  return { advance, begin, switches, cloud_saves_enough, state, attachment_network_window, record, queue_relay_file, attachment_first_hint, notices, traces };
}

test('adaptive attachment uses both 1.5-second and 40-percent thresholds without cutting small files', () => {
  const f = adaptive_attachment_fixture(), mib = 1024 * 1024;
  assert.equal(f.cloud_saves_enough(3, 1.5), true);
  assert.equal(f.cloud_saves_enough(3, 1.51), false, 'less than 1.5 seconds');
  assert.equal(f.cloud_saves_enough(10, 6), true);
  assert.equal(f.cloud_saves_enough(10, 6.01), false, 'more than 1.5 seconds, but less than 40 percent');
  const fast = f.begin('fast', 5 * mib), small = f.begin('small', 128 * 1024);
  const slow = f.begin('no first part', 5 * mib);
  fast.progress(0.8);
  slow.progress(0, 4 * 700 * 1024, 0);
  f.advance(799);
  assert.deepEqual(f.switches, []);
  f.advance(1);
  assert.deepEqual(f.switches, ['no first part']);
  fast.stop();
  slow.finish('cancelled');
  const observed = f.begin('one slow fragment', 2 * mib);
  observed.progress(0, 0, 64 * 1024);
  f.advance(1000);
  assert.deepEqual(f.switches, ['no first part', 'one slow fragment']);
  observed.finish('cancelled');
  f.advance(7000);
  assert.deepEqual(f.switches, ['no first part', 'one slow fragment'], 'sub-256 KiB files never switch automatically');
  small.stop();
});

test('adaptive attachment rechecks an optimistic direct prediction before waiting for a stall', () => {
  const f = adaptive_attachment_fixture();
  f.record('read', 50 * 1024, 50);
  const slow = f.begin('slower than sampled', 3 * 1024 * 1024);
  assert.deepEqual(f.switches, [], 'the prior speed predicts insufficient savings at zero seconds');
  f.advance(1000);
  assert.deepEqual(f.switches, ['slower than sampled'], 'no first part by one second overrides the prior speed');
  slow.finish('cancelled');
});

test('adaptive attachment rechecks an original when the first cloud probe releases its slot', () => {
  const f = adaptive_attachment_fixture();
  f.record('read', 100 * 1024, 1000);
  const first = f.begin('first cloud', 4 * 1024 * 1024), second = f.begin('second cloud', 4 * 1024 * 1024);
  assert.deepEqual(f.switches, ['first cloud'], 'only one cold probe starts at zero seconds');
  f.advance(800);
  first.finish('complete');
  f.advance(200);
  assert.deepEqual(f.switches, ['first cloud', 'second cloud']);
  second.finish('cancelled');
});

test('adaptive attachment cold start is single-flight, and sending all bytes waits for the receipt', () => {
  const f = adaptive_attachment_fixture();
  const first = f.begin('one'), second = f.begin('two');
  const upload = f.begin('all bytes sent', 1024 * 1024, {}, 'upload');
  upload.progress(1);
  f.advance(1_000);
  assert.deepEqual(f.switches, ['one']);
  first.finish('complete');
  f.advance(500);
  assert.deepEqual(f.switches, ['one', 'two']);
  second.finish('cancelled');
});

test('adaptive attachment slow cloud trips the same savings threshold for ninety seconds', () => {
  const f = adaptive_attachment_fixture();
  const first = f.begin('slow cloud');
  f.advance(12_000);
  f.advance(12_000);
  first.finish('complete');
  const same = f.begin('after pause');
  f.advance(89_000);
  assert.deepEqual(f.switches, ['slow cloud']);
  f.advance(1_000);
  assert.deepEqual(f.switches, ['slow cloud', 'after pause']);
  same.finish('cancelled');
});

test('adaptive attachment native download releases exploration without crediting unobserved bytes', () => {
  const f = adaptive_attachment_fixture();
  const first = f.begin('signed'), second = f.begin('eligible');
  f.advance(1_000);
  const bucket = f.attachment_network_window('read').item;
  const cold = bucket.samples.get('cold');
  first.finish('native', 0.5);
  assert.equal(bucket.known, false);
  assert.equal(cold.pace, 1 / 3);
  f.advance(500);
  assert.deepEqual(f.switches, ['signed', 'eligible']);
  second.finish('native', 20);
  assert.equal(bucket.pause_until, 91_500);
  assert.equal(cold.pace, 1 / 3, 'signing does not change the measured cloud pace');
  assert.equal(cold.copy_pace, (20 - 1.2) / 8, 'the measured copy supplies a separate lower bound');
  f.advance(90_000);
  f.record('read', 512 * 1024, 1000);
  f.begin('recovered cloud').finish('cancelled');
  assert.deepEqual(f.switches, ['signed', 'eligible', 'recovered cloud'], 'an old slow copy no longer suppresses prediction');
});

test('adaptive attachment models isolate routes, hot copies and direction, and clear on two comparable rate breaks', () => {
  const f = adaptive_attachment_fixture();
  const warm = f.begin('hot', 1024 * 1024, { hot: true });
  f.advance(12_000);
  f.advance(1_000);
  warm.finish('complete');
  const relay = f.attachment_network_window('read').item;
  assert.notEqual(relay.samples.get('hot').pace, 1 / 6);
  const measured = f.begin('cold', 128 * 1024);
  let received = 0;
  const sample = (bytes, seconds) => {
    for (let i = 0; i < seconds; i++) {
      measured.progress(0, 0, received += bytes);
      f.advance(1000);
    }
  };
  sample(1_000, 8);
  relay.pause_until = 90_000;
  sample(100, 8);
  assert.equal(f.attachment_network_window('read').item, relay, 'one slow window is not a network change');
  sample(100, 8);
  assert.notEqual(f.attachment_network_window('read').item, relay, 'two comparable ≥3× drops invalidate the old window');
  assert.equal(f.attachment_network_window('read').item.pause_until, 0);
  assert.notEqual(f.attachment_network_window('upload').item, f.attachment_network_window('read').item);
  f.state.remote_rooms = false;
  const direct = f.attachment_network_window('read').item;
  f.state.entry_account = { slug: 'account' };
  assert.notEqual(f.attachment_network_window('read').item, direct);
  f.advance(15 * 60_000);
  f.state.entry_account = null;
  assert.notEqual(f.attachment_network_window('read').item, direct);
});

test('adaptive attachment does not mistake steady relay pieces for a network change and escapes a first-piece stall', () => {
  const f = adaptive_attachment_fixture(), window = f.attachment_network_window('read').item;
  window.pause_until = 90_000;
  const stream = f.begin('steady'), part = 700 * 1024;
  for (let i = 1; i <= 5; i++) {
    f.advance(7_000);
    stream.progress(0, 0, i * part);
  }
  assert.equal(f.attachment_network_window('read').item, window);
  assert.ok(window.rates.get(1).rate <= 100 * 1024, 'steady 100 KiB/s is not credited as one part per second');
  stream.stop();

  const g = adaptive_attachment_fixture(), stalled = g.begin('stalled', 3 * 1024 * 1024);
  g.advance(500);
  stalled.progress(2 / 3);
  g.advance(3_000);
  assert.deepEqual(g.switches, []);
  g.advance(11_000);
  assert.deepEqual(g.switches, ['stalled']);
  stalled.finish('cancelled');
});

test('adaptive attachment intervenes on continued mid-transfer slowdown but not near the receipt', () => {
  const f = adaptive_attachment_fixture(), mib = 1024 * 1024;
  const slow = f.begin('slowdown', 4 * mib);
  let bytes = 2 * mib;
  f.advance(500);
  slow.progress(0, 0, bytes);
  f.advance(1500);
  assert.deepEqual(f.switches, []);
  for (let i = 0; i < 12 && !f.switches.length; i++) {
    slow.progress(0, 0, bytes += 16 * 1024);
    f.advance(1000);
  }
  assert.deepEqual(f.switches, ['slowdown'], 'fresh bytes rule out a quiet fallback');
  slow.finish('cancelled');

  const g = adaptive_attachment_fixture(), close = g.begin('near completion', 4 * mib);
  g.advance(500);
  close.progress(0.99);
  g.advance(3000);
  assert.deepEqual(g.switches, [], 'the projected remaining time is shorter than the minimum savings');
  close.progress(1);
  g.advance(10_000);
  assert.deepEqual(g.switches, []);
});

test('adaptive attachment predicts before I/O and permits only every fourth direct probe', () => {
  const f = adaptive_attachment_fixture(), kib = 1024;
  f.record('read', 31 * kib, 1000);
  f.record('read', 32 * kib, 49);
  const bucket = f.attachment_network_window('read').item;
  assert.equal(bucket.direct_rate, 0);
  f.record('read', 64 * kib, 1000);
  f.record('read', 128 * kib, 1000);
  assert.equal(bucket.direct_rate, (0.7 * 64 + 0.3 * 128) * kib);
  for (const name of ['a', 'b', 'c']) f.begin(name).finish('cancelled');
  assert.deepEqual(f.switches, ['a', 'b', 'c'], 'eligible originals switch at zero time');
  f.begin('fourth').stop();
  f.advance(31_000);
  f.begin('older sample').finish('cancelled');
  f.begin('next').finish('cancelled');
  assert.deepEqual(f.switches, ['a', 'b', 'c', 'older sample', 'next'], 'sample age alone does not force a probe');
  assert.equal(f.attachment_network_window('upload').item.direct_rate, 0);
});

test('adaptive attachment keeps predicting for 1–2 MiB reads after two seconds without a first part', () => {
  for (const mib of [1, 2]) {
    const f = adaptive_attachment_fixture(), bucket = f.attachment_network_window('read').item;
    bucket.exploring = true;
    const transfer = f.begin('waiting for first part', mib * 1024 * 1024);
    transfer.progress(0, 700 * 1024, 0);
    f.advance(2_000);
    bucket.exploring = false;
    f.advance(499);
    assert.deepEqual(f.switches, []);
    f.advance(1);
    assert.deepEqual(f.switches, ['waiting for first part'], 'one prediction is enough at 2.5 seconds');
    transfer.finish('cancelled');
  }
});

test('adaptive attachment gives a fourth probe one second before using an old slow sample', () => {
  for (const mib of [1, 2]) {
    const f = adaptive_attachment_fixture();
    f.record('read', 100 * 1024, 1000);
    for (const name of ['a', 'b', 'c']) f.begin(name).finish('cancelled');
    const probe = f.begin('probe', mib * 1024 * 1024);
    assert.deepEqual(f.switches, ['a', 'b', 'c']);
    f.advance(999);
    assert.equal(f.switches.length, 3);
    f.advance(1);
    assert.deepEqual(f.switches, ['a', 'b', 'c', 'probe']);
    assert.equal(f.traces.at(-1).basis, 'recent-rate');
    probe.finish('cancelled');
  }
});

test('adaptive attachment keeps a fourth probe on the original route when a fast first part arrives after 500 ms', () => {
  const f = adaptive_attachment_fixture(), size = 1024 * 1024;
  f.record('read', 100 * 1024, 1000);
  for (const name of ['a', 'b', 'c']) f.begin(name).finish('cancelled');
  const probe = f.begin('fast probe', size);
  f.advance(500);
  probe.progress(0, 0, 700 * 1024);
  f.advance(300);
  probe.progress(1);
  f.advance(300);
  assert.deepEqual(f.switches, ['a', 'b', 'c']);
});

test('adaptive attachment includes the stall when recording direct throughput at the switch', () => {
  const f = adaptive_attachment_fixture(), bytes = 512 * 1024, size = 1024 * 1024;
  const stalled = f.begin('stalled original', size);
  f.advance(60);
  stalled.progress(0, 0, bytes);
  f.advance(14940);
  assert.deepEqual(f.switches, ['stalled original']);
  const switched_at = f.traces.at(-1).elapsed_ms;
  assert.ok(switched_at >= 3000, `the original switched at ${switched_at} ms after its initial burst`);
  assert.equal(f.attachment_network_window('read').item.direct_rate, bytes * 1000 / switched_at);
  stalled.finish('cancelled');
});

test('adaptive attachment evaluates the first bytes immediately and logs relative cloud readiness', () => {
  const f = adaptive_attachment_fixture(), transfer = f.begin('first bytes', 2 * 1024 * 1024);
  f.advance(120);
  transfer.progress(0, 0, 8 * 1024);
  assert.deepEqual(f.switches, ['first bytes']);
  const decision = f.traces.at(-1);
  assert.equal(decision.trigger, 'first-progress');
  assert.equal(decision.elapsed_ms, 120);
  assert.equal(f.traces[0].elapsed_ms, 0);
  f.advance(210);
  transfer.finish('complete');
  const ready = f.traces.at(-1);
  assert.equal(ready.id, decision.id);
  assert.equal(ready.event, 'cloud-ready');
  assert.equal(ready.switch_ms, 120);
  assert.equal(ready.cloud_ready_ms, 330);
});

test('adaptive attachment checks at 300 and 800 ms without guessing that a small cold read is slow', () => {
  const f = adaptive_attachment_fixture(), transfer = f.begin('cold', 256 * 1024);
  f.advance(800);
  const timers = f.traces.filter(event => event.trigger === 'timer');
  assert.deepEqual(timers.map(event => event.elapsed_ms), [300, 800]);
  assert.ok(timers.every(event => event.route === 'direct'));
  f.advance(2_199);
  assert.deepEqual(f.switches, []);
  f.advance(1);
  assert.deepEqual(f.switches, ['cold']);
  transfer.finish('native', 0.1);
  assert.equal(f.traces.at(-1).cloud_ready_ms, null, 'a native download handoff cannot observe browser readiness');
});

test('adaptive attachment takes the 3–6 second quiet fallback even with in-flight parts', () => {
  for (const [gap, deadline] of [[0, 3_000], [10, 6_000]]) {
    const f = adaptive_attachment_fixture(), bucket = f.attachment_network_window('read').item;
    bucket.gap = gap;
    bucket.samples.set('cold', { base: 1.2, pace: 12 });
    const transfer = f.begin('three MiB', 3 * 1024 * 1024);
    transfer.progress(0, 2 * 700 * 1024, 0);
    f.advance(deadline - 1);
    assert.deepEqual(f.switches, []);
    f.advance(1);
    assert.deepEqual(f.switches, ['three MiB']);
    transfer.finish('cancelled');
  }
});

test('adaptive attachment native previews only hint at six seconds or immediately with slow measured speed', () => {
  const f = adaptive_attachment_fixture(), file = { size: 5 * 1024 * 1024 };
  const request = new AbortController();
  const finish = f.attachment_first_hint(file, () => false, { signal: request.signal });
  f.advance(5999);
  assert.deepEqual(f.notices, []);
  f.advance(1);
  assert.equal(f.notices[0][0], 'info');
  assert.equal(request.signal.aborted, false);
  finish(true);
  f.record('read', 64 * 1024, 1000);
  const next = f.attachment_first_hint(file, () => false);
  f.advance(0);
  assert.equal(f.notices.length, 2);
  assert.deepEqual(f.switches, []);
  next(false);
});

test('adaptive attachment queue retains both slots while cloud transfers run', async () => {
  const f = adaptive_attachment_fixture(), active = new Map();
  const enqueue = name => f.queue_relay_file('/' + name + '/content', () => {
    const transfer = f.begin(name);
    const { promise, resolve } = Promise.withResolvers();
    active.set(name, () => { transfer.stop(); transfer.finish('cancelled'); resolve(name); });
    return promise;
  }, false, null);
  const pending = 'abc'.split('').map(enqueue);
  f.advance(1_000);
  assert.deepEqual([...active.keys()], ['a', 'b']);
  assert.deepEqual(f.switches, ['a']);
  active.get('a')();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...active.keys()], ['a', 'b', 'c']);
  active.get('b')();
  active.get('c')();
  await Promise.all(pending);
});

test('adaptive attachment learns from a relay thumbnail and skips the predicted original read', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const policy = source.slice(source.indexOf('const CLOUD_LOAD_HINT_MS'), source.indexOf('/** Read hosted downloads'));
  const relay = source.slice(source.indexOf('async function relay_room_bytes('), source.indexOf('/** Send one part'));
  const { clock, advance } = attachment_test_clock();
  const size = 64 * 1024, signed = 'https://cloud.example/original';
  let network_reads = 0, reply;
  const { relay_room_bytes, adaptive_attachment_read } = runInNewContext(
    policy + relay + '({ relay_room_bytes, adaptive_attachment_read })', {
      ...clock, state: { remote_rooms: true }, room_site: () => 'https://test', AbortController, Blob, SHARE: false,
      RELAY_EXPECTED_PART_BYTES: 700 * 1024, relay_attachment_path: () => true, relay_whole_file_limit: () => 64 * 1024 * 1024,
      relay_file_part: () => new Promise(resolve => { network_reads++; reply = resolve; }),
      base64_to_bytes: () => new Uint8Array(size),
      cloud_copied: new Set(), wait_for_attachment_read: promise => promise, temporary_attachment_url: async () => signed,
    });
  const thumbnail = relay_room_bytes('/api/rooms/r/attachments/a/thumbnail', { size });
  advance(1000);
  reply({ status: 200, body_base64: 'bytes', total: size, content_type: 'image/webp' });
  assert.equal((await thumbnail).size, size);
  let direct = 0;
  const result = await adaptive_attachment_read({ size: 3 * 1024 * 1024 }, new AbortController().signal, () => { direct++; });
  assert.equal(result, signed);
  assert.equal(direct, 0);
  assert.equal(network_reads, 1);
});

test('relay progress includes all in-flight parts and publishes out-of-order completed bytes', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const script = source.slice(source.indexOf('async function relay_room_bytes('), source.indexOf('/** Send one part'));
  const requests = new Map(), progress = [];
  const read = runInNewContext(script + 'relay_room_bytes', {
    SHARE: false, Blob, RELAY_EXPECTED_PART_BYTES: 3, RELAY_FIRST_PARTS: 4,
    relay_attachment_path: () => true, relay_whole_file_limit: () => 100, sample_attachment_direct: () => () => {},
    base64_to_bytes: value => new Uint8Array(Buffer.from(value, 'base64')),
    relay_file_part: (_path, offset) => new Promise(resolve => requests.set(offset, resolve)),
  });
  const waiting = read('/file', { parallel: 4, size: 12, on_progress: (...args) => progress.push(args) });
  assert.deepEqual(progress.at(-1), [0, 12, 0]);
  const deliver = offset => requests.get(offset)({ total: 12, body_base64: 'YWJj', content_type: 'text/plain' });
  deliver(6);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(progress.at(-1), [0.25, 9, 3], 'the first part is still outstanding');
  for (const offset of [0, 3, 9]) deliver(offset);
  assert.equal((await waiting).size, 12);
  assert.deepEqual(progress.at(-1), [1, 0, 12]);
});

test('attachment copy returns completed receipts immediately and polls at 250, 500 and 1000 ms', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const script = source.slice(source.indexOf('async function wait_for_attachment_copy('), source.indexOf('/**\n * A reader of byte ranges'));
  const delays = [], calls = [], file = { id: 'ready' };
  const results = [{ status: 'completed', cloud_file: file }];
  const wait = runInNewContext(script + 'wait_for_attachment_copy', {
    CLOUD_COPY_POLL_LIMIT_MS: 30_000, setTimeout: (fn, delay) => { delays.push(delay); fn(); },
    request_json: async (_route, body) => { calls.push(body === undefined ? 'poll' : 'start'); return results.shift(); },
  });
  assert.equal(await wait('/copy'), file);
  assert.deepEqual(delays, []);
  results.push(...Array.from({ length: 4 }, () => ({ status: 'running' })), { status: 'completed', cloud_file: file });
  assert.equal(await wait('/copy'), file);
  assert.deepEqual(delays, [250, 500, 1000, 1000]);
  assert.deepEqual(calls, ['start', 'start', 'poll', 'poll', 'poll', 'poll']);
});

test('direct attachment XHR preserves submission, upload bytes and abort reason', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const script = source.slice(source.indexOf('async function post_room_file('), source.indexOf('/** Read the bytes of a room file'));
  const sent = [], headers = new Map(), progress = [];
  let xhr;
  const upload = runInNewContext(script + 'post_room_file', {
    state: { remote_rooms: false }, sample_attachment_direct: () => () => {},
    XMLHttpRequest: class {
      upload = {};
      constructor() { xhr = this; }
      open(method, path) { assert.equal(method, 'POST'); assert.equal(path, '/attachment?submission_id=same'); }
      setRequestHeader(name, value) { headers.set(name, value); }
      send(body) { sent.push(body); }
      abort() { this.onabort(); this.onloadend(); }
    },
  });
  const request = new AbortController(), body = new Blob(['1234']), cancelled = new Error('switch');
  const pending = upload('/attachment?submission_id=same', body, 'owner', value => progress.push(value), { signal: request.signal });
  xhr.upload.onprogress({ lengthComputable: true, loaded: 3, total: 4 });
  assert.deepEqual(progress, [0.75]);
  assert.equal(headers.get('X-Discussion-Token'), 'owner');
  assert.deepEqual(sent, [body]);
  request.abort(cancelled);
  await assert.rejects(pending, error => error === cancelled);
});

test('native inline media hints without switching or aborting before metadata', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const script = source.slice(source.indexOf('function open_requested_attachment_media('), source.indexOf('function attachment_link_file('));
  const events = new Map(), notices = [];
  let hint, original_signal;
  const open = runInNewContext(script + 'open_requested_attachment_media', {
    AbortController, t: String, attachment_url_is_external: url => url.startsWith('https:'),
    files_by_blob: () => false,
    open_attachment_url: async (_file, { signal }) => { original_signal = signal; return '/original'; },
    attachment_url: async () => assert.fail('native preview must not switch'),
    attachment_first_hint: (_file, ready) => {
      hint = () => { if (!ready()) notices.push('manual cloud hint'); };
      return () => { hint = null; };
    },
  });
  const media = { isConnected: true, tagName: 'VIDEO', addEventListener: (event, fn) => events.set(event, fn), removeEventListener: event => events.delete(event), load() {} };
  const button = { dataset: {} };
  open(media, { dataset: {} }, button, { file_name: 'video.mp4' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(media.src, '/original');
  hint();
  assert.equal(original_signal.aborted, false);
  assert.equal(notices.length, 1);
  events.get('loadedmetadata')();
  assert.equal(hint, null);
  assert.equal(button.disabled, false);
});

test('slow downloads switch once after silence, with a bounded hosted path', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const script = source.slice(source.indexOf('const CLOUD_LOAD_HINT_MS'), source.indexOf('function download_relay_file('));
  const notices = [], saved = [];
  const state = { remote_rooms: true };
  const { clock, advance } = attachment_test_clock();
  let read, progress, signal, signs = 0, fetches = 0, sign_failure = false;
  const { download_attachment_link: download, download_attachment_via_cloud } = runInNewContext(
    script + '({ download_attachment_link, download_attachment_via_cloud })', {
    state, can_cloud_load_attachment: () => true, t: text => text, AbortController, Blob, Response,
    RELAY_URGENT_PARTS: 2, relay_whole_file_limit: () => 200 * 1024 * 1024, relay_files: new Map(),
    ...clock, room_site: () => 'https://site.example', cloud_copied: new Set(), RELAY_EXPECTED_PART_BYTES: 700 * 1024,
    notify: (kind, message, options) => notices.push([kind, message, options]),
    relay_room_bytes: (_path, options) => {
      ({ on_progress: progress, signal } = options);
      return new Promise(resolve => { read = resolve; });
    },
    fetch: async (_path, options) => {
      fetches++;
      return new Promise((resolve, reject) => {
        signal = options.signal;
        signal.addEventListener('abort', () => reject(signal.reason));
        read = () => resolve(new Response('hosted'));
      });
    },
    attachment_url: async (_file, { via_cloud, download }) => {
      assert.equal(via_cloud && download, true);
      signs++;
      if (sign_failure) throw new Error('cannot sign');
      return 'https://storage.example/download';
    },
    URL: { createObjectURL: () => 'blob:original' },
    document: { createElement: () => ({ click() { saved.push(this.href); } }) },
  });
  const file = { file_name: 'notes.txt', size: 256 * 1024 };
  let pending = download(file, '/original');
  read(new Blob());
  await pending;
  pending = download(file, '/original');
  progress(1);
  advance(12_000);
  assert.equal(signal.aborted, false);
  read(new Blob());
  await pending;

  pending = download(file, '/original');
  advance(12_000);
  assert.equal(signal.aborted, true);
  read(new Blob()); // A late original must never trigger save.
  await pending;
  assert.deepEqual(saved, ['blob:original', 'blob:original', 'https://storage.example/download']);
  assert.equal(notices.length, 1);
  assert.equal(signs, 1);

  state.remote_rooms = false;
  pending = download(file, '/original');
  advance(12_000);
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(signs, 2);
  await download({ ...file, size: 65 * 1024 * 1024 }, '/original');
  assert.equal(signs, 3);
  assert.match(notices.at(-1)[1], /正在通过云盘下载/);
  assert.equal(fetches, 1, 'a large hosted download never buffers the original');
  sign_failure = true;
  const before_fallback = notices.length;
  await download({ ...file, size: 65 * 1024 * 1024 }, '/original');
  assert.equal(saved.at(-1), '/original?download=1');
  assert.equal(fetches, 1);
  assert.equal(notices[before_fallback + 1]?.[2]?.dismiss, true);
  assert.equal(notices[before_fallback + 1]?.[2]?.id, notices[before_fallback]?.[2]?.id);
  assert.equal(notices.at(-1)[0], 'warning');
  assert.match(notices.at(-1)[1], /改用普通下载/);
  const before_error = notices.length;
  await download_attachment_via_cloud(file);
  assert.equal(notices[before_error + 1]?.[2]?.dismiss, true);
  assert.equal(notices[before_error + 1]?.[2]?.id, notices[before_error]?.[2]?.id);
  assert.deepEqual(notices.at(-1).slice(0, 2), ['error', 'cannot sign']);
  sign_failure = false;
  await download_attachment_via_cloud(file);
  assert.equal(saved.at(-1), 'https://storage.example/download');
  assert.match(notices.at(-1)[1], /正在通过云盘下载/);
  assert.equal(fetches, 1, 'explicit cloud download never starts an original read');
});

test('a slow upload aborts the original after silence and preserves draft recovery', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const { clock, advance, timers } = attachment_test_clock();
  let progress, original, signal, serial = 0, failure_stage, reserve_error, recovered, completed, transfers = 0;
  const requests = [], notices = [], thumbnails = [];
  const { upload_draft: upload, discard_draft_upload: discard, reset_attachment_network: reset } = runInNewContext(
    section('function bind_draft_upload(', '// The largest file') +
    section('async function upload_object_draft(', '/**\n * Post the file') +
    section('const media_draft_holds', '/** Upload once per actual uploader') +
    section('const CLOUD_LOAD_HINT_MS', '/** Read hosted downloads') + '({ upload_draft, discard_draft_upload, reset_attachment_network })', {
    prepare_draft_file: async () => {}, goes_to_object_storage: () => false, can_open_local: () => false,
    can_use_attachment_cloud: () => true, OBJECT_MAX_BYTES: 2 ** 31, UPLOAD_PERCENT_BEFORE_SAVED: 99,
    URLSearchParams, AbortController, localStorage: { getItem: () => 'room-owner' },
    ...clock, room_site: () => 'https://site.example',
    report_upload_percent: (item, value) => { item.upload_percent = value; },
    post_room_file: (path, _file, _token, on_progress, options) => {
      assert.equal(new URL(path, 'https://test').searchParams.get('submission_id'), 'before');
      progress = on_progress;
      signal = options.signal;
      return new Promise((resolve, reject) => {
        original = () => resolve({ attachment: { id: 'direct', content_type: 'text/plain' } });
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    },
    new_submission_id: () => 'new-' + ++serial, state: { attachment_limit_mib: 50 }, t: text => text,
    createImageBitmap: async file => ({ file }),
    store_attachment_thumbnail: (attachment, bitmap) => thumbnails.push({ attachment, bitmap }),
    send_to_object_storage: async () => {
      transfers++;
      if (failure_stage === 'transfer') throw new Error('bucket offline');
    }, notify: (_level, message) => notices.push(message),
    request_json: async (path, payload, token) => {
      requests.push({ path, payload, token });
      if (path.endsWith('/object') && reserve_error) throw reserve_error;
      if (path.endsWith('/complete') && failure_stage === 'committed') {
        recovered = { id: 'committed', storage: null, stored: true };
        throw new Error('receipt lost');
      }
      if (path.endsWith('/complete') && failure_stage === 'complete') throw new Error('complete lost');
      if (path.includes('?submission_id=')) return { attachments: recovered ? [recovered] : [] };
      if (path.endsWith('/complete') && completed) return { attachment: completed };
      if (path.endsWith('/object') && recovered) return { attachment: recovered, upload: null };
      return { attachment: { id: 'object', storage: 'object' }, upload: {} };
    },
  });
  const draft = () => ({ id: 'before', file: { name: 'notes.txt', size: 256 * 1024 } });
  const quick = draft();
  let pending = upload('room', '用户', quick);
  await new Promise(resolve => setImmediate(resolve));
  original();
  await pending;
  assert.equal(timers.size, 0);
  assert.equal(quick.uploaded, 'direct');

  const almost = draft();
  pending = upload('room', '用户', almost);
  await new Promise(resolve => setImmediate(resolve));
  progress(1);
  advance(12_000);
  assert.equal(signal.aborted, false);
  original();
  await pending;
  assert.equal(almost.uploaded, 'direct');

  const slow = draft();
  pending = upload('room', '用户', slow);
  await new Promise(resolve => setImmediate(resolve));
  advance(12_000);
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(slow.uploaded, 'object');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].payload.via_cloud, true);
  assert.equal(requests[0].payload.submission_id, 'new-1');
  assert.equal(slow.upload_submission, 'before');
  assert.equal(requests[0].token, false);
  assert.equal(requests[1].token, false);
  assert.equal(slow.upload_via_cloud, true);
  assert.deepEqual(notices, []);

  const removed = draft();
  pending = upload('room', '用户', removed);
  await new Promise(resolve => setImmediate(resolve));
  removed.removed = true;
  removed.upload_request.abort();
  advance(12_000);
  await pending;
  assert.equal(requests.length, 2);

  for (const stage of ['network', 'reserved', 'transfer', 'complete']) {
    reset();
    const interrupted = draft();
    failure_stage = stage;
    if (stage === 'network') reserve_error = new TypeError('reserve response lost');
    if (stage === 'reserved') reserve_error = Object.assign(new Error('signing unavailable'), {
      status: 503, code: 'object_reserved', attachment_id: 'object',
    });
    pending = upload('room', '用户', interrupted);
    await new Promise(resolve => setImmediate(resolve));
    const previous_signal = signal;
    advance(12_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(signal, previous_signal, 'original upload was resumed immediately');
    assert.equal(signal.aborted, false);
    assert.equal(interrupted.auto_cloud_attempted, true);
    assert.equal(interrupted.use_object_upload, false);
    assert.equal(interrupted.cloud_upload_submission, null);
    assert.equal(interrupted.upload_submission, 'before');
    assert.equal(timers.size, 0, 'retry does not arm a second cloud switch');
    if (stage !== 'network') assert.equal(requests.at(-1).path, '/api/rooms/room/attachments/object/discard');
    original();
    await pending;
    assert.equal(interrupted.uploaded, 'direct');
    assert.equal(interrupted.upload_via_cloud, false);
    reserve_error = failure_stage = null;
  }

  reset();
  const receipt = draft();
  failure_stage = 'committed';
  pending = upload('room', '用户', receipt);
  await new Promise(resolve => setImmediate(resolve));
  const committed_signal = signal;
  advance(12_000);
  await pending;
  assert.equal(receipt.uploaded, 'committed');
  assert.equal(signal, committed_signal, 'a lost receipt must not cause a duplicate direct upload');
  failure_stage = recovered = null;

  reset();
  completed = { id: 'local', storage: null, stored: true, content_type: 'image/png' };
  const picture = draft();
  picture.file = { name: 'image.png', size: 256 * 1024 };
  pending = upload('room', '用户', picture);
  await new Promise(resolve => setImmediate(resolve));
  advance(12_000);
  await pending;
  assert.equal(picture.uploaded, 'local');
  assert.equal(picture.upload_via_cloud, true);
  assert.deepEqual(notices, []);
  assert.equal(thumbnails.length, 1);
  assert.equal(thumbnails[0].attachment, completed);
  assert.equal(thumbnails[0].bitmap.file, picture.file);
  discard(picture);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1).path, '/api/rooms/room/attachments/local/discard');
  assert.equal(requests.at(-1).token, false);

  recovered = { ...completed, thumbnail_url: '/thumb' };
  const resumed = { ...draft(), use_object_upload: true, auto_cloud_attempted: true, cloud_completion_pending: true, cloud_upload_submission: 'recovered' };
  const before_recovered = requests.length, before_transfer = transfers;
  await upload('room', '用户', resumed);
  assert.equal(resumed.uploaded, 'local');
  assert.equal(requests.length, before_recovered + 1, 'a landed reservation does not call complete again');
  assert.equal(transfers, before_transfer);
  assert.equal(thumbnails.length, 1, 'do not replace a server thumbnail');

  discard({ id: 'unknown', room_id: 'room', use_object_upload: true, auto_cloud_attempted: true, cloud_upload_submission: 'recovered' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-2).path, '/api/rooms/room/attachments?submission_id=recovered');
  assert.equal(requests.at(-1).path, '/api/rooms/room/attachments/local/discard');

  discard({ id: 'unfinished', room_id: 'room', use_object_upload: true, auto_cloud_attempted: true, pending_object: 'object' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1).path, '/api/rooms/room/attachments/object/discard');

  // One batch chooses its route once: the second file follows the first into the cloud without a direct try.
  reset();
  recovered = null;
  completed = { id: 'batch', storage: null, stored: true, content_type: 'text/plain' };
  const batch = { route: null };
  const [first, second] = [draft(), draft()].map(item => Object.assign(item, { upload_batch: batch }));
  pending = upload('room', '用户', first);
  await new Promise(resolve => setImmediate(resolve));
  advance(12_000);
  await pending;
  assert.equal(batch.route, 'cloud');
  const direct_signal = signal;
  await upload('room', '用户', second);
  assert.equal(signal, direct_signal, 'the second file of the batch is not tried directly');
  assert.equal(second.uploaded, 'batch');
  assert.equal(second.upload_via_cloud, true);
});


test('paired attachment opens abort part reads and cache only a completed live read', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const start = source.indexOf('async function open_attachment_url('), end = source.indexOf('const temporary_attachment_copies', start);
  const cache = new Map();
  let settle, read_signal, reads = 0;
  const open = runInNewContext(source.slice(start, end) + 'open_attachment_url', {
    can_cloud_open_attachment: () => true, files_by_blob: () => true, SHARE: false, relay_whole_file_limit: () => 200,
    abort_relay_file() {}, temporary_attachment_copies: new Map(), temporary_attachment_route: () => '',
    backfill_attachment_image: (_file, _path, url) => url,
    relay_files: cache, attachment_cache_scope: () => 'pc', removed_attachment_path: () => false,
    lookup_cached_attachment: async () => null, RELAY_URGENT_PARTS: 2, t: String,
    relay_room_bytes: (_path, { signal }) => {
      reads++;
      read_signal = signal;
      return new Promise(resolve => { settle = resolve; });
    },
    URL: { createObjectURL: () => 'blob:finished' },
  });
  const file = { room_id: 'room', id: 'file', size: 100 };
  let control = new AbortController(), pending = open(file, { signal: control.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(read_signal, control.signal);
  control.abort();
  settle(new Blob());
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(cache.size, 0);
  control = new AbortController();
  pending = open(file, { signal: control.signal });
  await new Promise(resolve => setImmediate(resolve));
  settle(new Blob());
  assert.equal(await pending, 'blob:finished');
  assert.equal(await open(file, { signal: control.signal }), 'blob:finished');
  assert.equal(reads, 2);
});

function paired_image_card_fixture({ use_observer = true } = {}) {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const file = { room_id: 'room', id: 'animation', file_name: 'card.gif', content_type: 'image/gif', size: 256 * 1024 };
  const path = '/api/rooms/room/attachments/animation/content';
  const signed = 'https://storage.example/card.gif?signature=short-lived';
  const { clock, timers, advance } = attachment_test_clock();
  const cards = [], reads = [], stored = [], cloud = [], watched = [], unwatched = [];
  let intersect;
  const relay_files = new Map(), relay_file_queue = [], relay_cache_checks = new Map();
  const card = (source_path = path, tagName = 'IMG') => {
    const dataset = { attachmentRoom: file.room_id, previewAttachment: file.id,
      fileName: file.file_name, contentType: tagName === 'VIDEO' ? 'video/mp4' : file.content_type, fileSize: file.size };
    const box = { dataset, querySelector: selector => selector === '[data-attachment-more]' ? { dataset } : null };
    const events = new Map();
    const media = {
      isConnected: true, tagName, dataset: { relaySrc: source_path },
      closest: selector => selector === '.attachment-image, .attachment-media' ? box : null,
      getAttribute(name) { return this[name] ?? null; },
      removeAttribute(name) { delete this[name]; },
      addEventListener: (name, callback) => events.set(name, callback),
      fire: name => events.get(name)?.(),
    };
    cards.push(media);
    return media;
  };
  const app = runInNewContext(
    section('function is_preview_attachment(', 'function is_text_attachment(') +
    section('async function attachment_url(', 'async function relay_room_range(') +
    section('function queue_relay_file(', '/** Show images of the computer') +
    section('function attachment_link_file(', '/** Read hosted downloads') +
    '({ load_relay_media, watch_relay_media, release_relay_media, open_attachment_url, attachment_url, relay_file_url, abort_relay_file, CLOUD_SWITCH })', {
      state: { remote_rooms: true, object_storage: true, object_threshold_mib: 20 },
      SHARE: false, AbortController, t: String, opened_on_this_computer: () => false, files_by_blob: () => true,
      OBJECT_MAX_BYTES: 2048 * 1024 * 1024, relay_whole_file_limit: () => 200 * 1024 * 1024, is_text_attachment: () => false,
      URL: class extends URL { static createObjectURL(blob) { return 'blob:' + blob.label; } },
      CSS: { escape: String }, location: { origin: 'https://paired.example' },
      document: {
        querySelectorAll: selector => cards.filter(item => item.isConnected && !item.src && selector.includes('"' + item.dataset.relaySrc + '"')),
        createElement: tag => {
          assert.equal(tag, 'VIDEO');
          return { set src(_url) { this.onloadedmetadata(); }, removeAttribute() {}, load() {} };
        },
      },
      IntersectionObserver: use_observer ? class {
        constructor(callback) { intersect = callback; }
        observe(box) { watched.push(box); }
        unobserve(box) { unwatched.push(box); }
      } : undefined,
      RELAY_MEDIA_MARGIN: '0px', RELAY_MEDIA_TIMEOUT_MS: 90_000, room_site: () => 'https://paired.example',
      cloud_copied: new Set(), Image: class { decode() { return Promise.resolve(); } },
      RELAY_FILE_CONCURRENCY: 1, RELAY_THUMBNAIL_CONCURRENCY: 1, RELAY_URGENT_PARTS: 3, RELAY_EXPECTED_PART_BYTES: 700 * 1024, relay_box_distance: () => 0,
      relay_files, relay_file_queue, relay_cache_checks, relay_file_reads: new Map(), relay_file_running: { original: 0, thumbnail: 0 },
      relay_attachment_path: route => /^\/api\/rooms\/[^/]+\/attachments\/[^/]+\/(content|thumbnail)$/.test(route),
      attachment_cache_scope: () => 'paired', removed_attachment_path: () => false, lookup_cached_attachment: async () => ({ epoch: 1 }),
      keep_cached_attachment: (scope, route, blob, epoch) => stored.push([scope, route, blob.label, epoch]), cached_attachment() {},
      relay_room_bytes: (route, { parallel, signal }) => new Promise((resolve, reject) => {
        reads.push({ route, parallel, signal, resolve: label => resolve(Object.assign(new Blob([label]), { label })), reject });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
      request_json: (route, data) => new Promise((resolve, reject) => cloud.push({ route, data, resolve, reject })),
      ...clock,
    });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const start = async media => { if (use_observer) app.watch_relay_media(media); app.load_relay_media(media); await settle(); };
  const fire_switch = () => {
    assert.ok([...timers.values()].some(timer => timer.delay === 300), 'eligible originals get an early evaluation');
    const pending = relay_files.get(path);
    advance(3_000);
    return pending;
  };
  const visibility = (media, isIntersecting) => intersect([{ target: media.closest('.attachment-image, .attachment-media'), isIntersecting }]);
  return { app, file, path, signed, card, reads, stored, cloud, timers, watched, unwatched, visibility,
    relay_files, relay_file_queue, relay_cache_checks, CLOUD_SWITCH: app.CLOUD_SWITCH, start, settle, fire_switch, advance };
}

test('a stalled paired image card shares the cloud switch without caching a cloud URL', async () => {
  const f = paired_image_card_fixture(), first = f.card(), duplicate = f.card(), thumb = f.card(f.path.replace('/content', '/thumbnail'));
  await f.start(first);
  await f.start(duplicate);
  assert.equal(f.reads.length, 1, 'both cards share one background read');
  const switching = f.fire_switch();
  assert.equal(f.reads[0].signal.reason, f.CLOUD_SWITCH);
  assert.equal(typeof f.relay_files.get(f.path).then, 'function', 'the slot keeps the shared read pending');
  await f.settle();
  assert.equal(f.cloud[0].route, f.path.replace('/content', '/cloud-copy?purpose=outbound'));
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  f.cloud[1].resolve({ url: f.signed });
  await switching;
  f.reads[0].resolve('late');
  await f.settle();
  assert.equal(first.src, f.signed);
  assert.equal(duplicate.src, f.signed);
  assert.equal(thumb.src, undefined);
  assert.equal(f.unwatched.length, 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.relay_files.has(f.path), false);
  assert.equal(f.stored.length, 0);
});

test('opening a paired image cancels the card relay immediately and backfills only the completed foreground read', async () => {
  const f = paired_image_card_fixture(), card = f.card();
  await f.start(card);
  const viewed = f.app.open_attachment_url(f.file, { signal: new AbortController().signal });
  assert.equal(f.reads[0].signal.aborted, true);
  await f.settle();
  assert.deepEqual(f.reads.map(part => part.parallel), [1, 3]);
  f.reads[1].resolve('viewer');
  assert.equal(await viewed, 'blob:viewer');
  assert.equal(card.src, 'blob:viewer');
  f.reads[0].resolve('stale');
  await f.settle();
  assert.equal(f.relay_files.get(f.path), 'blob:viewer');
  assert.deepEqual(f.stored, [['paired', f.path, 'viewer', 1]]);
  f.app.abort_relay_file(f.path);
  assert.equal(f.relay_files.get(f.path), 'blob:viewer', 'aborting an already complete read preserves its blob');
});

test('a paired image viewer reuses a card cloud copy without starting a second relay read', async () => {
  const f = paired_image_card_fixture(), card = f.card();
  await f.start(card);
  const switching = f.fire_switch();
  await f.settle();
  let cloud_notices = 0;
  const viewed = f.app.open_attachment_url(f.file, {
    signal: new AbortController().signal, on_cloud: () => { cloud_notices++; },
  });
  assert.equal(cloud_notices, 1, 'the viewer hears about the existing cloud copy before it completes');
  assert.equal(f.cloud.length, 1, 'one outbound copy while both callers wait');
  assert.equal(f.reads.length, 1, 'only the now-cancelled card relay was started');
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  for (const signing of f.cloud.slice(1)) {
    assert.match(signing.route, /\/cloud-files\/cloud\/content\?link=1&download=0$/);
    signing.resolve({ url: f.signed });
  }
  assert.equal(await viewed, f.signed);
  await switching;
  assert.equal(card.src, f.signed);
  f.reads[0].resolve('late');
  await f.settle();
  assert.equal(f.relay_files.size, 0);
  assert.equal(f.stored.length, 0);
});

test('paired image prefetch cancels its own wait but leaves the card relay and its adaptive switch running', async () => {
  const f = paired_image_card_fixture(), card = f.card();
  await f.start(card);
  const card_read = f.relay_files.get(f.path);
  const [switch_timer] = [...f.timers].find(([, timer]) => timer.delay === 300);
  const controller = new AbortController();
  const preview = f.app.open_attachment_url(f.file, { signal: controller.signal, takeover: false });
  assert.equal(f.relay_files.get(f.path), card_read);
  assert.equal(f.reads[0].signal.aborted, false);
  controller.abort();
  await assert.rejects(preview, { name: 'AbortError' });
  assert.equal(f.reads.length, 1);
  assert.ok(f.timers.has(switch_timer));
  const switching = f.fire_switch();
  assert.equal(f.reads[0].signal.reason, f.CLOUD_SWITCH, 'only the card timer can cancel this read');
  await f.settle();
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  f.cloud[1].resolve({ url: f.signed });
  await switching;
  await f.settle();
  f.reads[0].resolve('late');
  assert.equal(card.src, f.signed);
});

test('closing a paired image viewer after takeover re-observes its card and lets the visible card finish', async () => {
  const f = paired_image_card_fixture(), card = f.card(), failed = f.card();
  failed.dataset.relayFailed = '1';
  await f.start(card);
  await f.start(failed);
  const controller = new AbortController();
  const viewed = f.app.open_attachment_url(f.file, { signal: controller.signal });
  assert.equal(f.reads[0].signal.aborted, true);
  await f.settle();
  controller.abort();
  f.reads[1].reject(controller.signal.reason);
  await assert.rejects(viewed, { name: 'AbortError' });
  const box = card.closest('.attachment-image, .attachment-media');
  assert.deepEqual(f.unwatched, [box]);
  assert.equal(f.watched.at(-1), box, 'the failed card is not re-observed');
  assert.equal(f.reads.length, 2, 'restarting respects viewport intersection');
  f.reads[0].resolve('late');
  f.visibility(card, true);
  await f.settle();
  assert.equal(f.reads.length, 3);
  f.reads[2].resolve('card');
  await f.settle();
  assert.equal(card.src, 'blob:card');
  assert.equal(failed.src, undefined);
});

test('cancelling an explicit paired cloud preview restarts its card without an observer after the copy completes', async () => {
  const f = paired_image_card_fixture({ use_observer: false }), card = f.card();
  await f.start(card);
  const controller = new AbortController();
  const viewed = f.app.attachment_url(f.file, { via_cloud: true, signal: controller.signal });
  assert.equal(f.reads[0].signal.reason, f.CLOUD_SWITCH);
  controller.abort();
  f.reads[0].resolve('late');
  await f.settle();
  assert.equal(f.reads.length, 1, 'no restart while the cloud copy is in progress');
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  f.cloud[1].resolve({ url: f.signed });
  await assert.rejects(viewed, { name: 'AbortError' });
  await f.settle();
  assert.equal(f.reads.length, 2, 'the card starts by itself when no observer is available');
  assert.equal(card.src, undefined, 'the cancelled viewer did not assign a signed URL');
  f.reads[1].resolve('card');
  await f.settle();
  assert.equal(card.src, 'blob:card');
});

test('a large paired image notifies the viewer before waiting for its new outbound cloud copy', async () => {
  const f = paired_image_card_fixture();
  const large = { ...f.file, size: 201 * 1024 * 1024 };
  const notices = [];
  const viewed = f.app.open_attachment_url(large, {
    signal: new AbortController().signal, on_cloud: () => notices.push(f.cloud.length),
  });
  assert.deepEqual(notices, [0], 'the notice fires synchronously before the copy request starts');
  assert.equal(f.cloud[0].route, f.path.replace('/content', '/cloud-copy?purpose=outbound'));
  assert.equal(f.reads.length, 0);
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  f.cloud[1].resolve({ url: f.signed });
  assert.equal(await viewed, f.signed);
  assert.deepEqual(notices, [0]);
});

test('paired image cloud downloads do not fill cards and relay-only viewer fallback bypasses a copy in flight', async () => {
  const f = paired_image_card_fixture(), card = f.card();
  await f.start(card);
  const download = f.app.attachment_url(f.file, { via_cloud: true, download: true });
  assert.equal(f.reads[0].signal.reason, f.CLOUD_SWITCH);
  const fallback = f.app.open_attachment_url(f.file, { relay_only: true, signal: new AbortController().signal });
  await f.settle();
  assert.equal(f.reads.length, 2);
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'cloud' } });
  await f.settle();
  assert.match(f.cloud[1].route, /download=1$/);
  f.cloud[1].resolve({ url: f.signed });
  assert.equal(await download, f.signed);
  assert.equal(card.src, undefined);
  f.reads[1].resolve('relay-fallback');
  assert.equal(await fallback, 'blob:relay-fallback');
  assert.equal(card.src, 'blob:relay-fallback');
  f.reads[0].resolve('late');
  await f.settle();
});

test('paired inline video can switch to cloud without treating metadata as a whole-file sample', async () => {
  const f = paired_image_card_fixture(), video = f.card(f.path, 'VIDEO');
  await f.start(video);
  const switching = f.fire_switch();
  await f.settle();
  assert.equal(f.reads[0].signal.reason, f.CLOUD_SWITCH);
  f.cloud[0].resolve({ status: 'completed', cloud_file: { id: 'video' } });
  await f.settle();
  f.cloud[1].resolve({ url: f.signed });
  await switching;
  await f.settle();
  assert.equal(video.src, f.signed);
  assert.equal(f.relay_files.has(f.path), false);
});

test('paired cards cancel offscreen work and resume the original once after cloud failure', async () => {
  const f = paired_image_card_fixture(), card = f.card(), thumbnail = f.card(f.path.replace('/content', '/thumbnail'));
  await f.start(thumbnail);
  assert.ok([...f.timers.values()].every(timer => timer.delay !== 300), 'thumbnail loads never switch');
  await f.start(card);
  f.app.release_relay_media(card);
  await f.settle();
  assert.ok([...f.timers.values()].every(timer => timer.delay !== 300), 'offscreen originals clear their evaluation timer');
  await f.start(card);
  const queued_path = f.path.replace('/animation/', '/queued/');
  const queued = f.app.relay_file_url(queued_path);
  await f.settle();
  assert.equal(f.relay_file_queue.length, 1);
  f.app.abort_relay_file(queued_path);
  assert.equal(await queued, '');
  assert.equal(f.relay_file_queue.length, 0);
  assert.equal(f.relay_cache_checks.has(queued_path), false);
  const switching = f.fire_switch();
  await f.settle();
  f.cloud[0].reject(new Error('cloud unavailable'));
  await f.settle();
  assert.equal(card.dataset.relayFailed, undefined);
  assert.equal(f.reads.length, 4, 'an unfinished card resumes its original route');
  f.reads[3].resolve('recovered');
  await switching;
  f.reads[0].resolve('thumbnail');
  await f.settle();
  assert.equal(card.src, 'blob:recovered');
  assert.equal(thumbnail.src, 'blob:thumbnail');
  assert.equal(f.cloud.length, 1);
  const other = f.card(f.path.replace('/animation/', '/other/'));
  await f.start(other);
  f.advance(89_000);
  assert.equal(f.cloud.length, 1, 'read direction remains in its 90 s breaker');
});

test('paired previews recover from blocked cloud fetches without relaying oversized files', async () => {
  const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const preview = readFileSync(join(ROOT, 'frontend', 'file-preview.js'), 'utf8');
  const main = app.slice(app.indexOf('async function attachment_url('), app.indexOf('const temporary_attachment_copies'));
  const limiter = app.slice(app.indexOf('function relay_whole_file_limit(')).split('\n}')[0] + '\n}';
  const reader = preview.slice(preview.indexOf('async function read_preview_bytes('), preview.indexOf('export async function read_attachment('));
  const calls = [], mib = 1024 * 1024;
  const { read_preview_bytes, attachment_relay_fallback } = runInNewContext(
    main + limiter + '\n' + reader + '({ read_preview_bytes, attachment_relay_fallback })', {
    state: { remote_rooms: true, object_threshold_mib: 20 }, SHARE: false, RELAY_CACHE_LIMIT: 200 * mib,
    location: { origin: 'https://paired.example' }, URL, t: String, files_by_blob: () => true, opened_on_this_computer: () => false,
    abort_relay_file() {}, backfill_attachment_image: (_file, _path, url) => url,
    relay_file_url: async path => { calls.push(path); return 'blob:relay'; },
    fetch: async url => {
      calls.push(url);
      if (url === 'https://storage.example/temporary') throw new TypeError('Failed to fetch');
      return { ok: true, text: async () => 'contents' };
    },
  });
  const storage = 'https://storage.example/temporary';
  const file = { id: 'clip', room_id: 'room', size: 30 * mib };
  const read = response => response.text();
  assert.equal(await read_preview_bytes(storage, read, attachment_relay_fallback(file, storage)), 'contents');
  assert.deepEqual(calls, [storage, '/api/rooms/room/attachments/clip/content', 'blob:relay']);
  const oversized = { ...file, size: 201 * mib };
  await assert.rejects(read_preview_bytes(storage, read, attachment_relay_fallback(oversized, storage)), /本地网页下载/);
  assert.equal(calls.length, 4);
  assert.equal(attachment_relay_fallback({ ...file, storage: 'object' }, storage), null);
  assert.equal(await read_preview_bytes(storage, read, attachment_relay_fallback({ ...file, size: 2 * mib }, storage)), 'contents');
});

test('paired small attachments stay on relay by default and allow manual temporary cloud loading', async () => {
  const source = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const calls = [], mib = 1024 * 1024;
  const state = { remote_rooms: true, object_threshold_mib: 20, object_storage: true };
  let on_computer = false;
  const { attachment_url, can_cloud_load_attachment } = runInNewContext(
    section('async function attachment_url(', 'async function relay_room_range(') +
    section('function relay_whole_file_limit(', '\n}') + '\n}' +
    '({ attachment_url, can_cloud_load_attachment })', {
    state, SHARE: false, ROUND_MEDIA_HEIGHT: '', RELAY_CACHE_LIMIT: 200 * mib, OBJECT_MAX_BYTES: 2048 * mib,
    CLOUD_COPY_POLL_MS: 1, CLOUD_COPY_POLL_LIMIT_MS: 5000,
    CLOUD_SWITCH: Symbol(), abort_relay_file() {}, backfill_attachment_image: (_file, _path, url) => url,
    files_by_blob: () => state.remote_rooms, opened_on_this_computer: () => on_computer, t: String, server_text: (_, fallback) => fallback,
    relay_file_url: async path => { calls.push(['relay', path]); return 'blob:relay'; },
    request_json: async (path, body) => {
      calls.push([path, body !== undefined]);
      return body ? { status: 'completed', cloud_file: { id: 'temp-small' } } : { url: `https://storage.example${path.includes('download=1') ? '/dl' : '/view'}` };
    },
  });
  const small = { id: 'shot', room_id: 'room', file_name: 'shot.png', content_type: 'image/png', size: mib };
  assert.equal(can_cloud_load_attachment(small), true);
  assert.equal(can_cloud_load_attachment({ ...small, size: 25 * mib }), true, 'temporary cloud also accepts large attachments within its limit');
  assert.equal(can_cloud_load_attachment({ ...small, storage: 'object' }), false);
  assert.equal(can_cloud_load_attachment({ ...small, size: 0 }), false);
  assert.equal(await attachment_url(small), 'blob:relay', 'default load does not consume cloud transfer');
  assert.equal(await attachment_url(small, { via_cloud: true }), 'https://storage.example/view');
  assert.equal(await attachment_url(small, { via_cloud: true, download: true }), 'https://storage.example/dl');
  assert.deepEqual(calls, [
    ['relay', '/api/rooms/room/attachments/shot/content'],
    ['/api/rooms/room/attachments/shot/cloud-copy?purpose=outbound', true],
    ['/api/rooms/room/cloud-files/temp-small/content?link=1&download=0', false],
    ['/api/rooms/room/attachments/shot/cloud-copy?purpose=outbound', true],
    ['/api/rooms/room/cloud-files/temp-small/content?link=1&download=1', false],
  ]);
  state.object_storage = false;
  assert.equal(can_cloud_load_attachment(small), false);
  await assert.rejects(attachment_url(small, { via_cloud: true }), /对象存储未配置/);
  state.object_storage = true;
  state.remote_rooms = false;
  on_computer = true;
  assert.equal(can_cloud_load_attachment(small), false);
});

test('paired large images without a thumbnail render an on-demand attachment card', () => {
  const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const image = app.slice(app.indexOf('function attachment_image_markup('), app.indexOf('function attachment_markup('));
  const mib = 1024 * 1024;
  const markup = runInNewContext(image + 'attachment_image_markup', {
    SHARE: false, ROUND_MEDIA_HEIGHT: '', escape_html: String, files_by_blob: () => true, relay_files: new Map(),
    large_relay_attachment: file => file.size > 20 * mib, attachment_file_icon: () => '', attachment_size: String,
    attachment_preview_attributes: () => 'data-preview-attachment="img"', attachment_thumbnail_route: () => '/thumb',
    attachment_image_style: () => '', attachment_actions: () => '<span data-actions></span>',
  });
  const file = { id: 'img', room_id: 'room', file_name: 'large.gif', size: 30 * mib };
  for (const inline of [false, true]) {
    const card = markup(file, { inline });
    assert.match(card, /attachment-file-main.*data-preview-attachment/);
    assert.doesNotMatch(card, /data-relay-src/);
    assert.equal(card.includes('data-actions'), !inline);
    assert.match(markup({ ...file, thumbnail_url: '/thumb' }, { inline }), /data-relay-src="\/thumb"/);
    assert.match(markup({ ...file, size: mib }, { inline }), /data-relay-src=/);
  }
});

test('rewind and fork preserve only attachments that can safely use the selected transfer', async () => {
  const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const block = name => app.slice(app.indexOf(name), app.indexOf('\n}', app.indexOf(name)) + 2);
  const mib = 1024 * 1024, warnings = [], api = [], bytes = [];
  let local = false;
  const { local_attachments, copy_fork_files } = runInNewContext(
    block('function local_attachments(') + '\n' + block('async function copy_fork_files(') + '\n({local_attachments, copy_fork_files})', {
      state: { attachment_limit_mib: 50 }, RELAY_CACHE_LIMIT: 200 * mib, CLOUD_COPY_POLL_LIMIT_MS: 1000, CLOUD_COPY_POLL_MS: 1,
      can_open_local: () => local, goes_to_object_storage: () => false, notify: (...args) => warnings.push(args),
      t: String, setTimeout,
      request_json: async (path, payload, token, _trace, _recording, options) => {
        api.push([path, payload, token, options]);
        if (path.includes('/new-big/') && payload) return { status: 'running' };
        if (path.includes('/new-big/')) return { attachment: {} };
        if (path.includes('/legacy')) throw Object.assign(new Error('附件内容与备份记录不一致'), { status: 400 });
        if (path.includes('/wrong/')) throw Object.assign(new Error('附件内容与备份记录不一致'), { status: 409 });
        return { attachment: {} };
      },
      read_room_file: async path => { bytes.push(path); return 'bytes'; },
      post_room_file: async path => { bytes.push(path); },
    });
  const files = [{ id: 'small', size: 30 * mib }, { id: 'medium', size: 60 * mib }, { id: 'big', size: 201 * mib },
    { id: 'cleared', size: 50, cleared_at: 'past' }];
  assert.deepEqual(Array.from(local_attachments(files), file => file.id), ['small']);
  local = true;
  assert.deepEqual(Array.from(local_attachments(files), file => file.id), ['small', 'medium']);
  assert.equal(warnings.length, 2);
  assert.equal(await copy_fork_files('source', 'target', 'target-key',
    { big: 'new-big', small: 'legacy-small', medium: 'wrong', huge: 'legacy-huge' }, 'source-key',
    [...files, { id: 'huge', size: 201 * mib }]), 2);
  assert.equal(api[0][1].source_room, 'source');
  assert.equal(api[0][3].source_token, 'source-key');
  assert.equal(api[1][1], undefined);
  assert.deepEqual(bytes, ['/api/rooms/source/attachments/small/content', '/api/rooms/target/attachments/legacy-small/import']);

  const relayed = [];
  const { request_json } = runInNewContext(
    block('async function request_json(') + '\n' + block('async function relay_room_request(') + '\n'
    + block('async function relay_room_request_once(') + '\n({request_json})', {
      SHARE: false, ROOM_READ_PATH: /^\/api\/rooms(?:\/[^/?]+)?$/, ROOM_RELAY_PATH: /^\/api\/rooms(?:\/|$)/,
      COMPUTER_UNREACHABLE: 'offline', RELAY_READ_RETRY_MS: [], room_reads: new Map(),
      state: { remote_rooms: true, admin: {} },
      computer_rooms_only: () => true, take_prefetch: () => null, cache_room_entry: () => {},
      meet_device_need: async () => false, server_text: (_t, fallback) => fallback, t: String,
      relay_exchange: async (kind, body) => { relayed.push([kind, body]); return { status: 200, body: { ok: true } }; },
      localize_server_value: value => value,
    });
  await request_json('/api/rooms/import', { version: 2 }, 'explicit-fork-token');
  await request_json('/api/rooms');
  assert.equal(relayed[0][1].token, 'explicit-fork-token');
  assert.equal('token' in relayed[1][1], false);
});

test('oversized chat attachment checks count the pending bytes against both limits', async () => {
  const { chat_attachment_fits, HOME_LIMIT } = await import('../runner/storage_guard.mjs');
  const home = join(ROOT, 'nonexistent-fixture-home');
  const destination = join(home, 'data', 'room.sqlite3.attachments');
  const disk_free = () => ({ available_bytes: 1000, reserve_bytes: 100 });
  const measure = async () => ({ total_bytes: HOME_LIMIT - 100 });
  assert.equal(await chat_attachment_fits(home, destination, 100, { disk_free, measure }), true);
  assert.equal(await chat_attachment_fits(home, destination, 101, { disk_free, measure }), false);
  assert.equal(await chat_attachment_fits(home, destination, 100, {
    measure, disk_free: () => ({ available_bytes: 199, reserve_bytes: 100 }),
  }), false);
});

test('room attachment local actions and path labels are limited to the local administrator', () => {
  const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const block = name => app.slice(app.indexOf(name), app.indexOf('\n}', app.indexOf(name)) + 2);
  let local = true;
  const { attachment_menu_items, attachment_local_title, attachment_action } = runInNewContext(
    block('function expired(') + '\n' + block('function attachment_menu_items(') + '\n' + block('function attachment_local_title(')
      + '\n' + block('function attachment_action(')
      + '\n({ attachment_menu_items, attachment_local_title, attachment_action })', {
      t: String, escape_html: String, SHARE: false, state: { object_storage: false }, can_open_local: () => local,
      check_cloud_copy() {}, cloud_copy_item: () => ['cloud'], can_cloud_copy: () => false, can_cloud_load_attachment: () => false,
      is_local_open_blocked: name => name.endsWith('.cmd'),
      close_attachment_menu() {}, run_action: fn => fn(), preview_cloud_file: f => previewed.push(f),
    });
  const previewed = [];
  const file = { file_name: 'report.cmd', local_path: 'D:/private/report.cmd' };
  assert.deepEqual(Array.from(attachment_menu_items(file), item => item[0]), ['download', 'local-open', 'local-reveal']);
  assert.equal(attachment_menu_items(file)[1][2], true);
  assert.match(attachment_local_title(file), /D:\/private/);
  assert.deepEqual(Array.from(attachment_menu_items({ ...file, cleared_at: 'past' }), item => item[0]), ['download']);
  assert.deepEqual(Array.from(attachment_menu_items({ ...file, expires_at: '2020-01-01T00:00:00Z' }), item => item[0]), ['download']);
  attachment_action({
    target: { closest: sel => sel === '[data-attachment-action]' ? {
      getAttribute: () => null,
      dataset: { attachmentAction: 'cloud-preview', attachmentRoom: 'r1', attachmentId: 'a1', fileName: 'pic.png', contentType: 'image/png', fileSize: '12', expiresAt: '2099-01-01T00:00:00Z' },
    } : null },
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(previewed[0]?.expires_at, '2099-01-01T00:00:00Z');
  local = false;
  assert.deepEqual(Array.from(attachment_menu_items(file), item => item[0]), ['download']);
  assert.equal(attachment_local_title(file), '');
});

test('the local-open executable policy agrees with the browser menu', () => {
  const runner = readFileSync(join(ROOT, 'runner', 'discussion_launch.mjs'), 'utf8');
  const page = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const server_suffixes = [...runner.match(/const LOCAL_OPEN_BLOCKED = new Set\(\[([\s\S]+?)\]\)/)[1].matchAll(/'\.([\w-]+)'/g)].map(match => match[1]);
  const browser_suffixes = page.match(/const LOCAL_OPEN_BLOCKED = .*?\(\?:([\w|-]+)\)/)[1].split('|');
  assert.deepEqual(new Set(browser_suffixes), new Set(server_suffixes));
});

test('room files use the saved project and require the authenticated bridge and room owner', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(project);
  writeFileSync(join(project, '报告.md'), '# 项目报告\n正文');
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  const models = await room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) });
  assert.equal(models.project_directory, project);
  assert.deepEqual((await room_files(f.home, input)).entries.map(item => item.name), ['报告.md']);
  assert.equal((await room_files(f.home, { ...input, path: '报告.md', cwd: f.directory })).text, '# 项目报告\n正文');
  const batch = await room_files(f.home, { ...input, op: 'stat-batch', items: [
    { root: 0, path: '报告.md' }, { root: 0, path: '../' }, { root: 0, path: 'missing' }] });
  assert.deepEqual(batch.items.map(item => item?.kind ?? null), ['file', null, null]);
  assert.equal(batch.items[0].size, statSync(join(project, '报告.md')).size);
  // The browser's cached file list: only a changed folder is sent again, and nothing outside the project is read.
  mkdirSync(join(project, '缓存'));
  const [first] = (await room_files(f.home, { ...input, folders: [{ path: '缓存' }] })).folders;
  assert.deepEqual([first.path, first.kind, first.entries], ['缓存', 'directory', []]);
  assert.deepEqual((await room_files(f.home, { ...input, folders: [{ path: '缓存', modified_at: first.modified_at }] })).folders, [{ path: '缓存', unchanged: true }]);
  assert.deepEqual((await room_files(f.home, { ...input, folders: [{ path: '缓存', modified_at: '2000-01-01T00:00:00.000Z' }] })).folders[0].entries, []);
  assert.deepEqual((await room_files(f.home, { ...input, folders: [{ path: '../' }, { path: '不存在' }, { path: '报告.md' }] })).folders.map(item => item.missing), [true, true, true]);
  await assert.rejects(room_files(f.home, { ...input, folders: Array.from({ length: 101 }, () => ({ path: '' })) }), /文件夹列表无效/);
  await assert.rejects(room_files(f.home, { ...input, token: 'invalid-owner', folders: [{ path: '' }] }), /403/);
  rmSync(join(project, '缓存'), { recursive: true });
  mkdirSync(join(project, '章节', 'node_modules'), { recursive: true });
  writeFileSync(join(project, '章节', '第01集报告.md'), '');
  writeFileSync(join(project, '章节', 'node_modules', '报告.md'), '');
  assert.deepEqual((await room_files(f.home, { ...input, query: '报告' })).entries.map(item => item.path), ['报告.md', '章节/第01集报告.md']);
  assert.deepEqual((await room_files(f.home, { ...input, query: 'baog' })).entries.map(item => item.path), ['报告.md', '章节/第01集报告.md']);
  await assert.rejects(room_files(f.home, { ...input, token: '' }), /控制凭据/);
  await assert.rejects(room_files(f.home, { ...input, token: 'invalid-owner' }), /403/);
  // The relay trusts a recently proven credential, never one the website has not accepted.
  assert.ok((await room_files(f.home, input, { trust: true })).entries.some(item => item.name === '报告.md'));
  await assert.rejects(room_files(f.home, { ...input, token: 'invalid-owner' }, { trust: true }), /403/);
  const body = { room_id: config.room, path: '报告.md' };
  assert.equal((await request(f.site, '/api/local/room-files', body)).status, 403);
  const local = await request(f.site, '/api/local/room-files', body, { 'X-CoDiscuss-Local': '1' });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.text, '# 项目报告\n正文', 'another local browser uses its administrator authority');
  const denied = await request(f.site, '/api/local/room-files', { ...body, token: 'invalid-owner' }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(denied.status, 400);
  assert.match(denied.body.error, /403/);
  const { computer_command } = await import('../runner/relay_channel.mjs');
  const { relayed_command } = await import('../runner/remote_launch.mjs');
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const command = computer_command(f.home, 'https://paired.test', 'room-files', body);
  assert.equal(command.command, 'room-files');
  assert.equal((await room_files(f.home, command.input)).text, local.body.text);
  const { zip_store } = await import('../frontend/workflow-files.js');
  writeFileSync(join(project, 'project.zip'), zip_store({ '笔记.txt': 'selected' }));
  const archive_request = { room_id: config.room, path: 'project.zip', op: 'zip-entry', entry_path: '笔记.txt' };
  const file_command = computer_command(f.home, 'https://paired.test', 'room-files', archive_request);
  const entry = await room_files(f.home, file_command.input, { trust: true });
  assert.equal(Buffer.from(entry.data, 'base64').toString(), 'selected');

  assert.equal(relayed_command(f.site, 'room-files', { ...input, site: 'https://evil.test', access_file: 'ignored' }).input.access_file, undefined);
  assert.equal(relayed_command(f.site, 'room-files', { ...input, site: 'https://evil.test' }).input.site, f.site);
  const saved = JSON.parse(readFileSync(launched.config_path, 'utf8'));
  delete saved.cwd;
  saved.participants.Codex.cwd = project;
  writeFileSync(launched.config_path, JSON.stringify(saved));
  const no_project = await room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) });
  assert.equal(no_project.project_directory, '', 'a member directory does not enable the room project page');
  await assert.rejects(room_files(f.home, input), /未设置项目目录/);
});


test('the file page reaches an account\'s projects and drafts by id, and a folder a room works in cannot be deleted', async t => {
  const f = await fixture(t);
  const projects = join(f.directory, 'alice', 'projects');
  mkdirSync(join(projects, '年度方案'), { recursive: true });
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ workspace: join(f.directory, 'alice', 'workspace'), projects_root: projects }));
  const launched = await launch_discussion(f.home, { ...f.input, cwd: join(projects, '年度方案') }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  mkdirSync(join(f.directory, 'alice', 'workspace', '草稿-abc'), { recursive: true });
  writeFileSync(join(f.directory, 'alice', 'workspace', '草稿-abc', '笔记.txt'), '草稿');
  mkdirSync(join(f.directory, 'alice', 'workspace', '空草稿'), { recursive: true });
  const listed = await room_files(f.home, { ...input, op: 'roots' }, { local_paths: true });
  assert.deepEqual(listed.projects.map(item => [item.name, item.rooms]), [['年度方案', [config.room]]]);
  assert.deepEqual(listed.drafts.map(item => item.name), ['草稿-abc'], 'an empty draft is not listed');
  assert.ok(!JSON.stringify(listed).includes(f.directory), 'the page never sees where the folders are');
  // Copy a draft's file into the room's project by id; an unused draft can be deleted, but the active project cannot.
  const draft = listed.drafts[0].id;
  assert.deepEqual((await room_files(f.home, { ...input, op: 'paste', mode: 'copy', source: { root: draft, path: '笔记.txt' }, root: 0, path: '' })).path, '笔记.txt');
  assert.equal(readFileSync(join(projects, '年度方案', '笔记.txt'), 'utf8'), '草稿');
  await assert.rejects(room_files(f.home, { ...input, op: 'delete-root', root: listed.projects[0].id }), /1 个房间/);
  await room_files(f.home, { ...input, op: 'delete-root', root: draft });
  assert.ok(!existsSync(join(f.directory, 'alice', 'workspace', '草稿-abc')));
  assert.ok(!existsSync(join(f.directory, 'alice', 'trash')));
  for (const op of ['trash', 'restore', 'empty-trash']) await assert.rejects(room_files(f.home, { ...input, op }), /文件操作只能为|Supported file operations/);
  await assert.rejects(room_files(f.home, { ...input, op: 'mkdir', root: 'not-a-folder-id', path: '', name: '新' }), /已不存在/);
  // A download reads a file the preview would not open.
  const saved = await room_media(f.home, { ...input, path: '笔记.txt', download: true });
  assert.equal(saved.content_type, 'application/octet-stream');
  assert.deepEqual(await room_files(f.home, { ...input, op: 'delete', path: '笔记.txt' }),
    { room_id: config.room, deleted: true, path: '笔记.txt' });
  assert.ok(!existsSync(join(projects, '年度方案', '笔记.txt')));
});

test('room skills require owner authentication and ignore caller supplied software and directories, locally and over relay', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, { ...f.input, cwd: f.directory }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token, name: 'Codex' };
  const calls = [], read_skills = async profile => { calls.push(profile); return { available: true, skills: [{ id: 'review' }] }; };
  await assert.rejects(room_skills(f.home, { ...input, token: '' }, { read_skills }), /控制凭据/);
  await assert.rejects(room_skills(f.home, { ...input, token: 'invalid-owner' }, { read_skills }), /403/);
  assert.equal(calls.length, 0);
  const result = await room_skills(f.home, { ...input, cwd: join(f.directory, 'untrusted'), executable: 'untrusted', adapter: 'api' }, { read_skills });
  assert.deepEqual(result.skills, [{ id: 'review' }]);
  assert.equal(calls[0].cwd, f.directory);
  assert.equal(calls[0].adapter, 'codex_cli');
  assert.equal(calls[0].executable, process.execPath);
  assert.equal((await room_skills(f.home, { ...input, name: 'absent' }, { read_skills })).available, false);
  const body = { room_id: config.room, name: 'absent' };
  assert.equal((await request(f.site, '/api/local/room-skills', body)).status, 403);
  const local = await request(f.site, '/api/local/room-skills', body, { 'X-CoDiscuss-Local': '1' });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.available, false);
  assert.equal((await request(f.site, '/api/local/room-skills', { ...body, token: 'invalid-owner' }, { 'X-CoDiscuss-Local': '1' })).status, 400);
  const { computer_command } = await import('../runner/relay_channel.mjs');
  const { relayed_command } = await import('../runner/remote_launch.mjs');
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const command = computer_command(f.home, 'https://paired.test', 'room-skills', body);
  assert.equal(command.command, 'room-skills');
  assert.deepEqual(await room_skills(f.home, command.input), local.body);
  assert.equal(relayed_command(f.site, 'room-skills', { ...input, site: 'https://evil.test', access_file: 'ignored' }).input.site, f.site);
  assert.equal(relayed_command(f.site, 'room-skills', { ...input, access_file: 'ignored' }).input.access_file, undefined);
});

test('a room HTML preview serves the original single-file bytes and only a marker for multi-file HTML', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(join(project, 'site'), { recursive: true });
  const source = join(project, 'site', 'single.html');
  const html = Buffer.from('<!doctype html><p>自包含 HTML</p><!--' + 'x'.repeat(9 * 1024 * 1024) + '-->');
  writeFileSync(source, html);
  writeFileSync(join(project, 'site', 'multi.html'), '<link rel="stylesheet" href="style.css"><img src="outside.png">');
  writeFileSync(join(project, 'site', 'style.css'), 'body{background:url("private.png")}');
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token, path: 'site/single.html' };
  const whole = await room_page(f.home, input);
  assert.equal(whole.html_kind, 'single');
  assert.ok(Buffer.from(whole.data, 'base64').equals(html));

  const parts = [];
  const relay = (extra = {}) => room_page(f.home, { ...input, ...extra }, { trust: true, parts: true });
  for (let offset = 0, version; offset < html.length;) {
    const part = await relay({ offset, version });
    assert.equal(part.offset, offset);
    assert.equal(part.version, whole.version);
    assert.equal(part.total, html.length);
    const bytes = Buffer.from(part.data, 'base64');
    assert.equal(bytes.length, Math.min(512 * 1024, html.length - offset));
    parts.push(bytes);
    offset += bytes.length;
    version = part.version;
  }
  assert.ok(parts.length > 1 && Buffer.concat(parts).equals(html));
  writeFileSync(source, '<p>changed</p>');
  await assert.rejects(relay({ offset: 512 * 1024, version: whole.version }), /页面在读取时发生了变化/);
  const multi = await relay({ path: 'site/multi.html' });
  assert.deepEqual({ ...multi, modified_at: '' }, {
    room_id: config.room, root: 0, path: 'site/multi.html', html_kind: 'multi', multi_file: true,
    total: 0, offset: 0, data: '', version: '', modified_at: '',
  });
  assert.ok(Date.parse(multi.modified_at));
  const huge = join(project, 'site', 'huge.html');
  writeFileSync(huge, '<!doctype html><p>Standalone</p>');
  truncateSync(huge, PAGE_FILE_MAX_BYTES + 1);
  assert.equal(project_html_kind(huge), null);
  assert.equal(project_html_kind(join(project, 'missing.html')), null);
  await assert.rejects(relay({ path: 'site/huge.html' }), /HTML 文件超过 64 MiB，无法完整显示.*电脑本机打开/);
  const written = statSync(huge).mtimeMs / 1000;
  const delivered = stat_delivered_files({ text: '交付 `site/huge.html`' }, { created_at: written - 1, finished_at: written + 1 },
    project, [{ path: project, access: 'write' }]);
  assert.equal(delivered.length, 1);
  assert.equal(Object.hasOwn(delivered[0], 'html_kind'), false);
  const ticket_file = path => room_media(f.home, { ...input, path, page: true, download: true });
  for (const [path, kind] of [['site/multi.html', 'multi'], ['site/single.html', 'single'], ['site/huge.html', undefined]]) {
    const ticket = await ticket_file(path);
    assert.equal(ticket.file, join(project, ...path.split('/')));
    assert.equal(ticket.html_kind, kind);
    assert.equal(Object.hasOwn(ticket, 'html_kind'), Boolean(kind));
  }
  const ordinary = await room_media(f.home, { ...input, path: 'site/multi.html', download: true });
  assert.equal(Object.hasOwn(ordinary, 'html_kind'), false);
  assert.equal(existsSync(join(f.home, '.page-cache')), false);
  await assert.rejects(room_page(f.home, { ...input, path: '../secret.css' }), /相对路径/);
  await assert.rejects(room_page(f.home, { ...input, path: 'site/style.css' }), /HTML/);
  await assert.rejects(room_page(f.home, { ...input, token: 'invalid-owner' }), /403/);
});

test('a Markdown preview gets the project images it shows, keyed as the page resolves the rendered image paths', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(join(project, 'docs', 'images'), { recursive: true });
  const PNG = Buffer.from([137, 80, 78, 71]), SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), GIF = Buffer.from('GIF89a');
  writeFileSync(join(project, 'docs', 'images', '封面 1.png'), PNG);
  writeFileSync(join(project, 'docs', 'images', 'logo.svg'), SVG);
  writeFileSync(join(project, 'anim.gif'), GIF);
  writeFileSync(join(f.directory, 'outside.png'), PNG);
  const text = '![封面](<images/封面 1.png>)\n\n![logo](./images/logo.svg "标志")\n\n![动图][a]\n\n![外面](../../outside.png)\n\n![缺](images/none.webp)\n\n[a]: ../anim.gif\n';
  writeFileSync(join(project, 'docs', 'guide.md'), text);
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const page = await room_page(f.home, { site: f.site, room_id: config.room, token: config.token, path: 'docs/guide.md' });
  const images = JSON.parse(Buffer.from(page.data, 'base64').toString('utf8'));
  assert.deepEqual(Object.keys(images).sort(), ['anim.gif', 'docs/images/logo.svg', 'docs/images/封面 1.png']);
  assert.equal(images['docs/images/logo.svg'], `data:image/svg+xml;base64,${SVG.toString('base64')}`);
  assert.deepEqual(page.missing.sort(), ['../outside.png', 'docs/images/none.webp']);
  // The page renders the same file and finds each image under the key the computer sent.
  const { render_markdown } = await import('../frontend/markdown.mjs');
  const { project_markdown_images } = await import('../frontend/file-preview.js');
  const html = project_markdown_images(render_markdown(text), 'docs', 0, (source) => encodeURIComponent(source.path));
  const asked = [...html.matchAll(/data-relay-src="([^"]*)"/g)].map(([, route]) => decodeURIComponent(route));
  for (const key of Object.keys(images)) assert.ok(asked.includes(key), key);
  assert.ok(html.includes('data-relay-src="" data-relay-failed="1"'), 'a path outside the project is not asked for');
});

test('project previews share queued versions, cap encoding at two and retry an unsuccessful conversion', async () => {
  const read = project_preview_reader(() => 'python'), started = [], finish = [];
  const load = key => read('home', key, () => new Promise(resolve => { started.push(key); finish.push(resolve); }));
  const jobs = ['a', 'b', 'c', 'c'].map(load);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b']);
  finish[0](null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b', 'c']);
  finish[1]('B'); finish[2]('C');
  assert.deepEqual(await Promise.all(jobs), [null, 'B', 'C', 'C']);
  assert.equal(await read('home', 'a', () => 'A'), 'A');
  assert.equal(await load('a'), 'A');
});

test('an unavailable project preview interpreter is probed only once', async () => {
  let probes = 0;
  const read = project_preview_reader(() => { probes++; throw new Error('unavailable'); });
  for (const key of ['a', 'b', 'a']) assert.equal(await read('home', key, () => 'unexpected'), null);
  assert.equal(probes, 1);
});

test('a remote project image preview shrinks, revalidates changed bytes and falls back on codec failure', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), project = join(f.directory, 'preview');
  mkdirSync(project);
  const path = 'screen.png', file = join(project, path);
  const chunk = (kind, data) => {
    const length = Buffer.alloc(4), check = Buffer.alloc(4);
    const body = Buffer.concat([Buffer.from(kind), data]);
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13), width = 1800, height = 700;
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const original = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
  writeFileSync(file, original);
  const launch = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launch.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token, path, preview: true };
  const remote = extra => room_media(f.home, { ...input, ...extra }, { trust: true, parts: true });
  const first = await remote({});
  assert.equal(first.content_type, 'image/jpeg');
  assert.ok(first.total < original.length && first.preview_version);
  assert.equal((await remote({ known_preview: first.preview_version })).unchanged, true);
  assert.equal((await room_media(f.home, input)).file, file);
  // The icon view's thumbnail comes back whole to the computer's own page too, smaller than the preview, without the path.
  const thumbnail = await room_media(f.home, { ...input, preview: undefined, thumbnail: true });
  assert.equal(thumbnail.content_type, 'image/jpeg');
  assert.ok(Buffer.from(thumbnail.data, 'base64').length < first.total);
  assert.equal(thumbnail.file, undefined);
  writeFileSync(file, Buffer.concat([original, Buffer.alloc(1)]));
  const changed = await remote({ known_preview: first.preview_version });
  assert.ok(changed.preview_version && changed.preview_version !== first.preview_version);
  writeFileSync(file, 'undecodable');
  const fallback = await remote({ known_preview: changed.preview_version });
  assert.equal(fallback.preview_version, undefined);
  assert.equal(Buffer.from(fallback.data, 'base64').toString(), 'undecodable');
});

test('a project media file is named to the local site, and reaches another device only in parts within the limit', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'project');
  mkdirSync(join(project, 'media'), { recursive: true });
  const clip = Buffer.alloc(1200 * 1024, 7);
  writeFileSync(join(project, 'media', 'clip.mp4'), clip);
  writeFileSync(join(project, 'media', 'notes.txt'), 'text');
  writeFileSync(join(project, 'media', 'huge.webm'), '');
  truncateSync(join(project, 'media', 'huge.webm'), 65 * 1024 * 1024);
  writeFileSync(join(f.directory, 'outside.mp3'), 'ID3');
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token, path: 'media/clip.mp4' };
  const local = await room_media(f.home, input);
  assert.equal(local.content_type, 'video/mp4');
  assert.equal(local.file, join(project, 'media', 'clip.mp4'), 'the local site streams the checked file');
  if (process.platform === 'win32') {
    // A Markdown image named by its absolute path is read from the room directory holding it, and nowhere else.
    assert.equal((await room_media(f.home, { ...input, path: join(project, 'media', 'clip.mp4') })).file, join(project, 'media', 'clip.mp4'));
    await assert.rejects(room_media(f.home, { ...input, path: join(f.directory, 'outside.mp3') }), /不在房间的项目目录内/);
    // `/…` on Windows names a path from the project folder, as Markdown editors take it.
    assert.equal((await room_media(f.home, { ...input, path: '/media/clip.mp4' })).file, join(project, 'media', 'clip.mp4'));
  }
  const parts = [];
  for (let offset = 0; offset < clip.length;) {
    const part = await room_media(f.home, { ...input, offset }, { trust: true, parts: true });
    assert.equal(part.file, undefined, 'a relayed answer never names the file');
    assert.equal(part.version, local.version);
    parts.push(Buffer.from(part.data, 'base64'));
    offset += parts.at(-1).length;
  }
  assert.ok(parts.length > 1);
  assert.ok(Buffer.concat(parts).equals(clip));
  await assert.rejects(room_media(f.home, { ...input, path: 'media/huge.webm' }, { trust: true, parts: true }), /64 MB/);
  // Office documents and the compressed Premiere project are read whole the same way, for the page's previews.
  writeFileSync(join(project, 'media', 'report.docx'), 'PK');
  writeFileSync(join(project, 'media', 'cut.prproj'), Buffer.from([0x1f, 0x8b]));
  assert.match((await room_media(f.home, { ...input, path: 'media/report.docx' })).content_type, /wordprocessingml/);
  assert.equal((await room_media(f.home, { ...input, path: 'media/cut.prproj' })).content_type, 'application/gzip');
  writeFileSync(join(project, 'media', 'evidence.zip'), 'PK');
  assert.equal((await room_media(f.home, { ...input, path: 'media/evidence.zip' })).content_type, 'application/zip');
  await assert.rejects(room_media(f.home, { ...input, path: 'media/notes.txt' }), /图片、音视频、Office 文档/);
  await assert.rejects(room_media(f.home, { ...input, path: '../outside.mp3' }), /相对路径/);
  await assert.rejects(room_media(f.home, { ...input, token: 'invalid-owner' }), /403/);
});

test('a room shares extra project directories set at creation or later, and names a member working outside them', async t => {
  const f = await fixture(t);
  const [project, docs, assets, elsewhere] = ['project', 'docs', 'assets', 'elsewhere'].map(name => join(f.directory, name));
  for (const path of [project, docs, assets, elsewhere]) mkdirSync(path);
  writeFileSync(join(project, '报告.md'), '主目录');
  writeFileSync(join(docs, '报告附录.md'), '附加目录');
  await assert.rejects(launch_discussion(f.home, { ...f.input, cwd: project, extra_directories: [join(project, 'sub')] }, f.options), /不存在/);
  await assert.rejects(launch_discussion(f.home, { ...f.input, cwd: project, extra_directories: [project] }, f.options), /互相包含/);
  const readonly = { path: docs, access: 'read' };
  const launched = await launch_discussion(f.home, { ...f.input, cwd: project, extra_directories: [readonly] }, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  const models = () => room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) });
  assert.deepEqual((await models()).extra_directories, [readonly]);
  assert.deepEqual(config.extra_directories, [readonly]);
  assert.deepEqual((await room_files(f.home, { ...input, root: 1 })).entries.map(item => item.name), ['报告附录.md']);
  assert.deepEqual((await room_files(f.home, { ...input, query: '报告' })).entries.map(item => [item.root, item.path]), [[0, '报告.md'], [1, '报告附录.md']]);
  await assert.rejects(room_files(f.home, { ...input, root: 2 }), /编号无效/);

  assert.deepEqual((await room_settings(f.home, { ...input, extra_directories: [docs, assets] })).extra_directories, [docs, assets]);
  assert.deepEqual((await models()).extra_directories, [docs, assets]);
  mkdirSync(join(project, 'sub'));
  await assert.rejects(room_settings(f.home, { ...input, extra_directories: [join(project, 'sub')] }), /互相包含/, 'a folder inside the main one adds nothing');
  await assert.rejects(room_settings(f.home, { ...input, extra_directories: [assets], token: 'invalid-owner' }), /403/);
  await room_settings(f.home, { ...input, extra_directories: [readonly, assets] });
  const loaded = load_config(launched.config_path);
  assert.deepEqual(loaded.extra_directories, [readonly, assets]);
  assert.equal((await models()).project_roots.find(item => item.name === 'docs').readonly, true);
  await assert.rejects(room_files(f.home, { ...input, root: 1, op: 'mkdir', path: '', name: 'denied' }), /只读/);
  assert.equal(existsSync(join(docs, 'denied')), false);
  await room_settings(f.home, { ...input, extra_directories: [] });
  assert.deepEqual((await models()).extra_directories, []);
  assert.equal(JSON.parse(readFileSync(launched.config_path, 'utf8')).extra_directories, undefined);

  const saved = JSON.parse(readFileSync(launched.config_path, 'utf8'));
  saved.participants.Codex.cwd = elsewhere;
  writeFileSync(launched.config_path, JSON.stringify(saved));
  const outside = (await models()).participants.Codex;
  assert.equal(outside.outside_directory, elsewhere, 'the page warns about a member working outside the room project');
  assert.equal(outside.outside_enforced, true, 'Codex CLI keeps the room read-only by its sandbox');
});

test('the owner turns a room\'s smart scheduling on, changes it and turns it off after creation', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  const models = async () => (await room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) })).scheduler;
  assert.equal(await models(), null);
  await assert.rejects(room_settings(f.home, { ...input, scheduler: { provider: 'jev', model: 'jev-latest', api_key_ref: 'missing' } }), /密钥|API Key|key/i, 'a key never saved is refused');
  const { api_key_ref } = save_api_key(f.home, { base_url: 'https://api.typesafe.ai/v1', api_key: 'test-key' });
  await assert.rejects(room_settings(f.home, { ...input, scheduler: { provider: 'nobody', model: 'x', api_key_ref } }), /供应商/);
  await assert.rejects(room_settings(f.home, { ...input, scheduler: { provider: 'jev', model: 'jev-latest', api_key_ref }, token: 'invalid-owner' }), /403/);
  const on = await room_settings(f.home, { ...input, scheduler: { provider: 'jev', model: 'jev-latest', api_key_ref } });
  assert.deepEqual(on.scheduler, { provider: 'jev', model: 'jev-latest' }, 'the key reference is never sent back');
  assert.deepEqual(await models(), { provider: 'jev', model: 'jev-latest' });
  assert.equal(load_config(launched.config_path).scheduler.api_key_ref, api_key_ref);
  assert.equal((await room_settings(f.home, { ...input, scheduler: null })).scheduler, null);
  assert.equal(await models(), null);
  // Written as null, not dropped, so the running service's merge of the reloaded configuration turns scheduling off as well.
  assert.equal(load_config(launched.config_path).scheduler, null);
});

test('a room created without a project works in its own folder of the draft space, which stays its project', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const config = load_config(launched.config_path);
  assert.equal(dirname(config.cwd), `${f.home}-workspace`);
  assert.ok(statSync(config.cwd).isDirectory());
  const input = { site: f.site, room_id: config.room, token: config.token };
  await assert.rejects(room_settings(f.home, { ...input, cwd: f.directory }), /不能更改/);
  assert.equal((await room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) })).project_directory, config.cwd);
  const second = await launch_discussion(f.home, { ...f.input, room: { ...f.input.room, submission_id: randomUUID() } }, f.options);
  assert.notEqual(load_config(second.config_path).cwd, config.cwd, 'each room has its own folder');
});

test('a room from before the draft space, without a project, sets its main directory once, and its members keep their sessions', async t => {
  const f = await fixture(t);
  const project = join(f.directory, 'later');
  mkdirSync(project);
  const launched = await launch_discussion(f.home, f.input, f.options);
  const { cwd: _draft, ...before } = JSON.parse(readFileSync(launched.config_path, 'utf8'));
  before.participants = Object.fromEntries(Object.entries(before.participants).map(([name, { cwd: _cwd, ...profile }]) => [name, profile]));
  writeFileSync(launched.config_path, JSON.stringify(before));
  const config = load_config(launched.config_path);
  const input = { site: f.site, room_id: config.room, token: config.token };
  assert.equal((await room_settings(f.home, { ...input, cwd: project })).project_directory, project);
  const saved = JSON.parse(readFileSync(launched.config_path, 'utf8'));
  assert.equal(saved.cwd, project);
  assert.ok(Object.values(saved.participants).every(profile => profile.cwd === ''), 'members already here stay where their sessions are');
  await assert.rejects(room_settings(f.home, { ...input, cwd: f.directory }), /不能更改/);
  const models = await room_models(f.home, input, { read_defaults: async () => ({}), read_session: () => ({}) });
  assert.equal(models.project_directory, project);
  assert.ok(Object.values(models.participants).every(profile => !profile.outside_directory), 'they are not outside the room');
});

test('project file browsing blocks traversal, absolute paths and links outside the saved root', t => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-files-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, 'project');
  mkdirSync(project);
  writeFileSync(join(directory, 'private.txt'), 'outside');
  mkdirSync(join(project, '文档'));
  writeFileSync(join(project, '文档', '说明.txt'), 'inside');
  assert.throws(() => read_project_files('', ''), /未设置项目目录/);
  for (const path of ['../private.txt', '..\\private.txt', join(directory, 'private.txt'), 'C:\\private.txt', '说明.txt:stream', 'bad\0']) {
    assert.throws(() => read_project_files(project, path), /相对路径/);
  }
  assert.equal(read_project_files(project, '文档/说明.txt').text, 'inside');
  symlinkSync(directory, join(project, '外部链接'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => read_project_files(project, '外部链接/private.txt'), /目录之外/);
  assert.equal(read_project_files(project).entries.find(item => item.name === '外部链接').kind, 'unavailable');
});

test('project text previews handle binary, empty, UTF-16 and large files and paginate directories', t => {
  const project = mkdtempSync(join(tmpdir(), 'codiscuss-preview-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(join(project, 'empty.txt'), '');
  writeFileSync(join(project, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(project, 'utf16.txt'), Buffer.from('\ufeff中文说明', 'utf16le'));
  writeFileSync(join(project, 'large.txt'), '中'.repeat(200000));
  assert.equal(read_project_files(project, 'empty.txt').text, '');
  assert.equal(read_project_files(project, 'binary.dat').text, null);
  assert.equal(read_project_files(project, 'utf16.txt').text, '中文说明');
  const large = read_project_files(project, 'large.txt');
  assert.equal(large.truncated, true);
  assert.equal(large.size, 600000);
  assert.ok(large.text && Buffer.byteLength(large.text) <= large.limit);
  for (let index = 0; index < 205; index++) writeFileSync(join(project, `item-${index}.txt`), 'x');
  const first = read_project_files(project);
  const last = read_project_files(project, '', first.next_offset);
  assert.equal(first.entries.length, 200);
  assert.equal(last.next_offset, null);
  assert.equal(new Set([...first.entries, ...last.entries].map(item => item.path)).size, first.total);
});

test('connected website needs its own credential and CORS preflight never starts or configures anything', async t => {
  const f = await fixture(t);
  const site = 'https://discussion.example';
  const token = 'a'.repeat(64);
  save_site_connection(f.home, site, token);
  save_launch_settings(f.home, { participants: f.input.participants });
  const headers = { Origin: site, 'X-CoDiscuss-Local': '1', 'X-CoDiscuss-Connection': token };
  const preflight = async origin => {
    const response = await fetch(`${f.site}/api/local/launch`, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true',
      'Access-Control-Request-Headers': 'content-type,x-codiscuss-local,x-codiscuss-connection' } });
    await response.json();
    return response;
  };
  const allowed = await preflight(site);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), site);
  assert.equal(allowed.headers.get('access-control-allow-private-network'), 'true');
  const rejected = await preflight('https://unrelated.example');
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
  for (const overrides of [{ 'X-CoDiscuss-Connection': '' }, { 'X-CoDiscuss-Connection': 'b'.repeat(64) },
    { Origin: 'https://unrelated.example' }, { Origin: 'null' }, { Host: 'discussion.example' }]) {
    const denied = await request(f.site, '/api/local/settings', undefined, { ...headers, ...overrides });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.participants, undefined);
  }
  const settings = await request(f.site, '/api/local/settings', undefined, headers);
  assert.equal(settings.status, 200);
  assert.equal(settings.headers['access-control-allow-origin'], site);
  assert.equal(settings.headers['access-control-allow-credentials'], undefined);
  assert.deepEqual(settings.body.participants, f.input.participants);
  assert.equal((await request(f.site, '/api/local/room-config', {}, headers)).status, 404);
  const other = await fetch(`${f.site}/api/rooms`, { method: 'OPTIONS' });
  assert.equal(other.status, 404);
  await other.json();
  assert.equal(read_registry(f.home).length, 0);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 0);
});

test('connected browser launches on its authorized website, resumes the same request and dispatches locally once', async t => {
  const local = await fixture(t);
  const online = await fixture(t, false);
  const credential = 'c'.repeat(64);
  save_site_connection(local.home, online.site, credential);
  save_launch_settings(local.home, { participants: local.input.participants });
  writeFileSync(join(local.home, 'runner.lock'), String(process.pid));
  writeFileSync(join(local.home, 'status.json'), JSON.stringify({ pid: process.pid, ready: true, updated_at: Date.now() }));
  const headers = { Origin: online.site, 'X-CoDiscuss-Local': '1', 'X-CoDiscuss-Connection': credential };
  const input = { site: local.site, access_file: 'must-be-ignored', entry: 'conversation', token: randomUUID(), room: online.input.room };
  const first = await request(local.site, '/api/local/launch', input, headers);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.headers['access-control-allow-origin'], online.site);
  assert.equal((await request(local.site, '/api/rooms')).body.rooms.length, 0);
  assert.equal((await request(online.site, '/api/rooms')).body.rooms.length, 1);
  const config = load_config(first.body.config_path);
  assert.equal(config.site, online.site);
  assert.equal(config.token, input.token);
  const calls = [];
  const service = new DiscussionService(local.home, (current, store) => new FreeRoomRunner(current, store,
    async (profile, binding, task) => { calls.push({ participant: task.participant,
      site: JSON.parse(readFileSync(task.task_path, 'utf8')).site });
      return { status: 'accepted', session_id: 'connected-host-session' }; }));
  try {
    await service.tick();
    const repeated = await request(local.site, '/api/local/launch', input, headers);
    assert.equal(repeated.body.room.id, first.body.room.id);
    await service.tick();
    assert.deepEqual(calls, [{ participant: 'Codex', site: online.site }]);
    assert.equal(read_registry(local.home).length, 1);
    const discussion = await api(config, '/discussion');
    await api(config, '/discussion', { action: 'pause', revision: discussion.revision });
    await request(local.site, '/api/local/launch', input, headers);
    await service.tick();
    assert.equal((await api(config, '/discussion')).session.status, 'paused');
    assert.equal(calls.length, 1);
    assert.equal((await request(online.site, '/api/local/settings', undefined, headers)).status, 404);
  } finally { await service.close(); }
});

for (const entry of ['web', 'conversation']) {
  test(`${entry} launch accepts unlimited duration and retries without recreating the run`, async t => {
    const f = await fixture(t);
    f.input.entry = entry;
    f.input.room.limits.max_minutes = 0;
    if (entry === 'conversation') f.input.current_session_id = 'actual-host-session';
    assert.equal((await launch_discussion(f.home, f.input, { dry_run: true })).minutes, 0);
    const result = await launch_discussion(f.home, f.input, f.options);
    assert.equal(result.room.session.status, 'active');
    assert.equal(result.room.limits.max_rounds, 3);
    assert.equal(result.room.limits.execution_minutes, 0);
    assert.equal(result.room.limits.max_minutes, 0);
    const retry = await launch_discussion(f.home, f.input, f.options);
    assert.equal(retry.room.id, result.room.id);
    assert.equal(retry.room.session.id, result.room.session.id);
    assert.equal(read_registry(f.home).length, 1);
    if (entry === 'conversation') assert.equal(retry.current_task.execution_id, result.current_task.execution_id);
  });
}

test('new-room preferences persist separately from software defaults through local and remote settings', async t => {
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: f.input.participants });
  const preferences = { drive: 'goal', max_rounds: 5, max_minutes: 45, named_followup: true,
    goal_max_continues: 8, goal_max_minutes: 90, chain_rounds: 6, host_workflows: true, advanced_open: true,
    workflow_id: 'writing', host_project_access: 'full', scheduler: { enabled: false, provider: 'jev', model: 'jev-latest', mode: 'stable' } };
  const saved = await request(f.site, '/api/local/settings', { create_preferences: preferences }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(saved.status, 200, saved.body.error);
  assert.deepEqual(launch_settings(f.home), { participants: f.input.participants, host_strategies: [], create_preferences: preferences });
  const remote = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify({ create_preferences: { chain_rounds: 9 } }), encoding: 'utf8',
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.equal(JSON.parse(remote.stdout).create_preferences.chain_rounds, 9);
  const updated = { ...preferences, chain_rounds: 9 };
  save_launch_settings(f.home, { participants: { Codex: f.input.participants.Codex } });
  assert.deepEqual(launch_settings(f.home), { participants: { Codex: f.input.participants.Codex }, host_strategies: [], create_preferences: updated });
  // A model or effort picked on a platform card merges into that platform's saved software; empty goes back to its default.
  save_launch_settings(f.home, { participant_choices: { Codex: { model: 'gpt-6-astra', effort: 'high' } } });
  save_launch_settings(f.home, { participant_choices: { Codex: { effort: '' } } });
  assert.deepEqual(launch_settings(f.home).participants, { Codex: { ...f.input.participants.Codex, model: 'gpt-6-astra' } });
  assert.throws(() => save_launch_settings(f.home, { participant_choices: { 'Codex-2': { model: 'gpt-6-astra' } } }), /按平台保存/);
  const before =readFileSync(join(f.home, 'launch-settings.json'), 'utf8');
  for (const invalid of [{ title: 'one room' }, { cwd: f.directory }, { participants: {} }, { host: 'not-a-platform' },
    { session_id: 'session' }, { goal: 'room objective' }, { chain_rounds: 101 }, { max_minutes: 1441 }, { host_project_access: 'own' },
    { scheduler: { api_key: 'must-not-persist' } }, { scheduler: { api_key_ref: 'key-ref' } }]) {
    assert.throws(() => save_launch_settings(f.home, { create_preferences: invalid }), /建房偏好字段无效/);
    assert.equal(readFileSync(join(f.home, 'launch-settings.json'), 'utf8'), before);
  }
});

test('image_generation preference persists through local and remote settings and rejects non-booleans', async t => {
  const f = await fixture(t);
  const saved = await request(f.site, '/api/local/settings', { create_preferences: { image_generation: true } }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(saved.status, 200, saved.body.error);
  assert.equal(launch_settings(f.home).create_preferences.image_generation, true);
  const remote = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify({ create_preferences: { image_generation: false } }), encoding: 'utf8',
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.equal(JSON.parse(remote.stdout).create_preferences.image_generation, false);
  assert.equal(launch_settings(f.home).create_preferences.image_generation, false);
  assert.throws(() => save_launch_settings(f.home, { create_preferences: { image_generation: 'yes' } }), /建房偏好字段无效：image_generation/);
});

test('expert preset speed survives writing and reloading the expert library', async t => {
  const f = await fixture(t);
  const preset = { name: 'Codex-speed', model: 'gpt-6.2-sol', service_tier: 'ultrafast' };
  save_expert_presets(f.home, { presets: [preset] });
  assert.equal(expert_presets(f.home).presets.find(item => item.name === preset.name)?.service_tier, 'ultrafast');
});

test('personal host strategies persist with normalized contents and reject reserved names', async t => {
  const f = await fixture(t);
  assert.deepEqual(launch_settings(f.home).host_strategies, []);
  save_launch_settings(f.home, { host_strategies: [{ name: ' My strategy ', text: ' Verify first. ' }] });
  assert.deepEqual(launch_settings(f.home).host_strategies, [{ name: 'My strategy', text: 'Verify first.' }]);
  assert.throws(() => save_launch_settings(f.home, { host_strategies: [{ name: 'Fast', text: 'Custom.' }] }));
  assert.equal(launch_settings(f.home).host_strategies.length, 1);
  const { create_share_core } = await import('../runner/share_shared.mjs');
  const { share_clean } = create_share_core({});
  assert.deepEqual(share_clean({ id: 'room', host_strategy: 'Private directions', experience: { text: 'Private rule' }, message_host_experience: [{}] }), { id: 'room' });
});

test('room templates roundtrip through HTTP, enforce an allowlist, and respect remote and hosted grants', async t => {
  const f = await fixture(t);
  const headers = { 'X-CoDiscuss-Local': '1' };
  const write = payload => request(f.site, '/api/local/templates', payload, headers);
  const remote = (home, payload, args = ['--remote']) => spawnSync(process.execPath,
    [join(ROOT, 'runner/discussion_launch.mjs'), 'templates', ...args, '--stdin'], {
      input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: home }, windowsHide: true,
    });
  assert.deepEqual((await write({ action: 'list' })).body, builtin_room_templates());
  assert.match((await write({ action: 'delete', id: 'default' })).body.error, /至少保留|at least one/);
  const template = { members: [{ name: 'Codex', mode: 'cli', adapter: 'codex_cli', model: 'demo', service_tier: 'priority', project_access: 'read' }],
    host: 'Codex', scheduler: { enabled: false, provider: '', model: '' }, chain_rounds: 0, host_strategy: 'Verify first.' };
  const save = { action: 'save', name: '  日常  ', template, set_default: true };
  const created = await write(save);
  assert.equal(created.status, 200, created.body.error);
  const { id, updated_at } = created.body.template;
  assert.ok(updated_at);
  assert.equal(created.body.template.members[0].service_tier, 'priority');
  assert.equal(created.body.template.name, '日常');
  assert.equal(created.body.template.host_strategy, 'Verify first.');
  const settings = await request(f.site, '/api/local/settings', undefined, headers);
  assert.equal(settings.body.default_room_template_id, id);
  assert.deepEqual(settings.body.room_templates, created.body.templates);
  for (const illegal of [{ api_key: 'sk-example' }, { goal: 'not reusable' },
    { members: [{ ...template.members[0], session_id: 'old' }] }, { members: [{ ...template.members[0], service_tier: 42 }] }, { scheduler: { ...template.scheduler, api_key_ref: 'saved' } }]) {
    assert.notEqual((await write({ ...save, template: { ...template, ...illegal } })).status, 200);
  }
  const edited = await write({ ...save, id, name: 'Edited', template: { members: [], chain_rounds: 4 }, set_default: false });
  assert.equal(edited.body.default_id, id);
  assert.deepEqual(edited.body.template.members, []);
  const rename = await write({ action: 'rename', id, name: 'Renamed' });
  assert.equal(rename.body.template.name, 'Renamed');
  assert.match((await write({ action: 'set-default', id: '' })).body.error, /始终需要|default template is required/);
  assert.equal((await write({ action: 'set-default', id })).body.default_id, id);
  const project = join(f.directory, 'granted'), outside = join(f.directory, 'outside'), host_home = join(f.directory, 'account');
  for (const dir of [project, outside, host_home]) mkdirSync(dir);
  save_launch_projects(f.home, { projects: [{ name: 'Granted', path: project }] });
  const with_paths = cwd => ({ ...save, template: { ...template, include_directories: true, cwd } });
  assert.notEqual(remote(f.home, with_paths(outside)).status, 0);
  const relayed = remote(f.home, with_paths(project));
  assert.equal(relayed.status, 0, relayed.stderr);
  assert.equal(JSON.parse(relayed.stdout).template.cwd, project);
  const full = { ...save, template: { ...template, members: [{ ...template.members[0], project_access: 'full' }] } };
  assert.notEqual(remote(f.home, full).status, 0);
  const local_only = await write(full);
  assert.equal(local_only.status, 200, local_only.body.error);
  assert.equal((await write({ ...save, id, set_default: false })).body.default_id, local_only.body.template.id);
  assert.notEqual(remote(f.home, { action: 'set-default', id: local_only.body.template.id }).status, 0);
  const projects_root = join(f.directory, 'hosted-projects');
  mkdirSync(join(projects_root, 'mine'), { recursive: true });
  writeFileSync(join(host_home, 'local-settings.json'), JSON.stringify({ projects_root, workspace: join(host_home, 'workspace') }));
  assert.deepEqual(JSON.parse(remote(host_home, {}, []).stdout), builtin_room_templates());
  assert.notEqual(remote(host_home, with_paths(project), []).status, 0);
  assert.equal(remote(host_home, with_paths(join(projects_root, 'mine')), []).status, 0);
  const deleted = (await write({ action: 'delete', id: local_only.body.template.id })).body;
  assert.equal(deleted.default_id, 'default');
  assert.ok(!deleted.templates.some(item => item.id === local_only.body.template.id));
});

test('room template migration pins legal legacy preferences once and repairs missing defaults', async t => {
  const f = await fixture(t);
  const legacy = { chain_rounds: 0, api_max_requests: 0, drive: 'goal', max_rounds: 6, max_minutes: 80, named_followup: true,
    goal_max_continues: 9, goal_max_minutes: 60, goal_idle_seconds: 75, image_generation: true, host_workflows: true,
    host_permissions: { items: ['execution'] }, host: 'Codex', members: ['Codex'], preset_order: ['global:Codex-review'],
    scheduler: { enabled: true, provider: 'jev', model: 'jev-latest', mode: 'legacy', api_key_ref: 'not-saved' } };
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, 'launch-settings.json'), JSON.stringify({ participants: {}, create_preferences: legacy }));
  const headers = { 'X-CoDiscuss-Local': '1' };
  const load = async () => {
    const result = await request(f.site, '/api/local/settings', undefined, headers);
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const initial = await load();
  const migrated = initial.room_templates[0];
  assert.equal(initial.default_room_template_id, 'default');
  assert.deepEqual(migrated.scheduler, { enabled: true, provider: 'jev', model: 'jev-latest' });
  assert.deepEqual(migrated.members, []);
  assert.equal(migrated.host, '');
  assert.equal(migrated.chain_rounds, 10);
  for (const key of ['drive', 'max_rounds', 'max_minutes', 'named_followup', 'goal_max_continues', 'goal_max_minutes',
    'goal_idle_seconds', 'image_generation', 'host_workflows', 'host_permissions', 'api_max_requests']) assert.deepEqual(migrated[key], legacy[key]);
  save_launch_settings(f.home, { create_preferences: { chain_rounds: 75 } });
  assert.deepEqual((await load()).room_templates[0], migrated);
  const library = join(f.home, 'room-templates.json');
  const prior = { id: 'legacy', name: 'Prior template', members: [] };
  for (const default_id of ['', 'missing']) {
    writeFileSync(library, JSON.stringify({ default_id, templates: [prior] }));
    assert.equal((await load()).default_room_template_id, 'legacy');
    assert.equal(JSON.parse(readFileSync(library, 'utf8')).default_id, 'legacy');
  }
  const restored = room_templates_command(f.home, { action: 'delete', id: prior.id });
  assert.deepEqual({ default_id: restored.default_id, templates: restored.templates }, builtin_room_templates());
  // Deleting the current default under a restricted guard skips ineligible templates to promote an allowed one.
  const restricted_only = { id: 'restricted-only', name: 'Restricted', members: [{ name: 'Codex', mode: 'cli', project_access: 'full' }] };
  const safe_fallback = { id: 'safe-fallback', name: 'Safe', members: [] };
  const current_default = { id: 'current-default', name: 'Current', members: [] };
  writeFileSync(library, JSON.stringify({ default_id: current_default.id, templates: [restricted_only, current_default, safe_fallback] }));
  const promoted = room_templates_command(f.home, { action: 'delete', id: current_default.id }, template => {
    if (template.members.some(member => member.project_access === 'full')) throw new Error('full forbidden');
  });
  assert.equal(promoted.default_id, safe_fallback.id);
  // Malformed member entries inside a syntactically valid store fail validation and fall back safely to built-in defaults.
  writeFileSync(library, JSON.stringify({ default_id: 'bad', templates: [{ id: 'bad', name: 'Bad', members: [null] }] }));
  assert.throws(() => read_room_templates(f.home), /房间模板字段无效|Invalid room template field/);
  assert.deepEqual(default_room_template(f.home), builtin_room_templates().templates[0]);
  writeFileSync(library, JSON.stringify({ default_id: '', templates: [] }));
  assert.deepEqual((await load()).room_templates, builtin_room_templates().templates);
});

test('entry members cannot read room templates through settings or the dedicated route', async t => {
  const key = 'ab'.repeat(32);
  const f = await fixture(t, true, key);
  const proof = createHmac('sha256', Buffer.from(key, 'hex')).update('browser|site').digest('hex');
  const headers = { 'X-CoDiscuss-Local': '1', Cookie: `codiscuss_site_${new URL(f.site).port}=${proof}` };
  const save = await request(f.site, '/api/local/templates', { action: 'save', name: 'Private', template: { members: [] }, set_default: true }, headers);
  assert.equal(save.status, 200, save.body.error);
  const member = { ...headers, 'X-Discussion-Token': randomUUID() };
  const settings = await request(f.site, '/api/local/settings', undefined, member);
  assert.equal(settings.status, 200);
  assert.equal(Object.hasOwn(settings.body, 'room_templates'), false);
  assert.equal(Object.hasOwn(settings.body, 'default_room_template_id'), false);
  assert.equal((await request(f.site, '/api/local/templates', undefined, member)).status, 403);
  writeFileSync(join(f.home, 'room-templates.json'), '{bad');
  assert.equal((await request(f.site, '/api/local/settings', undefined, headers)).status, 200);
  assert.notEqual((await request(f.site, '/api/local/templates', undefined, headers)).status, 200);
});

test('preset_order persists through local and remote settings and rejects duplicates or malformed entries', async t => {
  const f = await fixture(t);
  const preset_order = ['global:Codex-review', 'project:0123456789abcdef:Claude-arch'];
  const saved = await request(f.site, '/api/local/settings', { create_preferences: { preset_order } }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(saved.status, 200, saved.body.error);
  assert.deepEqual(launch_settings(f.home).create_preferences.preset_order, preset_order);
  const remote = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify({ create_preferences: { preset_order: [...preset_order].reverse() } }), encoding: 'utf8',
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.deepEqual(JSON.parse(remote.stdout).create_preferences.preset_order, [...preset_order].reverse());
  for (const invalid of [{ preset_order: ['global:dup', 'global:dup'] }, { preset_order: 'global:one' }, { preset_order: [123] }]) {
    assert.throws(() => save_launch_settings(f.home, { create_preferences: invalid }), /建房偏好字段无效/);
  }
});

test('LibreOffice already on PATH keeps the original search order and environment', t => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-office-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, process.platform === 'win32' ? 'soffice.exe' : 'soffice');
  writeFileSync(executable, '', { mode: 0o755 });
  const env = { PATH: [join(directory, 'first'), directory].join(delimiter) };
  assert.equal(find_soffice(env), executable);
  assert.equal(soffice_env(env, () => assert.fail('unexpected system lookup')), env);
});

test('LibreOffice missing has no effect and a system installation is appended', () => {
  const env = { PATH: join(tmpdir(), 'other-tools'), CODISCUSS_SOFFICE: process.execPath };
  assert.equal(soffice_env(env, () => ''), env);
  const executable = join(tmpdir(), 'office', 'soffice');
  assert.deepEqual(soffice_env(env, () => executable), { ...env, PATH: env.PATH + delimiter + dirname(executable) });
});

test('LibreOffice merges both Windows PATH keys in child process precedence order', { skip: process.platform !== 'win32' }, () => {
  const env = { Path: 'C:/secondary', PATH: 'C:/primary', TEMP: 'temp' };
  assert.deepEqual(soffice_env(env, () => ''), { PATH: 'C:/primary;C:/secondary', TEMP: 'temp' });
});

test('project write access is per launch, defaults to read and can differ per participant', async t => {
  const f = await fixture(t);
  assert.throws(() => save_launch_settings(f.home, { participants: { Codex: { ...f.input.participants.Codex, project_access: 'write' } } }), /不能保存房间或会话/);
  const preview = input => launch_discussion(f.home, { ...f.input, cwd: f.directory, ...input }, { dry_run: true });
  assert.equal((await preview({})).participants.Codex.project_access, 'read');
  const mixed = await preview({ project_access: 'write', participants: { ...f.input.participants, Claude: { ...f.input.participants.Claude, project_access: 'read' } } });
  assert.equal(mixed.participants.Codex.project_access, 'write'); assert.equal(mixed.participants.Claude.project_access, 'read');
  const inherited = await preview({ project_access: 'write', participants: { ...f.input.participants, Claude: { ...f.input.participants.Claude, project_access: '' } } });
  assert.equal(inherited.participants.Claude.project_access, 'write');
  await assert.rejects(preview({ project_access: 'admin' }), /read、write、auto 或 full/);
});

for (const legacy of [false, true]) test(`a ${legacy ? 'legacy' : 'current'} interrupted launch pins defaults and rejects changed explicit requests`, async t => {
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: { ...f.input.participants, Codex: { ...f.input.participants.Codex, cwd: f.directory } } });
  const { participants, ...input } = f.input;
  await assert.rejects(launch_discussion(f.home, input, { start_service: async () => { throw new Error('service interrupted'); } }), /service interrupted/);
  if (legacy) {
    const journal = join(f.home, 'launches', readdirSync(join(f.home, 'launches'))[0], 'launch.json');
    const record = JSON.parse(readFileSync(journal, 'utf8'));
    for (const field of ['config', 'minutes', 'room_id', 'request_signature']) delete record[field];
    writeFileSync(journal, JSON.stringify(record));
  }
  save_launch_settings(f.home, { participants: { ...participants, Codex: { ...participants.Codex, cwd: f.home } } });
  const resumed = await launch_discussion(f.home, input, f.options);
  assert.equal(load_config(resumed.config_path).participants.Codex.cwd, f.directory);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 1);
  await assert.rejects(launch_discussion(f.home, { ...input, participants: { Codex: { cwd: f.home } } }, f.options), /原请求不同/);
  const fresh = await launch_discussion(f.home, { ...input, room: { ...input.room, submission_id: randomUUID() } }, f.options);
  assert.equal(load_config(fresh.config_path).participants.Codex.cwd, f.home);
});

for (const entry of ['web', 'conversation']) test(`${entry} rejects incorrect control credentials before state changes and permits correction`, async t => {
  const f = await fixture(t);
  const token = randomUUID();
  const created = await request(f.site, '/api/rooms', { title: f.input.room.title, goal: f.input.room.title, mode: 'free',
    submission_id: randomUUID(), members: ['Codex', 'Claude'].map(name => ({ name, access: 'runner', token: randomUUID() })) },
  { 'X-Discussion-Token': token });
  const input = { site: f.site, room_id: created.body.id, entry, participants: f.input.participants,
    current_session_id: 'actual-host-session', token: randomUUID() };
  await assert.rejects(launch_discussion(f.home, input, f.options), /403/);
  assert.equal(existsSync(f.home), false, 'failed authorization must not persist a poisoned journal');
  assert.equal(f.starts.length, 0);
  const result = await launch_discussion(f.home, { ...input, token }, f.options);
  assert.equal(result.status, 'free');
  assert.equal(load_config(result.config_path).token, token);
});

test('missing software, current identity or invalid limits fail before creating rooms or starting a service', async t => {
  const f = await fixture(t);
  await assert.rejects(launch_discussion(f.home, { ...f.input, participants: {} }, f.options), /请配置 Codex/);
  await assert.rejects(launch_discussion(f.home, { ...f.input, entry: 'conversation' }, f.options), /current_session_id/);
  for (const minutes of [-1, 1441, 'invalid']) {
    await assert.rejects(launch_discussion(f.home, { ...f.input, minutes }, f.options), /总时长/);
  }
  await assert.rejects(launch_discussion(f.home, { ...f.input, cwd: './project' }, f.options), /绝对路径/);
  await assert.rejects(launch_discussion(f.home, { ...f.input, participants: { ...f.input.participants, Codex: { adapter: 'codex_cli', executable: f.directory } } }, f.options), /可执行文件/);
  await assert.rejects(launch_discussion(f.home, { ...f.input, participants: { ...f.input.participants, Claude: { adapter: 'claude', executable: join(f.directory, 'missing.exe') } } }, f.options), /可执行文件/);
  for (const model of ['-o evil', 'gpt 5', '--config=x']) {
    await assert.rejects(launch_discussion(f.home, { ...f.input, participants: { ...f.input.participants, Codex: { adapter: 'codex_cli', executable: process.execPath, model } } }, f.options), /model 只能是模型名称/);
  }
  await assert.rejects(launch_discussion(f.home, { ...f.input, participants: { ...f.input.participants, Codex: { adapter: 'codex_cli', executable: process.execPath, effort: 'turbo' } } }, f.options), /effort 只能是 low/);
  await assert.rejects(launch_discussion(f.home, { ...f.input, participants: { ...f.input.participants, Claude: { adapter: 'claude', executable: process.execPath, effort: 'ultra' } } }, f.options), /effort 只能是 low/);
  const agy = { adapter: 'antigravity_cli', executable: process.execPath };
  const agy_room = { ...f.input.room, host: 'Antigravity', experts: { Antigravity: 'cli', Claude: 'cli' } };
  await assert.rejects(launch_discussion(f.home, { ...f.input, room: agy_room, entry: 'conversation', current_session_id: 'agy-chat',
    participants: { ...f.input.participants, Antigravity: agy } }, f.options), /Antigravity CLI 不能绑定已有会话/);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 0);
  assert.equal(f.starts.length, 0);
});

test('the public CLI reads UTF-8 launch files and dry-run never starts a service or creates a room', async t => {
  const f = await fixture(t);
  const path = join(f.directory, '启动草稿.json');
  writeFileSync(path, '\uFEFF' + JSON.stringify(f.input));
  const result = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'start', '--file', path, '--dry-run'],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: f.home } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).dry_run, true);
  assert.equal(existsSync(f.home), false);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 0);
});

test('web entry creates, registers and starts once; the service dispatches the host and duplicate clicks reuse the receipt', async t => {
  const f = await fixture(t);
  const first = await launch_discussion(f.home, f.input, f.options);
  const second = await launch_discussion(f.home, f.input, f.options);
  assert.equal(first.room.id, second.room.id);
  assert.equal(first.status, 'active');
  assert.equal(first.current_task, null);
  assert.equal(read_registry(f.home).length, 1);
  assert.equal(f.starts.length, 1);
  const config = load_config(first.config_path);
  assert.ok(!JSON.stringify(first).includes(config.token));
  const store = new DiscussionStore(config.directory);
  try {
    const calls = [];
    const runner = new FreeRoomRunner(config, store, async (_, binding, task) => {
      calls.push(task.participant); return { status: 'accepted', session_id: 'web-host' };
    });
    await runner.tick();
    await runner.tick();
    assert.deepEqual(calls, ['Codex']);
  } finally { store.close(); }
  await assert.rejects(launch_discussion(f.home, { ...f.input, minutes: 10 }, f.options), /原请求不同/);
});

test('conversation entry reserves the host request for the real current session and uses the normal execution path', async t => {
  const f = await fixture(t);
  const result = await launch_discussion(f.home, { ...f.input, entry: 'conversation', current_session_id: 'current-real-session' }, f.options);
  const config = load_config(result.config_path);
  const access = JSON.parse(readFileSync(result.current_task.access_file, 'utf8'));
  const task = JSON.parse(readFileSync(result.current_task.task_file, 'utf8'));
  // 必 10: the member drafts in its own folder inside the room's.
  assert.equal(dirname(task.draft_directory), config.draft_directory);
  assert.ok(task.draft_directory.startsWith(join(f.home, 'drafts')));
  assert.ok(!task.draft_directory.startsWith(config.directory));
  assert.equal(access.session_id, 'current-real-session');
  assert.equal(config.participants.Codex.session_id, access.session_id);
  assert.equal(task.execution_id, result.current_task.execution_id);
  assert.equal(task.access_file, result.current_task.access_file);
  assert.equal(task.access_env, undefined);
  assert.ok(!JSON.stringify(result).includes(access.token));
  const execution = await api(config, `/executions/${result.current_task.execution_id}`);
  assert.equal(execution.status, 'dispatched');
  assert.equal(execution.requests[0].purpose, 'discuss_host');
  assert.equal(execution.requests[0].session_id, result.room.session.id);
  const delivered = [];
  const store = new DiscussionStore(config.directory);
  try {
    const runner = new FreeRoomRunner(config, store, async (_, binding, task_info) => {
      delivered.push(task_info.participant); return { status: 'accepted', session_id: 'expert-session' };
    });
    await runner.tick();
    assert.deepEqual(delivered, [], 'the current conversation already owns the reserved host execution');
    await api(config, '/messages', { author: 'Codex', text: '我会先请专家独立陈述。', source: 'cli',
      execution_id: result.current_task.execution_id, submission_id: randomUUID() }, access.token);
    const roster = await api(config, '/turns/roster', undefined, access.token);
    await api(config, '/turns', { actor: 'Codex', roster: roster.revision, expert: 'Claude', question: '请给出独立观点',
      submission_id: randomUUID() }, access.token);
    await runner.tick();
    assert.deepEqual(delivered, ['Claude']);
    assert.equal(store.binding('Codex').session_id, 'current-real-session');
  } finally { store.close(); }
});

test('a restart after the website accepted session start reconciles the same session instead of starting again', async t => {
  const f = await fixture(t);
  const first = await launch_discussion(f.home, f.input, f.options);
  const journal_path = join(dirname(first.config_path), 'launch.json');
  const journal = JSON.parse(readFileSync(journal_path, 'utf8'));
  assert.equal(journal.start_submission_id, (await api(load_config(first.config_path), '/discussion')).session.start_submission_id);
  assert.equal(journal.start_request.submission_id, journal.start_submission_id);
  delete journal.session_id;
  journal.start_pending = true;
  delete journal.finished;
  writeFileSync(journal_path, JSON.stringify(journal));
  const next = await launch_discussion(f.home, f.input, f.options);
  assert.equal(next.room.session.id, first.room.session.id);
  assert.equal((await api(load_config(first.config_path), '/inbox')).members.flatMap(item => item.pending)
    .filter(item => item.purpose === 'discuss_host').length, 1);
  const config = load_config(first.config_path);
  const current = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'pause', revision: current.revision });
  const paused = await launch_discussion(f.home, f.input, f.options);
  await assert.rejects(launch_discussion(f.home, { site: f.site, entry: 'web', room_id: first.room.id,
    access_file: first.config_path, participants: f.input.participants }, f.options), /另一份接入配置/);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.room.session.id, first.room.session.id);
});

test('a lost start response resolves its original concluded session instead of claiming a newer one', async t => {
  const f = await fixture(t);
  const first = await launch_discussion(f.home, f.input, f.options);
  const journal_path = join(dirname(first.config_path), 'launch.json');
  const journal = JSON.parse(readFileSync(journal_path, 'utf8'));
  const config = load_config(first.config_path);
  let state = await api(config, '/discussion');
  await api(config, '/discussion', { action: 'end', revision: state.revision });
  state = await api(config, '/discussion');
  const newer = await api(config, '/discussion', { action: 'start', revision: state.revision,
    submission_id: randomUUID(), goal: '后来开启的新讨论', limits: journal.start_request.limits });
  delete journal.session_id;
  delete journal.finished;
  journal.start_pending = true;
  writeFileSync(journal_path, JSON.stringify(journal));

  await assert.rejects(launch_discussion(f.home, f.input, f.options), /本次讨论已暂停或结束/);
  assert.equal((await api(config, '/discussion')).session.id, newer.session.id);
  assert.equal(JSON.parse(readFileSync(journal_path, 'utf8')).session_id, first.room.session.id);
});

test('a concurrent start with another submission id cannot be mistaken for this launch', async t => {
  const f = await fixture(t);
  const first = await launch_discussion(f.home, f.input, f.options);
  const journal_path = join(dirname(first.config_path), 'launch.json');
  const journal = JSON.parse(readFileSync(journal_path, 'utf8'));
  const competing_id = randomUUID();
  delete journal.session_id;
  delete journal.finished;
  journal.start_pending = true;
  journal.start_submission_id = competing_id;
  journal.start_request = { ...journal.start_request, submission_id: competing_id };
  writeFileSync(journal_path, JSON.stringify(journal));

  await assert.rejects(launch_discussion(f.home, f.input, f.options), /409/);
  assert.equal((await api(load_config(first.config_path), '/discussion')).session.id, first.room.session.id);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(journal_path, 'utf8')), 'session_id'), false);
});

test('local configuration bridge requires opt-in, loopback Host, same origin and a custom request header', async t => {
  const f = await fixture(t);
  const headers = { 'X-CoDiscuss-Local': '1', Origin: f.site };
  assert.equal((await request(f.site, '/api/local/settings')).status, 403);
  assert.equal((await request(f.site, '/api/local/settings', undefined, { ...headers, Origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await request(f.site, '/api/local/settings', undefined, { ...headers, Host: 'unrelated.example' })).status, 403);
  assert.equal((await request(f.site, '/api/local/settings', undefined, { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const saved = await request(f.site, '/api/local/settings', { participants: f.input.participants }, headers);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await request(f.site, '/api/local/settings', undefined, headers)).body.participants.Codex.adapter, 'codex_cli');
  assert.equal((await request(f.site, '/api/local/models', { adapter: 'codex' })).status, 403);
  const models = await request(f.site, '/api/local/models', { adapter: 'codex' }, headers);
  assert.equal(models.status, 200); assert.equal(models.body.source, 'original-software');
  assert.deepEqual(models.body.models, []);
  const invalid = await request(f.site, '/api/local/launch', { room: f.input.room, participants: { Codex: { adapter: 'unsupported' } } }, headers);
  assert.equal(invalid.status, 400);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 0);
});

test('ordinary website hosting keeps machine configuration and process launch unavailable', async t => {
  const f = await fixture(t, false);
  const result = await request(f.site, '/api/local/settings', undefined, { 'X-CoDiscuss-Local': '1' });
  assert.equal(result.status, 404);
  assert.equal(existsSync(f.home), false);
});

test('web partial-failure receipts preserve the original room and require its browser credential', async t => {
  const f = await fixture(t);
  const input = { ...f.input, token: randomUUID() };
  const headers = { 'X-CoDiscuss-Local': '1', Origin: f.site };
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, 'runner.lock'), String(process.pid));
  const failed = await request(f.site, '/api/local/launch', input, headers);
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.launch.stage, 'created');
  const room_id = failed.body.launch.room_id;
  assert.ok(room_id);
  assert.ok(!JSON.stringify(failed.body).includes(input.token));
  assert.ok(!JSON.stringify(failed.body.launch).includes('config'));
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 1);
  assert.equal(read_registry(f.home).length, 0);
  const journal_path = join(f.home, 'launches', readdirSync(join(f.home, 'launches'))[0], 'launch.json');
  const original = readFileSync(journal_path, 'utf8');
  for (const token of [undefined, randomUUID()]) {
    const denied = await request(f.site, '/api/local/launch', { ...input, token }, headers);
    assert.equal(denied.status, 400);
    assert.equal(denied.body.launch.room_id, undefined);
    assert.equal(readFileSync(journal_path, 'utf8'), original);
  }
  writeFileSync(join(f.home, 'status.json'), JSON.stringify({ pid: process.pid, updated_at: Date.now(), ready: true }));
  const replies = await Promise.all([request(f.site, '/api/local/launch', input, headers), request(f.site, '/api/local/launch', input, headers)]);
  assert.ok(replies.some(reply => reply.status === 200));
  const replay = await request(f.site, '/api/local/launch', input, headers);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.room.id, room_id);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 1);
  assert.deepEqual(read_registry(f.home), [replay.body.config_path]);
  const config = load_config(replay.body.config_path);
  assert.equal((await api(config, '/inbox')).members.flatMap(item => item.pending).filter(item => item.purpose === 'discuss_host').length, 1);
});

/** Exit a separate launcher at a real persistence or HTTP boundary, without a model process. */
function interrupted_launcher(f, input, boundary) {
  const input_path = join(f.directory, 'interrupted-input.json');
  writeFileSync(input_path, JSON.stringify(input));
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const boundary = process.argv[3];
    const crash = () => { fs.writeFileSync(process.argv[2] + '.crashed', boundary); process.kill(process.pid, 'SIGKILL'); };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      const path = String(to);
      const value = JSON.parse(fs.readFileSync(to, 'utf8'));
      if ((boundary === 'prepared' && path.endsWith('launch.json') && !value.room_id)
        || (boundary === 'configured' && path.endsWith('config.json'))
        || (boundary === 'task' && path.endsWith('.task.json'))
        || (boundary === 'registered' && path.endsWith('rooms.json'))
        || (boundary === 'finished' && path.endsWith('launch.json') && value.finished)) crash();
    };
    syncBuiltinESMExports();
    const original_fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await original_fetch(url, options);
      const action = options?.body && JSON.parse(options.body).action;
      if (response.ok && ((boundary === 'created' && String(url).endsWith('/api/rooms') && options.method === 'POST')
        || (boundary === 'started' && String(url).endsWith('/discussion') && action === 'start')
        || (boundary === 'reserved' && String(url).endsWith('/executions') && options.method === 'POST'))) crash();
      return response;
    };
    const { launch_discussion } = await import(process.argv[4]);
    const receipt = await launch_discussion(process.argv[1], JSON.parse(fs.readFileSync(process.argv[2], 'utf8')),
      { start_service: async () => ({ running: true }) });
    process.stdout.write(JSON.stringify(receipt));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, f.home, input_path, boundary,
    pathToFileURL(join(ROOT, 'runner/discussion_launch.mjs')).href], { encoding: 'utf8', windowsHide: true });
}

for (const entry of ['web', 'conversation']) test(`${entry} survives process death at each launch boundary without duplicate work`, async t => {
  const boundaries = ['prepared', 'created', 'configured', 'started', ...(entry === 'conversation' ? ['reserved', 'task'] : []), 'registered', 'finished'];
  for (const boundary of boundaries) await t.test(boundary, async subtest => {
    const f = await fixture(subtest);
    const input = { ...f.input, entry, current_session_id: 'original-host' };
    const interrupted = interrupted_launcher(f, input, boundary);
    assert.notEqual(interrupted.status, 0);
    assert.equal(readFileSync(join(f.directory, 'interrupted-input.json.crashed'), 'utf8'), boundary);
    const recovered = interrupted_launcher(f, input, 'recover');
    assert.equal(recovered.status, 0, recovered.stderr);
    const receipt = JSON.parse(recovered.stdout);
    const config = load_config(receipt.config_path);
    assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 1);
    assert.deepEqual(read_registry(f.home), [receipt.config_path]);
    const inbox = await api(config, '/inbox');
    assert.equal(inbox.members.flatMap(item => item.pending).filter(item => item.purpose === 'discuss_host').length,
      entry === 'conversation' ? 0 : 1);
    assert.equal(inbox.executions.length, entry === 'conversation' ? 1 : 0);
    if (entry === 'conversation') {
      const active_execution = await api(config, `/executions/${inbox.executions[0].id}`);
      assert.equal(active_execution.requests[0].session_id, receipt.room.session.id);
    }
    const store = new DiscussionStore(config.directory);
    try {
      let deliveries = 0;
      const runner = new FreeRoomRunner(config, store, async () => { deliveries++; return { status: 'accepted', session_id: 'created-host' }; });
      await runner.tick();
      await runner.tick();
      assert.equal(deliveries, entry === 'conversation' ? 0 : 1);
      if (entry === 'web') assert.equal((await api(config, '/inbox')).executions.length, 1);
      assert.equal(store.binding('Codex').session_id, entry === 'conversation' ? 'original-host' : 'created-host');
      assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { store.close(); }
    const current = await api(config, '/discussion');
    const paused = await api(config, '/discussion', { action: 'pause', revision: current.revision });
    const replayed = interrupted_launcher(f, input, 'recover');
    assert.equal(replayed.status, 0, replayed.stderr);
    assert.equal(JSON.parse(replayed.stdout).status, 'paused');
    assert.equal(JSON.parse(replayed.stdout).room.session.id, paused.session.id);
    assert.equal((await api(config, '/inbox')).executions.length, 0);
  });
});

test('a free room launches without a run, and a user message reaches its member through the service', async t => {
  const f = await fixture(t);
  const input = { site: f.site, entry: 'web', participants: f.input.participants, token: randomUUID() + randomUUID(),
    room: { title: '自由单聊', goal: '遥控 Claude', mode: 'free', members: ['Claude'], submission_id: randomUUID() } };
  const first = await launch_discussion(f.home, input, f.options);
  const again = await launch_discussion(f.home, input, f.options);
  assert.equal(first.room.id, again.room.id);
  assert.equal(first.status, 'free');
  assert.deepEqual(first.room.free.members.map(member => member.name), ['Claude']);
  const config = load_config(first.config_path);
  assert.equal(config.mode, 'free');
  assert.ok(!JSON.stringify(first).includes(config.members.Claude.token));
  const path = `/api/rooms/${config.room}`;
  assert.equal((await request(f.site, `${path}/messages`, { author: '用户', text: '改标题', submission_id: randomUUID() })).status, 201);
  const delivered = [];
  const service = new DiscussionService(f.home, (current, store) => new FreeRoomRunner(current, store,
    async (_, binding, task) => { delivered.push(task); return { status: 'accepted', session_id: 'claude-free' }; }));
  let room;
  try {
    await service.tick();
    assert.equal(delivered.length, 1);
    const task = JSON.parse(readFileSync(delivered[0].task_path, 'utf8'));
    const access = JSON.parse(readFileSync(delivered[0].access_path, 'utf8'));
    const answered = await request(f.site, `${path}/messages`, { author: 'Claude', text: '已改', source: 'cli',
      execution_id: task.execution_id, submission_id: randomUUID() }, { 'X-Discussion-Token': access.token });
    assert.equal(answered.status, 201);
    await service.tick();
    room = (await request(f.site, path)).body;
  } finally { await service.close(); }
  assert.deepEqual(room.free.requests.map(item => item.status), ['completed']);
  assert.equal(delivered.length, 1);
});

test('workflow library commands keep the local and relayed boundaries, including preview before saving', async t => {
  const f = await fixture(t);
  const { relayed_command } = await import('../runner/remote_launch.mjs');
  const headers = { 'X-CoDiscuss-Local': '1' }, workflow = { id: 'shared', label: '共享做法', skill: '先明确目标', agents: [] };
  const local = await request(f.site, '/api/local/workflows', { action: 'save', workflow }, headers);
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal((await request(f.site, '/api/local/workflows', { action: 'list' }, headers)).body.workflows[0].id, 'shared');
  const command = relayed_command(f.site, 'workflows', { action: 'get', id: 'shared', site: 'https://wrong.test', access_file: 'ignored' });
  assert.equal(command.input.site, f.site);
  assert.equal(command.input.access_file, undefined);
  assert.equal(relayed_command(f.site, 'room-workflow', { action: 'disable', room_id: 'one' }).input.site, f.site);
  assert.throws(() => relayed_command(f.site, 'workflows', { action: 'preview', folder: 'private-folder' }), /zip 或文件夹/);
  const parts = ['<!-- workflow-part: 1/1 id: imported -->\n<!-- workflow-file: SKILL.md -->\n---\nname: imported\n---\n导入做法'];
  const preview = relayed_command(f.site, 'workflows', { action: 'preview', parts });
  assert.equal((await request(f.site, '/api/local/workflows', preview.input, headers)).body.id, 'imported');
  assert.deepEqual((await request(f.site, '/api/local/workflows', { action: 'list' }, headers)).body.workflows.map(item => item.id), ['shared']);
});

test('room cards preserve member text and portable settings without removed members, credentials or paths', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  const prompt = '保留原文。\n第二行含 "引号"。';
  const participants = {
    'Codex-role': { ...f.input.participants.Codex, system_prompt: prompt, project_access: 'read', model: 'saved-model', effort: 'high' },
    'Claude-ROLE': { ...f.input.participants.Claude, system_prompt: '复核事实。' },
    Claude: f.input.participants.Claude,
  };
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', token, participants,
    room: { title: '卡片导出', mode: 'free', host: 'Codex-role', members: Object.keys(participants), submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path);
  await api(config, '/labels', { labels: { 'Codex-role': '执笔', 'Claude-ROLE': '审稿' } });
  await api(config, '/descriptions', { descriptions: { 'Codex-role': '按骨架写正文', 'Claude-ROLE': '核对事实' } });
  const member = (await api(config, '')).free.members.find(item => item.name === 'Claude');
  await api(config, `/members/${member.id}`, { action: 'remove' });
  const result = await request(f.site, '/api/local/workflows', { action: 'room-cards', room_id: config.room }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.cards.length, 2);
  const writer = result.body.cards.find(card => card.name === 'Codex-role');
  assert.deepEqual(writer, { card: 'role', name: 'Codex-role', label: '执笔', description: '按骨架写正文',
    system_prompt: prompt, project_access: 'read', model: 'saved-model', effort: 'high' });
  assert.equal(new Set(result.body.cards.map(card => card.card.toLowerCase())).size, 2);
  const saved = save_workflow(f.home, { id: 'room-export', label: '房间导出', skill: '先写再审。', agents: result.body.cards }, validate_preset, REPLACE);
  assert.equal(saved.agents.find(card => card.name === writer.name).system_prompt, prompt);
  for (const card of result.body.cards) assert.ok(Object.keys(card).every(key =>
    ['card', 'name', 'label', 'description', 'system_prompt', 'project_access', 'model', 'effort'].includes(key)));
  assert.doesNotMatch(JSON.stringify(result.body), new RegExp(token));
});

test('outside a room a workflow folder is checked without saving, then saved with the access its cards declare', t => {
  const home = mkdtempSync(join(tmpdir(), 'workflow-check-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, 'draft', 'serial');
  mkdirSync(join(folder, 'agents'), { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: serial\nlabel: 连载\n---\n先写再审。\n');
  writeFileSync(join(folder, 'agents', 'writer.md'), '---\nname: writer\nplatform: Claude\nproject_access: write\n---\n写。\n');
  const checked = check_or_save_workflow(home, { dir: folder });
  assert.equal(checked.agents[0].project_access, 'write');
  assert.equal(list_workflows(home).length, 0);
  check_or_save_workflow(home, { dir: folder }, true);
  assert.equal(get_workflow(home, 'serial').agents[0].project_access, 'write');
  writeFileSync(join(folder, 'agents', 'writer.md'), '---\nname: writer\nplatform: Gemini\n---\n写。\n');
  assert.throws(() => check_or_save_workflow(home, { dir: folder }, true), /writer/);
  assert.equal(get_workflow(home, 'serial').agents[0].name, 'Claude-writer');
});

test('only the host of a room whose owner allowed it adopts a workflow, inviting its cards at their declared access', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token,
    room: { title: '主持人自建', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path), input = { site: f.site, room_id: launched.room.id, token };
  const access = (name, member_token) => {
    const path = join(f.directory, `${name}.access.json`);
    writeFileSync(path, JSON.stringify({ site: f.site, room: config.room, member: name, token: member_token }));
    return path;
  };
  const host_access = access('Codex', config.members.Codex.token);
  const draft = join(f.directory, 'draft.md');
  writeFileSync(draft, '<!-- workflow-part: 1/1 id: serial -->\n<!-- workflow-file: SKILL.md -->\n---\nname: serial\nlabel: 连载\n---\n先写再审。\n'
    + '<!-- workflow-file: agents/writer.md -->\n---\nname: Claude-writer\nlabel: 写手\nproject_access: write\n---\n按任务书写。\n');
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, draft_file: draft }), /主持人权限/);
  assert.equal(list_workflows(f.home).length, 0);
  // Another paired device, already unlocked for the day, may grant it too.
  const granted = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'room-workflow', '--remote', '--stdin'], {
    input: JSON.stringify({ site: f.site, room_id: config.room, token: config.token, action: 'host', allowed: true }), encoding: 'utf8',
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(granted.status, 0, granted.stderr);
  assert.equal(load_config(launched.config_path).host_workflows, true);
  const changed = await request(f.site, '/api/local/room-member-model', { room_id: config.room, name: 'Codex', model: 'local-model', effort: '' }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(load_config(launched.config_path).participants.Codex.model, 'local-model');
  await assert.rejects(adopt_workflow(f.home, { access_file: access('Other', randomUUID() + randomUUID()), draft_file: draft }), /只有本房间的主持人/);
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, draft_file: draft }), /(?:上限为 |access up to )read.*Claude-writer \(write\)/);
  assert.equal(list_workflows(f.home).length, 0);
  const set_level = (name, project_access, adapter) => {
    const current = load_config(launched.config_path);
    Object.assign(current.participants[name], { project_access, ...(adapter ? { adapter } : {}),
      ...(adapter === 'codex' ? { source_thread_id: 'fixture-thread' } : {}) });
    writeFileSync(launched.config_path, JSON.stringify(current));
  };
  set_level('Codex', 'write');
  const adopted = await adopt_workflow(f.home, { access_file: host_access, draft_file: draft });
  assert.deepEqual(adopted.members, { writer: 'Claude-writer' });
  assert.equal(get_workflow(f.home, 'serial').agents[0].project_access, 'write');
  const saved = load_config(launched.config_path);
  assert.deepEqual(saved.workflow, { id: 'serial', enabled: true, members: { writer: 'Claude-writer' } });
  assert.equal(saved.participants['Claude-writer'].project_access, 'write');
  // Taking over another member's access (a new host from the previous one) raises it and says so; a second time changes nothing.
  set_level('Codex', 'read');
  const inherit = (name = 'Codex', source = 'Claude-writer') => request(f.site, '/api/local/room-member-access',
    { room_id: config.room, name, inherit_from: source }, { 'X-CoDiscuss-Local': '1' });
  const raised = await inherit();
  assert.deepEqual([raised.status, raised.body.changed, raised.body.project_access], [200, true, 'write'], JSON.stringify(raised.body));
  assert.equal(load_config(launched.config_path).participants.Codex.project_access, 'write');
  assert.deepEqual((await inherit()).body, { room_id: config.room, member: 'Codex', changed: false });
  for (const [project_access, adapter] of [['own', 'claude'], ['read', 'codex']]) {
    set_level('Claude-writer', project_access, adapter);
    assert.deepEqual((await inherit()).body, { room_id: config.room, member: 'Codex', changed: false, reason: 'unmanaged_source', project_access: 'write' });
    assert.deepEqual((await inherit('Claude-writer', 'Codex')).body, { room_id: config.room, member: 'Claude-writer', changed: false });
    set_level('Codex', 'full');
    assert.deepEqual((await inherit()).body, { room_id: config.room, member: 'Codex', changed: false });
    set_level('Codex', 'write');
  }
  assert.deepEqual((await inherit('Codex', 'Manual')).body, { room_id: config.room, member: 'Codex', changed: false, reason: 'unmanaged_source', project_access: 'write' });
  set_level('Claude-writer', 'write', 'claude');
  const with_project = readFileSync(launched.config_path, 'utf8');
  const without_project = JSON.parse(with_project);
  delete without_project.cwd;
  delete without_project.participants.Codex.cwd;
  without_project.participants.Codex.project_access = 'read';
  writeFileSync(launched.config_path, JSON.stringify(without_project));
  assert.deepEqual((await inherit()).body, { room_id: config.room, member: 'Codex', changed: false });
  writeFileSync(launched.config_path, with_project);
  const room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === 'Claude-writer').status, 'active');
  assert.equal(room.labels['Claude-writer'], '写手');
  // The same ID again updates the workflow in place and keeps the present member.
  writeFileSync(draft, readFileSync(draft, 'utf8').replace('先写再审。', '先写，再审，再改。'));
  assert.deepEqual((await adopt_workflow(f.home, { access_file: host_access, draft_file: draft })).members, { writer: 'Claude-writer' });
  assert.equal(get_workflow(f.home, 'serial').skill, '先写，再审，再改。');
  assert.equal((await api(config, '')).free.members.length, 2);
  set_level('Codex', 'read');
  assert.deepEqual((await adopt_workflow(f.home, { access_file: host_access, draft_file: draft })).members, { writer: 'Claude-writer' });
  const original_workflow = get_workflow(f.home, 'serial');
  const original_binding = load_config(launched.config_path).workflow;
  const original_roster = (await api(config, '')).free.members;
  writeFileSync(draft, readFileSync(draft, 'utf8').replace('project_access: write', 'project_access: full'));
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, draft_file: draft }), /(?:上限为 |access up to )read.*writer \/ Claude-writer \(full\)/);
  assert.deepEqual(get_workflow(f.home, 'serial'), original_workflow);
  assert.deepEqual(load_config(launched.config_path).workflow, original_binding);
  assert.deepEqual((await api(config, '')).free.members, original_roster);
  set_level('Codex', 'write');
  // A workflow already in the library is enabled by its ID, left unchanged there, and its cards join at their declared access.
  save_workflow(f.home, { id: 'review', label: '评审', skill: '逐段审。', agents: [{ card: 'checker', name: 'Claude-checker', project_access: 'full' }] }, validate_preset, REPLACE);
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, draft_file: draft, workflow_id: 'review' }), /之一/);
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, workflow_id: 'review' }), /(?:上限为 |access up to )write.*Claude-checker \(full\)/);
  set_level('Codex', 'full');
  const enabled = await adopt_workflow(f.home, { access_file: host_access, workflow_id: 'review' });
  assert.deepEqual(enabled.members, { checker: 'Claude-checker' });
  assert.match(enabled.skill_path, /review[\\/]SKILL\.md$/);
  assert.equal(get_workflow(f.home, 'review').agents[0].project_access, 'full');
  const switched = load_config(launched.config_path);
  assert.equal(switched.workflow.id, 'review');
  assert.equal(switched.participants['Claude-checker'].project_access, 'full');
  // A card on a platform without local software joins on its official API once a key for that root is saved here.
  save_workflow(f.home, { id: 'ledger', label: '记账', skill: '定稿后记账。', agents: [{ card: 'inventory', name: 'DeepSeek-inventory', project_access: 'full', effort: 'high' }] }, validate_preset, REPLACE);
  await assert.rejects(adopt_workflow(f.home, { access_file: host_access, workflow_id: 'ledger' }), /DeepSeek-inventory/);
  const { api_key_ref } = save_api_key(f.home, { base_url: API_PROVIDERS.DeepSeek.base_url, api_key: 'test-key' });
  assert.deepEqual((await adopt_workflow(f.home, { access_file: host_access, workflow_id: 'ledger' })).members, { inventory: 'DeepSeek-inventory' });
  const ledger = load_config(launched.config_path).participants['DeepSeek-inventory'];
  const pick = ({ adapter, base_url, api_protocol, model, api_key_ref: ref, project_access, effort }) => JSON.parse(JSON.stringify({ adapter, base_url, api_protocol, model, api_key_ref: ref, project_access, effort }));
  assert.deepEqual(pick(ledger), { adapter: 'api', base_url: API_PROVIDERS.DeepSeek.base_url, api_protocol: 'chat', model: API_PROVIDERS.DeepSeek.models[0], api_key_ref, project_access: 'full', effort: 'high' });
  // An API member's effort changes alone, keeping its model; a level Pi would clamp is refused.
  await room_member_model(f.home, { ...input, name: 'DeepSeek-inventory', effort: 'medium' });
  assert.deepEqual(pick(load_config(launched.config_path).participants['DeepSeek-inventory']), { ...pick(ledger), effort: 'medium' });
  await assert.rejects(room_member_model(f.home, { ...input, name: 'DeepSeek-inventory', effort: 'max' }), /不支持思考强度/);
  await room_member_model(f.home, { ...input, name: 'DeepSeek-inventory', model: 'deepseek-v4-pro', effort: '' });
  const { effort: ignored, ...without_effort } = pick(ledger);
  assert.deepEqual(pick(load_config(launched.config_path).participants['DeepSeek-inventory']), { ...without_effort, model: 'deepseek-v4-pro' });
});

test('host control checks roster grants and access limits without allowing self-management', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', cwd: f.directory, participants: f.input.participants, token,
    room: { title: '主持人控制', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path);
  const access = (name, member_token) => {
    const path = join(f.directory, `${name}.access.json`);
    writeFileSync(path, JSON.stringify({ site: f.site, room: config.room, member: name, token: member_token }));
    return path;
  };
  const host_access = access('Codex', config.members.Codex.token);
  await assert.rejects(host_control(f.home, 'stop-all', { access_file: host_access }), /主持人权限/);
  // Only the ticked items are allowed: handling executions does not let the host invite, and the refusal names the item.
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items: ['execution'] } }, { 'X-CoDiscuss-Local': '1' });
  await host_control(f.home, 'stop-all', { access_file: host_access });
  await assert.rejects(host_control(f.home, 'invite', { access_file: host_access, name: 'Claude' }), /管理成员名单/);
  assert.deepEqual(load_config(launched.config_path).host_permissions.items, ['execution']);
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items: ['roster'] } }, { 'X-CoDiscuss-Local': '1' });
  await assert.rejects(host_control(f.home, 'invite', { access_file: host_access, name: 'Claude', access: 'write' }), /改项目权限/);
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', allowed: true }, { 'X-CoDiscuss-Local': '1' });
  await assert.rejects(host_control(f.home, 'stop-all', { access_file: access('Other', randomUUID() + randomUUID()) }), /只有本房间的主持人/);
  await assert.rejects(host_control(f.home, 'invite', { access_file: host_access, name: 'Claude', access: 'root' }), /read、write、auto 或 full|read, write, auto or full/);
  await assert.rejects(host_control(f.home, 'invite', { access_file: host_access, name: 'Claude', access: 'full' }), /(?:上限为 |access up to )read.*full/);
  // 可 2: a host-invited member reads only unless the host asks for writing, and the answer says which.
  const invited = await host_control(f.home, 'invite', { access_file: host_access, name: 'Claude' });
  assert.equal(invited.project_access, 'read');
  assert.equal(load_config(launched.config_path).participants[invited.member].project_access, 'read');
  await assert.rejects(host_control(f.home, 'remove', { access_file: host_access, member: 'Codex' }), /不能对自己/);
  await assert.rejects(host_control(f.home, 'stop', { access_file: host_access, member: 'Codex' }), /不能对自己/);
  await host_control(f.home, 'model', { access_file: host_access, member: 'Codex', model: 'gpt-5', service_tier: 'priority' });
  assert.equal(load_config(launched.config_path).participants.Codex.model, 'gpt-5', 'the host may switch its own model');
  assert.equal(load_config(launched.config_path).participants.Codex.service_tier, 'priority');
  const speed_config = load_config(launched.config_path);
  const speed_input = { site: f.site, room_id: speed_config.room, token: speed_config.token, name: 'Codex', model: 'gpt-5' };
  await assert.rejects(room_member_model(f.home, { ...speed_input, service_tier: 'invalid' }), /速度档位|speed tier/);
  const reported = await room_models(f.home, speed_input, {
    read_defaults: async () => ({ service_tier: 'ultrafast' }),
    read_session: () => ({ model: 'gpt-5', service_tier: 'default' }),
  });
  const speed = reported.participants.Codex;
  assert.deepEqual([speed.service_tier, speed.default_service_tier, speed.actual_service_tier], ['priority', 'ultrafast', 'default']);
  const cleared = await room_member_model(f.home, { ...speed_input, service_tier: '' });
  assert.equal(cleared.service_tier, '');
  const model_only = { ...speed_input, model: 'gpt-6-luna' };
  await cached_software_models(f.home, speed_config.participants.Codex, { query: async () => ({ models: [{ id: model_only.model, service_tiers: ['priority'] }] }) });
  assert.equal((await room_member_model(f.home, { ...speed_input, service_tier: ' ultrafast ' })).service_tier, 'ultrafast');
  await assert.rejects(room_member_model(f.home, { ...model_only, service_tier: 'ultrafast' }), /速度档位|speed tier/);
  await assert.rejects(room_member_model(f.home, { ...model_only, service_tier: null }), /速度档位|speed tier/);
  assert.equal((await room_member_model(f.home, model_only)).service_tier, '');
  assert.equal(load_config(launched.config_path).participants.Codex.service_tier, undefined);
  await assert.rejects(host_control(f.home, 'access', { access_file: host_access, member: invited.member, access: 'write' }), /(?:上限为 |access up to )read.*write/);
  for (const [project_access, adapter] of [['own', 'codex_cli'], ['full', 'codex']]) {
    const current = load_config(launched.config_path);
    Object.assign(current.participants.Codex, { project_access, adapter, source_thread_id: 'fixture-thread' });
    writeFileSync(launched.config_path, JSON.stringify(current));
    for (const denied of ['auto', 'full']) {
      await assert.rejects(host_control(f.home, 'access', { access_file: host_access, member: invited.member, access: denied }), /(?:上限为 |access up to )write/);
    }
    for (const allowed of ['read', 'write']) {
      assert.equal((await host_control(f.home, 'access', { access_file: host_access, member: invited.member, access: allowed })).project_access, allowed);
    }
  }
  const full_host = load_config(launched.config_path);
  Object.assign(full_host.participants.Codex, { adapter: 'codex_cli', project_access: 'full' });
  writeFileSync(launched.config_path, JSON.stringify(full_host));
  assert.equal((await host_control(f.home, 'invite', { access_file: host_access, name: 'Claude', access: 'write' })).project_access, 'write');
  await host_control(f.home, 'access', { access_file: host_access, member: invited.member, access: 'full' });
  assert.equal(load_config(launched.config_path).participants[invited.member].project_access, 'full');
  await host_control(f.home, 'access', { access_file: host_access, member: invited.member, access: 'auto' });
  assert.equal(load_config(launched.config_path).participants[invited.member].project_access, 'auto');
  await host_control(f.home, 'label', { access_file: host_access, member: invited.member, label: '评审' });
  assert.equal((await api(config, '')).labels[invited.member], '评审');
  await assert.rejects(host_control(f.home, 'steer', { access_file: host_access, member: '评审', text: '先看第 3 节' }), /没有进行中的执行/);
  await host_control(f.home, 'stop-all', { access_file: host_access });
  // Inviting a member that is only away brings it back under its own name instead of adding a renamed one.
  await host_control(f.home, 'away', { access_file: host_access, member: '评审' });
  await assert.rejects(host_control(f.home, 'invite', { access_file: host_access, name: '评审', access: 'read' }), /请去掉 --access|Omit --access/);
  assert.deepEqual(await host_control(f.home, 'invite', { access_file: host_access, name: '评审' }), { member: invited.member, rejoined: true });
  // Named as the room shows it; the answer is what changed, not the whole room view.
  const removed = await host_control(f.home, 'remove', { access_file: host_access, member: '评审' });
  assert.deepEqual({ ...removed, execution: undefined }, { ok: true, action: 'remove', member: invited.member, label: '评审', status: 'removed', pending: 0, cancelled_pending: 0, execution: undefined });
  assert.ok(!(await api(config, '')).free.members.some(member => member.name === invited.member && member.status === 'active'));
});

test('host speed controls preserve omitted settings and validate a new seat before adding it', async t => {
  const f = await fixture(t);
  const codex_home = join(f.directory, 'codex-defaults');
  mkdirSync(codex_home);
  writeFileSync(join(codex_home, 'config.toml'), 'service_tier = "ultrafast"\n');
  const previous_home = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex_home;
  t.after(() => { if (previous_home === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous_home; });
  save_launch_settings(f.home, { participants: f.input.participants });
  const { config_path } = await launch_discussion(f.home, { ...f.input,
    room: { title: 'Host speed control', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(config_path);
  const access_file = join(f.directory, 'host-speed.access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items: ['roster', 'member_config'] } }, { 'X-CoDiscuss-Local': '1' });
  const control = (action, input) => host_control(f.home, action, { access_file, ...input });
  const models = [{ id: 'speedy', service_tiers: ['priority', 'ultrafast'] }, { id: 'basic', service_tiers: [] }];
  await cached_software_models(f.home, config.participants.Codex, { query: async () => ({ models }) });
  await assert.rejects(control('invite', { name: 'Codex', model: 'basic', service_tier: 'fast' }), /速度档位|speed tier/);
  await assert.rejects(control('invite', { name: 'Claude', service_tier: 'ultrafast' }), /速度档位|speed tier/);
  assert.deepEqual((await api(config, '')).free.members.map(item => item.name), ['Codex']);
  const invite = await control('invite', { name: 'Codex', model: 'speedy', effort: 'high', service_tier: ' Standard ' });
  const { member } = invite;
  assert.deepEqual([invite.model, invite.effort, invite.service_tier], ['speedy', 'high', 'default']);
  const model = input => control('model', { member, ...input });
  const ultra = await model({ service_tier: 'ultrafast' });
  assert.deepEqual([ultra.model, ultra.effort, ultra.service_tier], ['speedy', 'high', 'ultrafast']);
  const fast = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'host-control', 'model',
    '--access-file', access_file, '--member', member, '--service-tier', ' FAST '],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: f.home } });
  assert.equal(fast.status, 0, fast.stderr);
  const { model: fast_model, effort: fast_effort, service_tier } = JSON.parse(fast.stdout);
  assert.deepEqual([fast_model, fast_effort, service_tier], ['speedy', 'high', 'priority']);
  const list = await model({ list: true });
  assert.deepEqual(list.models, ['speedy', 'basic']);
  assert.deepEqual([list.current, list.current_effort, list.current_service_tier], ['speedy', 'high', 'priority']);
  assert.deepEqual(list.service_tiers, ['default', 'priority', 'ultrafast']);
  assert.equal(list.default_service_tier, 'ultrafast');
  assert.deepEqual(list.model_service_tiers, { speedy: ['priority', 'ultrafast'], basic: [] });
  await assert.rejects(model({ service_tier: 'bad' }), /速度档位|speed tier/);
  assert.equal((await model({ effort: '' })).model, 'speedy');
  assert.equal(load_config(config_path).participants[member].effort, undefined);
  const reset = await model({ model: '', service_tier: '' });
  assert.deepEqual([reset.model, reset.effort, reset.service_tier], ['', '', '']);
  assert.equal(load_config(config_path).participants[member].service_tier, undefined);
  await control('away', { member });
  for (const input of [{ model: 'speedy' }, { effort: '' }, { service_tier: 'fast' }])
    await assert.rejects(control('invite', { name: member, ...input }), /先请回|bring the member back/i);
  assert.deepEqual(await control('invite', { name: member }), { member, rejoined: true });
});

async function host_management_fixture(t) {
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: f.input.participants });
  const { config_path } = await launch_discussion(f.home, { ...f.input, cwd: f.directory, project_access: 'write',
    room: { title: 'Host member management', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(config_path);
  const access_file = join(f.directory, 'host-management.access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  const grant = async items => assert.equal((await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items } },
    { 'X-CoDiscuss-Local': '1' })).status, 200);
  const control = (action, options) => host_control(f.home, action, { ...options, access_file });
  const notices = async () => (await api(config, '/messages')).messages.filter(item => item.source === 'host_action');
  return { ...f, config, config_path, access_file, grant, control, notices };
}

test('experience CLI checks source messages and refuses member management', async t => {
  const { home, config, directory, access_file } = await host_management_fixture(t);
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, DISCUSS_ACCESS_FILE: access_file };
  const file = join(directory, 'proposal.json');
  writeFileSync(file, JSON.stringify({ text: 'Review changes', scope: 'not-a-project-path' }));
  const settingsFile = join(directory, 'settings-input.json');
  writeFileSync(settingsFile, JSON.stringify({ experience: { action: 'list' } }));
  const cli = (args, input) => spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', ...args],
    { env, input, encoding: 'utf8', windowsHide: true });
  for (const args of [['experience', 'list'], ['settings', '--file', settingsFile], ['settings'], ['prompts', 'set', 'host', '--file', file]]) {
    const result = cli(args, JSON.stringify({ experience: { action: 'list' } }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /只有用户|Only the owner/i);
  }
  const say = (author, token, extra = {}) => api(config, '/messages', { author, text: 'Source words', source: 'cli', ...extra, submission_id: randomUUID() }, token);
  const propose = id => cli(['experience-propose', '--file', file, '--message', String(id)]);
  const ordinary = await say('Codex', config.members.Codex.token, { proactive: true });
  assert.notEqual(propose(ordinary.message.id).status, 0);
  const relay = await say('用户', config.token);
  const visitor = await say('用户', config.token);
  const system = await say('用户', config.token);
  const db = new DatabaseSync(join(directory, 'site.sqlite3'));
  try {
    db.prepare('INSERT INTO message_relays (message_id, source_room_id, host) VALUES (?, ?, ?)').run(relay.message.id, 'other-room', 'Claude');
    db.prepare("UPDATE messages SET source='guest' WHERE id=?").run(visitor.message.id);
    db.prepare("UPDATE messages SET author='系统', source='system' WHERE id=?").run(system.message.id);
  } finally { db.close(); }
  const source_refusal = /建议须引用|Suggestions must cite|Cite a user message/i;
  for (const message of [relay.message, visitor.message, system.message]) {
    const result = propose(message.id);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, source_refusal);
  }
  const user = await say('用户', config.token);
  const valid = propose(user.message.id);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(launch_settings(home).host_experience.suggestions[0].source.excerpt, 'Source words');
  assert.equal(launch_settings(home).host_experience.suggestions[0].scope, 'global');
  await api(config, '/messages/' + user.message.id + '/retract', {});
  assert.notEqual(propose(user.message.id).status, 0);
  const path = join(home, 'launch-settings.json'), saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.host_experience.suggestions[0].created_at = '2000-01-01';
  writeFileSync(path, JSON.stringify(saved));
  const owner = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience', 'list'],
    { env: { ...env, DISCUSS_ACCESS_FILE: '' }, encoding: 'utf8', windowsHide: true });
  assert.equal(owner.status, 0, owner.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).host_experience.suggestions, []);
});

test('room summary CLI binds the owner trigger and verified evidence to the active host', async t => {
  const { home, config, directory, access_file } = await host_management_fixture(t);
  const say = text => api(config, '/messages', { author: '用户', text, submission_id: randomUUID() });
  const evidence = (await say('Review migrations')).message.id;
  const trigger = (await say('$experience-summary migrations')).message.id;
  const host = (await api(config, '')).free.members.find(row => row.role === 'host');
  const execution = await api(config, '/executions', { member_id: host.id, client_id: randomUUID() });
  const access = JSON.parse(readFileSync(access_file, 'utf8'));
  writeFileSync(access_file, JSON.stringify({ ...access, execution_id: execution.id }));
  const file = join(directory, 'room-summary.json');
  const propose = (id, suggestions) => {
    writeFileSync(file, JSON.stringify({ summary_message_id: id, suggestions }));
    return spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience-propose', '--file', file],
      { env: { ...process.env, DISCUSS_SERVICE_HOME: home, DISCUSS_ACCESS_FILE: access_file }, encoding: 'utf8', windowsHide: true });
  };
  const rule = { message_id: evidence, text: 'Review migrations', expires_at: new Date(Date.now() + 3600_000).toISOString() };
  assert.notEqual(propose(evidence, [rule]).status, 0);
  assert.notEqual(propose(trigger, [rule, { kind: 'room_strategy', room_id: 'other', message_id: evidence, text: 'Review' }]).status, 0);
  assert.equal(launch_settings(home).host_experience?.suggestions.length ?? 0, 0);
  const strategy = { kind: 'room_strategy', room_id: config.room, message_id: evidence, text: 'Review here' };
  const result = propose(trigger, [rule, strategy]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(propose(trigger, [rule, strategy]).status, 0);
  const state = launch_settings(home).host_experience;
  assert.deepEqual(state.suggestions.map(row => [row.summary_message_id, row.evidence_count]), [[trigger, 1], [trigger, 1]]);
  assert.equal(state.suggestions[0].expires_at, rule.expires_at);
  assert.deepEqual(state.admissions ?? [], []);
  const strategy_draft = state.suggestions.find(row => row.kind === 'room_strategy');
  writeFileSync(file, JSON.stringify({ id: strategy_draft.id }));
  const owner_env = { ...process.env, DISCUSS_SERVICE_HOME: home };
  delete owner_env.DISCUSS_ACCESS_FILE;
  const confirmed = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience', 'accept', '--file', file],
    { env: owner_env, encoding: 'utf8', windowsHide: true });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal((await api(config, '')).host_strategy, 'Review here');
  assert.equal(launch_settings(home).host_experience.admissions.find(row => row.id === strategy_draft.id).status, 'effective');
});

test('room strategy append requires its owner and replays without undoing later edits', async t => {
  const { config } = await host_management_fixture(t);
  const append = { append: 'Review', submission_id: randomUUID() };
  await api(config, '/host-strategy', { host_strategy: 'Existing strategy' });
  await assert.rejects(api(config, '/host-strategy', append, config.members.Codex.token));
  assert.equal((await api(config, '/host-strategy', append)).host_strategy, 'Existing strategy\n\nReview');
  await api(config, '/host-strategy', { host_strategy: 'New owner strategy' });
  assert.equal((await api(config, '/host-strategy', append)).host_strategy, 'New owner strategy');
});

test('host invite presets identity with roster alone and batch presence is idempotent', async t => {
  const { home, config, access_file, grant, control, notices } = await host_management_fixture(t);
  await grant(['roster']);
  const first = await control('invite', { member: 'Claude', label: 'Reviewer', description: 'Check tests' });
  const { member } = first;
  assert.deepEqual([first.label, first.description], ['Reviewer', 'Check tests']);
  const invited = await api(config, '');
  assert.deepEqual([invited.labels[member], invited.descriptions[member]], ['Reviewer', 'Check tests']);
  assert.match((await notices()).at(-1).text, /Reviewer/);
  await control('away', { member });
  const away_notices = await notices();
  assert.equal((await control('away', { member })).already, true);
  assert.deepEqual(await notices(), away_notices);
  await assert.rejects(control('invite', { name: member, label: 'Other' }), /--new/);
  await assert.rejects(control('remove', { member: 'Missing' }), /Codex.*Claude \(Reviewer\) \[away\]/);
  const invite = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'host-control', 'invite',
    '--access-file', access_file, '--member', 'Reviewer', '--new', '--label', 'Fresh reviewer'],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
  assert.equal(invite.status, 0, invite.stderr);
  const fresh = JSON.parse(invite.stdout);
  assert.notEqual(fresh.member, member);
  const restored = await control('back', { member });
  assert.deepEqual(restored, { ok: true, action: 'back', member, label: 'Reviewer', status: 'active', access: 'runner' });
  const after_back = await notices();
  assert.equal((await control('back', { member })).already, true);
  assert.deepEqual(await notices(), after_back);
  for (const action of ['away', 'remove']) {
    const before = await api(config, '');
    await assert.rejects(control(action, { member: `${member},Codex` }), /不能对自己/);
    assert.deepEqual((await api(config, '')).free.members, before.free.members);
    const batch = await control(action, { member: `${member},, ${fresh.member}, Reviewer` });
    assert.deepEqual(batch.results.map(item => item.member), [member, fresh.member]);
    const after_batch = await notices();
    const repeat = await control(action, { member: `${member}, ${fresh.member}` });
    assert.ok(repeat.results.every(item => item.already));
    assert.deepEqual(await notices(), after_batch);
  }
  assert.equal((await control('remove', { member: 'Reviewer' })).already, true);
});

test('member copy uses an independent seat, keeps saved settings and honors overrides', async t => {
  const { home, site, config, config_path, access_file, grant, control } = await host_management_fixture(t);
  await grant(['roster', 'project_access']);
  const { member: source } = await control('invite', { name: 'Codex', label: 'Reviewer', description: 'Check changes',
    model: 'gpt-5', effort: 'high', service_tier: 'priority', access: 'write' });
  const current = load_config(config_path);
  Object.assign(current.participants[source], { session_id: 'source-session-fixture', source_thread_id: 'source-thread-fixture', system_prompt: 'Private prompt' });
  writeFileSync(config_path, JSON.stringify(current));
  const command = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'host-control', 'invite',
    '--access-file', access_file, '--like', 'Reviewer'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
  assert.equal(command.status, 0, command.stderr);
  const copy = JSON.parse(command.stdout);
  const saved = load_config(config_path), profile = saved.participants[copy.member];
  for (const key of ['adapter', 'model', 'effort', 'service_tier', 'project_access']) assert.equal(profile[key], current.participants[source][key]);
  for (const key of ['session_id', 'source_thread_id']) assert.equal(profile[key], undefined);
  assert.equal(profile.system_prompt, current.participants[source].system_prompt);
  assert.equal(copy.system_prompt, undefined);
  assert.notEqual(saved.members[copy.member].token, saved.members[source].token);
  assert.equal(saved.participants[source].session_id, 'source-session-fixture');
  assert.deepEqual([copy.label, copy.description, copy.access], ['Reviewer 2', 'Check changes', 'runner']);
  const room = await api(config, '');
  assert.equal(room.free.members.find(item => item.name === copy.member).session_mode, 'new');
  assert.deepEqual([room.labels[copy.member], room.descriptions[copy.member]], ['Reviewer 2', 'Check changes']);
  const override = await control('invite', { like: source, label: 'Extra', model: 'gpt-6', effort: 'low', service_tier: 'fast', access: 'read', description: 'New job' });
  assert.deepEqual([override.label, override.model, override.effort, override.service_tier, override.project_access, override.description],
    ['Extra', 'gpt-6', 'low', 'priority', 'read', 'New job']);
  const owner = await request(site, '/api/local/room-member', { action: 'copy', room_id: config.room, token: config.token,
    source_id: room.free.members.find(item => item.name === source).id }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.deepEqual([owner.body.label, owner.body.project_access], ['Reviewer 3', 'write']);
  const { computer_command } = await import('../runner/relay_channel.mjs');
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(site).port) }));
  const command_from_device = computer_command(home, site, 'room-member', { action: 'copy', room_id: config.room,
    source_id: room.free.members.find(item => item.name === source).id });
  const paired = spawnSync(process.execPath, [join(ROOT, 'runner', 'discussion_launch.mjs'), command_from_device.command, '--remote', '--stdin'],
    { input: JSON.stringify(command_from_device.input), encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
  assert.equal(paired.status, 0, paired.stderr);
  const paired_copy = JSON.parse(paired.stdout);
  assert.deepEqual([paired_copy.label, paired_copy.project_access], ['Reviewer 4', 'write']);
  assert.equal(load_config(config_path).participants[paired_copy.member].system_prompt, 'Private prompt');
});

test('member copy rejects missing roster and project grants, host cap, and active guest', async t => {
  const { home, config, config_path, grant, control } = await host_management_fixture(t);
  await grant(['roster', 'project_access']);
  const { member: source } = await control('invite', { name: 'Codex', access: 'write' });
  const room = await api(config, '');
  const source_id = room.free.members.find(item => item.name === source).id;
  await grant(['project_access']);
  await assert.rejects(control('invite', { like: source }), /名单|roster|member list/i);
  await grant(['roster']);
  await assert.rejects(control('invite', { like: source }), /项目权限|project access/i);
  await grant(['roster', 'project_access']);
  await assert.rejects(control('invite', { like: source, access: 'full' }), /上限为|access up to/i);
  assert.deepEqual((await api(config, '')).free.members, room.free.members);
  const { revision } = (await api(config, '/guest')).data;
  const guest_id = 'guest-copy';
  await api(config, '/guest/invite', { revision, invite_id: 'copy-guest' });
  await api(config, '/guest/redeem', { invite_id: 'copy-guest', guest_id, key_id: 'key-copy',
    token_hash: createHash('sha256').update('guest-copy-fixture-token').digest('hex') });
  await api(config, '/guest/activate', { guest_id });
  await assert.rejects(control('invite', { like: source }), /外部用户在场|external user|guest/i);
  const before = load_config(config_path);
  await assert.rejects(room_member(home, { site: config.site, room_id: config.room, token: config.token, action: 'copy', source_id }),
    /外部用户在场|guest/i);
  assert.deepEqual((await api(config, '')).free.members.map(member => member.id), room.free.members.map(member => member.id));
  assert.deepEqual(Object.keys(load_config(config_path).participants), Object.keys(before.participants));
});

test('member copy checks the new access, allowing a write host to copy a full member as read-only', async t => {
  const { home, config, config_path, grant, control } = await host_management_fixture(t);
  await grant(['roster']);
  const { member: source } = await control('invite', { name: 'Codex' });
  await room_member_access(home, { site: config.site, room_id: config.room, token: config.token, name: source, project_access: 'full' });
  const before = load_config(config_path);
  assert.equal(before.participants.Codex.project_access, 'write');
  assert.equal(before.participants[source].project_access, 'full');
  const copied = await control('invite', { like: source, access: 'read' });
  const after = load_config(config_path);
  assert.equal(copied.project_access, 'read');
  assert.equal(after.participants[copied.member].project_access, 'read');
  assert.equal(after.participants[source].project_access, 'full');
  await grant(['roster', 'project_access']);
  await assert.rejects(control('invite', { like: source }), /上限为|access up to/i);
});

test('host configure validates all requested fields before writing and preserves guest boundaries', async t => {
  const { home, config, config_path, grant, control, notices } = await host_management_fixture(t);
  await grant(['roster', 'member_config']);
  const { member } = await control('invite', { name: 'Codex', effort: 'high' });
  const edit = options => control('configure', { member, ...options });
  const profile = () => load_config(config_path).participants[member];
  const before = profile();
  await assert.rejects(edit({}), /至少指定一项|at least one/);
  await assert.rejects(edit({ model: 'advanced', access: 'write' }), /改项目权限/);
  await grant(['roster', 'project_access']);
  await assert.rejects(edit({ label: 'Denied' }), /调整成员配置/);
  assert.deepEqual(profile(), before);
  await grant(['roster', 'project_access', 'member_config']);
  await assert.rejects(edit({ member: 'Codex', access: 'read' }), /不能对自己/);
  await assert.rejects(edit({ member: 'Codex', adapter: 'codex' }), /不能对自己/);
  const messages_before = await notices();
  await cached_software_models(home, before, { query: async () => ({ models: [{ id: 'advanced', service_tiers: ['ultrafast'] }] }) });
  for (const options of [{ access: 'full' }, { description: 'x'.repeat(501) }, { adapter: 'claude' }, { service_tier: 'fast' }]) {
    await assert.rejects(edit({ model: 'advanced', label: 'Do not set', ...options }));
    assert.deepEqual(profile(), before);
    assert.equal((await api(config, '')).labels[member], undefined);
    assert.deepEqual(await notices(), messages_before);
  }
  const result = await edit({ model: 'advanced', service_tier: 'ULTRAFAST', access: 'write', label: 'Code reviewer', description: 'Check invariants' });
  assert.deepEqual(result.changed, ['model', 'service_tier', 'project_access', 'label', 'description']);
  assert.deepEqual([profile().model, profile().effort, profile().service_tier, profile().project_access], ['advanced', 'high', 'ultrafast', 'write']);
  assert.equal((await api(config, '')).descriptions[member], 'Check invariants');
  const { revision } = (await api(config, '/guest')).data;
  await api(config, '/guest/invite', { revision, invite_id: 'configure-guest' });
  await api(config, '/guest/redeem', { invite_id: 'configure-guest', guest_id: 'guest-configure', key_id: 'key-configure',
    token_hash: createHash('sha256').update('guest-configure-fixture-token').digest('hex') });
  await api(config, '/guest/activate', { guest_id: 'guest-configure' });
  await assert.rejects(edit({ access: 'read', label: 'Blocked' }), /外部用户在场|external user|guest/i);
  await assert.rejects(edit({ service_tier: '' }), /外部用户在场|external user|guest/i);
  const allowed = await edit({ label: 'Guest-facing reviewer', description: 'Review only' });
  assert.deepEqual(allowed.changed, ['label', 'description']);
  assert.equal(profile().project_access, 'write');
});

test('host back accepts a comma batch, checks every target and leaves one notice per return', async t => {
  const { config, grant, control, notices } = await host_management_fixture(t);
  await grant(['roster']);
  const { member: first } = await control('invite', { name: 'Claude', label: 'Reviewer' });
  const { member: second } = await control('invite', { name: 'Claude' });
  await control('away', { member: first });
  const before = await notices();
  await assert.rejects(control('back', { member: `${first},Codex` }), /不能对自己/);
  assert.equal((await api(config, '')).free.members.find(item => item.name === first).status, 'away');
  assert.deepEqual(await notices(), before);
  const batch = { member: `Reviewer,,${first}, ${second}` };
  const receipt = await control('back', batch);
  assert.deepEqual([receipt.ok, receipt.action, receipt.results.map(item => [item.member, item.access, item.already])],
    [true, 'back', [[first, 'runner', undefined], [second, undefined, true]]]);
  assert.equal((await notices()).length, before.length + 1);
  assert.ok((await control('back', batch)).results.every(item => item.already));
  assert.equal((await notices()).length, before.length + 1);
});

test('host back and same-name invite preflight a missing closed-catalog model before writes', async t => {
  const { home, config, config_path, grant, control, notices } = await host_management_fixture(t);
  await grant(['roster', 'member_config']);
  const { member: first } = await control('invite', { name: 'Codex', model: 'current-model' });
  const { member: second } = await control('invite', { name: 'Codex', model: 'retired-model' });
  await control('away', { member: `${first},${second}` });
  const before_config = readFileSync(config_path, 'utf8');
  const before_room = (await api(config, '')).free.members;
  const before_notices = await notices();
  await cached_software_models(home, load_config(config_path).participants[second], {
    query: async () => ({ models: [{ id: 'current-model', service_tiers: [] }] }),
  });
  const owner = { site: config.site, room_id: config.room, token: config.token };
  const unchanged = async () => {
    assert.equal(readFileSync(config_path, 'utf8'), before_config);
    assert.deepEqual((await api(config, '')).free.members, before_room);
    assert.deepEqual(await notices(), before_notices);
  };
  await assert.rejects(room_member(home, { ...owner, action: 'rejoin', name: second }), { code: 'model_unavailable' });
  await unchanged();
  await assert.rejects(control('invite', { name: 'Codex', model: 'retired-model', new: true }), { code: 'model_unavailable' });
  await unchanged();
  for (const [action, member] of [['back', `${first},${second}`], ['back', second], ['invite', second]]) {
    await assert.rejects(control(action, { member }), { code: 'model_unavailable' });
    await unchanged();
  }
  await control('model', { member: second, model: 'current-model' });
  assert.equal((await control('invite', { member: second })).rejoined, true);
  assert.equal((await control('back', { member: first })).status, 'active');
  await control('away', { member: second });
  await cached_software_models(home, load_config(config_path).participants[second], {
    refresh: true, query: async () => ({ models: [{ id: 'model-a', service_tiers: [] }, {}] }),
  });
  assert.equal((await control('back', { member: second })).status, 'active');
});

test('launch prompts list --builtin returns only the shared read-only rules', () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'prompts', 'list', '--builtin'],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), HOST_MODEL_RULES);
});

test('settings prompt preview preserves actual host delivery order, wording and fixed rules', async t => {
  const f = await fixture(t);
  const { free_task_files, prompt_layers } = await import('../runner/free_runner.mjs');
  const { experience_entries_revision } = await import('../runner/host_experience.mjs');
  const platform = 'Antigravity', model = 'gemini-4-neon';
  const configured = { adapter: 'antigravity_cli', model, project_access: 'read', cwd: f.directory };
  const state = { entries: [{ id: 'rule-a', enabled: true, text: '经验甲' }, { id: 'rule-b', enabled: false, text: '经验乙' }], suggestions: [] };
  state.organized = { text: '整理后的经验 [rule-a]', entries_revision: experience_entries_revision(state) };
  const settings = { participants: { [platform]: configured }, host_experience: state, system_prompts: {
    managed: '管理员原文', program: '成员原文', platforms: { [platform]: '平台原文' },
    host_model_rules: { 'neon-ui-delivery': { text: ' 模型原文\n不改字 ' } },
  } };
  mkdirSync(f.home, { recursive: true });
  const file = join(f.home, 'launch-settings.json'), original = JSON.stringify(settings);
  writeFileSync(file, original);
  const payload = { prompts: { action: 'preview', target: { role: 'host', platform, model }, lang: 'en' } };
  const result = await request(f.site, '/api/local/settings', payload, { 'X-CoDiscuss-Local': '1' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const preview = result.body.prompt_preview;
  assert.deepEqual(preview.segments.map(section => section.kind),
    ['host_model_rule', 'managed', 'program', 'dispatch_strategy', 'platform', 'fixed_rule', 'fixed_rule']);
  assert.equal(preview.segments[1].label, 'Administrator');
  assert.deepEqual(preview.segments[3].locator, { experience_ids: ['rule-a'] });
  assert.equal(preview.segments[3].text, state.organized.text);
  assert.ok(preview.options.some(option => option.role === 'member' && option.platform === platform));
  const config = { mode: 'free', site: f.site, room: 'preview-fixture', api_home: f.home, directory: f.directory, project: ROOT,
    members: { [platform]: { token: 'm'.repeat(32) } }, participants: { [platform]: configured } };
  const actual = free_task_files(config, { name: platform, role: 'host', access: 'runner' },
    { id: 1, read_until: 0, requests: [{ message_id: 7, purpose: 'ask', created_by: 'user' }] }, {}, { prompt_layers: prompt_layers(f.home) });
  const wire = channel => preview.segments.filter(section => section.channel === channel).map(section => section.wire_text);
  const configured_text = wire('configured_prompt').join('\n\n');
  if (actual.system_text !== undefined) assert.equal(actual.system_text, configured_text);
  else assert.ok(actual.prompt.endsWith('\n\n' + configured_text), actual.prompt);
  assert.ok(JSON.parse(readFileSync(actual.task_path, 'utf8')).instructions.startsWith(wire('task_instructions').join('')));
  const relay = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(relay.status, 0, relay.stderr);
  assert.deepEqual(JSON.parse(relay.stdout), result.body);
  const cli = spawnSync(process.execPath, [join(ROOT, 'runner/codiscuss.mjs'), 'launch', 'prompts', 'preview', 'member', '--platform', platform], {
    encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).segments.map(section => section.kind), ['managed', 'program', 'platform', 'fixed_rule', 'fixed_rule']);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('preview host options and experience citations come from the account room database', async t => {
  const f = await fixture(t);
  const { prompts_preview, cited_experience_dispatches } = await import('../runner/discussion_launch.mjs');
  mkdirSync(join(f.home, 'local'), { recursive: true });
  const db = new DatabaseSync(join(f.home, 'local', 'discuss.sqlite3'));
  try {
    db.exec(readFileSync(join(ROOT, 'backend', 'schema.sql'), 'utf8'));
    db.exec(`INSERT INTO rooms (id,title,goal,created_at) VALUES ('room','项目','', '2026-12-01T00:00:00Z');
      INSERT INTO room_members (id,room_id,name,adapter,role,token_hash,created_at)
        VALUES (1,'room','Codex','codex_cli','host','','2026-12-01T00:00:00Z');
      INSERT INTO member_executions (id,room_id,member_id,client_id,created_at,model)
        VALUES (1,'room',1,'fixture',1,'gpt-6.2-sol');
      INSERT INTO host_execution_versions VALUES (1,'0.0.0','',NULL);
      INSERT INTO messages (id,room_id,author,text,source,submission_id,created_at) VALUES
        (1,'room','Codex','first','cli','first','2026-12-01T00:00:00Z'),
        (2,'room','Codex','second','cli','second','2026-12-02T00:00:00Z'),
        (3,'room','Codex','unrelated','cli','third','2026-12-03T00:00:00Z');
      INSERT INTO message_host_experience VALUES (1,'rule-a','old'),(2,'rule-a','new'),(3,'other','other');`);
  } finally { db.close(); }
  const preview = prompts_preview(f.home);
  assert.deepEqual(preview.default_target, { role: 'host', platform: 'Codex', model: 'gpt-6.2-sol' });
  assert.equal(preview.options.find(option => option.model === 'gpt-6.2-sol').in_use, true);
  const result = await request(f.site, '/api/local/settings', { experience: { action: 'dispatches', id: 'rule-a', limit: 1 } }, { 'X-CoDiscuss-Local': '1' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { host_experience: { id: 'rule-a', dispatches: [
    { room_id: 'room', room_title: '项目', message_id: 2, created_at: '2026-12-02T00:00:00Z' },
  ] } });
  assert.deepEqual(cited_experience_dispatches(f.home, { id: 'rule-a' }).dispatches.map(row => row.message_id), [2, 1]);
  const cli = spawnSync(process.execPath, [join(ROOT, 'runner/codiscuss.mjs'), 'launch', 'experience', 'dispatches', '--id', 'rule-a', '--limit', '1'], {
    encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), result.body.host_experience);
});

test('launch prompts model rules preserve local overrides across CLI and settings writes', t => {
  const home = mkdtempSync(join(tmpdir(), 'model-rule-settings-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'carbon-single-stage';
  const file = join(home, 'rule.txt');
  writeFileSync(file, 'Local Carbon advice.');
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({ participants: {}, system_prompts: { host: 'Global host preference.' } }));
  save_launch_settings(home, { system_prompts: { host_model_rules: { [id]: { enabled: false } } } });
  const run = (...args) => {
    const child = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'prompts', ...args],
      { encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const carbon = rules => rules.find(rule => rule.id === id);
  assert.equal(carbon(run('rule-list')).enabled, false);
  const edited = carbon(run('rule-set', id, '--file', file));
  assert.deepEqual([edited.enabled, edited.modified, edited.text], [false, true, 'Local Carbon advice.']);
  assert.equal(carbon(run('rule-enable', id)).text, edited.text);
  assert.equal(carbon(run('rule-disable', id)).enabled, false);
  assert.equal(carbon(run('rule-reset', id)).text, carbon(HOST_MODEL_RULES).text);
  assert.equal(carbon(run('rule-list')).enabled, true);
  assert.equal(run('list').host, 'Global host preference.');
  const remote = spawnSync(process.execPath, [join(ROOT, 'runner/discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify({ system_prompts: { host_model_rules: { [id]: { text: 'Paired settings edit.' } } } }), encoding: 'utf8',
    env: { ...process.env, DISCUSS_SERVICE_HOME: home }, windowsHide: true,
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.equal(carbon(run('rule-list')).text, 'Paired settings edit.');
  assert.deepEqual(run('list', '--builtin'), HOST_MODEL_RULES);
});

test('custom host model rules survive settings writes and match effort variants until disabled or deleted', t => {
  const home = mkdtempSync(join(tmpdir(), 'custom-model-rule-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const model = 'vendor/example-v2', id = `model:${model}`, file = join(home, 'rule.txt');
  writeFileSync(file, 'Custom host advice.');
  const command = (...args) => spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'prompts', ...args],
    { encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
  const run = (...args) => {
    const result = command(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const patch = change => save_launch_settings(home, { system_prompts: { host_model_rules: change } });
  const matches = (overrides, model_id = model, role = 'host') => host_model_rules({ id: model_id }, role, overrides).map(rule => rule.text);

  assert.equal(run('rule-add', model).find(rule => rule.id === id).text, '');
  assert.notEqual(command('rule-add', `${model}-high`).status, 0);
  assert.notEqual(command('rule-add', 'gemini-4-neon-high').status, 0);
  assert.notEqual(command('rule-delete', HOST_MODEL_RULES[0].id).status, 0);
  assert.throws(() => patch({ [id]: { enabled: 'false' } }));
  assert.throws(() => patch({ 'model:other': { text: 'Missing create marker' } }));
  run('rule-set', id, '--file', file);
  const edited = patch({ [id]: { enabled: true } }).system_prompts.host_model_rules;
  assert.deepEqual(matches(edited), ['Custom host advice.']);
  assert.deepEqual(matches(edited, `${model}-high`), ['Custom host advice.']);
  assert.deepEqual(matches(edited, `${model}-preview`), []);
  assert.deepEqual(matches(edited, model, 'expert'), []);
  const disabled = patch({ [id]: { enabled: false } }).system_prompts.host_model_rules;
  assert.deepEqual(matches(disabled), []);
  assert.equal(run('rule-enable', id).find(rule => rule.id === id).text, 'Custom host advice.');
  assert.equal(run('rule-delete', id).some(rule => rule.id === id), false);
  assert.deepEqual(matches(patch({}).system_prompts.host_model_rules), []);
});

test('host batch configure, model and access atomically apply the same settings', async t => {
  const { home, config_path, access_file, grant, control, notices } = await host_management_fixture(t);
  await grant(['roster', 'member_config', 'project_access']);
  const { member: first } = await control('invite', { name: 'Codex', model: 'advanced', effort: 'high', label: 'Reviewer' });
  const { member: second } = await control('invite', { name: 'Codex', model: 'advanced', effort: 'medium' });
  const { member: third } = await control('invite', { name: 'Claude' });
  const profiles = () => load_config(config_path).participants;
  await cached_software_models(home, profiles()[first], { query: async () => ({ models: [{ id: 'advanced', service_tiers: ['priority', 'ultrafast'] }] }) });
  const batch = { member: `Reviewer,${first}, ${second}` };
  const before = readFileSync(config_path, 'utf8');
  const notices_before = await notices();
  for (const key of ['label', 'description'])
    await assert.rejects(control('configure', { ...batch, [key]: '', access: 'write' }), /不能修改显示名|cannot change display names/);
  await assert.rejects(control('configure', { member: `${first},${third}`, access: 'write', service_tier: 'ultrafast' }), /速度档位|speed tier/);
  await assert.rejects(control('model', { member: `${first},${third}`, service_tier: 'fast' }), /速度档位|speed tier/);
  await assert.rejects(control('access', { member: `${first},Codex`, access: 'write' }), /不能对自己/);
  await assert.rejects(control('model', { ...batch, list: true }), /只接受一位|accepts only one/);
  await assert.rejects(control('access', { member: ' , , ', access: 'read' }), /--member/);
  assert.equal(readFileSync(config_path, 'utf8'), before);
  assert.deepEqual(await notices(), notices_before);
  const configured = await control('configure', { ...batch, service_tier: 'ultrafast', access: 'write' });
  assert.equal(configured.action, 'configure');
  assert.deepEqual(configured.results.map(item => [item.member, ...item.changed]), [[first, 'service_tier', 'project_access'], [second, 'service_tier', 'project_access']]);
  const model = await control('model', { ...batch, service_tier: 'fast' });
  assert.equal(model.action, 'model');
  assert.deepEqual(model.results.map(item => [item.model, item.effort, item.service_tier]), [['advanced', 'high', 'priority'], ['advanced', 'medium', 'priority']]);
  assert.ok(model.results.every(item => Number.isInteger(item.notice_id)));
  const count = (await notices()).length;
  const cli = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'host-control', 'access',
    '--access-file', access_file, '--member', batch.member, '--access', 'read'],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
  assert.equal(cli.status, 0, cli.stderr);
  const access = JSON.parse(cli.stdout);
  assert.equal(access.action, 'access');
  assert.deepEqual(access.results.map(item => [item.member, item.project_access]), [[first, 'read'], [second, 'read']]);
  assert.equal((await notices()).length, count + 2);
  const stable = readFileSync(config_path, 'utf8');
  await control('access', { ...batch, access: 'read' });
  const unchanged = await control('model', { ...batch, service_tier: 'fast' });
  assert.ok(unchanged.results.every(item => !Object.hasOwn(item, 'notice_id')));
  assert.equal((await notices()).length, count + 2);
  assert.equal(readFileSync(config_path, 'utf8'), stable);
});

test('host invite list is read-only and leaves real invite and rejoin notices intact', async t => {
  const f = await fixture(t);
  const launched = await launch_discussion(f.home, { ...f.input, cwd: f.directory, project_access: 'auto',
    room: { title: '邀请候选查询', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const config = load_config(launched.config_path);
  const access_file = join(f.directory, 'host-invite-list.access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  const control = (action, options) => host_control(f.home, action, { access_file, ...options });
  const list = () => control('invite', { list: true });
  const grant = async items => {
    const response = await request(f.site, '/api/local/room-workflow',
      { room_id: config.room, action: 'host', permissions: { items } }, { 'X-CoDiscuss-Local': '1' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };
  const notices = async () => (await api(config, '/messages')).messages.filter(message => message.source === 'host_action');
  const snapshot = async () => ({ members: (await api(config, '')).members, notices: await notices() });
  const initial = await snapshot();
  await assert.rejects(list(), /管理成员名单|Manage the member list/i);
  assert.deepEqual(await snapshot(), initial);

  await grant(['roster']);
  assert.deepEqual(await list(), { platforms: [], default_access: 'read' });
  assert.deepEqual(await snapshot(), initial);
  save_launch_settings(f.home, { participants: f.input.participants });
  const { api_key_ref } = save_api_key(f.home, { base_url: API_PROVIDERS.DeepSeek.base_url, api_key: 'invite-list-fixture-key' });
  const quota = { status: 'unknown' };
  const candidates = [
    { name: 'Codex', adapter: 'codex_cli', kind: 'cli', max_grantable_access: 'read', quota, service_tiers: ['default', 'priority', 'ultrafast'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { name: 'Claude', adapter: 'claude', kind: 'cli', max_grantable_access: 'read', quota, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { name: 'DeepSeek', adapter: 'api', kind: 'api', max_grantable_access: 'read', quota, efforts: ['low', 'medium', 'high'] },
  ];
  assert.deepEqual(await list(), { platforms: candidates, default_access: 'read' });
  await grant(['roster', 'project_access']);
  assert.deepEqual(await list(), { platforms: candidates.map(item => ({
    ...item, max_grantable_access: item.kind === 'api' ? 'write' : 'auto',
  })), default_access: 'read' });
  assert.deepEqual(await snapshot(), initial);

  await t.test('reports the latest subscription windows of an uninvited candidate and marks missing readings unknown', async () => {
    const start = Math.floor(Date.now() / 1000);
    const short = { kind: 'five_hour', minutes: 300, group: '', models: [], used: 0.25, resets_at: start + 18000 };
    const week = { kind: 'seven_day', minutes: 10080, group: 'Fable', models: ['claude-fable'], used: 1, resets_at: start + 604800 };
    await api(config, '/quotas', { account: 'Claude', quota: { windows: [{ ...short, used: 0 }] } });
    await api(config, '/quotas', { account: 'Claude', quota: { windows: [short, week] } });
    await api(config, '/quotas', { account: 'api:' + api_key_ref, quota: { windows: [], balance: { amount: '20', currency: 'CNY' } } });
    const timestamp = (await request(f.site, '/api/rooms')).body.quotas.Claude.updated_at;
    assert.ok(timestamp >= start);
    assert.deepEqual((await request(f.site, '/api/rooms', undefined, { 'X-Discussion-Token': config.members.Codex.token })).body.quotas, {});
    assert.equal((await api(config, '')).free.quotas.Claude, undefined);

    const { platforms } = await list();
    assert.deepEqual(platforms.find(item => item.name === 'Claude').quota, { status: 'observed', updated_at: timestamp, windows: [
      { kind: 'five_hour', minutes: 300, group: '', models: [], remaining: 0.75, resets_at: short.resets_at },
      { kind: 'seven_day', minutes: 10080, group: 'Fable', models: ['claude-fable'], remaining: 0, resets_at: week.resets_at },
    ] });
    assert.deepEqual(platforms.find(item => item.name === 'Codex').quota, { status: 'unknown' });
    assert.deepEqual(platforms.find(item => item.name === 'DeepSeek').quota, { status: 'unknown' });
    const output = JSON.stringify(platforms);
    assert.ok(!output.includes(api_key_ref) && !output.includes('invite-list-fixture-key'));
  });

  await t.test('omits the remaining fraction only for subscription windows whose reset has passed', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = { kind: 'five_hour', minutes: 300, group: '', models: [], used: 1, resets_at: now - 60 };
    const active = { kind: 'seven_day', minutes: 10080, group: '', models: [], used: 0.25, resets_at: now + 86400 };
    const undated = { kind: 'other', minutes: 0, group: 'Special', models: ['special'], used: 0.5, resets_at: 0 };
    await api(config, '/quotas', { account: 'Codex', quota: { windows: [expired, active, undated] } });
    const { platforms } = await list();
    const { windows } = platforms.find(item => item.name === 'Codex').quota;
    assert.deepEqual(windows[0], { kind: 'five_hour', minutes: 300, group: '', models: [], resets_at: expired.resets_at, status: 'reset_passed' });
    assert.equal(windows[1].remaining, 0.75);
    assert.equal(windows[2].remaining, 0.5);
  });

  const invited = await control('invite', { name: 'Claude' });
  assert.equal(invited.project_access, 'read');
  const invite_notices = await notices();
  assert.equal(invite_notices.length, initial.notices.length + 1);
  assert.match(invite_notices.at(-1).text, /邀请 Claude 加入/);
  await control('away', { member: invited.member });
  const away = await snapshot();
  assert.deepEqual(await control('invite', { name: invited.member }), { member: invited.member, rejoined: true });
  const back = await snapshot();
  assert.equal(back.notices.length, away.notices.length + 1);
  assert.match(back.notices.at(-1).text, /请回了 Claude/);

  const { revision } = (await api(config, '/guest')).data;
  await api(config, '/guest/invite', { revision, invite_id: 'invite-list-test' });
  await api(config, '/guest/redeem', { invite_id: 'invite-list-test', guest_id: 'guest-list-test', key_id: 'key-list-test',
    token_hash: createHash('sha256').update('guest-list-fixture-token').digest('hex') });
  await api(config, '/guest/activate', { guest_id: 'guest-list-test' });
  const active_guest = await snapshot();
  await assert.rejects(list(), /外部用户在场|external user/i);
  assert.deepEqual(await snapshot(), active_guest);
});

test('a host can switch adapters only within its project access limit', async t => {
  const f = await fixture(t);
  const member = 'Codex-review';
  const launched = await launch_discussion(f.home, { ...f.input, room: { title: '接入方式权限', mode: 'free', host: 'Codex',
    members: ['Codex', member], submission_id: randomUUID() }, host_permissions: { items: ['member_config'] } }, f.options);
  const config = load_config(launched.config_path);
  const access_file = join(f.directory, 'host.access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  const switch_adapter = adapter => host_control(f.home, 'adapter', { member, adapter, access_file });
  const setup = (host_access, profile) => {
    const current = load_config(launched.config_path);
    current.participants.Codex.project_access = host_access;
    Object.assign(current.participants[member], { session_id: 'fixture-session', ...profile });
    writeFileSync(launched.config_path, JSON.stringify(current));
  };
  const entry = () => {
    const profile = load_config(launched.config_path).participants[member];
    return [profile.adapter, profile.session_id, profile.project_access];
  };
  setup('write', { adapter: 'codex', project_access: 'full' });
  await assert.rejects(switch_adapter('codex_cli'), /(?:上限为 |access up to )write.*full/);
  assert.deepEqual(entry(), ['codex', 'fixture-session', 'full']);
  setup('write', { project_access: 'write' });
  assert.equal((await switch_adapter('codex_cli')).adapter, 'codex_cli');
  assert.deepEqual(entry(), ['codex_cli', 'fixture-session', 'write']);
  for (const host_access of ['read', 'write']) {
    setup(host_access, {});
    await assert.rejects(switch_adapter('codex'), /不再受本机项目权限档位约束|remove the runner’s project access limits/);
    assert.deepEqual(entry(), ['codex_cli', 'fixture-session', 'write']);
  }
  setup('full', {});
  assert.equal((await switch_adapter('codex')).adapter, 'codex');
  assert.deepEqual(entry(), ['codex', 'fixture-session', 'write']);
  const configure = options => host_control(f.home, 'configure', { member, access_file, ...options });
  await assert.rejects(configure({ adapter: 'codex_cli', effort: 'not-a-tier' }), /思考强度/);
  assert.deepEqual(entry(), ['codex', 'fixture-session', 'write']);
  const switched = await configure({ adapter: 'codex_cli', effort: 'high', service_tier: 'fast' });
  assert.deepEqual(switched.changed, ['adapter', 'effort', 'service_tier']);
  assert.deepEqual(entry(), ['codex_cli', 'fixture-session', 'write']);
});

test('MOSS delegates to a project host, receives the answer and can archive only a child', async t => {
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: f.input.participants, create_preferences: { members: ['Claude', 'Codex'], host: 'Claude' } });
  const make_room = async (title, system_kind) => load_config((await launch_discussion(f.home, { site: f.site, entry: 'web',
    participants: f.input.participants, room: { title, mode: 'free', host: 'Codex', members: ['Codex'], system_kind,
      submission_id: randomUUID() } }, f.options)).config_path);
  const moss = await make_room('MOSS', 'steward');
  const unrelated = await make_room('Unrelated');
  const access_file = join(f.directory, 'moss-access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: moss.room, token: moss.members.Codex.token }));
  const control = (action, options) => host_control(f.home, action, { access_file, ...options }, f.options);
  const folder = (await request(f.site, '/api/folders', { name: 'Projects', directories: [f.directory] })).body;
  assert.deepEqual(await control('folders'), { folders: [{ id: folder.id, name: 'Projects', directories: [f.directory], system_kind: '' }] });
  const child = await control('create-room', { title: 'Project', members: 'Codex', host: 'Codex', folder: folder.id });
  assert.equal(child.host, 'Claude');
  assert.deepEqual(child.members, ['Claude', 'Codex']);
  assert.ok(child.folder_id && child.folder_id !== folder.id);
  assert.equal((await request(f.site, `/api/rooms/${child.room_id}`)).body.folder_id, child.folder_id);
  const next = await control('create-room', { title: 'Another project' });
  assert.equal(next.folder_id, child.folder_id);
  const sent = await control('room-post', { room: unrelated.room, text: '@Another only the host should get this', expect: 'reply' });
  const host = (await api(unrelated, '')).free.members[0];
  const work = await api(unrelated, '/executions', { member_id: host.id, client_id: randomUUID() });
  const task = free_task_files(unrelated, host, work, {}, {});
  await host_control(f.home, 'room-post', { access_file: task.access_path, room: moss.room,
    reply_to: sent.message_id, text: 'Project report' });
  assert.ok((await api(moss, '/messages?after=0')).messages.some(message => message.text === 'Project report'));
  await assert.rejects(control('archive-room', { room: unrelated.room }), { status: 403 });
  await control('archive-room', { room: child.room_id });
  assert.equal((await request(f.site, `/api/rooms/${child.room_id}`)).body.archived, true);
});

test('MOSS retries the original template after the website created the room but the runner did not register it', async t => {
  const f = await fixture(t);
  save_launch_settings(f.home, { participants: f.input.participants });
  const moss = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants,
    room: { title: 'MOSS', mode: 'free', host: 'Codex', members: ['Codex'], system_kind: 'steward', submission_id: randomUUID() } }, f.options);
  const parent = load_config(moss.config_path);
  const access_file = join(f.directory, 'moss-access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: parent.room, token: parent.members.Codex.token }));
  const save = (name, host, drive, rounds) => room_templates_command(f.home, { action: 'save', name, set_default: true,
    template: { members: [{ name: host, mode: 'cli' }], host, drive, chain_rounds: rounds } });
  save('Original', 'Codex', 'goal', 4);
  const options = { title: 'Interrupted child', goal: 'Original objective', submission_id: randomUUID(), access_file };
  await assert.rejects(host_control(f.home, 'create-room', options, {
    start_service: async () => { throw new Error('interrupted before registration'); },
  }), /interrupted before registration/);
  assert.equal(read_registry(f.home).length, 1);
  const before = (await request(f.site, '/api/rooms')).body.rooms.find(room => room.title === options.title);
  assert.ok(before?.id);
  assert.equal(load_config(moss.config_path).pending_spawn_launches[0].setup.host_name, 'Codex');
  save('Replacement', 'Claude', 'discussion', 7);
  await assert.rejects(host_control(f.home, 'create-room', { ...options, goal: 'Changed explicit input' }, f.options), /启动配置与原请求不同/);
  const child = await host_control(f.home, 'create-room', options, f.options);
  assert.equal(child.room_id, before.id);
  assert.deepEqual(child.members, ['Codex']);
  const { body: room } = await request(f.site, `/api/rooms/${child.room_id}`);
  assert.equal(room.free.max_rounds, 4);
  assert.equal(room.goal_state.goal.objective, 'Original objective');
  assert.equal(room.session, null);
  assert.deepEqual(load_config(moss.config_path).spawned_rooms, [{ room: child.room_id, submission_id: options.submission_id }]);
  assert.equal(load_config(moss.config_path).pending_spawn_launches, undefined);
});

test('renewing MOSS keeps its room and message history and does not interrupt an active execution', async t => {
  const f = await fixture(t);
  const { steward_command, activate_steward_for_delivery } = await import('../runner/discussion_launch.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', model: 'same-model', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const current = () => load_config(read_registry(f.home)[0]);
  const moss = current();
  await api(moss, '/messages', { author: '用户', text: 'Keep this request', submission_id: randomUUID() });
  const old_host = (await api(moss, '')).free.members[0];
  const run = await api(moss, '/executions', { member_id: old_host.id, client_id: randomUUID() });
  assert.equal((await steward_command(f.home, 'steward-renew')).busy, true);
  assert.equal((await api(moss, '')).host, old_host.name);
  await api(moss, '/messages', { author: old_host.name, text: 'Keep this answer', execution_id: run.id, submission_id: randomUUID() },
    moss.members[old_host.name].token);
  assert.equal(await activate_steward_for_delivery(current(), false), true);
  const fresh = current(), next_host = (await api(fresh, '')).free.members[0];
  assert.equal(fresh.room, room_id);
  assert.notEqual(next_host.id, old_host.id);
  assert.equal(next_host.session_mode, 'new');
  assert.equal((await api(fresh, '')).labels[next_host.name], 'MOSS');
  assert.equal(fresh.participants[next_host.name].model, 'same-model');
  const messages = (await api(fresh, '/messages')).messages;
  const texts = messages.map(message => message.text);
  assert.ok(texts.includes('Keep this request') && texts.includes('Keep this answer'));
  const dividers = messages.filter(message => message.texts?.template === 'steward_session');
  assert.equal(dividers.length, 1);
  assert.equal(dividers[0].texts.text.params.software, 'Codex CLI');
  assert.ok(dividers[0].id > messages.find(message => message.text === 'Keep this answer').id);
});

test('MOSS private speed changes reach the next delivery and survive renewal until switching software', async t => {
  const f = await fixture(t);
  const { steward_command } = await import('../runner/discussion_launch.mjs');
  const participants = { ...f.input.participants, Codex: { ...f.input.participants.Codex, service_tier: 'priority' } };
  save_launch_settings(f.home, { participants }, {
    adapter: 'codex_cli', service_tier: 'priority', private: { adapter: 'codex_cli', model: 'test-model', effort: 'high', service_tier: '', skills: [] },
  });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const command = (action = 'steward', input = {}) => steward_command(f.home, action, { window: 'private', ...input }, f.options);
  const { room_id } = await command('steward', { open: true });
  const current = () => load_config(read_registry(f.home)[0]);
  const original = current(), [name] = Object.keys(original.members), delivered = [];
  const service = new DiscussionService(f.home, (config, store) => new FreeRoomRunner(config, store,
    async (profile, binding, task) => { delivered.push({ profile, task }); return { status: 'accepted', session_id: 'private-thread' }; }));
  try {
    await command('steward-settings', { service_tier: 'ultrafast' });
    assert.equal(current().participants[name].service_tier || '', '');
    await api(original, '/messages', { author: '用户', text: 'Use the new speed', submission_id: randomUUID() });
    for (let attempt = 0; attempt < 5 && !delivered.length; attempt++) await service.tick();
    assert.equal(delivered.length, 1);
    const [{ profile, task }] = delivered;
    assert.deepEqual([profile.model, profile.effort, profile.service_tier], ['test-model', 'high', 'ultrafast']);
    assert.equal((await command()).settings.service_tier, 'ultrafast');
    const { execution_id } = JSON.parse(readFileSync(task.task_path, 'utf8'));
    await api(original, '/messages', { author: name, text: 'Delivered', execution_id, submission_id: randomUUID() }, original.members[name].token);
    await service.tick();
  } finally { await service.close(); }
  const update = speed => room_member_model(f.home, { site: f.site, room_id, name, token: original.token, service_tier: speed });
  assert.equal((await update('default')).service_tier, 'default');
  assert.equal((await command()).settings.service_tier, 'default');
  assert.equal((await command('steward-renew')).room_id, room_id);
  assert.equal(Object.values(current().participants)[0].service_tier, 'default');
  assert.equal((await command('steward-renew', { service_tier: '' })).settings.service_tier, '');
  assert.equal((await command('steward-renew', { service_tier: 'priority' })).settings.service_tier, 'priority');
  const switched = await command('steward-renew', { adapter: 'claude', model: '', effort: '' });
  assert.equal(switched.settings.service_tier, '');
  assert.equal(Object.values(current().participants)[0].service_tier, undefined);
  assert.equal(launch_settings(f.home).steward.service_tier, 'priority');
});

async function moss_group_speed_fixture(t, adapter) {
  let service;
  t.after(() => service?.close());
  const f = await fixture(t);
  const { moss_group_command, steward_command } = await import('../runner/discussion_launch.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter, skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const channel = { id: 'fake', label: 'Fake', capabilities: { groups: true }, ready: () => true,
    groups: async () => ['7', '8'].map(id => ({ id, title: `Group ${id}` })) };
  const group = (action, settings, chat_id = '7') => moss_group_command(f.home, { action, settings, chat_id, channel: channel.id },
    { ...f.options, channels: [channel] });
  const steward = (action = 'steward', input = {}) => steward_command(f.home, action, input, f.options);
  const config = room_id => read_registry(f.home).map(load_config).find(item => item.room === room_id);
  const delivered = [];
  service = new DiscussionService(f.home, (config, store) => new FreeRoomRunner(config, store,
    async (profile, binding, task) => { delivered.push({ profile, task }); return { status: 'accepted' }; }));
  const turn = async room_id => {
    const count = delivered.length;
    await api(config(room_id), '/messages', { author: '用户', text: 'Check group speed', submission_id: randomUUID() });
    for (let attempt = 0; attempt < 5 && delivered.length === count; attempt++) await service.tick();
    assert.equal(delivered.length, count + 1);
    const { profile, task } = delivered.at(-1);
    const { execution_id, member } = JSON.parse(readFileSync(task.task_path, 'utf8'));
    const current = config(room_id);
    await api(current, '/messages', { author: member, text: 'Delivered', execution_id, submission_id: randomUUID() }, current.members[member].token);
    await service.tick();
    return profile;
  };
  return { ...f, group, steward, config, turn };
}

test('MOSS group validates against its next software and applies a speed-only change on the next delivery', async t => {
  const f = await moss_group_speed_fixture(t, 'claude');
  const { room_id } = await f.group('group-enable');
  assert.equal(Object.values(f.config(room_id).participants)[0].adapter, 'claude');
  await f.steward('steward-settings', { adapter: 'codex_cli' });
  const preferences = (await f.steward()).settings.windows['fake:7'];
  assert.equal(preferences.adapter || '', '');
  assert.equal(preferences.window_software.adapter, 'codex_cli');
  assert.equal((await f.group('group-settings', { service_tier: 'priority' })).service_tier, 'priority');
  assert.equal((await f.turn(room_id)).service_tier, 'priority');
  const [member] = Object.keys(f.config(room_id).participants);
  assert.equal((await f.group('group-settings', { service_tier: 'ultrafast' })).window_software.adapter, 'codex_cli');
  assert.equal(f.config(room_id).participants[member].service_tier, 'priority');
  assert.equal((await f.turn(room_id)).service_tier, 'ultrafast');
  assert.ok(f.config(room_id).participants[member]);
});

test('MOSS group clears the speed override when its next software has no speed tiers', async t => {
  const f = await moss_group_speed_fixture(t, 'codex_cli');
  const { room_id } = await f.group('group-enable', { service_tier: 'priority' });
  await f.steward('steward-settings', { adapter: 'claude' });
  const preferences = (await f.steward()).settings.windows['fake:7'];
  assert.equal(preferences.window_software.adapter, 'claude');
  assert.equal(preferences.service_tier, '');
  assert.equal(launch_settings(f.home).steward.windows['fake:7'].service_tier, '');
  await assert.rejects(f.group('group-settings', { service_tier: 'priority' }), /速度档位|speed tier/);
  const delivered = await f.turn(room_id);
  assert.equal(delivered.adapter, 'claude');
  assert.equal(delivered.service_tier || '', '');

  const old_settings = launch_settings(f.home).steward.windows;
  save_launch_settings(f.home, {}, { windows: { ...old_settings, 'fake:8': { service_tier: 'ultrafast' } } });
  const enabled = await f.group('group-enable', undefined, '8');
  assert.equal(enabled.group.window_software.adapter, 'claude');
  assert.equal(launch_settings(f.home).steward.windows['fake:8'].service_tier, '');
});

test('MOSS task preset runs in a separate workspace and its delivered result opens a review of the original request', async t => {
  const f = await fixture(t);
  const { steward_command } = await import('../runner/discussion_launch.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', model: 'review-model', service_tier: 'priority', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const moss = load_config(read_registry(f.home)[0]);
  const access_file = join(f.directory, 'moss-task-access.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: room_id, token: moss.members.Codex.token }));
  const text = 'Produce a short report';
  const spawned = await host_control(f.home, 'create-room', { access_file, title: 'Task', preset: 'task', text,
    cwd: f.directory, host: 'Claude', host_model: 'other-model', access: 'full' }, f.options);
  assert.equal(spawned.preset, 'task');
  const child = read_registry(f.home).map(load_config).find(config => config.room === spawned.room_id);
  assert.equal((await api(child, '')).preset, 'task');
  const project_host = (await api(child, '')).free.members[0];
  assert.equal(child.participants[project_host.name].service_tier, 'priority');
  assert.notEqual(child.cwd, moss.cwd);
  const run = await api(child, '/executions', { member_id: project_host.id, client_id: randomUUID() });
  await api(child, '/messages', { author: project_host.name, text: 'The report is ready', execution_id: run.id,
    submission_id: randomUUID() }, child.members[project_host.name].token);
  await api(moss, '/inbox');
  const moss_host = (await api(moss, '')).free.members[0];
  const review = await api(moss, '/executions', { member_id: moss_host.id, client_id: randomUUID() });
  await user_request_texts(moss, review);
  assert.equal(review.requests[0].steward_review.text, text);
  assert.equal(review.requests[0].steward_review.url, `${f.site}/?room=${spawned.room_id}`);

  writeFileSync(access_file, JSON.stringify({ site: f.site, room: room_id, token: moss.members.Codex.token, execution_id: review.id }));
  const rework_text = 'Revise the conclusion and report back';
  const rework = await host_control(f.home, 'room-post', { access_file, room: spawned.room_id, text: rework_text, expect: 'reply' }, f.options);
  assert.ok(rework.message_id);
  assert.equal((await api(moss, `/messages/${review.requests[0].message_id}`)).relay_report_state, '');
  await api(moss, '/messages', { author: moss_host.name, text: 'Requested revisions', execution_id: review.id,
    submission_id: randomUUID() }, moss.members[moss_host.name].token);
  const revision = await api(child, '/executions', { member_id: project_host.id, client_id: randomUUID() });
  await api(child, '/messages', { author: project_host.name, text: 'Updated report', execution_id: revision.id,
    submission_id: randomUUID() }, child.members[project_host.name].token);
  const second_review = await api(moss, '/executions', { member_id: moss_host.id, client_id: randomUUID() });
  await user_request_texts(moss, second_review);
  assert.notEqual(second_review.requests[0].message_id, review.requests[0].message_id);
  assert.equal(second_review.requests[0].steward_review.text, rework_text);
});

test('experience expiry changes only the deadline through owner settings and records the change', async t => {
  const { home, site, config } = await host_management_fixture(t);
  const source = { kind: 'host', room_id: config.room, message_id: 42 };
  const rule = id => ({ id, text: 'Review migrations', enabled: true, source, sources: [source] });
  const entries = [rule('active'), { ...rule('expired'), expires_at: '2000-01-01T00:00:00.000Z' },
    { ...rule('disabled'), enabled: false }];
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({ host_experience: { entries, suggestions: [] } }));
  const headers = { 'X-CoDiscuss-Local': '1' };
  const expiry = (fields, auth = headers) => request(site, '/api/local/settings',
    { experience: { action: 'expiry', ...fields } }, auth);
  const deadline = '2099-12-02T09:30:00-08:00';
  const utc = '2099-12-02T17:30:00.000Z';
  assert.equal((await expiry({ id: 'active', expires_at: deadline },
    { ...headers, 'X-Discussion-Token': config.members.Codex.token })).status, 403);
  for (const expires_at of [undefined, '2000-01-01T00:00:00Z', '2099-12-02T09:30:00', '2099-02-30T09:30:00Z']) {
    const refused = await expiry({ id: 'active', expires_at });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /ISO 8601/);
  }
  const unknown = await expiry({ id: 'unknown', expires_at: null });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /经验编号不存在|Unknown experience ID/);
  assert.deepEqual(launch_settings(home).host_experience.entries, entries);

  for (const id of ['active', 'expired', 'disabled', 'active']) {
    const result = await expiry({ id, expires_at: deadline });
    assert.equal(result.status, 200, result.body.error);
    const view = result.body.host_experience;
    assert.deepEqual(view.entries.find(row => row.id === id), {
      ...rule(id), enabled: id === 'active', expires_at: utc, scope: 'global',
      updated_at: view.entries.find(row => row.id === id).updated_at,
    });
    assert.deepEqual(view.admissions, []);
  }
  const { history } = launch_settings(home).host_experience;
  const changes = history.filter(row => row.status === 'expiry_changed');
  assert.deepEqual(changes.map(row => [row.actor, row.entry_id, row.previous_expires_at, row.expires_at]),
    [['owner', 'active', null, utc], ['owner', 'expired', entries[1].expires_at, utc], ['owner', 'disabled', null, utc]]);
  assert.equal(history.filter(row => row.status === 'expired').length, 1);
});

test('experience expiry CLI and relayed settings share the owner update', async t => {
  const { home, access_file } = await host_management_fixture(t);
  const item = { id: 'rule', text: 'Review migrations', enabled: true };
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({ host_experience: { entries: [item], suggestions: [] } }));
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home };
  const cli = (args, extra = {}) => spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience', ...args],
    { env: { ...env, ...extra }, encoding: 'utf8' });
  const at = '2099-12-02T17:30:00.000Z';
  for (const flags of [[], ['--at', at, '--clear']]) {
    const rejected = cli(['expiry', '--id', item.id, ...flags]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /--at ISO/);
  }
  assert.match(cli(['expiry', '--help']).stdout, /expiry --id ID.*--at ISO.*--clear/);
  assert.notEqual(cli(['expiry', '--id', item.id, '--at', at], { DISCUSS_ACCESS_FILE: access_file }).status, 0);
  const result = cli(['expiry', '--id', item.id, '--at', at]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).entries[0].expires_at, at);

  const relay = spawnSync(process.execPath, [join(ROOT, 'runner', 'discussion_launch.mjs'), 'settings', '--remote', '--stdin'],
    { env, encoding: 'utf8', input: JSON.stringify({ experience: { action: 'expiry', id: item.id, expires_at: null } }) });
  assert.equal(relay.status, 0, relay.stderr);
  assert.equal(JSON.parse(relay.stdout).host_experience.entries[0].expires_at, null);
  assert.equal(cli(['expiry', '--id', item.id, '--at', at]).status, 0);
  const cleared = cli(['expiry', '--id', item.id, '--clear']);
  assert.equal(cleared.status, 0, cleared.stderr);
  const view = JSON.parse(cleared.stdout);
  assert.equal(view.entries[0].expires_at, null);
  assert.equal(view.history.at(-1).previous_expires_at, at);
  assert.equal(view.history.at(-1).expires_at, null);
});

test('experience batch dispatches once to the active MOSS check and supports owner CLI undo', async t => {
  const f = await fixture(t);
  const { deliver_experience_admission, moss_experience, steward_command } = await import('../runner/discussion_launch.mjs');
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const update = experience => save_launch_settings(f.home, { experience }).host_experience;
  const owner_env = { ...process.env, DISCUSS_SERVICE_HOME: f.home };
  const offline = spawnSync(process.execPath, [join(ROOT, 'runner', 'discussion_launch.mjs'), 'settings', '--remote', '--stdin'],
    { env: owner_env, encoding: 'utf8', input: JSON.stringify({ experience: { action: 'add', text: 'Offline note' } }) });
  assert.equal(offline.status, 0, offline.stderr);
  const note = JSON.parse(offline.stdout).host_experience.entries[0];
  assert.equal(note.text, 'Offline note');
  assert.deepEqual(JSON.parse(offline.stdout).host_experience.admissions, []);
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli' });
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const staged = update({ action: 'suggest', text: 'Review migrations' });
  const candidate = staged.suggestions[0];
  assert.equal(candidate.selected, true);
  assert.deepEqual(staged.admissions ?? [], []);
  const file = join(f.directory, 'merge.json');
  writeFileSync(file, JSON.stringify({ ids: [candidate.id], entries_revision: experience_entries_revision(staged) }));
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience', ...args],
    { env: owner_env, encoding: 'utf8' });
  const started = cli('merge', '--file', file);
  assert.equal(started.status, 0, started.stderr);
  const job = JSON.parse(started.stdout).admissions.at(-1);
  assert.deepEqual([job.operation, job.status, job.candidate_ids], ['merge', 'checking', [candidate.id]]);
  assert.equal(job.staged_entries, undefined);
  await deliver_experience_admission(f.home);
  await deliver_experience_admission(f.home);
  const config = load_config(read_registry(f.home)[0]), access = join(f.directory, 'admission.access.json');
  const room = await api(config, '');
  const host = room.free.members.find(member => member.name === room.host);
  const request = { action: 'admission-read', id: job.id, attempt: job.attempt };
  const credential = { site: f.site, room: room_id, token: config.members[host.name].token };
  writeFileSync(access, JSON.stringify(credential));
  await assert.rejects(moss_experience(f.home, access, request));
  const run = await api(config, '/executions', { member_id: host.id, client_id: randomUUID() });
  writeFileSync(access, JSON.stringify({ ...credential, execution_id: run.id }));
  const read = await moss_experience(f.home, access, request);
  assert.deepEqual(read.entries.map(row => row.text), ['Offline note']);
  assert.deepEqual(read.staged_entries.map(row => row.text), ['Offline note', 'Review migrations']);
  const result = { ...request, action: 'admission-result', entries_revision: read.entries_revision, outcome: 'pass',
    rules: [{ id: candidate.id, text: 'Review migrations' }, { id: note.id, text: note.text }],
    sections: { requirements: [candidate.id], delegation: [], progress: [note.id] } };
  const { job: applied } = await moss_experience(f.home, access, result);
  assert.equal(applied.status, 'effective');
  assert.match(applied.after, /Review migrations/);
  assert.equal(applied.rollback, undefined);
  await assert.rejects(moss_experience(f.home, access, result));
  const undone = cli('undo-merge', '--id', job.id);
  assert.equal(undone.status, 0, undone.stderr);
  assert.deepEqual(JSON.parse(undone.stdout).entries.map(row => row.text), ['Offline note']);
});

test('experience conflict retry requires the current MOSS owner message and stages only authorized candidate edits', async t => {
  const f = await fixture(t);
  const { deliver_experience_admission, moss_experience, steward_command } = await import('../runner/discussion_launch.mjs');
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli' });
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const update = experience => save_launch_settings(f.home, { experience }).host_experience;
  const old = update({ action: 'add', text: 'Prefer remaining subscription capacity.' }).entries[0];
  const state = update({ action: 'suggest', text: 'Always assign backend work to Sol.' });
  const [draft] = state.suggestions;
  const pending = update({ action: 'merge', ids: [draft.id], entries_revision: experience_entries_revision(state) }).admissions.at(-1);
  await deliver_experience_admission(f.home);
  const config = load_config(read_registry(f.home)[0]), access = join(f.directory, 'conflict.access.json');
  const host = (await api(config, '')).free.members.find(row => row.role === 'host');
  const token = config.members[host.name].token;
  const start = async () => {
    const run = await api(config, '/executions', { member_id: host.id, client_id: randomUUID() });
    writeFileSync(access, JSON.stringify({ site: f.site, room: room_id, token, execution_id: run.id }));
    return run.id;
  };
  const run = await start();
  const trigger = (await api(config, '/messages')).messages.find(row => row.submission_id === 'experience-admission-' + pending.attempt);
  const check = { id: pending.id, attempt: pending.attempt, entries_revision: pending.entries_revision };
  const pair = { left_id: old.id, right_id: draft.id, scenario: 'Only the other subscription has capacity.' };
  const result = await moss_experience(f.home, access, { action: 'admission-result', ...check,
    outcome: 'conflict', reason: 'The constraints can disagree.', conflicts: [pair] });
  assert.equal(result.job.reason, 'The constraints can disagree.');
  const retry = { action: 'conflict-retry', id: pending.id, entries_revision: pending.entries_revision,
    edits: [{ id: draft.id, text: 'Use Sol when its subscription has capacity.' }] };
  await assert.rejects(moss_experience(f.home, access, { ...retry, message_id: trigger.id }), { http_status: 403 });
  await api(config, '/messages', { author: host.name, execution_id: run, submission_id: randomUUID(), text: 'Waiting for confirmation.' }, token);
  const user = (await api(config, '/messages', { author: '用户', submission_id: randomUUID(), text: 'Use Sol only when its subscription has capacity.' })).message;
  await start();
  const read = await moss_experience(f.home, access, { action: 'conflict-read', id: pending.id });
  assert.equal(read.candidates[0].id, draft.id);
  await assert.rejects(moss_experience(f.home, access, { ...retry, message_id: user.id, entries_revision: 'stale' }), { http_status: 409 });
  await assert.rejects(moss_experience(f.home, access, { ...retry, message_id: user.id, edits: [{ id: old.id, text: 'Unrelated' }] }));
  const retried = (await moss_experience(f.home, access, { ...retry, message_id: user.id })).job;
  assert.deepEqual([retried.status, retried.retry_of, retried.authorization.message_id], ['checking', pending.id, user.id]);
  const saved = launch_settings(f.home).host_experience;
  assert.equal(saved.entries[0].text, old.text);
  assert.equal(saved.suggestions[0].text, draft.text);
  assert.equal(saved.admissions.at(-1).staged_entries.find(row => row.id === draft.id).text, retry.edits[0].text);
  await assert.rejects(moss_experience(f.home, access, { ...retry, message_id: user.id }), { http_status: 409 });
});

test('daily experience review merges paired configuration, refuses excluded evidence, and runs manually without consuming the schedule', async t => {
  const f = await fixture(t);
  const { experience_review, moss_experience, steward_command } = await import('../runner/discussion_launch.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const paired = spawnSync(process.execPath, [join(ROOT, 'runner', 'discussion_launch.mjs'), 'settings', '--remote', '--stdin'], {
    input: JSON.stringify({ experience: { action: 'review', mode: 'set', kinds: { workflow: false }, lenses: ['smooth'], exclude_rooms: ['private-room'], pinned_rooms: ['pinned-a', 'pinned-b'] } }),
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, encoding: 'utf8',
  });
  assert.equal(paired.status, 0, paired.stderr);
  assert.deepEqual(JSON.parse(paired.stdout).host_experience.review.kinds, { rule: true, workflow: false });
  await assert.rejects(experience_review(f.home, { mode: 'set', kinds: { rule: false } }));
  const before = (await experience_review(f.home, { mode: 'on', at: '04:00', timezone: 'Asia/Shanghai' })).review;
  assert.deepEqual([before.lenses, before.exclude_rooms], [['smooth'], ['private-room']]);
  const disabled = (await experience_review(f.home, { mode: 'off' })).review;
  assert.deepEqual([disabled.enabled, disabled.at, disabled.timezone, disabled.kinds.workflow], [false, '04:00', 'Asia/Shanghai', false]);
  await assert.rejects(experience_review(f.home, { mode: 'set', pinned_rooms: ['private-room'] }), /同时排除|both excluded/);
  const after = await experience_review(f.home, { mode: 'run' });
  assert.deepEqual(after.review, disabled);
  assert.deepEqual([after.manual_run.room_id, after.manual_run.manual], [room_id, true]);
  const moss = load_config(read_registry(f.home)[0]), access = join(f.directory, 'review.access.json');
  const room = await api(moss, '');
  const host = room.free.members.find(member => member.name === room.host);
  const run = await api(moss, '/executions', { member_id: host.id, client_id: randomUUID() });
  writeFileSync(access, JSON.stringify({ site: f.site, room: room_id, token: moss.members[host.name].token, execution_id: run.id }));
  const { message_id, room_id: _, ...context } = after.manual_run;
  await assert.rejects(moss_experience(f.home, access, { action: 'data', review_id: message_id + 1 }));
  const data = await moss_experience(f.home, access, { action: 'data', review_id: message_id });
  assert.deepEqual(data.review_context, context);
  assert.equal(context.activity, undefined, 'manual review does not run the activity gate');
  assert.equal(context.display_timezone, 'Asia/Shanghai');
  const local_time = iso => new Date(Date.parse(iso) + 8 * 60 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
  assert.deepEqual([context.display_from, context.display_to], [local_time(context.from), local_time(context.to)]);
  await assert.rejects(moss_experience(f.home, access, { action: 'propose', kind: 'workflow', room_id: 'ok', message_id: 1 }), /未启用|disabled/);
  await assert.rejects(moss_experience(f.home, access, { action: 'propose', room_id: 'private-room', message_id: 1 }), /已排除|excluded/);
  await assert.rejects(moss_experience(f.home, access, { action: 'propose', room_id: 'ok', message_id: 1,
    extra_sources: [{ room_id: 'private-room', message_id: 2 }] }), /已排除|excluded/);
  assert.deepEqual(context.rooms.map(row => row.room_id), ['pinned-a', 'pinned-b']);
  await experience_review(f.home, { mode: 'set', timezone: 'America/Los_Angeles', pinned_rooms: ['pinned-b', 'pinned-c'] });
  const reread = await moss_experience(f.home, access, { action: 'data', review_id: message_id });
  assert.deepEqual(reread.review_context, context);
  const db = new DatabaseSync(join(f.directory, 'site.sqlite3'));
  try {
    db.prepare('INSERT INTO execution_usage (execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)')
      .run(run.id, room_id, host.id, 8, 0, 0, 2);
  } finally { db.close(); }
  const brief = ['Manual review complete.', context.display_from + ' – ' + context.display_to].join('\n');
  await moss_experience(f.home, access, { action: 'record', room_id, message_id, text: brief });
  const saved = await experience_review(f.home, { mode: 'status' });
  assert.equal(saved.reviews.at(-1).source.manual, true);
  assert.deepEqual([saved.reviews.at(-1).source.from, saved.reviews.at(-1).source.to], [context.from, context.to]);
  assert.deepEqual(saved.reviews.at(-1).rooms, context.rooms);
  assert.deepEqual(saved.reviews.at(-1).text.split('\n').slice(0, 2), brief.split('\n'));
  assert.match(saved.reviews.at(-1).text, /pinned-a/);
  assert.equal(saved.reviews.at(-1).review_tokens, 10);
  assert.deepEqual(saved.review.pinned_rooms, ['pinned-c']);
  assert.equal(saved.review.last_result, null);
  const next = await experience_review(f.home, { mode: 'run' });
  assert.equal(Date.parse(next.manual_run.from), Date.parse(saved.reviews.at(-1).created_at));
  assert.notEqual(next.manual_run.message_id, message_id);
  const cli = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'experience', 'review',
    'set', '--rule', 'off', '--workflow', 'on', '--lenses', 'costly,used_rules', '--exclude-rooms=', '--pin-rooms', 'pinned-d'], {
    env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  const changed = JSON.parse(cli.stdout).review;
  assert.deepEqual(changed.kinds, { rule: false, workflow: true });
  assert.deepEqual(changed.exclude_rooms, []);
  assert.deepEqual(changed.lenses, ['costly', 'used_rules']);
  assert.deepEqual(changed.pinned_rooms, ['pinned-d']);
});

test('daily experience review activity counts recent owner actions on old chains and respects exclusions', async t => {
  const f = await fixture(t);
  const { steward_command } = await import('../runner/discussion_launch.mjs');
  const { prepare_review_context } = await import('../runner/steward_proactive.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const moss = read_registry(f.home).map(load_config).find(config => config.room === room_id);
  const { config_path } = await launch_discussion(f.home, { ...f.input,
    room: { title: 'Older chain', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(config_path);
  const post = text => api(config, '/messages', { author: '用户', text, submission_id: randomUUID() }).then(result => result.message.id);
  const old = await post('old chain'), redirect = await post('new correction');
  const from = '2026-12-02T20:00:00.000Z', through = '2026-12-03T20:00:00.000Z', recent = '2026-12-03T10:00:00.000Z';
  const db = new DatabaseSync(join(f.directory, 'site.sqlite3'));
  try {
    db.prepare('UPDATE messages SET created_at=? WHERE id=?').run('2026-12-01T20:00:00Z', old);
    db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(recent, redirect);
    db.prepare('INSERT INTO dispatch_feedback VALUES (?,?,?,?,?)').run(old, 'good', '', '', recent);
    db.prepare('INSERT INTO dispatch_withdrawals(message_id,redirect_message_id) VALUES (?,?)').run(old, redirect);
    const insert = db.prepare("INSERT INTO room_events(room_id,at,kind,data) VALUES (?,?,'dispatch.user_intervention',?)");
    for (const [room, at, operation] of [[config.room, from, 'retract'], [config.room, recent, 'stop'], [room_id, recent, 'rewind']])
      insert.run(room, Date.parse(at), JSON.stringify({ chain_id: old, operation }));
  } finally { db.close(); }
  const duty = { schedule: { timezone: 'UTC' } };
  const reports = [{ source: { kind: 'moss', cited: 'scheduled' }, created_at: from }];
  const context = await prepare_review_context(moss, duty, reports, new Date(through));
  assert.deepEqual(context.activity, { new_chains: 0, interventions: 3, pinned_rooms: 0,
    operations: { stop: 1, retract: 0, rewind: 0, redirect: 1, good: 1, bad: 0 }, min_new_chains: 3 });
  const excluded = await prepare_review_context(moss, { ...duty, exclude_rooms: [config.room] }, reports, new Date(through));
  assert.equal(excluded.activity.interventions, 0);
  const denied = await request(f.site, '/api/dispatches?view=review-activity',
    undefined, { 'X-Discussion-Token': config.members.Codex.token });
  assert.equal(denied.status, 403);
});

test('daily experience review shares the MOSS duty and validates cross-room sources and limits', async t => {
  const f = await fixture(t);
  const { experience_review, moss_experience, steward_command } = await import('../runner/discussion_launch.mjs');
  await assert.rejects(experience_review(f.home, { mode: 'on' }));
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  assert.equal((await experience_review(f.home, { mode: 'on' })).review.at, '08:00');
  assert.equal((await experience_review(f.home, { mode: 'on', at: '09:30' })).review.at, '09:30');
  const zoned = (await experience_review(f.home, { mode: 'on', at: '09:30', timezone: 'Asia/Tokyo' })).review;
  assert.equal(zoned.timezone, 'Asia/Tokyo');
  assert.equal(new Date(zoned.next_run).getUTCHours(), 0);
  await assert.rejects(experience_review(f.home, { mode: 'on', at: '09:30', timezone: 'Mars/Base' }));
  const duties = (await steward_command(f.home, 'steward-duty', { action: 'list' })).duties;
  assert.equal(duties.length, 1);
  assert.equal(duties[0].schedule.at, '09:30');
  await steward_command(f.home, 'steward-duty', { action: 'remove', id: duties[0].id });
  const moss = load_config(read_registry(f.home)[0]), access = join(f.directory, 'moss.access.json');
  const [member] = Object.keys(moss.members);
  writeFileSync(access, JSON.stringify({ site: f.site, room: room_id, token: moss.members[member].token }));
  assert.equal((await moss_experience(f.home, access, { action: 'data' })).review.enabled, false);
  await experience_review(f.home, { mode: 'on' });
  const scheduled = (await api(moss, '/messages', { author: '用户', text: 'Daily review', steward_scheduled: true,
    duty_id: duties[0].id, deliver: 'window', submission_id: randomUUID() })).message;
  assert.ok(scheduled?.id);
  await moss_experience(f.home, access, { action: 'record', room_id, message_id: scheduled.id, text: 'Nothing to adjust.' });
  assert.equal((await experience_review(f.home, { mode: 'off' })).review.enabled, false);
  assert.deepEqual((await steward_command(f.home, 'steward-duty', { action: 'list' })).duties, []);
  await experience_review(f.home, { mode: 'on' });
  const cleared = await steward_command(f.home, 'steward-settings', { adapter: '' }, f.options);
  assert.equal(cleared.configured, false);
  assert.equal((await steward_command(f.home, 'steward', {}, f.options)).configured, false);
  assert.deepEqual((await steward_command(f.home, 'steward-duty', { action: 'list' })).duties, []);
  assert.deepEqual((await moss_experience(f.home, access, { action: 'data' })).review,
    { configured: false, enabled: false, at: '08:00', last_result: null,
      kinds: { rule: true, workflow: true }, lenses: ['friction', 'smooth'], exclude_rooms: [], pinned_rooms: [] });
  const { config_path } = await launch_discussion(f.home, { ...f.input,
    room: { title: 'Review source', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(config_path);
  const message = (await api(config, '/messages', { author: '用户', text: 'Actual excerpt', submission_id: randomUUID() })).message;
  const input = { room_id: config.room, message_id: message.id, text: 'Review access changes', scope: 'not-a-project-path' };
  const db = new DatabaseSync(join(f.directory, 'site.sqlite3'));
  const rejected_sources = {};
  try {
    const insert = db.prepare('INSERT INTO messages (room_id,author,text,source,submission_id,created_at) VALUES (?,?,?,?,?,?)');
    for (const [kind, author, source] of [['relay', '用户', 'user'], ['visitor', 'guest:visitor', 'guest'], ['system', '系统', 'system']]) {
      rejected_sources[kind] = Number(insert.run(config.room, author, kind, source, randomUUID(), message.created_at).lastInsertRowid);
    }
    db.prepare('INSERT INTO message_relays (message_id, source_room_id, host) VALUES (?, ?, ?)')
      .run(rejected_sources.relay, 'other-room', 'Claude');
  } finally { db.close(); }
  for (const [kind, message_id] of Object.entries(rejected_sources)) {
    await assert.rejects(moss_experience(f.home, access, { ...input, action: 'propose', message_id }),
      /建议须引用|Suggestions must cite|Cite a user message/i, kind);
  }
  await assert.rejects(moss_experience(f.home, access, { ...input, message_id: undefined }));
  await assert.rejects(moss_experience(f.home, access, { ...input, excerpt: 'Invented' }));
  await assert.rejects(moss_experience(f.home, access, { ...input, text: 'x'.repeat(301) }));
  await moss_experience(f.home, access, { ...input, action: 'record', text: 'No change needed' });
  const evidence = text => api(config, '/messages', { author: '用户', text, submission_id: randomUUID() }).then(result => result.message.id);
  const extra_sources = [{ room_id: config.room, message_id: await evidence('Second observation') }];
  await assert.rejects(moss_experience(f.home, access, input), /2 处|2 distinct/);
  await assert.rejects(moss_experience(f.home, access, { ...input, extra_sources: [{ room_id: config.room, message_id: message.id }] }),
    /2 处|2 distinct/);
  await assert.rejects(moss_experience(f.home, access, { ...input, kind: 'workflow', workflow: 'draft', extra_sources }), /3 处|3 distinct/);
  extra_sources.push({ room_id: config.room, message_id: await evidence('Third observation') });
  await moss_experience(f.home, access, { ...input, kind: 'workflow', workflow: 'draft', extra_sources });
  for (let count = 0; count < 9; count++) await moss_experience(f.home, access, { ...input, extra_sources });
  await assert.rejects(moss_experience(f.home, access, { ...input, extra_sources }));
  const state = launch_settings(f.home).host_experience;
  assert.equal(state.suggestions.length, 10);
  assert.equal(state.suggestions[0].source.kind, 'moss');
  assert.ok(state.suggestions.every(item => item.scope === 'global'));
  assert.equal(state.suggestions[0].source.excerpt, 'Actual excerpt');
  assert.deepEqual(state.reviews.map(item => item.text), ['Nothing to adjust.', 'No change needed']);
});

test('a proactive MOSS trigger is system-authored, busy-safe, deduplicated and can be muted', async t => {
  const f = await fixture(t);
  const { steward_command } = await import('../runner/discussion_launch.mjs');
  save_launch_settings(f.home, { participants: f.input.participants }, { adapter: 'codex_cli', skills: [] });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const { room_id } = await steward_command(f.home, 'steward', { open: true }, f.options);
  const config = load_config(read_registry(f.home)[0]);
  const payload = { author: '用户', text: 'waiting_user http://localhost/?room=project #42',
    steward_proactive: true, submission_id: randomUUID() };
  const direct = (body, token) => request(f.site, `/api/rooms/${room_id}/messages`, body, { 'X-Discussion-Token': token });
  assert.equal((await direct(payload, config.members.Codex.token)).status, 403);
  const first = await api(config, '/messages', payload);
  assert.equal(first.message.author, '系统');
  assert.equal(first.message.texts.template, 'steward_proactive');
  assert.equal((await api(config, '/messages', payload)).message.id, first.message.id);
  assert.equal((await api(config, '/messages', { ...payload, submission_id: randomUUID() })).busy, true);
  const host = (await api(config, '')).free.members[0];
  const execution = await api(config, '/executions', { member_id: host.id, client_id: randomUUID() });
  await user_request_texts(config, execution);
  assert.equal(execution.requests[0].steward_proactive, true);
  await steward_command(f.home, 'steward-duty', { action: 'add', text: 'Track replies' });
  const task = free_task_files(config, host, execution, {}, {});
  const delivered = JSON.parse(readFileSync(task.task_path, 'utf8'));
  assert.equal(delivered.duties[0].text, 'Track replies');
  assert.deepEqual(delivered.mutes, []);
  assert.equal(delivered.answer_capture, undefined);
  const answer = await api(config, '/messages', { author: 'Codex', text: 'Project needs input',
    execution_id: execution.id, submission_id: randomUUID() }, config.members.Codex.token);
  const muted = await steward_command(f.home, 'steward-mute', { message_id: answer.message.id, reason: 'Already handled' });
  assert.deepEqual(muted.mutes.map(({ text, reason }) => ({ text, reason })), [{ text: 'Project needs input', reason: 'Already handled' }]);
  assert.equal((await steward_command(f.home, 'steward-mute', { action: 'remove', id: muted.mutes[0].id })).mutes.length, 0);
  const next = { ...payload, submission_id: randomUUID() };
  const trigger = await api(config, '/messages', next);
  const quiet = await api(config, '/executions', { member_id: host.id, client_id: randomUUID() });
  await api(config, `/executions/${quiet.id}`, { action: 'quiet' });
  assert.equal((await api(config, `/messages/${trigger.message.id}`)).texts.quiet.template, 'steward_proactive');
  const repeated = await api(config, '/messages', next);
  assert.equal(repeated.message.id, trigger.message.id);
  const history = (await api(config, '/messages')).messages;
  assert.equal(history.length, 3);
  assert.equal(history.filter(message => message.author === 'Codex').length, 1);
  assert.equal(room_id, config.room);
});

test('an existing room host sends directly to an unrelated room', async t => {
  const f = await fixture(t);
  async function create(title) {
    const result = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants,
      room: { title, mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
    return load_config(result.config_path);
  }
  const first = await create('来源'), other = await create('目标');
  const access_file = join(f.directory, 'peer-host.json');
  writeFileSync(access_file, JSON.stringify({ site: f.site, room: first.room, token: first.members.Codex.token }));
  const control = (action, options = {}) => host_control(f.home, action, { access_file, room: other.room, ...options });
  assert.deepEqual((await control('rooms')).links, []);
  await assert.rejects(api(first, '/host-room-post', { target_room_id: other.room, text: '冒名' }), /403/);
  const original = await control('room-post', { text: '请答复' });
  const host = (await api(other, '')).free.members[0];
  const work = await api(other, '/executions', { member_id: host.id, client_id: randomUUID() });
  await user_request_texts(other, work);
  const task = free_task_files(other, host, work, {}, {});
  const relay = JSON.parse(readFileSync(task.task_path, 'utf8')).requests[0].relay;
  assert.ok(relay.reply.includes(`room-post --room ${first.room} --reply-to ${original.message_id} --body-file`));
  assert.ok(task.prompt.includes(relay.reply));
  const answer = await host_control(f.home, 'room-post', { access_file: task.access_path,
    room: first.room, reply_to: original.message_id, text: '答复' });
  assert.equal((await api(other, `/messages/${answer.answer_id}`)).execution_id, work.id);
  const receipt = await control('room-post', { text: '通知', expect: 'none' });
  assert.equal((await api(other, `/messages/${receipt.message_id}`)).relay_expect, 'none');
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  const panel = create_panel({ data: f.home, key: randomUUID(), port: 0 });
  const admin = (...args) => admin_cli([...args, '--data', f.home], {
    client: async () => (path, body) => panel.api('POST', '/api/' + path, body), print() {},
  });
  assert.deepEqual((await admin('room-links', first.room)).links, []);
  await assert.rejects(control('room-post', { room: 'missing', text: '通知' }), /404/);
  assert.equal((await control('rooms')).links.length, 0);
  assert.equal((await api(other, `/messages/${receipt.message_id}`)).relay_relation, null);
  await assert.rejects(control('room-post', { text: '打断', interrupt: true }), /仅父房间|Only the parent/);
  await api(other, '/archive', { actor: '用户' });
  await assert.rejects(control('room-post', { text: '归档后' }), /409/);
});

test('a host creates a room inside its project, linked both ways, that cannot create rooms, up to the limit', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const project = join(f.directory, 'project');
  mkdirSync(join(project, 'sub'), { recursive: true });
  const { api_key_ref } = save_api_key(f.home, { base_url: 'https://api.typesafe.ai/v1', api_key: 'test-key' });
  const scheduler = { provider: 'jev', model: 'jev-latest', api_key_ref };
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token, cwd: project,
    scheduler, image_generation: true, api_max_requests: 120,
    room: { title: '父房间', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path);
  await api(config, '/budget', { max_rounds: 0 });
  const host_access = join(f.directory, 'host.access.json');
  writeFileSync(host_access, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  const body_file = join(project, 'handoff.md');
  writeFileSync(body_file, '先列方案\n再给验收结果', 'utf8');
  const create = (extra = {}) => host_control(f.home, 'create-room', { access_file: host_access, title: '子任务', members: 'Codex,Codex,Codex,Claude', cwd: 'sub',
    body_file, submission_id: 'first-room', ...extra }, f.options);
  await assert.rejects(create(), /新建房间/);
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items: ['execution', 'roster', 'create_rooms'], room_limit: 1 } }, { 'X-CoDiscuss-Local': '1' });
  await assert.rejects(create({ cwd: '..' }), /子目录/);
  await assert.rejects(create({ model_specialist: 'Codex' }), /仅房主|owner/i);
  await assert.rejects(create({ folder: 'some-folder' }), /--folder/);
  await assert.rejects(create({ access: 'root' }), /read、write、auto 或 full|read, write, auto or full/);
  await assert.rejects(create({ access: 'write' }), /改项目权限/);
  const folder = (await request(f.site, '/api/folders', { name: '项目' })).body.id;
  assert.ok(folder);
  const stale_profile = load_config(launched.config_path);
  stale_profile.participants.Codex.effort = 'unsupported';
  stale_profile.participants.Codex.project_access = 'write';
  writeFileSync(launched.config_path, JSON.stringify(stale_profile));
  await request(f.site, '/api/local/room-workflow', { room_id: config.room, action: 'host', permissions: { items: ['execution', 'roster', 'create_rooms', 'project_access'], room_limit: 1 } }, { 'X-CoDiscuss-Local': '1' });
  await assert.rejects(create({ access: 'full' }), /(?:上限为 |access up to )write.*full/);
  await api(config, '/folder', { actor: '用户', folder_id: folder });
  await assert.rejects(create({ access: 'write', host: 'Claude', host_service_tier: 'fast' }), /速度档位|speed tier/);
  const created = await create({ access: 'write', host_service_tier: ' FAST ' });
  assert.deepEqual([created.host, created.members, created.project_access, created.cwd], ['Codex', ['Codex', 'Codex-2', 'Codex-3', 'Claude'], 'write', join(project, 'sub')]);
  // The new room's host is this host's own expert in a new session; it inherits room settings and host permissions minus creating rooms.
  const child = load_config(read_registry(f.home).find(path => load_config(path).room === created.room_id));
  assert.equal(child.participants.Codex.service_tier, 'priority');
  const child_view = await api(child, '');
  assert.equal(child_view.folder_id, folder);
  assert.equal(child_view.free.max_rounds, 0);
  assert.deepEqual(child.scheduler, config.scheduler);
  assert.equal(child.image_generation, true);
  assert.equal(child.api_max_requests, 120);
  await api(config, '/folder', { actor: '用户', folder_id: null });
  assert.deepEqual([child.participants.Codex.adapter, child.participants.Codex.project_access, child.participants.Codex.session_id], ['codex_cli', 'write', undefined]);
  assert.deepEqual(host_permissions(child).items, ['execution', 'project_access', 'roster']);
  assert.deepEqual(load_config(launched.config_path).spawned_rooms, [{ room: created.room_id, submission_id: 'first-room' }]);
  const sent = async source => (await api(source, '/messages?after=0')).messages.filter(message => message.source === 'room_relay_sent');
  const parent_card = (await api(config, '/messages?after=0')).messages.find(message => message.source === 'room_link');
  assert.deepEqual([parent_card.source, parent_card.link_room, parent_card.link_relation], ['room_link', created.room_id, 'child']);
  const child_messages = (await api(child, '/messages?after=0')).messages;
  assert.deepEqual(child_messages.map(message => [message.source, message.link_relation, message.relay_room]),
    [['room_link', 'parent', null], ['user', null, config.room]]);
  // A retry returns the same room; a new one is over the limit; posting only reaches rooms this one created.
  assert.equal((await create({ access: 'write', host_service_tier: 'priority' })).room_id, created.room_id);
  await assert.rejects(create({ access: 'write', host_service_tier: 'ultrafast' }), /启动配置与原请求不同/);
  assert.equal((await api(child, '/messages?after=0')).messages.length, 2);
  await assert.rejects(create({ submission_id: 'second-room' }), /上限 1|limit of 1/);
  await assert.rejects(host_control(f.home, 'room-post', { access_file: host_access, room: 'elsewhere', text: '你好' }), /404/);
  assert.equal(child_messages.at(-1).text, '先列方案\n再给验收结果');
  assert.equal(child_messages.at(-1).relay_member, 'Codex');
  assert.deepEqual((await sent(config)).map(m => [m.text, m.relay_sent_message_id]), [[child_messages.at(-1).text, child_messages.at(-1).id]]);
  const queued = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'host-control', 'room-post',
    '--access-file', host_access, '--room', created.room_id, '--body-file', body_file], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: f.home },
  });
  assert.equal(queued.status, 0, queued.stderr);
  assert.ok(JSON.parse(queued.stdout).queued);
  assert.equal((await sent(config)).at(-1).relay_sent_queued_id, JSON.parse(queued.stdout).queued);
  await assert.rejects(host_control(f.home, 'room-post', { access_file: host_access, room: created.room_id,
    body_file: host_access }), /项目或草稿目录|project or drafts/);
  const receiver = (await api(child, '')).free.members.find(member => member.name === 'Codex');
  const running = await api(child, '/executions', { member_id: receiver.id, client_id: randomUUID() });
  await api(child, `/executions/${running.id}`, { action: 'delivery', stoppable: true, progress: true });
  const posted = await host_control(f.home, 'room-post', { access_file: host_access, room: created.room_id, interrupt: true, text: '进展如何' });
  assert.equal((await api(child, '/messages?after=0')).messages.at(-1).id, posted.message_id);
  assert.equal((await sent(config)).at(-1).relay_sent_message_id, posted.message_id);
  assert.equal((await sent(config)).at(-1).relay_sent_interrupted, 1);
  // The new room's host answers back; with the owner's limit set, the two hosts pass at most that many until the owner speaks again.
  const child_access = join(f.directory, 'child.access.json');
  writeFileSync(child_access, JSON.stringify({ site: f.site, room: created.room_id, member: 'Codex', token: child.members.Codex.token }));
  await assert.rejects(host_control(f.home, 'room-post', { access_file: child_access, room: config.room, text: '调整', interrupt: true }), /仅父房间|Only the parent/);
  const back = await host_control(f.home, 'room-post', { access_file: child_access, room: config.room, text: '方案已列好' });
  assert.equal((await api(config, '/messages?after=0')).messages.at(-1).relay_room, created.room_id);
  assert.equal((await sent(child)).at(-1).relay_sent_message_id, back.message_id);
  save_launch_settings(f.home, { create_preferences: { relay_rounds: 10 } });
  for (let index = 0; index < 7; index += 1) await host_control(f.home, 'room-post', { access_file: host_access, room: created.room_id, interrupt: true, text: `第 ${index} 次` });
  await assert.rejects(host_control(f.home, 'room-post', { access_file: child_access, room: config.room, text: '再来' }), /上限/);
  await api(config, '/messages', { author: '用户', text: '继续', submission_id: randomUUID() });
  assert.ok((await host_control(f.home, 'room-post', { access_file: child_access, room: config.room, text: '再来' })).queued);
  await api(child, '/archive', { actor: '用户' });
  const replacement = await create({ submission_id: 'second-room', title: '替补子房间' });
  assert.notEqual(replacement.room_id, created.room_id);
  assert.deepEqual(load_config(launched.config_path).spawned_rooms, [{ room: replacement.room_id, submission_id: 'second-room' }]);
});

test('workflow CLI checks and saves a project category separately from the same global ID', async t => {
  const f = await fixture(t), cwd = join(f.directory, 'project'), dir = join(f.directory, 'input');
  mkdirSync(cwd);
  mkdirSync(dir);
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: shared\nmetadata:\n  category: business\n---\n项目流程。\n');
  save_workflow(f.home, { id: 'shared', skill: '全局流程。', category: 'writing' }, validate_preset, REPLACE);
  const command = (...args) => {
    const result = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', ...args], {
      encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const scope = ['--scope', 'project', '--project', cwd];
  assert.equal(command('workflow-check', '--dir', dir, ...scope).category, 'business');
  const saved = command('workflow-save', '--dir', dir, ...scope);
  assert.equal(saved.scope, 'project');
  assert.equal(saved.category, 'business');
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: shared\nmetadata:\n  category: office\n---\n项目流程。\n');
  assert.equal(command('workflow-save', '--dir', dir, ...scope, '--revision', saved.revision).category, 'office');
  assert.equal(get_workflow(f.home, 'shared').category, 'writing');
});

test('same-ID workflows stay distinct when preflighting, creating and enabling in a room', async t => {
  const f = await fixture(t), cwd = join(f.directory, 'project');
  mkdirSync(cwd);
  save_launch_projects(f.home, { projects: [{ name: '项目', path: cwd }] });
  const { id: project_id } = account_roots(f.home).find(root => root.kind === 'project');
  const id = 'shared', token = randomUUID() + randomUUID();
  save_workflow(f.home, { id, label: '全局流程', skill: '全局。' }, validate_preset, REPLACE);
  save_workflow({ service_home: f.home, project_dir: cwd, project_id }, { id, label: '项目流程', skill: '项目。',
    agents: [{ card: 'lead', name: 'Codex-lead', project_access: 'read' }] }, validate_preset, REPLACE);
  const workflow = { id, scope: 'project', project_id, members: { lead: 'Codex' } };
  const input = { site: f.site, entry: 'web', cwd, token, participants: f.input.participants, workflow,
    room: { title: '同名工作流验证', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } };
  const file = join(f.directory, 'start.json');
  writeFileSync(file, JSON.stringify(input));
  const checked = spawnSync(process.execPath, [join(ROOT, 'runner', 'codiscuss.mjs'), 'launch', 'start', '--file', file, '--dry-run'], {
    encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: f.home }, windowsHide: true });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).dry_run, true);
  await assert.rejects(launch_discussion(f.home, { ...input, workflow: { id, scope: 'global', members: workflow.members } }, f.options), /lead/);
  assert.equal((await request(f.site, '/api/rooms')).body.rooms.length, 0);
  const start = () => launch_discussion(f.home, JSON.parse(readFileSync(file, 'utf8')), f.options);
  const launched = await start(), config = load_config(launched.config_path);
  assert.deepEqual(config.workflow, { ...workflow, enabled: true });
  assert.equal((await start()).room.id, launched.room.id);
  assert.equal(f.starts.length, 1);
  const first_prompt = free_task_files(config, { name: 'Codex', role: 'host' }, { id: 1, read_until: 0, requests: [] }, {}, {
    workflow: (await import('../runner/workflows.mjs')).load_room_workflow(config), room_members: [{ name: 'Codex', label: 'Codex', status: 'active' }],
  });
  assert.match(readFileSync(first_prompt.task_path, 'utf8'), /项目流程/);
  const owner = { site: f.site, room_id: config.room, token, action: 'enable' };
  const global = await room_workflow(f.home, { ...owner, workflow: { id, scope: 'global', members: {} } });
  assert.deepEqual([global.workflow.scope, global.workflow.label, global.workflow.members], ['global', '全局流程', {}]);
  const { relayed_command } = await import('../runner/remote_launch.mjs');
  const paired = relayed_command(f.site, 'room-workflow', { ...owner, workflow });
  assert.deepEqual(paired.input.workflow, workflow);
  const project = await room_workflow(f.home, paired.input);
  assert.deepEqual([project.workflow.scope, project.workflow.project_id, project.workflow.label], ['project', project_id, '项目流程']);
});

test('a workflow bound at creation ends when its members are sent away, resumes with their sessions, and is replaced by another', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先拟提纲，再写正文。', agents: [
    { card: 'host', name: 'Codex-host', project_access: 'read' }, { card: 'writer', name: 'Claude-writer', project_access: 'read' }] }, validate_preset, REPLACE);
  const workflow = { id: 'writing', members: { host: 'Codex', writer: 'Claude' } };
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token, workflow,
    room: { title: '无项目工作流', mode: 'free', host: 'Codex', members: ['Codex', 'Claude'], submission_id: randomUUID() } }, f.options);
  const input = { site: f.site, room_id: launched.room.id, token }, config = load_config(launched.config_path);
  assert.equal(dirname(config.cwd), `${f.home}-workspace`);
  assert.deepEqual(config.workflow, { ...workflow, enabled: true });
  await assert.rejects(room_workflow(f.home, { ...input, token: 'wrong-owner', action: 'away' }), /403/);
  await api(config, '/messages', { author: '用户', text: '@Claude 写正文', to: ['Claude'], submission_id: randomUUID() });
  await room_workflow(f.home, { ...input, action: 'away' });
  let room = await api(config, '');
  const claude = room.free.members.find(member => member.name === 'Claude');
  assert.equal(room.free.members.find(member => member.name === 'Codex').status, 'active', 'the host stays');
  assert.equal(claude.status, 'away');
  assert.ok(room.free.requests.filter(request => request.member_id === claude.id).every(request => request.status === 'cancelled'));
  assert.deepEqual(load_config(launched.config_path).workflow, { ...workflow, enabled: false }, 'it ends but remembers who played which card');
  await room_workflow(f.home, { ...input, action: 'back' });
  room = await api(config, '');
  assert.deepEqual(room.free.members.map(member => [member.name, member.status]), [['Codex', 'active'], ['Claude', 'active']]);
  assert.deepEqual(load_config(launched.config_path).participants, config.participants, 'each member returns to its own session');
  assert.equal(load_config(launched.config_path).workflow.enabled, true);
  // Another workflow replaces this one instead of asking to stop it first; the old members stay as ordinary members.
  save_workflow(f.home, { id: 'review', label: '评审', skill: '先审再改。', agents: [] }, validate_preset, REPLACE);
  await room_workflow(f.home, { ...input, action: 'enable', workflow: { id: 'review', members: {} } });
  assert.deepEqual(load_config(launched.config_path).workflow, { id: 'review', enabled: true, members: {} });
  assert.equal((await api(config, '')).free.members.length, 2);
});

test('a card added to a workflow in use joins when the host names it, and a refresh drops deleted cards', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const writer = { card: 'writer', name: 'Claude-writer', project_access: 'read' };
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先写再审。', agents: [writer] }, validate_preset, REPLACE);
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token,
    workflow: { id: 'writing', members: { writer: 'Claude' } },
    room: { title: '工作流补卡', mode: 'free', host: 'Codex', members: ['Codex', 'Claude'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path), input = { site: f.site, room_id: launched.room.id, token };
  const host_access = join(f.directory, 'host.access.json');
  writeFileSync(host_access, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  const other_access = join(f.directory, 'other.access.json');
  writeFileSync(other_access, JSON.stringify({ site: f.site, room: config.room, member: 'Claude', token: config.members.Claude.token }));
  // The library edit adds a card; enabling the workflow authorized its cards, so the host needs no other grant.
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先写再审。', agents: [writer,
    { card: 'reviewer', name: 'Claude-reviewer', label: '审稿', project_access: 'read' }] }, validate_preset, REPLACE);
  assert.equal(config.host_workflows, undefined);
  await assert.rejects(join_workflow(f.home, { access_file: other_access, cards: ['reviewer'] }), /主持人/);
  await assert.rejects(join_workflow(f.home, { access_file: host_access, cards: ['writer'] }), /已有成员/);
  await assert.rejects(join_workflow(f.home, { access_file: host_access, cards: ['nobody'] }), /没有这些卡片/);
  const joined = await join_workflow(f.home, { access_file: host_access, cards: ['reviewer'] });
  assert.deepEqual(joined.members, { writer: 'Claude', reviewer: 'Claude-reviewer' });
  const room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === 'Claude-reviewer').status, 'active');
  assert.equal(room.labels['Claude-reviewer'], '审稿');
  // The owner's refresh after the card is deleted takes it out of the binding; its member stays as an ordinary member.
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先写再审。', agents: [writer] }, validate_preset, REPLACE);
  await assert.rejects(room_workflow(f.home, { ...input, token: 'wrong-owner', action: 'sync' }), /403/);
  const synced = await room_workflow(f.home, { ...input, action: 'sync' });
  assert.deepEqual(synced.members, { writer: 'Claude' });
  assert.deepEqual(load_config(launched.config_path).workflow, { id: 'writing', enabled: true, members: { writer: 'Claude' } });
  assert.equal((await api(config, '')).free.members.find(member => member.name === 'Claude-reviewer').status, 'active');
});

for (const configured of [false, true]) {
  test(`DeepSeek and Grok workflow cards ${configured ? 'prefer configured local software over an API key' : 'fall back to a saved official API key without local settings'}`, async t => {
    const f = await fixture(t), token = randomUUID() + randomUUID(), id = 'provider-test';
    const providers = [['DeepSeek', 'deepseek_harness'], ['Grok', 'grok_cli']];
    const local = Object.fromEntries(providers.map(([platform, adapter]) => [platform, { adapter, executable: process.execPath }]));
    const keys = Object.fromEntries(providers.map(([platform]) => [platform,
      save_api_key(f.home, { base_url: API_PROVIDERS[platform].base_url, api_key: 'test-only' }).api_key_ref]));
    save_launch_settings(f.home, { participants: { ...f.input.participants, ...(configured ? local : {}) } });
    const workflow = { id, label: 'Provider test', skill: 'Try the configured providers.', agents: [] };
    save_workflow(f.home, workflow, validate_preset, REPLACE);
    const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token,
      workflow: { id, members: {} }, room: { title: 'Provider test', mode: 'free', host: 'Codex', members: ['Codex'], submission_id: randomUUID() } }, f.options);
    const agents = providers.map(([platform]) => ({ card: platform.toLowerCase(), name: platform + '-' + platform.toLowerCase(), project_access: 'full' }));
    save_workflow(f.home, { ...workflow, agents }, validate_preset, REPLACE);
    const joined = await room_workflow(f.home, { site: f.site, room_id: launched.room.id, token, action: 'sync' });
    const members = load_config(launched.config_path).participants;
    for (const [platform, adapter] of providers) {
      const name = platform + '-' + platform.toLowerCase();
      assert.equal(joined.members[platform.toLowerCase()], name);
      const member = members[name];
      if (configured) {
        assert.equal(member.adapter, adapter);
        assert.equal(member.executable, process.execPath);
        assert.equal(member.api_key_ref, undefined);
      } else {
        assert.equal(member.adapter, 'api');
        assert.equal(member.base_url, API_PROVIDERS[platform].base_url);
        assert.equal(member.api_key_ref, keys[platform]);
      }
    }
  });
}

test('a sub-workflow brings its own cards only when the host uses it, and sends them away when done', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const writer = { card: 'writer', name: 'Claude-writer', project_access: 'read' };
  const sub_workflows = [{ id: 'rehearsal', label: '剧情试演', description: '剧情试演', skill: '试演。',
    agents: [{ card: 'hero', name: 'Claude-hero', label: '主角视角', project_access: 'read', system_prompt: '你是主角。' }] }];
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先写再审。', agents: [writer], sub_workflows }, validate_preset, REPLACE);
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token,
    workflow: { id: 'writing', members: { writer: 'Claude' } },
    room: { title: '子工作流', mode: 'free', host: 'Codex', members: ['Codex', 'Claude'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path), input = { site: f.site, room_id: launched.room.id, token };
  const host_access = join(f.directory, 'host.access.json');
  writeFileSync(host_access, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  // The owner's refresh fills the main flow only; a sub-workflow's card is no missing card.
  assert.deepEqual((await room_workflow(f.home, { ...input, action: 'sync' })).members, { writer: 'Claude' });
  await assert.rejects(join_workflow(f.home, { access_file: host_access, sub: 'nothing' }), /没有子工作流/);
  const joined = await join_workflow(f.home, { access_file: host_access, sub: 'rehearsal' });
  assert.deepEqual(joined.members, { writer: 'Claude', hero: 'Claude-hero' });
  assert.equal((await api(config, '')).labels['Claude-hero'], '主角视角');
  const left = await leave_sub_workflow(f.home, { access_file: host_access, sub: 'rehearsal' });
  assert.deepEqual(left.away, ['Claude-hero']);
  let room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === 'Claude-hero').status, 'away');
  assert.equal(room.free.members.find(member => member.name === 'Claude').status, 'active', 'the main flow stays');
  // A refresh keeps the sub-workflow's card in the binding; using it again brings the same member back.
  assert.deepEqual((await room_workflow(f.home, { ...input, action: 'sync' })).members, { writer: 'Claude', hero: 'Claude-hero' });
  await join_workflow(f.home, { access_file: host_access, sub: 'rehearsal' });
  room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === 'Claude-hero').status, 'active');
  assert.equal(room.free.members.length, 3);
});

test('one card brings several members under names of their own, and each comes back to its own session', async t => {
  const f = await fixture(t), token = randomUUID() + randomUUID();
  save_launch_settings(f.home, { participants: f.input.participants });
  const writer = { card: 'writer', name: 'Claude-writer', project_access: 'read' };
  const sub_workflows = [{ id: 'rehearsal', label: '角色代入', description: '角色代入', skill: '代入。',
    agents: [{ card: 'character', name: 'Claude-character', label: '角色', project_access: 'read', system_prompt: '你是这个人物。' }] }];
  save_workflow(f.home, { id: 'writing', label: '写作', skill: '先写再审。', agents: [writer], sub_workflows }, validate_preset, REPLACE);
  const launched = await launch_discussion(f.home, { site: f.site, entry: 'web', participants: f.input.participants, token,
    workflow: { id: 'writing', members: { writer: 'Claude' } },
    room: { title: '一卡多人', mode: 'free', host: 'Codex', members: ['Codex', 'Claude'], submission_id: randomUUID() } }, f.options);
  const config = load_config(launched.config_path);
  const host_access = join(f.directory, 'host.access.json');
  writeFileSync(host_access, JSON.stringify({ site: f.site, room: config.room, member: 'Codex', token: config.members.Codex.token }));
  await assert.rejects(join_workflow(f.home, { access_file: host_access, label: '角色·小满' }), /--card/);
  const first = await join_workflow(f.home, { access_file: host_access, cards: ['character'], label: '角色·小满' });
  const second = await join_workflow(f.home, { access_file: host_access, cards: ['character'], label: '角色·她' });
  assert.notEqual(first.member, second.member);
  assert.deepEqual(second.members, { writer: 'Claude', character: first.member });
  assert.deepEqual(second.extra_members, { [second.member]: 'character' });
  let room = await api(config, '');
  assert.deepEqual([room.labels[first.member], room.labels[second.member]], ['角色·小满', '角色·她']);
  // Asking again for a name this card's member has brings no one new; a name another member has is refused.
  assert.equal((await join_workflow(f.home, { access_file: host_access, cards: ['character'], label: '角色·她' })).member, second.member);
  await assert.rejects(join_workflow(f.home, { access_file: host_access, cards: ['writer'], label: '角色·她' }), /已有显示名/);
  // Sending one away leaves the other; the same name brings back the same member, in its own session.
  const left = await leave_sub_workflow(f.home, { access_file: host_access, member: '角色·她' });
  assert.deepEqual(left.away, [second.member]);
  await assert.rejects(leave_sub_workflow(f.home, { access_file: host_access, member: 'Claude' }), /主线成员不能这样请离/);
  room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === second.member).status, 'away');
  assert.equal(room.free.members.find(member => member.name === first.member).status, 'active');
  const back = await join_workflow(f.home, { access_file: host_access, cards: ['character'], label: '角色·她' });
  assert.equal(back.member, second.member);
  assert.equal(back.returned, true);
  room = await api(config, '');
  assert.equal(room.free.members.find(member => member.name === second.member).status, 'active');
  assert.equal(room.free.members.length, 4);
  // Leaving the sub-workflow sends all its members away, the further ones included.
  const all = await leave_sub_workflow(f.home, { access_file: host_access, sub: 'rehearsal' });
  assert.deepEqual(all.away.sort(), [first.member, second.member].sort());
  assert.deepEqual(load_config(launched.config_path).workflow.extra_members, { [second.member]: 'character' }, 'the binding remembers who plays which card');
});

test('members join, leave and return while a free room keeps running', async t => {
  const f = await fixture(t);
  const owner = randomUUID() + randomUUID();
  const input = { site: f.site, entry: 'web', participants: f.input.participants, token: owner,
    room: { title: '多人协作', goal: 'x', mode: 'free', members: ['Claude'], submission_id: randomUUID() } };
  const launched = await launch_discussion(f.home, input, f.options);
  const room_id = launched.room.id, path = `/api/rooms/${room_id}`, auth = { 'X-Discussion-Token': owner };
  await assert.rejects(room_member(f.home, { site: f.site, room_id, token: 'wrong'.repeat(8), action: 'add', name: 'Codex' }), /403/);
  const added = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'add', name: 'Codex',
    participants: { Codex: f.input.participants.Codex } });
  assert.deepEqual(added.free.members.map(member => member.name), ['Claude', 'Codex']);
  assert.ok(!JSON.stringify(added).includes(load_config(launched.config_path).members.Codex.token));
  const delivered = [];
  const service = new DiscussionService(f.home, (current, store) => new FreeRoomRunner(current, store,
    async (_, binding, task) => { delivered.push(task.participant); return { status: 'accepted' }; }));
  try {
    await service.tick();
    await request(f.site, `${path}/messages`, { author: '用户', text: '两位都看看', to: ['Claude', 'Codex'], submission_id: randomUUID() }, auth);
    await service.tick();
    assert.deepEqual(delivered.sort(), ['Claude', 'Codex']);
    const codex = (await request(f.site, path)).body.free.members.find(member => member.name === 'Codex');
    const old_token = load_config(launched.config_path).members.Codex.token;
    assert.equal((await request(f.site, `${path}/members/${codex.id}`, { action: 'away' }, auth)).status, 200);
    await service.tick();
    const back = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'rejoin', name: 'Codex' });
    assert.equal(back.free.members.find(member => member.name === 'Codex').status, 'active');
    assert.notEqual(load_config(launched.config_path).members.Codex.token, old_token);
    assert.equal((await request(f.site, `${path}/messages`, { author: 'Codex', text: '旧凭证', submission_id: randomUUID() },
      { 'X-Discussion-Token': old_token })).status, 403);
    const manual = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'add', name: 'Antigravity', access: 'manual' });
    const access = JSON.parse(readFileSync(manual.access_file, 'utf8'));
    assert.ok(!JSON.stringify(manual).includes(access.token));
    assert.equal(manual.free.members.find(member => member.name === 'Antigravity').access, 'manual');
    assert.equal((await request(f.site, `${path}/messages`, { author: 'Antigravity', text: '手动接入', source: 'cli', submission_id: randomUUID() },
      { 'X-Discussion-Token': access.token })).status, 201);
    // A removed member's name stays bound locally, so inviting it again joins under the next free name.
    assert.equal((await request(f.site, `${path}/members/${codex.id}`, { action: 'remove' }, auth)).status, 200);
    const again = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'add', name: 'Codex',
      member_token: randomUUID() + randomUUID(), participants: { Codex: f.input.participants.Codex } });
    assert.equal(again.member, 'Codex-2');
    await room_member_model(f.home, { site: f.site, room_id, token: owner, name: 'Codex-2', model: 'gpt-x', effort: 'high' });
    assert.deepEqual([load_config(launched.config_path).participants['Codex-2'].model, load_config(launched.config_path).participants['Codex-2'].effort], ['gpt-x', 'high']);
    // The card marks the change until a run starts with it; a task posted into the member's own window does not count.
    const pending = async () => (await room_models(f.home, { site: f.site, room_id, token: owner }, { read_defaults: async () => ({}), read_session: () => ({}) }))
      .participants['Codex-2'].model_pending;
    assert.equal(await pending(), 'next');
    const runtime = new DatabaseSync(join(load_config(launched.config_path).data_directory, 'runtime.sqlite3'));
    try {
      runtime.exec('CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      runtime.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run('settings-applied:Codex-2', String(Date.now() + 1));
    } finally { runtime.close(); }
    assert.equal(await pending(), undefined);
    await assert.rejects(room_member_model(f.home, { site: f.site, room_id, token: owner, name: 'Codex-2', effort: 'huge' }), /不支持思考强度/);
    await room_member_model(f.home, { site: f.site, room_id, token: owner, name: 'Codex-2', model: '', effort: '' });
    assert.equal(Object.hasOwn(load_config(launched.config_path).participants['Codex-2'], 'model'), false);
  } finally { await service.close(); }
});

test('a running discussion admits a woken or manual expert without pausing', async t => {
  const f = await fixture(t);
  const owner = randomUUID() + randomUUID();
  const launched = await launch_discussion(f.home, { ...f.input, token: owner }, f.options);
  const room_id = launched.room.id;
  assert.equal((await request(f.site, `/api/rooms/${room_id}`)).body.session.status, 'active');
  const store = new DiscussionStore(join(f.directory, 'context-check'));
  try {
    store.context(load_config(launched.config_path));
    const manual = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'add', name: 'Antigravity', access: 'manual' });
    const manual_room = (await request(f.site, `/api/rooms/${room_id}`)).body;
    assert.deepEqual([manual_room.session.status, manual_room.experts.Antigravity, manual.access], ['active', 'cli', 'manual']);
    assert.equal(Object.hasOwn(load_config(launched.config_path).participants, 'Antigravity'), false);
    const added = await room_member(f.home, { site: f.site, room_id, token: owner, action: 'add', name: 'Claude', new_instance: true,
      participants: { Claude: f.input.participants.Claude } });
    assert.equal(added.member, 'Claude-2');
    const added_room = (await request(f.site, `/api/rooms/${room_id}`)).body;
    assert.deepEqual([added_room.session.status, added_room.experts['Claude-2']], ['active', 'cli']);
    const after = load_config(launched.config_path);
    assert.doesNotThrow(() => store.context(after), 'an invited expert only adds a context entry');
    assert.throws(() => store.context({ ...after, participants: { ...after.participants, Claude: { ...after.participants.Claude, cwd: f.directory } } }), /发生变化/);
  } finally { store.close(); }
});

test('an invited existing session must exist locally, and Claude resumes only from its original directory, even outside the room project', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: join(f.directory, 'codex-home'), CLAUDE_CONFIG_DIR: join(f.directory, 'claude-home') };
  const codex_id = '019ffa5b-9022-7450-b9e0-3c058026dd94', claude_id = randomUUID();
  mkdirSync(join(env.CODEX_HOME, 'sessions', '2026', '10', '21'), { recursive: true });
  writeFileSync(join(env.CODEX_HOME, 'sessions', '2026', '10', '21', `rollout-2026-10-21T10-00-00-${codex_id}.jsonl`), '{}\n');
  const original = join(f.directory, 'original'), other = join(f.directory, 'other');
  for (const path of [original, other, join(env.CLAUDE_CONFIG_DIR, 'projects', 'encoded-original')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'projects', 'encoded-original', `${claude_id}.jsonl`),
    `{"type":"queue-operation"}\n${JSON.stringify({ type: 'user', cwd: original })}\n`);
  assert.equal(borrowed_session('Codex', { adapter: 'codex', session_id: codex_id }, '', env).session_id, codex_id);
  assert.throws(() => borrowed_session('Codex', { adapter: 'codex_cli', session_id: randomUUID() }, '', env), /找不到 Codex CLI 会话/);
  assert.throws(() => borrowed_session('Codex', { adapter: 'codex_cli', session_id: '../../x' }, '', env), /格式不正确/);
  assert.equal(borrowed_session('Claude', { adapter: 'claude', session_id: claude_id }, '', env).cwd, original, 'without a project the session keeps its directory');
  assert.equal(borrowed_session('Claude', { adapter: 'claude', session_id: claude_id }, original, env).cwd, original);
  assert.equal(borrowed_session('Claude', { adapter: 'claude', session_id: claude_id }, other, env).cwd, original, 'a session elsewhere joins working in its own directory');
  assert.throws(() => borrowed_session('Claude', { adapter: 'claude', session_id: claude_id, cwd: other }, other, env), /只能在原目录续接/);
  assert.throws(() => borrowed_session('Antigravity', { adapter: 'antigravity_cli', session_id: claude_id }, '', env), /找不到 Antigravity CLI 会话/);
  assert.throws(() => borrowed_session('Grok', { adapter: 'api', session_id: claude_id }, '', env), /只有 Codex CLI、Codex App、Claude Code、Antigravity CLI、Antigravity App 可以接入已有会话/);
  const owner = randomUUID() + randomUUID();
  const launched = await launch_discussion(f.home, { ...f.input, token: owner }, f.options);
  await assert.rejects(room_member(f.home, { site: f.site, room_id: launched.room.id, token: owner, action: 'add', name: 'Claude-2',
    participants: { 'Claude-2': { ...f.input.participants.Claude, session_id: randomUUID() } } }), /找不到 Claude Code 会话/, 'a mistyped ID never reaches the room');
  assert.equal((await request(f.site, `/api/rooms/${launched.room.id}`)).body.experts['Claude-2'], undefined);
});

test('a manual Claude expert\'s reported session is registered as a hosted participant, and a missing session is refused', async t => {
  const f = await fixture(t);
  const claude_home = join(f.directory, 'claude-home-adopt'), claude_id = randomUUID();
  const launched = await launch_discussion(f.home, { ...f.input, token: randomUUID() + randomUUID() }, f.options);
  const cwd = load_config(launched.config_path).cwd || join(f.directory, 'original');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(claude_home, 'projects', 'encoded'), { recursive: true });
  writeFileSync(join(claude_home, 'projects', 'encoded', `${claude_id}.jsonl`), `${JSON.stringify({ type: 'user', cwd })}\n`);
  save_launch_settings(f.home, { participants: { Claude: { adapter: 'claude', executable: process.execPath, model: 'opus', effort: 'high' } } });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claude_home;
  try {
    assert.throws(() => adopt_member_profile(f.home, launched.config_path, 'Claude-2', randomUUID(), 'claude', randomUUID() + randomUUID()), /找不到 Claude Code 会话/);
    assert.equal(Object.hasOwn(load_config(launched.config_path).participants, 'Claude-2'), false);
    adopt_member_profile(f.home, launched.config_path, 'Claude-2', claude_id, 'claude', randomUUID() + randomUUID());
    const profile = load_config(launched.config_path).participants['Claude-2'];
    assert.deepEqual([profile.adapter, profile.session_id], ['claude', claude_id]);
    assert.equal(profile.project_access, 'own', 'a manually started member keeps its own session permissions');
    assert.deepEqual([profile.model, profile.effort], [undefined, undefined], 'the machine default never overrides the model chosen in that session');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('a manual Codex expert is hosted through the app for a desktop chat and the CLI otherwise', async t => {
  const f = await fixture(t);
  const codex_home = join(f.directory, 'codex-home-adopt'), [desktop_id, cli_id] = [randomUUID(), randomUUID()];
  const launched = await launch_discussion(f.home, { ...f.input, token: randomUUID() + randomUUID() }, f.options);
  mkdirSync(join(codex_home, 'sessions', '2026', '10', '23'), { recursive: true });
  for (const [id, originator] of [[desktop_id, 'Codex Desktop'], [cli_id, 'codex_cli_rs']]) {
    writeFileSync(join(codex_home, 'sessions', '2026', '10', '23', `rollout-2026-10-23T08-00-00-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, originator } })}
`);
  }
  // A saved CLI effort must not block hosting a desktop chat, whose App takes no effort.
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex_cli', executable: process.execPath, effort: 'medium' } } });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex_home;
  try {
    assert.equal(adopt_member_profile(f.home, launched.config_path, 'Codex-2', desktop_id, 'codex', randomUUID() + randomUUID()), 'codex');
    assert.equal(adopt_member_profile(f.home, launched.config_path, 'Codex-3', cli_id, 'codex', randomUUID() + randomUUID()), 'codex_cli');
    const { participants } = load_config(launched.config_path);
    assert.deepEqual([participants['Codex-2'].session_id, participants['Codex-3'].session_id], [desktop_id, cli_id]);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
  }
});

test('a manual agy expert\'s reported conversation is hosted under its own project, an App one through a Sidecar, and a missing conversation is refused', async t => {
  const f = await fixture(t);
  const home = join(f.directory, 'agy-user-home'), conversation_id = randomUUID();
  const launched = await launch_discussion(f.home, { ...f.input, token: randomUUID() + randomUUID() }, f.options);
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${conversation_id}.db`), '');
  save_launch_settings(f.home, { participants: { Antigravity: { adapter: 'antigravity_cli', executable: process.execPath } } });
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  try {
    assert.throws(() => adopt_member_profile(f.home, launched.config_path, 'Antigravity-2', randomUUID(), 'antigravity'), /找不到 Antigravity CLI 会话/);
    assert.equal(adopt_member_profile(f.home, launched.config_path, 'Antigravity-2', conversation_id, 'antigravity', randomUUID() + randomUUID()), 'antigravity_cli');
    const profile = load_config(launched.config_path).participants['Antigravity-2'];
    assert.deepEqual([profile.adapter, profile.session_id], ['antigravity_cli', conversation_id]);
    // An App conversation lives in the App's own store and is reached through a Sidecar the App starts for this room.
    const app_id = randomUUID();
    mkdirSync(join(home, '.gemini', 'antigravity', 'conversations'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity', 'conversations', `${app_id}.db`), '');
    assert.equal(adopt_member_profile(f.home, launched.config_path, 'Antigravity-3', app_id, 'antigravity', randomUUID() + randomUUID()), 'antigravity');
    const app = load_config(launched.config_path).participants['Antigravity-3'];
    assert.deepEqual([app.adapter, app.session_id, app.project_access], ['antigravity', app_id, 'own']);
    const sidecars = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'config.json'), 'utf8')).sidecars;
    assert.deepEqual(Object.values(sidecars).map(item => [item.enabled, item.projectId]), [[true, 'outside-of-project']]);
    const [sidecar_id] = Object.keys(sidecars);
    const sidecar = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'sidecars', sidecar_id, 'sidecar.json'), 'utf8'));
    assert.equal(resolve(sidecar.env.CODISCUSS_IPC_DIRECTORY), resolve(app.ipc_directory));
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('syncing publishes this computer\'s state, and launch tasks a site returns are never run', async t => {
  const { machine_link, sync_remote_launches, unlink_machine } = await import('../runner/remote_launch.mjs');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-relay-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const link = machine_link(home, 'https://site.test/');
  assert.match(link.id, /^[0-9a-f]{32}$/);
  assert.match(link.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(machine_link(home, 'https://site.test'), link);
  const [project] = save_launch_projects(home, { projects: [{ name: '演示', path: home }] }).projects;
  assert.match(project.id, /^[0-9a-f]{16}$/);
  assert.equal(save_launch_projects(home, { projects: [{ ...project, name: '改名' }] }).projects[0].id, project.id);

  const calls = [], logged = [], original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  // A site answering with old-style launch tasks (as a controlled site could) gets no launch and no claim.
  const launches = [{ id: 'relay-1', request: { token: 't', room: { title: '远程', members: [] }, participants: { Codex: { project_access: 'full' } } } }];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, token: options.headers['X-Machine-Token'], body: JSON.parse(options.body) });
    return new Response(JSON.stringify(url.endsWith('/sync') ? { launches } : { status: 'ok' }), { status: 200 });
  };
  await sync_remote_launches(home, { log: line => logged.push(line) });
  const { public_key, sign_key, devices, ...published } = calls[0].body;
  assert.deepEqual(published, { projects: [{ id: project.id, name: '改名' }], clients: {} });
  assert.deepEqual(Object.keys(sign_key).sort(), ['crv', 'kty', 'x', 'y'], 'the device-list signing key is published');
  assert.deepEqual(JSON.parse(devices.body).devices, [], 'with a signed, still empty device list');
  assert.deepEqual(Object.keys(public_key).sort(), ['crv', 'kty', 'x', 'y']);
  assert.equal(link.private_key, undefined, 'the browser forwards the pairing, so it never carries the private key');
  assert.equal(calls.length, 1, 'only the sync itself: nothing is claimed or launched');
  assert.match(logged[0], /已忽略/);

  const log = line => logged.push(line);
  logged.length = 0;
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('DNS lookup'), { code: 'ENOTFOUND' }) }); };
  for (let i = 0; i < 3; i++) await sync_remote_launches(home, { log });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ENOTFOUND/);
  globalThis.fetch = async () => Response.json({});
  await sync_remote_launches(home, { log });
  await sync_remote_launches(home, { log });
  assert.equal(logged.length, 2);
  assert.match(logged[1], /已恢复.*秒.*3 次/);

  unlink_machine(home, 'https://site.test');
  calls.length = 0;
  await sync_remote_launches(home);
  assert.equal(calls.length, 0);
});

test('relayed commands are decrypted, pinned to the site and answered encrypted', async t => {
  const { machine_link, relay_cipher, relay_commands, relayed_command, seal, sync_remote_launches, unseal } = await import('../runner/remote_launch.mjs');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-relay-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  machine_link(home, 'https://site.test');
  assert.deepEqual(relayed_command('https://site.test', 'room-member', { room_id: 'r', access_file: 'x', site: 'https://evil.test' }),
    { command: 'room-member', input: { room_id: 'r', site: 'https://site.test', entry: 'web' }, browser: false });
  assert.deepEqual(relayed_command('https://site.test', 'settings', undefined), { command: 'settings', input: undefined, browser: false });
  assert.equal(relayed_command('https://site.test', 'launch', { room: {} }).command, 'start');
  for (const action of ['pick-directory', 'machine-link', 'room-config']) assert.throws(() => relayed_command('https://site.test', action, {}), /不能经其他设备执行/);

  const calls = [], original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let commands = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    return new Response(JSON.stringify(url.endsWith('/sync') ? { launches: [] } : url.endsWith('/claim') ? { commands } : { status: 'done' }), { status: 200 });
  };
  await sync_remote_launches(home);
  const machine_key = calls[0].body.public_key;
  // The sending device: an ephemeral key pair, a shared key, and the command sealed under its id.
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const key = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), machine_key);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const device = await pair_test_device(home, (await import('../runner/remote_launch.mjs')).machine_links(home).sites['https://site.test'].id);
  const sealed = await seal(key, await device.seal('command-0000000001', { action: 'room-member', payload: { room_id: 'r', action: 'add', name: 'Antigravity' } }), 'command-0000000001');
  const unsigned = await seal(key, { body: JSON.stringify({ action: 'room-member', payload: { room_id: 'r' }, sent_at: Date.now() }) }, 'command-0000000003');
  commands = [{ id: 'command-0000000001', envelope: { ...sealed, key: { kty, crv, x, y } } },
    { id: 'command-0000000002', envelope: { ...sealed, key: { kty, crv, x, y } } },
    { id: 'command-0000000003', envelope: { ...unsigned, key: { kty, crv, x, y } } }];
  const ran = [];
  const running = await relay_commands(home, { wait: 0, run: async request => { ran.push(request); return { status: 200, body: { member: 'Antigravity' } }; } });
  await Promise.all(running);
  assert.equal(calls[1].body.wait, 0);
  assert.deepEqual(ran, [{ command: 'room-member', input: { room_id: 'r', action: 'add', name: 'Antigravity', site: 'https://site.test', entry: 'web' }, browser: false, device: device.id }],
    'a command sealed under another id, or not signed by a paired device, is not run');
  const answer = calls.find(call => call.url.endsWith('/commands/command-0000000001'));
  assert.deepEqual(await unseal(key, answer.body.envelope, 'command-0000000001:response'), { status: 200, body: { member: 'Antigravity' } });
  assert.ok(!calls.some(call => call.url.endsWith('/commands/command-0000000002')));
  const refused = calls.find(call => call.url.endsWith('/commands/command-0000000003'));
  assert.match((await unseal(key, refused.body.envelope, 'command-0000000003:response')).body.error, /还没有与电脑配对/);
});

test('the computer keeps its pairing secrets sealed on Windows, and seals a file an older version left in the clear', async t => {
  const { machine_link, machine_links } = await import('../runner/remote_launch.mjs');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-links-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'machine-links.json');
  const { token } = machine_link(home, 'https://site.test');
  assert.equal(machine_links(home).sites['https://site.test'].token, token);
  if (process.platform !== 'win32') return;
  assert.ok(!readFileSync(path, 'utf8').includes(token), 'the token is not readable from the file alone');
  const old = { sites: { 'https://old.test': { id: 'old-machine', token: 'cd'.repeat(32), name: 'old' } } };
  writeFileSync(path, JSON.stringify(old));
  assert.deepEqual(machine_links(home), old);
  assert.ok(!readFileSync(path, 'utf8').includes('cd'.repeat(32)), 'sealed on first read');
  assert.deepEqual(machine_links(home), old);
});

test('the relay channel reaches only local room routes, as the bridge, and answers compressed and encrypted', async t => {
  const { machine_link, machine_links, relay_cipher, seal } = await import('../runner/remote_launch.mjs');
  const { answer_request, room_api } = await import('../runner/relay_channel.mjs');
  const { gunzipSync } = await import('node:zlib');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-relay-channel-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  machine_link(home, 'https://site.test');
  writeFileSync(join(home, 'site-connections.json'), JSON.stringify({ sites: { 'https://site.test': { token_hash: 'a'.repeat(64) } } }));
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: 9876 }));
  const calls = [];
  const fetcher = async (url, options) => { calls.push({ url, options }); return Response.json({ messages: [] }); };

  for (const path of ['/api/local/settings', '/api/admin', '/api/rooms/../local/settings', 'http://evil.test/api/rooms', '/api/rooms?x=<script>']) {
    assert.equal((await room_api(home, 'https://site.test', { path }, { fetcher })).status, 400, path);
  }
  assert.equal(calls.length, 0, 'a refused route never reaches the local website');
  const read = await room_api(home, 'https://site.test', { path: '/api/rooms/abc123/messages?after=0&limit=200' }, { fetcher });
  assert.deepEqual(read, { status: 200, body: { messages: [] } });
  assert.equal((await room_api(home, 'https://site.test', { path: '/api/sites' }, { fetcher })).status, 200);
  assert.equal(calls.pop().url, 'http://127.0.0.1:9876/api/sites');
  assert.equal(calls[0].url, 'http://127.0.0.1:9876/api/rooms/abc123/messages?after=0&limit=200');
  const bridge = calls[0].options.headers['X-CoDiscuss-Bridge'];
  assert.match(bridge, /^[0-9a-f]{64}$/);
  assert.equal(calls[0].options.headers['X-CoDiscuss-Bridge-Site'], 'https://site.test');
  const connection = JSON.parse(readFileSync(join(home, 'site-connections.json'), 'utf8')).sites['https://site.test'];
  assert.equal(connection.bridge_hash, (await import('node:crypto')).createHash('sha256').update(bridge).digest('hex'), 'the local website keeps only the hash');
  assert.equal(connection.token_hash, 'a'.repeat(64), 'the browser connection is kept');

  // A device seals the request under its id; the answer comes back gzipped and bound to the same id.
  const link = machine_links(home).sites['https://site.test'];
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const key = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), link.public_key);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const id = 'relay-request-0000000001';
  const device = await pair_test_device(home, link.id);
  const sealed = await seal(key, await device.seal(id, { timing_version: 1, action: 'room-api', payload: { method: 'POST', path: '/api/rooms/abc123/messages', body: { text: '外出' } } }), id);
  const timing = { received_at: performance.now() };
  const answer = await answer_request(home, 'https://site.test', link, { id, envelope: { ...sealed, key: { kty, crv, x, y } } }, { fetcher, timing });
  timing.queued_before_send = 321;
  assert.equal(answer.type, 'response');
  assert.equal(answer.envelope.encoding, 'gzip');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(answer.envelope.iv, 'base64'), additionalData: new TextEncoder().encode(`${id}:response`) },
    key, Buffer.from(answer.envelope.data, 'base64'));
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(plain)).toString()), { status: 200, body: { messages: [] } });
  assert.deepEqual(JSON.parse(calls[1].options.body), { text: '外出' });
  const sidecar = answer.envelope.timing;
  const timing_plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(sidecar.iv, 'base64'),
    additionalData: new TextEncoder().encode(`${id}:timing`) }, key, Buffer.from(sidecar.data, 'base64'));
  const observed = JSON.parse(gunzipSync(Buffer.from(timing_plain)));
  assert.ok(observed.computer_ms >= 0);
  const log_file = join(home, 'relay-timing.jsonl');
  async function feedback(request_id) {
    const receipt = await device.seal(request_id, { action: 'timing-report', timing_reports: [
      { id, total: 130, worker: 110, relay: 100, d1: 3, rpc: 105, db: 'EWR', dc: 'HKG', mc: 'SJC', token: bridge, path: '/private/marker' }] });
    const cipher = await seal(key, receipt, request_id);
    return answer_request(home, 'https://site.test', link, { id: request_id, envelope: { ...cipher, key: { kty, crv, x, y } } });
  }
  await feedback('timing-feedback-00000001');
  for (let i = 0; i < 100 && !existsSync(log_file); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const log_text = readFileSync(log_file, 'utf8');
  assert.equal(JSON.parse(log_text).mobile_ms, 20);
  assert.equal(JSON.parse(log_text).d1_ms, 3);
  assert.equal(JSON.parse(log_text).relay_overhead_ms, 5);
  assert.equal(JSON.parse(log_text).primary_colo, "EWR");
  assert.equal(JSON.parse(log_text).frame_bytes, Buffer.byteLength(JSON.stringify(answer)));
  assert.equal(JSON.parse(log_text).buffered_bytes, 321);
  for (const secret of [bridge, 'abc123', '/private/marker', '外出']) assert.ok(!log_text.includes(secret));
  // Make the destination unwritable as a file; the signed operation must still return its normal answer.
  rmSync(log_file);
  mkdirSync(log_file);
  const second_id = 'relay-request-0000000099';
  const second = await seal(key, await device.seal(second_id, { action: 'room-api', payload: { path: '/api/rooms' } }), second_id);
  await answer_request(home, 'https://site.test', link, { id: second_id, envelope: { ...second, key: { kty, crv, x, y } } }, { fetcher });
  const failed_id = 'timing-feedback-00000002';
  const failed = await seal(key, await device.seal(failed_id, { action: 'timing-report', timing_reports: [{ id: second_id }] }), failed_id);
  const accepted = await answer_request(home, 'https://site.test', link, { id: failed_id, envelope: { ...failed, key: { kty, crv, x, y } } });
  assert.equal(accepted.type, 'response');
  const prior_calls = calls.length;
  await assert.rejects(answer_request(home, 'https://site.test', link, { id: 'relay-request-0000000002', envelope: { ...sealed, key: { kty, crv, x, y } } }, { fetcher }),
    'a request sealed under another id is not run');
  assert.equal(calls.length, prior_calls);

  // An answer over the website's 1 MiB frame would close the connection for every request; only that request fails.
  // An in-process manager without a service lock cannot answer from a cold launch subprocess.
  const share_manager = (await import('../runner/share_service.mjs')).start_share_manager(home);
  try {
    const share_id = 'relay-share-jobs-0000001';
    const request = { action: 'share-job', target: 'computer', payload: { op: 'list' } };
    const envelope = await seal(key, await device.seal(share_id, request), share_id);
    const answer = await answer_request(home, 'https://site.test', link, { id: share_id, envelope: { ...envelope, key: { kty, crv, x, y } } });
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(answer.envelope.iv, 'base64'), additionalData: new TextEncoder().encode(share_id + ':response') },
      key, Buffer.from(answer.envelope.data, 'base64'));
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(plaintext)).toString()), { status: 200, body: { enabled: true, jobs: [] } });
  } finally { share_manager.close(); }

  const huge = 'relay-request-0000000003';
  const big = await seal(key, await device.seal(huge, { action: 'room-api', payload: { method: 'GET', path: '/api/rooms/abc123/messages' } }), huge);
  const noise = (await import('node:crypto')).randomBytes(900 * 1024).toString('base64');
  const oversized = await answer_request(home, 'https://site.test', link, { id: huge, envelope: { ...big, key: { kty, crv, x, y } } },
    { fetcher: async () => Response.json({ noise }) });
  assert.ok(JSON.stringify(oversized).length < 1024 * 1024);
  const refused = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(oversized.envelope.iv, 'base64'), additionalData: new TextEncoder().encode(`${huge}:response`) },
    key, Buffer.from(oversized.envelope.data, 'base64'));
  assert.equal(JSON.parse(gunzipSync(Buffer.from(refused)).toString()).status, 413);

  // A read the device already holds goes out conditionally; the ETag comes back, and an unchanged read is a bare 304.
  const etag = `"${'b'.repeat(32)}"`;
  const tagged = async (url, options) => { calls.push({ url, options }); return options.headers['If-None-Match'] === etag
    ? new Response(null, { status: 304, headers: { ETag: etag } }) : Response.json({ id: 'abc123' }, { headers: { ETag: etag } }); };
  assert.deepEqual(await room_api(home, 'https://site.test', { path: '/api/rooms/abc123' }, { fetcher: tagged }), { status: 200, body: { id: 'abc123' }, etag });
  assert.deepEqual(await room_api(home, 'https://site.test', { path: '/api/rooms/abc123', etag }, { fetcher: tagged }), { status: 304, etag });
  await room_api(home, 'https://site.test', { path: '/api/rooms/abc123', etag: 'x\r\nX-Evil: 1' }, { fetcher: tagged });
  assert.equal(calls.at(-1).options.headers['If-None-Match'], undefined, 'only a well-formed ETag is forwarded');
});

test('the relay channel reads and sends files in parts, and runs computer-room operations with the credentials kept here', async t => {
  const { machine_link } = await import('../runner/remote_launch.mjs');
  const { computer_command, room_api, room_upload } = await import('../runner/relay_channel.mjs');
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-relay-files-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  machine_link(home, 'https://site.test');
  writeFileSync(join(home, 'site-connections.json'), JSON.stringify({ sites: { 'https://site.test': {} } }));
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: 9876 }));

  // A file larger than one frame is read in parts.
  const file = Buffer.alloc(900 * 1024, 7);
  const reader = async (url, options) => {
    assert.equal(new URL(url).searchParams.get('download'), '1');
    const [, first, requested_last] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range).map(Number);
    const last = Math.min(requested_last, file.length - 1);
    return new Response(file.subarray(first, last + 1), { status: 206, headers: {
      'Content-Type': 'image/png', 'Content-Range': `bytes ${first}-${last}/${file.length}`, 'Content-Length': last - first + 1 } });
  };
  const path = '/api/rooms/abc123/attachments/f1/content?download=1';
  const first = await room_api(home, 'https://site.test', { path }, { fetcher: reader });
  const rest = await room_api(home, 'https://site.test', { path, offset: Buffer.from(first.body_base64, 'base64').length }, { fetcher: reader });
  assert.equal(first.total, file.length);
  assert.ok(Buffer.concat([Buffer.from(first.body_base64, 'base64'), Buffer.from(rest.body_base64, 'base64')]).equals(file));
  let cancelled = false;
  await assert.rejects(room_api(home, 'https://site.test', { path }, { fetcher: async () => ({
    status: 200, headers: new Headers({ 'Content-Length': String(3 * 1024 ** 3), 'Content-Type': 'application/octet-stream' }),
    body: { async cancel() { cancelled = true; } },
    async arrayBuffer() { assert.fail('must refuse an oversized whole body before reading it'); },
  }) }));
  assert.equal(cancelled, true);

  // A selected ZIP entry asks the computer for only its requested byte range.
  const archive_entry = '/api/rooms/abc123/attachments/f1/zip?entry=notes%2Etxt';
  const selected = await room_api(home, 'https://site.test', { path: archive_entry, offset: 5 }, { fetcher: async (url, options) => {
    assert.match(options.headers.Range, /^bytes=5-\d+$/);
    return new Response('rest', { status: 206, headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 5-8/9', 'Content-Length': 4 } });
  } });
  assert.equal(selected.total, 9);
  assert.equal(Buffer.from(selected.body_base64, 'base64').toString(), 'rest');
  // An attachment's bytes are asked by range too; an empty file answers no bytes rather than an error.
  const piece = await room_api(home, 'https://site.test', { path, offset: 3 }, { fetcher: async (url, options) => {
    assert.match(options.headers.Range, /^bytes=3-\d+$/);
    return new Response('def', { status: 206, headers: { 'Content-Type': 'application/pdf', 'Content-Range': 'bytes 3-5/6', 'Content-Length': 3 } });
  } });
  assert.deepEqual([piece.total, piece.content_type, Buffer.from(piece.body_base64, 'base64').toString()], [6, 'application/pdf', 'def']);
  const empty = await room_api(home, 'https://site.test', { path }, { fetcher: async () => new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */0' } }) });
  assert.deepEqual([empty.status, empty.total, empty.body_base64], [200, 0, '']);

  // An upload reaches the local website once, whole, after every part has arrived; a resent part is not counted twice.
  const sent = [];
  const writer = async (url, options) => { sent.push({ url, options }); return Response.json({ attachment: { id: 'new' } }); };
  const upload = { id: 'upload-000000000001', path: '/api/rooms/abc123/attachments?file_name=a.png&actor=%E7%94%A8%E6%88%B7', total: 2, size: 6 };
  assert.deepEqual(await room_upload(home, 'https://site.test', { ...upload, index: 0, data: Buffer.from('abc').toString('base64') }, { fetcher: writer }),
    { status: 200, body: { received: 1, missing: [1] } });
  await room_upload(home, 'https://site.test', { ...upload, index: 0, data: Buffer.from('abc').toString('base64') }, { fetcher: writer });
  assert.equal(sent.length, 0);
  const done = await room_upload(home, 'https://site.test', { ...upload, index: 1, data: Buffer.from('def').toString('base64') }, { fetcher: writer });
  assert.deepEqual(done, { status: 200, body: { attachment: { id: 'new' } } });
  assert.equal(sent.length, 1);
  // A part sent again after its answer was lost gets the file's answer, and the file is not handed on twice.
  assert.deepEqual(await room_upload(home, 'https://site.test', { ...upload, index: 1, data: Buffer.from('def').toString('base64') }, { fetcher: writer }), done);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `http://127.0.0.1:9876${upload.path}`);
  assert.equal(Buffer.from(sent[0].options.body).toString(), 'abcdef');
  assert.match(sent[0].options.headers['X-CoDiscuss-Bridge'], /^[0-9a-f]{64}$/);
  assert.equal((await room_upload(home, 'https://site.test', { ...upload, path: '/api/local/settings', index: 0, data: '' }, { fetcher: writer })).status, 400);

  // A room operation for the computer's rooms names the local website and takes the room credential kept here.
  const config_path = join(home, 'room.json');
  writeFileSync(config_path, JSON.stringify({ site: 'http://localhost:9876', room: 'abc123', token: 'owner-token' }));
  writeFileSync(join(home, 'rooms.json'), JSON.stringify({ configs: [config_path] }));
  const command = computer_command(home, 'https://site.test', 'room-member', { room_id: 'abc123', token: null, action: 'add', name: 'Antigravity' });
  assert.equal(command.input.site, 'http://localhost:9876');
  assert.equal(command.input.token, 'owner-token');
  assert.equal(computer_command(home, 'https://site.test', 'room-member', { room_id: 'other', action: 'add' }).input.token, '', 'no credential for a room served elsewhere');
  assert.equal(computer_command(home, 'https://site.test', 'models', { client: 'claude' }).input.site, undefined, 'other operations are unchanged');
});
