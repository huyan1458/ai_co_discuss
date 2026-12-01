import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { host_control, launch_discussion, room_models, room_settings, save_launch_settings } from '../runner/discussion_launch.mjs';
import { load_config } from '../runner/discussion_runner.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { save_image_settings } from '../runner/image_service.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { relayed_command, run_launch_command } from '../runner/remote_launch.mjs';
import { guard_remote_request } from '../runner/remote_policy.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCAL = { 'X-CoDiscuss-Local': '1' };

async function media_room(t, media = {}, fail_upload = '') {
  const tmp = join(ROOT, '.test-tmp');
  mkdirSync(tmp, { recursive: true });
  const home = mkdtempSync(join(tmp, 'media-routes-'));
  const script = `import sys
from backend.server import DiscussionHandler, DiscussionServer, init_database
receive = DiscussionHandler.receive_room_attachment
def receive_fixture(self, connection, room_id, metadata, length, oversized):
    if metadata["file_name"] == sys.argv[2]:
        self.rfile.read(length)
        return self.respond({"error": "fixture upload failure"}, 503)
    return receive(self, connection, room_id, metadata, length, oversized)
DiscussionHandler.receive_room_attachment = receive_fixture
init_database(sys.argv[1], seed=False)
server = DiscussionServer(('127.0.0.1', 0), sys.argv[1], local_launch=True)
while server.server_port <= 10080:
    server.server_close()
    server = DiscussionServer(('127.0.0.1', 0), sys.argv[1], local_launch=True)
print(server.server_port, flush=True)
server.serve_forever()`;
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.DISCUSS_ACCESS_FILE;
  delete env.DISCUSS_ENTRY_KEY_FILE;
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', script, join(home, 'site.sqlite3'), fail_upload],
    { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; rmSync(home, { recursive: true, force: true }); });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data).trim())));
    child.once('error', reject);
    child.once('exit', () => reject(new Error(stderr)));
  });
  const site = `http://127.0.0.1:${port}`;
  return { home, site, ...await add_media_room(home, site, media) };
}

async function add_media_room(home, site, media = {}) {
  const participants = { Codex: { adapter: 'codex_cli', executable: process.execPath } };
  save_launch_settings(home, { participants });
  const { config_path } = await launch_discussion(home, { site, entry: 'web', participants, ...media,
    room: { title: 'Media route fixture', mode: 'free', host: 'Codex', members: [{ name: 'Codex', access: 'runner' }], limits: { max_rounds: 3, max_minutes: 15 },
      submission_id: randomUUID() } }, { start_service: async () => ({ running: true }) });
  const config = load_config(config_path), room = `/api/rooms/${config.room}`;
  return { config, config_path, room, proof: { site, room_id: config.room, token: config.token } };
}

async function json(site, path, body, headers = {}) {
  const response = await fetch(site + path, { headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}

test('owner media messages keep attachments and do not start a host request', async t => {
  const f = await media_room(t, { image_generation: true, image_mode: 'both' });
  const mock = createServer((req, res) => {
    assert.equal(req.url, '/v1/images/generations');
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('mock image').toString('base64') }] }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'fixture-key' });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const route = '/api/local/image-generate', member = { 'X-Discussion-Token': f.config.members.Codex.token };
  const owner = { 'X-Discussion-Token': f.config.token };
  const draw = { ...f.proof, action: 'generate', prompt: 'isolated image fixture' };
  assert.equal((await json(f.site, route, draw)).status, 403);
  const denied = await json(f.site, route, { ...draw, token: f.config.members.Codex.token }, LOCAL);
  assert.match(denied.body.error, /403/);
  const generated = await json(f.site, route, { ...draw, site: 'https://invalid.test' }, LOCAL);
  assert.equal(generated.status, 200, JSON.stringify(generated.body));
  const id = generated.body.images[0].attachment_id;
  const post = { author: '用户', text: '@Codex [图片 #1]', attachment_ids: [id], no_wake: true, submission_id: randomUUID() };
  assert.equal((await json(f.site, f.room + '/messages', { ...post, author: 'Codex' }, member)).status, 403);
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: 'true' }, owner)).status, 400);
  const sent = await json(f.site, f.room + '/messages', post, owner);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.attachments[0].id, id);
  assert.equal((await json(f.site, f.room + '/messages', post, owner)).status, 200);
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: false }, owner)).status, 409);
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: undefined }, owner)).status, 409);
  const room = () => json(f.site, f.room, undefined, owner);
  assert.deepEqual((await room()).body.free.requests, []);
  const events = await json(f.site, f.room + '/events', undefined, owner);
  const write = events.body.events.find(event => event.kind === 'api.write' && event.data.path === '/messages' && event.data.status === 201);
  assert.equal(JSON.parse(write.data.payload).no_wake, true);
  const ordinary = { author: '用户', text: 'regular message', submission_id: randomUUID() };
  assert.equal((await json(f.site, f.room + '/messages', ordinary, owner)).status, 201);
  assert.equal((await json(f.site, f.room + '/messages', { ...ordinary, no_wake: false }, owner)).status, 200);
  assert.equal((await json(f.site, f.room + '/messages', { ...ordinary, no_wake: true }, owner)).status, 409);
  assert.equal((await room()).body.free.requests.length, 1);
  const queued = { ...ordinary, submission_id: randomUUID(), queue: true };
  assert.ok((await json(f.site, f.room + '/messages', queued, owner)).body.queued);
  assert.equal((await json(f.site, f.room + '/messages', { ...queued, no_wake: true }, owner)).status, 409);
});

test('local video settings, verification and generation share the same owner route', async t => {
  const f = await media_room(t, { video_generation: true });
  const calls = [];
  const mock = createServer((req, res) => {
    calls.push(req.url);
    req.resume();
    if (req.url === '/v1/videos/fixture/content') {
      res.end(Buffer.from('0000ftypisom'));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'fixture-video' }] }
      : { id: 'fixture', status: 'completed' }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'fixture-key' });
  const settings = await json(f.site, '/api/local/video-settings', { base_url, api_key_ref, model: 'fixture-video' }, LOCAL);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(settings.body.configured, true);
  assert.equal((await json(f.site, '/api/local/video-check', {}, LOCAL)).status, 200);
  const input = { ...f.proof, prompt: 'video fixture', seconds: 4, size: '720x1280' };
  const invalid = await json(f.site, '/api/local/video-generate', { ...input, seconds: 100 }, LOCAL);
  assert.equal(invalid.status, 400);
  const video = await json(f.site, '/api/local/video-generate', input, LOCAL);
  assert.equal(video.status, 200, JSON.stringify(video.body));
  assert.match(video.body.video.attachment_id, /^[a-f0-9]{32}$/);
  assert.equal(video.body.video.resolution, input.size);
  assert.deepEqual(calls, ['/v1/models', '/v1/videos', '/v1/videos/fixture/content']);
});

async function async_video_fixture(t, f) {
  let release, arrived;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { arrived = resolve; });
  const calls = [];
  const mock = createServer(async (req, res) => {
    calls.push(req.url);
    req.resume();
    if (req.url === '/v1/videos/async-fixture/content') {
      res.end(Buffer.from('0000ftypisom'));
      return;
    }
    arrived();
    await hold;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'async-fixture', status: 'completed' }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); mock.close(); });
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'async-fixture-key' });
  const settings = await json(f.site, '/api/local/video-settings', { base_url, api_key_ref, model: 'fixture-video' }, LOCAL);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  return { calls, release, started };
}

/** Keep the mock provider pending until short HTTP and relay processes have already returned. */
test('async media deduplicates concurrent local and paired submissions and keeps polling owner-only', { timeout: 30000 }, async t => {
  const f = await media_room(t, { video_generation: true });
  const other = await add_media_room(f.home, f.site, { video_generation: true });
  const provider = await async_video_fixture(t, f);
  const submit = extra => json(f.site, '/api/local/video-generate', { ...input, ...extra }, LOCAL);
  const poll = request => json(f.site, '/api/local/media-job', request, LOCAL);
  const input = { ...f.proof, async: true, submission_id: randomUUID(), prompt: 'async route fixture', seconds: 4, size: '720x1280' };
  assert.equal((await submit({ seconds: 100 })).status, 400);
  assert.equal((await submit({ submission_id: undefined })).status, 400);
  assert.equal(provider.calls.length, 0);
  const saved_home = process.env.DISCUSS_SERVICE_HOME;
  process.env.DISCUSS_SERVICE_HOME = f.home;
  const relay = (action, body) => run_launch_command(relayed_command(f.site, action, body));
  t.after(() => {
    if (saved_home === undefined) delete process.env.DISCUSS_SERVICE_HOME;
    else process.env.DISCUSS_SERVICE_HOME = saved_home;
  });
  const [local, remote] = await Promise.all([submit({}), relay('video-generate', input)]);
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.deepEqual(remote, local);
  assert.equal(local.body.status, 'running');
  await provider.started;
  const { job_id } = local.body;
  const query = { ...f.proof, job_id };
  assert.deepEqual(await relay('media-job', query), local);
  assert.equal((await poll({ ...other.proof, job_id })).status, 404);
  assert.equal((await relay('media-job', { ...other.proof, job_id })).status, 404);
  assert.equal((await poll({ ...query, token: f.config.members.Codex.token })).status, 403);
  assert.equal((await submit({ prompt: 'changed' })).status, 409);
  assert.deepEqual(provider.calls, ['/v1/videos']);
  provider.release();
  let done;
  for (let attempt = 0; attempt < 15; attempt++) {
    done = await poll(query);
    if (done.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
  assert.match(done.body.result.video.attachment_id, /^[a-f0-9]{32}$/);
  assert.deepEqual(await submit({}), done);
  const file = join(f.home, 'owner-job.json');
  writeFileSync(file, JSON.stringify(query));
  const admin = await admin_cli(['media', 'media-job', '--file', file, '--data', f.home],
    { client: async () => async () => ({}), print: () => {} });
  assert.deepEqual(admin, done.body);
  const db = new DatabaseSync(join(f.home, 'media-jobs.sqlite3'));
  db.prepare('UPDATE jobs SET expires=0 WHERE id=?').run(job_id);
  db.close();
  const expired = await submit({});
  assert.equal(expired.body.job_id, job_id);
  assert.equal(expired.body.status, 'failed');
  assert.equal(expired.body.result, undefined);
  assert.deepEqual(provider.calls, ['/v1/videos', '/v1/videos/async-fixture/content']);
});

test('a failed async image job does not expose a provider error body or charge on retry', { timeout: 15000 }, async t => {
  const f = await media_room(t, { image_generation: true });
  const key = 'mock-private-provider-key';
  let calls = 0;
  const mock = createServer((req, res) => {
    calls += 1;
    req.resume();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: key }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: key });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const input = { ...f.proof, async: true, submission_id: randomUUID(), action: 'generate', prompt: 'failed image fixture' };
  const submit = () => json(f.site, '/api/local/image-generate', input, LOCAL);
  const start = await submit();
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.status, 'running');
  let result;
  for (let attempt = 0; attempt < 15; attempt++) {
    result = await json(f.site, '/api/local/media-job', { ...f.proof, job_id: start.body.job_id }, LOCAL);
    if (result.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(result.body.status, 'failed', JSON.stringify(result.body));
  assert.match(result.body.error, /503/);
  assert.equal(result.body.error.includes(key), false);
  assert.deepEqual(await submit(), result);
  assert.equal(calls, 1);
});

test('a second image upload failure keeps the first attachment in sync and async results', { timeout: 20000 }, async t => {
  const f = await media_room(t, { image_generation: true }, 'partial-fixture-2.png');
  let calls = 0;
  const images = ['mock first image', 'mock second image'].map(bytes => ({ b64_json: Buffer.from(bytes).toString('base64') }));
  const mock = createServer((req, res) => {
    calls += 1;
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: images }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'partial-fixture-key' });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const input = { ...f.proof, action: 'generate', prompt: 'partial image fixture', file_name: 'partial-fixture', n: 2 };
  const draw = extra => json(f.site, '/api/local/image-generate', { ...input, ...extra }, LOCAL);
  const sync = await draw({});
  assert.equal(sync.body.status, 'failed', JSON.stringify(sync.body));
  assert.match(sync.body.error, /503/);
  assert.equal(sync.body.result.images.length, 1);

  const async_options = { async: true, submission_id: randomUUID() };
  const pending = await draw(async_options);
  assert.equal(pending.body.status, 'running');
  let partial;
  for (let attempt = 0; attempt < 15; attempt++) {
    partial = await json(f.site, '/api/local/media-job', { ...f.proof, job_id: pending.body.job_id }, LOCAL);
    if (partial.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(partial.status, 200);
  assert.equal(partial.body.status, 'failed', JSON.stringify(partial.body));
  assert.equal(partial.body.error, sync.body.error);
  assert.equal(partial.body.result.images.length, 1);
  assert.deepEqual(await draw(async_options), partial);
  const attachment_ids = [partial.body.result.images[0].attachment_id];
  const post = await json(f.site, f.room + '/messages',
    { author: '用户', text: 'partial results', no_wake: true, attachment_ids, submission_id: randomUUID() },
    { 'X-Discussion-Token': f.config.token });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.equal(post.body.message.attachments[0].id, attachment_ids[0]);
  assert.equal(calls, 2, 'one provider request per distinct generation, none for polling or retry');
});

test('room media settings preserve the legacy image switch and validate new fields', async t => {
  const f = await media_room(t, { image_generation: true });
  const read = () => room_models(f.home, { ...f.proof, quick: true });
  assert.equal((await read()).image_mode, 'api');
  await assert.rejects(room_settings(f.home, { ...f.proof, video_generation: 'true' }), /video_generation/);
  await assert.rejects(room_settings(f.home, { ...f.proof, image_mode: 'wrong' }), /image_mode/);
  await room_settings(f.home, { ...f.proof, image_mode: 'codex', video_generation: true });
  const view = await read();
  assert.equal(view.image_generation, true);
  assert.equal(view.image_mode, 'codex');
  assert.equal(view.video_generation, true);
  assert.equal(view.video_configured, false);
  assert.equal((await json(f.site, '/api/local/video-settings', {}, LOCAL)).body.configured, false);
  assert.equal((await json(f.site, '/api/local/video-check', {}, LOCAL)).status, 400);
  const disabled = await json(f.site, '/api/local/image-generate', { ...f.proof, action: 'generate', prompt: 'not billed' }, LOCAL);
  assert.equal(disabled.status, 400);
  assert.match(disabled.body.error, /API/);
});

test('preset invites preserve the profile and obey the existing host project cap', async t => {
  const f = await media_room(t);
  const host = join(f.home, 'host-access.json');
  writeFileSync(host, JSON.stringify({ site: f.site, room: f.config.room, token: f.config.members.Codex.token }));
  const invite = options => host_control(f.home, 'invite', { preset: 'Codex-image', access_file: host, ...options });
  await assert.rejects(invite({}), /权限|permission/i);
  const control = await json(f.site, '/api/local/room-workflow', { room_id: f.config.room, action: 'host', allowed: true }, LOCAL);
  assert.equal(control.status, 200, JSON.stringify(control.body));
  await assert.rejects(invite({ access: 'full' }), /上限|access up to/);
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex', executable: process.execPath } } });
  await assert.rejects(invite({}), /订阅生图|subscription image generation/);
  assert.equal(Object.keys(load_config(f.config_path).participants).length, 1);
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex_cli', executable: process.execPath } } });
  const result = await invite({});
  assert.equal(result.label, 'Codex-生图');
  const profile = load_config(f.config_path).participants[result.member];
  assert.equal(profile.project_access, 'read');
  assert.match(profile.system_prompt, /image_gen/);
});

test('admin media requires the panel session and reads the same service configuration', async t => {
  const f = await media_room(t);
  const command = ['media', 'video-settings', '--data', f.home];
  await assert.rejects(admin_cli(command, { client: async () => { throw new Error('panel rejected fixture'); } }), /panel rejected/);
  const calls = [];
  const result = await admin_cli(command, { client: async () => async path => { calls.push(path); return {}; }, print: () => {} });
  assert.deepEqual(calls, ['state']);
  assert.equal(result.configured, false);
});

test('paired generation is pinned to the authenticated site and cannot load an access file', () => {
  const site = 'https://paired.test';
  for (const action of ['image-generate', 'video-generate', 'media-job']) {
    const relayed = relayed_command(site, action, { site: 'https://ignored.test', room_id: 'fixture',
      token: 'owner-token', access_file: 'elsewhere', _moss_owner: true });
    assert.deepEqual(relayed.input, { site, room_id: 'fixture', token: 'owner-token', entry: 'web' });
    assert.throws(() => guard_remote_request(action, { access_file: 'elsewhere' }, {}), /凭据|credential/);
  }
});
