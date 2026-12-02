import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve_adoption_adapter, close_log_worker } from '../runner/adapters/index.mjs';
import { adopt_member_profile_async, save_launch_settings } from '../runner/discussion_launch.mjs';
import { acquire_lock, DiscussionStore } from '../runner/discussion_runner.mjs';
import { FreeRoomRunner, member_drafts } from '../runner/free_runner.mjs';
import { close_workspace_worker } from '../runner/workspace_worker.mjs';

const ROOT = resolve('.test-tmp');
const MEMBER = { id: 1, name: 'Codex', role: 'member' };

function temporary() {
  mkdirSync(ROOT, { recursive: true });
  return mkdtempSync(join(ROOT, 'async-isolation-'));
}

async function fixture(t, answer = () => ({})) {
  const home = temporary(), rooms = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { status = 200, data = {} } = await answer(request.url, text ? JSON.parse(text) : null);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(data));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  function create_room(room = 'room') {
    const cwd = join(home, room, 'project'), directory = join(home, room, 'runtime');
    mkdirSync(cwd, { recursive: true });
    const config = { room, token: 'x'.repeat(32), site: 'http://127.0.0.1:' + server.address().port,
      cwd, directory, project: process.cwd(), mode: 'free', members: { Codex: { token: 'y'.repeat(32) } }, participants: { Codex: { adapter: 'codex_cli', project_access: 'write' } } };
    const store = new DiscussionStore(directory);
    const instance = { runner: new FreeRoomRunner(config, store), store, config, cwd };
    rooms.push(instance);
    return instance;
  }
  t.after(async () => {
    await Promise.all(rooms.map(({ runner }) => runner.stop_children()));
    for (const { store } of rooms) store.close();
    await Promise.all([new Promise(done => server.close(done)), close_workspace_worker()]);
    rmSync(home, { recursive: true, force: true });
  });
  return { ...create_room(), create_room };
}

function gate(t, target, key) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = target[key];
  const mock = t.mock.method(target, key, async (...args) => {
    entered.resolve(args);
    await release.promise;
    return Reflect.apply(original, target, args);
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

test('preparation renews a dispatched execution without waiting for the next room tick', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] };
  let renewed = Promise.withResolvers(), unavailable = true;
  const { runner } = await fixture(t, (url, body) => {
    if (body?.action === 'renew') {
      renewed.resolve();
      if (unavailable) return { status: 503 };
    }
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => ({ status: 'running' }));
  const failed_renewal = Promise.withResolvers();
  t.mock.method(runner, 'log', message => {
    if (message.includes('delivery.renew: HTTP 503')) failed_renewal.resolve();
  });
  const saved = runner.save.bind(runner);
  let acknowledged = Promise.withResolvers();
  t.mock.method(runner, 'save', (name, fields) => {
    const result = saved(name, fields);
    if (fields.last_renew) acknowledged.resolve();
    return result;
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await capture.entered;
  t.mock.timers.tick(30_000);
  await failed_renewal.promise;
  assert.equal(runner.row(MEMBER.name).status, 'delivering');
  unavailable = false;
  for (let elapsed = 0; elapsed < 150_000; elapsed += 30_000) {
    renewed = Promise.withResolvers();
    acknowledged = Promise.withResolvers();
    t.mock.timers.tick(30_000);
    await Promise.all([renewed.promise, acknowledged.promise]);
    assert.equal(deliver.mock.callCount(), 0);
  }
  capture.open();
  await delivery;
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(runner.row(MEMBER.name).status, 'running');
});

test('a blocked preparation renews both members in the same room for 210 seconds',
  { timeout: 5_000 }, async t => {
    const first = { id: 1, status: 'started', requests: [] };
    const second = { id: 2, status: 'dispatched', requests: [] };
    const member = { id: 2, name: 'Claude', role: 'member' };
    const received = new Map(), acknowledgements = new Map();
    const renewals = [];
    const { runner } = await fixture(t, (url, body) => {
      const id = Number(url.split('/').at(-1));
      const execution = id === 1 ? first : id === 2 ? second : {};
      if (body?.action === 'renew') {
        renewals.push({ id, ...body });
        received.get(id)?.resolve();
      }
      return { data: execution };
    });
    runner.config.participants.Claude = { adapter: 'claude', project_access: 'write' };
    runner.config.members.Claude = { token: 'y'.repeat(32) };
    runner.deliver = async () => ({ status: 'accepted' });
    const save = runner.save.bind(runner);
    t.mock.method(runner, 'save', (name, fields) => {
      const row = save(name, fields);
      if (fields.last_renew) acknowledgements.get(row.execution_id)?.resolve();
      return row;
    });
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    runner.save(MEMBER.name, { execution_id: first.id, status: 'delivering' });
    await runner.invoke(MEMBER, first);
    const capture = gate(t, runner.workspace, 'capture_workspace');
    runner.save(member.name, { execution_id: second.id, status: 'delivering' });
    const delivery = runner.invoke(member, second);
    await capture.entered;
    runner.touch(first.id, 'thinking');
    try {
      for (let elapsed = 0; elapsed < 210_000; elapsed += 30_000) {
        for (const id of [first.id, second.id]) {
          received.set(id, Promise.withResolvers());
          acknowledgements.set(id, Promise.withResolvers());
        }
        t.mock.timers.tick(30_000);
        const both_renewed = Promise.all([...received.values(), ...acknowledgements.values()].map(item => item.promise)).then(() => true);
        assert.equal(await Promise.race([both_renewed, delay(500, false, { ref: false })]), true, 'both members must renew during preparation');
      }
      assert.equal(renewals.filter(item => item.id === first.id).length, 7);
      assert.equal(renewals.filter(item => item.id === second.id).length, 7);
      assert.equal(renewals.find(item => item.id === first.id).activity, 'thinking');
    } finally {
      capture.open();
      await delivery;
    }
  });

test('final lease recovery waits on the same renewal that the heartbeat already sent',
  { timeout: 5_000 }, async t => {
    const expiry = Math.floor(Date.now() / 1000) - 1;
    const execution = { id: 1, status: 'dispatched', requests: [], lease_until: expiry };
    const renewing = Promise.withResolvers(), release = Promise.withResolvers(), checked = Promise.withResolvers();
    const duplicate = Promise.withResolvers();
    let count = 0;
    const { runner } = await fixture(t, async (url, body) => {
      if (body?.action === 'renew') {
        if (++count > 1) duplicate.resolve();
        renewing.resolve();
        await release.promise;
        return { data: { ...execution, lease_until: expiry + 120 } };
      }
      if (!body && url.endsWith('/executions/1')) checked.resolve();
      return { data: url.endsWith('/executions/1') ? execution : {} };
    });
    runner.config.participants.Codex.project_access = 'read';
    const attachments = gate(t, runner, 'delivery_attachments');
    runner.deliver = async () => ({ status: 'accepted' });
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
    const delivery = runner.invoke(MEMBER, execution);
    try {
      await attachments.entered;
      t.mock.timers.tick(30_000);
      await renewing.promise;
      attachments.open();
      await checked.promise;
      await Promise.race([duplicate.promise, delay(100)]);
    } finally {
      release.resolve();
    }
    await delivery;
    assert.equal(count, 1);
  });

test('a late renewal cannot change the replacement execution or keep renewing after shutdown', async t => {
  const first = { id: 1, status: 'started', requests: [] };
  const renewed = Promise.withResolvers(), release = Promise.withResolvers();
  const renewals = [];
  const { runner } = await fixture(t, async (url, body) => {
    if (body?.action === 'renew') {
      renewals.push(Number(url.split('/').at(-1)));
      renewed.resolve();
      await release.promise;
    }
    return { data: first };
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  runner.save(MEMBER.name, { execution_id: first.id, status: 'running', last_renew: 0 });
  const reconciling = runner.reconcile(MEMBER, runner.row(MEMBER.name), new Map([[first.id, first]]));
  try {
    await renewed.promise;
    t.mock.timers.tick(30_000);
    runner.save(MEMBER.name, { execution_id: 2, status: 'running', last_renew: 0 });
  } finally {
    release.resolve();
  }
  await reconciling;
  assert.equal(runner.row(MEMBER.name).execution_id, 2);
  assert.equal(runner.row(MEMBER.name).last_renew, 0);
  await runner.stop_children();
  t.mock.timers.tick(60_000);
  await delay(100);
  assert.deepEqual(renewals, [1]);
});

for (const status of [404, 409, 200]) test(`heartbeat cancellation ${status} releases preparation ahead of its capture`,
  { timeout: 5_000 }, async t => {
    const execution = { id: 1, status: 'dispatched', requests: [] }, writes = [];
    const { runner } = await fixture(t, (url, body) => {
      if (body) writes.push(body.action);
      if (body?.action === 'renew') return { status, data: { ...execution, status: 'cancelled' } };
      return { data: url.endsWith('/executions/1') ? execution : {} };
    });
    const capture = gate(t, runner.workspace, 'capture_workspace');
    const discard = t.mock.method(runner.workspace, 'discard_workspace');
    const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('cancelled preparation reached the writer'));
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
    const delivery = runner.invoke(MEMBER, execution);
    await capture.entered;
    t.mock.timers.tick(30_000);
    await delivery;
    assert.equal(runner.row(MEMBER.name).status, 'idle');
    assert.equal(runner.delivering.has(execution.id), false);
    assert.equal(runner.snapshots.has(execution.id), false);
    assert.equal(discard.mock.callCount(), 0);
    const cleanup = [...runner.workspace_activity];
    capture.open();
    await Promise.all(cleanup);
    assert.equal(discard.mock.callCount(), 1);
    assert.equal(deliver.mock.callCount(), 0);
    assert.deepEqual(writes, ['renew']);
  });

for (const status of [200, 409]) test(`the server resolves a nominally expired lease with ${status} before delivery`, async t => {
  const execution = { id: 1, status: 'dispatched', requests: [], lease_until: Math.floor(Date.now() / 1000) - 1 };
  let reads = 0;
  const { runner } = await fixture(t, (url, body) => {
    if (body?.action === 'renew') return { status, data: { ...execution, lease_until: execution.lease_until + 120 } };
    if (!body && url.endsWith('/executions/1') && ++reads === 1 && status === 200) return { status: 503 };
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  runner.config.participants.Codex.project_access = 'read';
  const capture = t.mock.method(runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => ({ status: 'accepted' }));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  await runner.invoke(MEMBER, execution);
  assert.equal(deliver.mock.callCount(), status === 200 ? 1 : 0);
  assert.equal(runner.row(MEMBER.name).status, status === 200 ? 'running' : 'idle');
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(reads, status === 200 ? 2 : 1);
});

test('a timed-out preparation never starts the adapter, even when capture completes later', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] }, writes = [];
  const { runner } = await fixture(t, (_url, body) => {
    if (body) writes.push(body);
    return { data: execution };
  });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('timed-out preparation reached the writer'));
  const log = t.mock.method(runner, 'log');
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivery = runner.invoke(MEMBER, execution);
  const [{ signal }] = await capture.entered;
  t.mock.timers.tick(5 * 60_000);
  await delivery;
  assert.equal(signal.aborted, true);
  assert.equal(writes.find(body => body.action === 'fail')?.reason, '投递准备超时：workspace_capture');
  assert.ok(log.mock.calls.some(call => call.arguments[0].includes('room=room execution=1 step=worker.capture pending')));
  const active = [...runner.workspace_activity];
  capture.open();
  await Promise.all(active);
  assert.equal(deliver.mock.callCount(), 0);
  assert.equal(runner.snapshots.size, 0);
});

test('a preparation paused before its first delivery resumes with the request, image and owner’s words', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [{ id: 2, message_id: 400, purpose: 'ask', created_by: 'user' }] }, writes = [];
  const reconcile = runner => {
    const { requests, ...inbox } = execution;
    return runner.reconcile(MEMBER, runner.row(MEMBER.name), new Map([[execution.id, inbox]]));
  };
  const { runner, cwd } = await fixture(t, (url, body) => {
    if (body) writes.push(body.action);
    if (body?.action === 'resume') execution.paused_at = 0;
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  const image = { path: join(cwd, 'image.png'), content_type: 'image/png', size: 8 };
  runner.delivery_attachments = async () => ({ attachments: [image] });
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => ({ status: 'accepted' }));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await capture.entered;
  execution.paused_at = 1;
  capture.open();
  await delivery;
  assert.equal(runner.snapshots.size, 0);
  await reconcile(runner);
  assert.equal(deliver.mock.callCount(), 0);
  execution.interjections = [{ id: 1, text: '保留私聊补充' }];
  await reconcile(runner);
  assert.equal(deliver.mock.callCount(), 1);
  const [, , task] = deliver.mock.calls[0].arguments;
  assert.match(task.prompt, /#400/);
  assert.equal(task.prompt.match(/保留私聊补充/g)?.length, 1);
  assert.deepEqual(task.images, [image]);
  assert.equal(runner.row(MEMBER.name).status, 'running');
  assert.equal(writes.filter(action => action === 'interjection').length, 1);
  assert.ok(!writes.includes('fail'));
});

test('cancellation at the last eligibility check preserves the model change and leaves no task files', async t => {
  const host = { ...MEMBER, role: 'host' };
  const first = { id: 1, status: 'dispatched', requests: [] };
  const second = { ...first, id: 2 };
  const { runner, config, store } = await fixture(t, (url, body) => {
    if (!body && url.endsWith('/executions/1')) return { data: first };
    if (url.endsWith('/executions/2')) return { data: second };
    return {};
  });
  runner.room = { host_strategy: 'keep this instruction' };
  runner.config.participants.Codex.project_access = 'read';
  runner.config.participants.Codex.model = 'before';
  runner.model_change(host.name);
  runner.config.participants.Codex.model = 'after';
  const check = gate(t, runner, 'workspace_delivery_status');
  const delivered = t.mock.method(runner, 'deliver', async () => ({ status: 'accepted' }));
  runner.save(host.name, { execution_id: first.id, status: 'delivering' });
  const cancelled = runner.invoke(host, first);
  await check.entered;
  first.status = 'cancelled';
  check.open();
  await cancelled;
  const get = key => store.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value;
  assert.equal(get('delivered-model:Codex'), 'before');
  assert.equal(get('host-strategy-execution:Codex'), undefined);
  assert.equal(get('scratch:1'), undefined);
  assert.equal(existsSync(join(member_drafts(config, host.name), '.scratch', '1')), false);
  runner.save(host.name, { execution_id: second.id, status: 'delivering' });
  await runner.invoke(host, second);
  const [, , task] = delivered.mock.calls[0].arguments;
  const data = JSON.parse(readFileSync(task.task_path, 'utf8'));
  assert.deepEqual([data.model_change.from, data.model_change.to], ['before', 'after']);
  assert.match(task.prompt, /keep this instruction/);
});

test('stopping retries during capture releases the snapshot and reports failure', async t => {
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

test('cancellation during ordinary attachment preparation releases the slot while discard is still pending',
  { timeout: 5_000 }, async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] }, writes = [];
  const { runner } = await fixture(t, (url, body) => {
    if (body) writes.push(body.action);
    return { data: url.endsWith('/executions/1') ? execution : {} };
  });
  runner.delivery_attachments = async () => ({ attachments: [] });
  const attachments = gate(t, runner, 'delivery_attachments');
  const discard = gate(t, runner.workspace, 'discard_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => assert.fail('cancelled execution reached the writer'));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  const delivery = runner.invoke(MEMBER, execution);
  await attachments.entered;
  assert.ok(runner.snapshots.get(1)?.handle);
  execution.status = 'cancelled';
  attachments.open();
  await delivery;
  await discard.entered;
  assert.equal(runner.row(MEMBER.name).status, 'idle');
  assert.equal(runner.delivering.has(execution.id), false);
  assert.equal(runner.snapshots.has(execution.id), false);
  const cleanup = [...runner.workspace_activity];
  discard.open();
  await Promise.all(cleanup);
  await runner.report_finished(new Set());
  assert.equal(discard.mock.mock.callCount(), 1);
  assert.equal(deliver.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('the workspace captures only roots writable under the actual task permissions', async t => {
  const execution = { status: 'dispatched', requests: [] };
  const { runner, cwd } = await fixture(t, url => ({ data: url.includes('/executions/') ? execution : {} }));
  const extra = resolve(cwd, '..', 'extra');
  mkdirSync(extra);
  runner.config.extra_directories = [{ path: extra, access: 'write' }];
  runner.config.participants.Codex = { adapter: 'claude', project_access: 'read' };
  const capture = t.mock.method(runner.workspace, 'capture_workspace');
  const deliver = t.mock.method(runner, 'deliver', async () => ({ status: 'accepted' }));
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  await runner.invoke(MEMBER, { ...execution, id: 1 });
  assert.deepEqual(capture.mock.calls[0].arguments[0].roots, [{ key: 'extra:0', directory: extra, writable: true, checkpoint: true }]);
  assert.equal(deliver.mock.calls[0].arguments[0].project_access, 'read');

  runner.config.participants.Codex.project_access = 'write';
  runner.read_guest_state = async () => ({ phase: 'active', mode: 'conservative' });
  runner.save(MEMBER.name, { execution_id: 2, status: 'delivering' });
  await runner.invoke(MEMBER, { ...execution, id: 2 });
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(deliver.mock.calls[1].arguments[0].project_access, 'read');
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

test('an oversized Git workspace degrades without disrupting another room’s delivery or rewind', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] }, reports = new Map(), rewinds = new Map();
  const large = await fixture(t, (url, body) => {
    const [, , , room] = url.split('/');
    if (body?.action === 'report') reports.set(room, body);
    if (body?.restore_result) rewinds.set(room, body.restore_result);
    return { data: /\/executions\/\d+$/.test(url) ? execution : {} };
  });
  const small = large.create_room('small'), rooms = [large, small], elapsed = new Map(), name = 'edited.txt';
  for (const { cwd } of rooms) {
    execFileSync('git', ['init', '--quiet', cwd]);
    writeFileSync(join(cwd, name), 'before\n');
  }
  // Real untracked Git paths exceed the per-root inventory budget without a large disk or memory fixture.
  for (let index = 0; index < 5_000; index++) writeFileSync(join(large.cwd, `untracked-${index}.txt`), '');
  const started = performance.now();
  await Promise.all(rooms.map(({ runner, cwd, config }) => {
    runner.deliver = async (_adapter, _binding, task) => {
      elapsed.set(config.room, performance.now() - started);
      writeFileSync(join(cwd, name), 'after\n');
      task.on_edits([name]);
      task.on_exit();
      return { status: 'accepted' };
    };
    runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
    return runner.invoke(MEMBER, execution);
  }));
  for (const { runner, config } of rooms) {
    assert.equal(runner.row(MEMBER.name).status, 'running');
    t.diagnostic(`${config.room} reached the adapter in ${elapsed.get(config.room).toFixed(1)} ms`);
  }
  await Promise.all(rooms.map(({ runner }) => runner.report_finished(new Set())));
  const issues = reports.get('room')?.diagnostics?.workspace_issues;
  for (const operation of ['diff', 'checkpoint']) assert.ok(issues?.some(issue =>
    issue.root === 'main' && issue.operation === operation && issue.reason === 'scan_limit'), JSON.stringify(issues));
  assert.deepEqual(reports.get('small')?.edited, [name]);
  assert.match(reports.get('small').diffs[0].patch, /-before\n\+after/);

  // A later healthy capture can see changes in both the degraded root and an independent writable root.
  rmSync(join(large.cwd, 'untracked-0.txt'));
  const separate = join(large.cwd, '..', 'separate');
  mkdirSync(separate);
  const independent = join(separate, 'independent.txt'), shared = join(large.cwd, name);
  writeFileSync(independent, 'independent before');
  large.runner.config.extra_directories = [{ path: separate, access: 'write' }];
  large.runner.deliver = async (_adapter, _binding, task) => {
    writeFileSync(shared, 'newer edit');
    writeFileSync(independent, 'independent edit');
    task.on_edits([shared, independent]);
    task.on_exit();
    return { status: 'accepted' };
  };
  large.runner.save(MEMBER.name, { execution_id: 2, status: 'delivering' });
  await large.runner.invoke(MEMBER, { ...execution, id: 2 });
  await large.runner.report_finished(new Set());
  const later = JSON.parse(readFileSync(join(large.runner.checkpoints, large.config.room, '2', 'manifest.json'), 'utf8'));
  assert.ok(later.roots.some(root => root.root === separate && root.files.some(file => file.path === 'independent.txt')), JSON.stringify(later));
  assert.deepEqual(reports.get('room')?.edited, [name], 'the oversized root is healthy on the later execution');

  const job = execution_ids => ({ rewind_id: 1, execution_ids, unconfirmed_stops: [] });
  await Promise.all([large.runner.process_file_rewinds([job([1, 2])]), small.runner.process_file_rewinds([job([1])])]);
  assert.deepEqual(rewinds.get('room')?.skipped_untracked, [{ execution_id: 1, reason: 'scan_limit' }]);
  assert.deepEqual(rewinds.get('room')?.skipped_modified, [{ path: name, reason: 'scan_limit' }]);
  assert.deepEqual(rewinds.get('room')?.restored, [{ path: 'independent.txt' }]);
  assert.equal(readFileSync(shared, 'utf8'), 'newer edit');
  assert.equal(readFileSync(independent, 'utf8'), 'independent before');
  assert.deepEqual(rewinds.get('small')?.restored, [{ path: name }]);
  assert.equal(readFileSync(join(small.cwd, name), 'utf8'), 'before\n');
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

test('an unavailable nested checkpoint does not rewind its edits through the parent root', async t => {
  let rewind;
  const { runner, config, cwd } = await fixture(t, (_url, body) => {
    if (body?.restore_result) rewind = body.restore_result;
    return {};
  });
  const nested = join(cwd, 'nested'), oversized = resolve(cwd, '..', 'oversized');
  mkdirSync(nested);
  mkdirSync(oversized);
  const large = join(oversized, 'large.bin');
  writeFileSync(large, '');
  truncateSync(large, 201 * 1024 * 1024);
  const parent_file = join(cwd, 'parent.txt'), nested_file = join(nested, 'child.txt');
  writeFileSync(parent_file, 'parent original');
  writeFileSync(nested_file, 'child original');

  // Keep the actual parent inventory complete while independently forcing the nested worker capture to degrade.
  const capture_workspace = runner.workspace.capture_workspace;
  t.mock.method(runner.workspace, 'capture_workspace', ({ roots, room }) => capture_workspace({ room,
    roots: roots.map(root => root.directory === nested ? { ...root, directory: oversized } : root) }));
  const capture = gate(t, runner.workspace, 'capture_workspace');
  const snapshot = runner.start_workspace(1, { member: MEMBER.name, directory: cwd }, [nested], true);
  await capture.entered;
  writeFileSync(nested_file, 'child first edit');
  runner.record_workspace_edits(snapshot, [nested_file]);
  capture.open();
  await snapshot.capture;
  assert.equal(snapshot.extras[0].checkpoint_reason, 'scan_limit');

  writeFileSync(parent_file, 'parent edit');
  writeFileSync(nested_file, 'child second edit');
  runner.record_workspace_edits(snapshot, [parent_file, nested_file]);
  snapshot.writer_ended = true;
  await runner.finished_workspace_changes(1, snapshot, false);
  const manifest = JSON.parse(readFileSync(join(runner.checkpoints, config.room, '1', 'manifest.json'), 'utf8'));
  assert.equal(manifest.unavailable[0].root, nested);
  assert.deepEqual(manifest.unavailable[0].files, [{ path: 'child.txt', skipped_reason: 'scan_limit' }]);
  await runner.process_file_rewinds([{ rewind_id: 1, execution_ids: [1], unconfirmed_stops: [] }]);
  assert.deepEqual(rewind.restored, [{ path: 'parent.txt' }]);
  assert.deepEqual(rewind.skipped_untracked, [{ execution_id: 1, reason: 'scan_limit' }]);
  assert.equal(readFileSync(parent_file, 'utf8'), 'parent original');
  assert.equal(readFileSync(nested_file, 'utf8'), 'child second edit');
});

test('a completed read-only execution records an empty checkpoint without scanning its project', async t => {
  const execution = { id: 1, status: 'dispatched', requests: [] };
  const { runner, config } = await fixture(t, url => ({ data: url.endsWith('/executions/1') ? execution : {} }));
  config.participants.Codex.project_access = 'read';
  const capture = t.mock.method(runner.workspace, 'capture_workspace');
  runner.deliver = async (_adapter, _binding, task) => {
    task.on_exit();
    return { status: 'accepted' };
  };
  runner.save(MEMBER.name, { execution_id: 1, status: 'delivering' });
  await runner.invoke(MEMBER, execution);
  await runner.report_finished(new Set());
  const manifest = JSON.parse(readFileSync(join(runner.checkpoints, config.room, '1', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest, { execution_id: 1, roots: [] });
  assert.equal(capture.mock.callCount(), 0);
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
  const { runner, cwd, config } = await fixture(t, (_url, body) => {
    if (body?.action === 'report') reports.push(body);
    return {};
  });
  const snapshot = runner.start_workspace(1, { member: MEMBER.name, directory: cwd }, [], true);
  await snapshot.capture;
  const path = join(cwd, 'edited.txt');
  writeFileSync(path, 'changed');
  runner.record_workspace_edits(snapshot, [path]);
  snapshot.writer_ended = true;
  await close_workspace_worker();
  runner.final_delivered_files = async () => [{ path: 'report.pdf' }];
  await runner.report_finished(new Set());
  assert.deepEqual(reports, [{ action: 'report', delivered_files: [{ path: 'report.pdf' }],
    diagnostics: { workspace_issues: [{ root: 'main', operation: 'diff', reason: 'unavailable' }] } }]);
  const manifest = JSON.parse(readFileSync(join(runner.checkpoints, config.room, '1', 'manifest.json'), 'utf8'));
  assert.equal(manifest.unavailable[0].root, cwd);
  assert.deepEqual(manifest.unavailable[0].files, [{ path: 'edited.txt', skipped_reason: 'workspace_handle_unavailable' }]);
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
