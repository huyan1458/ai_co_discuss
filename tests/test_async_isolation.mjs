import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolve_adoption_adapter, close_log_worker } from '../runner/adapters/index.mjs';
import { adopt_member_profile_async, save_launch_settings } from '../runner/discussion_launch.mjs';
import { acquire_lock, DiscussionStore } from '../runner/discussion_runner.mjs';
import { FreeRoomRunner } from '../runner/free_runner.mjs';
import { close_workspace_worker } from '../runner/workspace_worker.mjs';

const ROOT = resolve('.test-tmp');
const MEMBER = { id: 1, name: 'Codex', role: 'member' };

function temporary() {
  mkdirSync(ROOT, { recursive: true });
  return mkdtempSync(join(ROOT, 'async-isolation-'));
}

async function fixture(t, answer = () => ({})) {
  const home = temporary(), cwd = join(home, 'project'), directory = join(home, 'runtime');
  mkdirSync(cwd);
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { status = 200, data = {} } = answer(request.url, text ? JSON.parse(text) : null);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(data));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const config = { room: 'room', token: 'x'.repeat(32), site: 'http://127.0.0.1:' + server.address().port,
    cwd, directory, project: process.cwd(), mode: 'free', members: { Codex: { token: 'y'.repeat(32) } }, participants: { Codex: { adapter: 'codex_cli', project_access: 'write' } } };
  const store = new DiscussionStore(directory);
  const runner = new FreeRoomRunner(config, store);
  t.after(async () => {
    await runner.stop_children();
    store.close();
    await Promise.all([new Promise(done => server.close(done)), close_workspace_worker()]);
    rmSync(home, { recursive: true, force: true });
  });
  return { runner, store, config, cwd };
}

function gate(t, target, key) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = target[key];
  const mock = t.mock.method(target, key, async (...args) => {
    entered.resolve(args);
    await release.promise;
    return original(...args);
  });
  t.after(() => release.resolve());
  return { entered: entered.promise, open: release.resolve, mock };
}

test('cancel during capture, coalesce duplicate wake and discard without delivery', async t => {
  let status = 'dispatched', validated = 0;
  const writes = [];
  const { runner } = await fixture(t, (url, body) => {
    if (body) writes.push(body.action);
    if (url.endsWith('/executions/1') && !body) { validated++; return { data: { status } }; }
    return {};
  });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const discard = t.mock.method(runner.workspace, 'discard_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('invalid execution reached the writer'));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, { id: 1, requests: [] });
  await capture.entered;
  await runner.invoke(MEMBER, { id: 1, requests: [] });
  status = 'cancelled';
  capture.open();
  await delivery;
  assert.equal(validated, 1);
  assert.equal(capture.mock.mock.callCount(), 1);
  assert.equal(deliver.mock.callCount(), 0);
  assert.equal(discard.mock.callCount(), 1);
  assert.equal(runner.snapshots.size, 0);
  assert.equal(runner.row(MEMBER.name).status, 'idle');
  await runner.report_finished(new Set());
  assert.deepEqual(writes, []);
});

test('pause during capture waits on the next reconciliation instead of failing the execution', async t => {
  const execution = { id: 1, status: 'started', requests: [] }, writes = [];
  const { runner } = await fixture(t, (url, body) => {
    if (body) writes.push(body.action);
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('paused execution reached the writer'));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await capture.entered;
  execution.paused_at = 1;
  capture.open();
  await delivery;
  assert.equal(runner.snapshots.size, 0);
  assert.equal(runner.row(MEMBER.name).status, 'running');
  await runner.reconcile(MEMBER, runner.row(MEMBER.name), new Map([[execution.id, execution]]));
  assert.equal(runner.row(MEMBER.name).status, 'running');
  assert.equal(deliver.mock.callCount(), 0);
  assert.ok(!writes.includes('fail'));
});

test('stopping retries during capture releases the handle before reporting failure', async t => {
  const execution = { id: 1, status: 'started', requests: [] }, writes = [];
  const { runner } = await fixture(t, (_url, body) => {
    if (body) writes.push(body);
    return { data: execution };
  });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await capture.entered;
  execution.retry = { stopped: 1, reason: 'original retry reason' };
  capture.open();
  await delivery;
  assert.equal(runner.snapshots.size, 0);
  assert.equal(runner.row(MEMBER.name).status, 'idle');
  assert.equal(writes.find(body => body.action === 'fail')?.reason, 'original retry reason（已停止自动重试）');
});

test('cancellation while downloading an attachment leaves no snapshot or unstarted execution reports', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] }, writes = [];
  const { runner } = await fixture(t, (url, body) => {
    if (body) writes.push(body.action);
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  runner.delivery_attachments = async () => ({ attachments: [{ storage: 'object' }] });
  const attachments = gate(t, runner, 'delivery_attachments');
  const discard = t.mock.method(runner.workspace, 'discard_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('cancelled execution reached the writer'));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await attachments.entered;
  assert.ok(runner.snapshots.get(1)?.handle);
  execution.status = 'cancelled';
  attachments.open();
  await delivery;
  await runner.report_finished(new Set());
  assert.equal(runner.row(MEMBER.name).status, 'idle');
  assert.equal(discard.mock.callCount(), 1);
  assert.equal(deliver.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('not_sent retry captures the human edit made while waiting as its new rewind baseline', async t => {
  const execution = { id: 1, status: 'started', requests: [] };
  const { runner, cwd } = await fixture(t, (url, body) => {
    if (body?.action === 'retry_wait') execution.retry = { attempt: body.attempt, retry_at: body.retry_at };
    if (body?.action === 'retry_start') execution.retry.retry_at = 0;
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  runner.config.participants.Codex.project_access = 'own';
  const name = 'changed.txt', path = join(cwd, name);
  writeFileSync(path, 'original\r\n');
  const capture = t.mock.method(runner.workspace, 'capture_workspace');
  let deliveries = 0;
  runner.deliver = async (_adapter, _binding, task) => {
    if (++deliveries === 1) throw Object.assign(new Error('confirmed not sent'), { delivery_status: 'not_sent' });
    const child = new EventEmitter();
    task.on_process(child);
    writeFileSync(path, 'assistant edit\r\n');
    task.on_edits([name]);
    child.emit('close');
    return { status: 'accepted' };
  };
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  await runner.invoke(MEMBER, execution);
  assert.equal(runner.row(MEMBER.name).status, 'retry_wait');
  assert.equal(runner.snapshots.size, 0);
  writeFileSync(path, 'human edit while waiting\r\n');
  execution.retry.retry_at = 0;
  await runner.reconcile(MEMBER, runner.row(MEMBER.name), new Map([[execution.id, execution]]));
  assert.equal(deliveries, 2);
  assert.equal(capture.mock.callCount(), 2);
  await runner.report_finished(new Set());
  const job = { rewind_id: 1, execution_ids: [1], unconfirmed_stops: [] };
  assert.equal(await runner.process_file_rewinds([job]), false);
  assert.equal(readFileSync(path, 'utf8'), 'human edit while waiting\r\n');
});

test('continuation and adoption retain edit ownership even if capture sees the write', async t => {
  const { runner, cwd, config } = await fixture(t);
  execFileSync('git', ['init', '--quiet', cwd]);
  for (const [kind, old, next] of [['carry', 1, 2], ['adopt', 3, 4]]) {
    const name = kind + '.txt';
    if (kind === 'carry') await runner.start_workspace(old, { member: MEMBER.name, directory: cwd }, [], true).capture;
    runner.save(MEMBER.name, { execution_id: old, status: 'running' });
    const capture = gate(t, runner.workspace, 'capture_workspace');
    const running = kind === 'carry' ? runner.carry_on(MEMBER.name, old, next) : runner.adopt_turn(MEMBER.name, old, { id: next });
    await capture.entered;
    const snapshot = runner.snapshots.get(runner.live_id(old));
    assert.equal(snapshot, runner.snapshots.get(next));
    writeFileSync(join(cwd, name), 'writer updated\r\n');
    runner.record_workspace_edits(snapshot, [name]);
    assert.ok(snapshot.checkpoint_observed.get(name));
    capture.open();
    await running;
    capture.mock.mock.restore();
    snapshot.writer_ended = true;
    const result = await runner.finished_workspace_changes(next, snapshot, false);
    assert.deepEqual(result.edited, [name]);
    assert.equal(result.diffs, undefined);
    const manifest = JSON.parse(readFileSync(join(runner.checkpoints, config.room, String(next), 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.roots[0].files, [{ path: name, skipped_reason: 'changed_during_read' }]);
  }
});

test('late observations cannot replace the latest model, pollute a rebind, or recreate a removed member', async t => {
  const { runner, store } = await fixture(t);
  const profile = runner.config.participants.Codex;
  const single = model => ({ settings: { model }, usage: null });
  store.bind(MEMBER.name, 'first');
  runner.read_session_observation = async () => single('old');
  const first = gate(t, runner, 'read_session_observation');
  const pending = runner.observe_session_settings(MEMBER.name, profile, 1);
  await first.entered;
  store.bind(MEMBER.name, 'second');
  first.mock.mock.restore();
  runner.read_session_observation = async () => single('current');
  await runner.observe_session_settings(MEMBER.name, profile, 2);
  first.open();
  assert.equal((await pending).settings.model, 'old');
  assert.equal(runner.session_observations.get(MEMBER.name).actual_model, 'current');
  const removed = gate(t, runner, 'read_session_observation');
  const late = runner.observe_session_settings(MEMBER.name, profile, 3);
  await removed.entered;
  runner.forget_member(MEMBER.name);
  removed.open();
  await late;
  assert.equal(runner.session_observations.has(MEMBER.name), false);
  store.bind(MEMBER.name, 'third');
  const switched = runner.observe_session_settings(MEMBER.name, profile, 4);
  runner.config.participants.Codex = { adapter: 'codex' };
  await switched;
  assert.equal(runner.session_observations.has(MEMBER.name), false);
});

test('provisional leaves the handle for final and HTTP retry reuses the same final result', async t => {
  const reports = [];
  const { runner, cwd } = await fixture(t, (_url, body) => {
    if (body?.action !== 'report') return {};
    reports.push(body);
    return { status: reports.length === 2 ? 503 : 200 };
  });
  execFileSync('git', ['init', '--quiet', cwd]);
  const snapshot = runner.start_workspace(1, { member: MEMBER.name, directory: cwd }, [], true);
  await snapshot.capture;
  writeFileSync(join(cwd, 'first.txt'), 'first');
  await runner.report_finished_snapshot(1, snapshot, true);
  writeFileSync(join(cwd, 'second.txt'), 'second');
  const diff = gate(t, runner.workspace, 'diff_workspace');
  const final = runner.report_finished_snapshot(1, snapshot, false);
  await diff.entered;
  const same = runner.finished_workspace_changes(1, snapshot, false);
  diff.open();
  await assert.rejects(final, { status: 503 });
  assert.deepEqual((await same).changes, ['first.txt', 'second.txt']);
  writeFileSync(join(cwd, 'not-in-final.txt'), 'third');
  await runner.report_finished(new Set());
  assert.equal(diff.mock.mock.callCount(), 1);
  assert.equal(reports[0].provisional, true);
  assert.deepEqual(reports[0].changes, ['first.txt']);
  assert.deepEqual(reports[1], reports[2]);
  assert.equal(runner.snapshots.size, 0);
});

test('a lost workspace handle does not block final deliverable reporting', async t => {
  const reports = [];
  const { runner, cwd } = await fixture(t, (_url, body) => {
    if (body?.action === 'report') reports.push(body);
    return {};
  });
  const snapshot = runner.start_workspace(1, { member: MEMBER.name, directory: cwd }, [], false);
  await snapshot.capture;
  await close_workspace_worker();
  runner.final_delivered_files = async () => [{ path: 'report.pdf' }];
  await runner.report_finished(new Set());
  assert.deepEqual(reports, [{ action: 'report', delivered_files: [{ path: 'report.pdf' }] }]);
  assert.equal(runner.snapshots.size, 0);
});

test('rewind does not read or restore until capture and checkpoint finalization settle', async t => {
  const restored = [];
  const { runner, cwd } = await fixture(t, (url, body) => {
    if (url.endsWith('/rewind/1/files')) restored.push(body);
    return {};
  });
  const path = join(cwd, 'changed.txt');
  writeFileSync(path, 'original\r\n');
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const snapshot = runner.start_workspace(1, { member: MEMBER.name, directory: cwd }, [], true);
  const job = { rewind_id: 1, execution_ids: [1], unconfirmed_stops: [] };
  await capture.entered;
  assert.equal(await runner.process_file_rewinds([job]), true);
  assert.deepEqual(restored, []);
  capture.open();
  await snapshot.capture;
  writeFileSync(path, 'changed\r\n');
  runner.record_workspace_edits(snapshot, ['changed.txt']);
  snapshot.writer_ended = true;
  const commit = gate(t, runner.workspace, 'commit_workspace_checkpoint');
  const final = runner.finished_workspace_changes(1, snapshot, false);
  await commit.entered;
  assert.equal(await runner.process_file_rewinds([job]), true);
  assert.equal(readFileSync(path, 'utf8'), 'changed\r\n');
  assert.deepEqual(restored, []);
  commit.open();
  await final;
  assert.equal(await runner.process_file_rewinds([job]), false);
  assert.equal(readFileSync(path, 'utf8'), 'original\r\n');
  assert.ok(restored.at(-1).restore_result);
});

test('long Codex first line resolves without holding the config lock and adoption merges a concurrent write', async t => {
  const home = temporary(), sessions = join(home, 'sessions'), path = join(home, 'config.json');
  const lock = join(home, 'configuration-edit'), session_id = randomUUID();
  mkdirSync(sessions);
  save_launch_settings(home, { participants: { Codex: { adapter: 'codex_cli', executable: process.execPath } } });
  const config = { room: 'room', token: 'x'.repeat(32), site: 'http://127.0.0.1:8765', cwd: home, participants: {}, members: {} };
  writeFileSync(path, JSON.stringify(config));
  writeFileSync(join(sessions, 'rollout-' + session_id + '.jsonl'), JSON.stringify({ type: 'session_meta',
    payload: { padding: 'x'.repeat(512 * 1024), id: session_id, originator: 'Codex Desktop' } }) + '\n');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await close_log_worker();
    rmSync(home, { recursive: true, force: true });
  });
  const result = adopt_member_profile_async(home, path, { name: 'Codex', client: 'codex', session_id, member_token: 'y'.repeat(32) },
    (client, id) => resolve_adoption_adapter(client, id));
  assert.equal(existsSync(join(lock, 'runner.lock')), false);
  const release = acquire_lock(lock);
  try { writeFileSync(path, JSON.stringify({ ...config, execution_minutes: 42 })); }
  finally { release(); }
  assert.equal(await result, 'codex');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.execution_minutes, 42);
  assert.equal(saved.participants.Codex.session_id, session_id);
});
