// Private chat turns of a taken-over manual Claude member: into its open window through the inbox, or resumed in the
// background when no window holds the session; and how a window turn is followed through the session log.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { claude, watch_window_turn } from '../runner/adapters/claude.mjs';
import { deliver_task, execution_details } from '../runner/adapters/index.mjs';
// Failure assertions must not depend on the machine's interface language.
process.env.CODISCUSS_LANG = 'zh-CN';

const line = entry => `${JSON.stringify(entry)}\n`;
const turn_end = line({ type: 'system', subtype: 'turn_duration', durationMs: 2000 });
const text = body => line({ type: 'assistant', message: { content: [{ type: 'text', text: body }] } });

/** A Claude config folder whose registry says `session_id` is open in a window with an inbox at `socket` (or none). */
function claude_home(t, session_id, { socket = '', status = 'idle', waitingFor, pid = process.pid } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claude-chat-'));
  const sessions = join(home, 'sessions'); mkdirSync(sessions);
  mkdirSync(join(home, 'projects', 'p'), { recursive: true });
  const log = join(home, 'projects', 'p', `${session_id}.jsonl`);
  writeFileSync(log, text('an earlier turn') + turn_end);
  if (pid) {
    writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId: session_id, status, waitingFor, ...(socket && { messagingSocketPath: socket }) }));
    writeFileSync(join(sessions, `${pid}.${'a'.repeat(64)}.key`), JSON.stringify({ peerToken: 'peer-token' }));
  }
  const previous = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; rmSync(home, { recursive: true, force: true }); });
  return { home, log, sessions };
}

/** A local inbox that records the lines each connection writes. */
async function inbox_server(t) {
  const directory = process.platform === 'win32' ? null : mkdtempSync(join(tmpdir(), 'inbox-'));
  const socket = directory ? join(directory, 's') : String.raw`\\.\pipe\codiscuss-chat-${randomUUID()}`;
  const received = [];
  const server = createServer(connection => { let data = ''; connection.on('data', chunk => { data += chunk; }); connection.on('end', () => received.push(data.trim().split('\n').map(item => JSON.parse(item)))); });
  t.after(async () => {
    if (server.listening) await new Promise(resolve_close => server.close(resolve_close));
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve_listen, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve_listen);
  });
  return { socket, received };
}

/** The callbacks a chat turn reports through, recording what they get. */
function chat_task(t, prefix = 'chat-run-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seen = { notes: [], failures: [], exits: 0, output: '' };
  const task = { id: 'chat-12', chat: true, directory, draft_directory: directory, skill_directories: [], access_path: join(directory, 'access.json'),
    prompt: '房主在私聊窗口直接对你说。\n\n现在几点？', inbox: false,
    on_note: note => seen.notes.push(note), on_failure: reason => seen.failures.push(reason), on_exit: () => { seen.exits++; },
    on_output: (path, chunk) => { seen.output += chunk; appendFileSync(path, chunk); }, on_binding: () => {}, on_process: () => {}, on_denials: () => {} };
  writeFileSync(task.access_path, JSON.stringify({ token: 'member', session_id: '' }));
  return { task, seen };
}

const settled = async seen => { for (let waited = 0; !seen.exits && !seen.failures.length && waited < 8000; waited += 20) await delay(20); };
const own = session_id => ({ adapter: 'claude', executable: process.execPath, project_access: 'own', session_id });

function fake_claude() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), exitCode: null, kill() { this.emit('close', null); } });
}

test('Claude private approvals apply only to live requests and never replace the original tool parameters', async t => {
  const { task } = chat_task(t);
  const child = fake_claude(), input = [], events = [];
  child.stdin.on('data', chunk => input.push(JSON.parse(chunk)));
  task.on_approval = event => events.push(event);
  const turn = await claude.chat({ ...own(), project_access: 'auto' }, {}, task, () => {
    setImmediate(() => child.emit('spawn')); return child;
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const request = id => child.stdout.write(line({ type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo safe' } } }));
  request('one');
  assert.deepEqual(events.at(-1), { kind: 'approval_requested', request_id: 'one', tool: 'Bash', command: 'echo safe',
    expires_at: Date.now() + 120_000 });
  assert.equal(turn.approve('different', 'allow'), false);
  assert.equal(turn.approve('one', { behavior: 'allow', command: 'unrelated' }), false);
  assert.equal(turn.approve('one', 'allow'), true);
  assert.deepEqual(input.at(-1).response, { subtype: 'success', request_id: 'one',
    response: { behavior: 'allow', updatedInput: { command: 'echo safe' } } });
  request('one');
  assert.equal(turn.approve('one', 'allow'), false);
  request('two');
  assert.equal(turn.approve('two', 'deny'), true);
  assert.equal(input.at(-1).response.response.behavior, 'deny');
  request('late');
  t.mock.timers.tick(120_000);
  assert.equal(events.at(-1).status, 'expired');
  assert.equal(input.at(-1).response.response.behavior, 'deny');
  assert.equal(turn.approve('late', 'allow'), false);
  t.mock.timers.reset();
  request('unfinished');
  child.stdout.end(line({ type: 'result', is_error: false }));
  child.emit('close', 0);
  assert.equal(events.at(-1).status, 'closed');
  assert.equal(turn.approve('unfinished', 'allow'), false);
});

test('Claude private approvals display file targets, URLs and bounded MCP arguments', async t => {
  const { task } = chat_task(t);
  const child = fake_claude(), events = [];
  task.on_approval = event => events.push(event);
  const turn = await claude.chat({ ...own(), project_access: 'auto' }, {}, task, () => {
    setImmediate(() => child.emit('spawn')); return child;
  });
  t.after(() => child.emit('close', 0));
  const path = String.raw`D:\other-project\notes.md`;
  const url = 'https://example.com/reference';
  const plugin_args = { target: 'draft', labels: ['review'] };
  const oversized = { target: '字'.repeat(15_987) + '📁'.repeat(8) };
  for (const [tool, params, expected] of [
    ['Write', { file_path: path, content: 'new' }, path],
    ['Edit', { file_path: path, old_string: 'old', new_string: 'new' }, path],
    ['WebFetch', { url, prompt: 'summarize' }, url],
    ['mcp__files__tag', plugin_args, JSON.stringify(plugin_args)],
    ['mcp__files__long', oversized, '{"target":"' + '字'.repeat(15_987) + '�…'],
  ]) {
    child.stdout.write(line({ type: 'control_request', request_id: tool,
      request: { subtype: 'can_use_tool', tool_name: tool, input: params } }));
    assert.deepEqual({ tool: events.at(-1).tool, command: events.at(-1).command }, { tool, command: expected });
    assert.ok(events.at(-1).command.length <= 16_000);
    assert.ok(events.at(-1).command.isWellFormed());
    assert.equal(turn.approve(tool, 'deny'), true);
  }
});

test('Claude does not expose private approvals in the restricted or bypass tiers', async t => {
  for (const project_access of ['read', 'write', 'full']) {
    const { task } = chat_task(t);
    task.on_approval = () => assert.fail('approval unexpectedly enabled');
    const child = fake_claude();
    const turn = await claude.chat({ ...own(), project_access }, {}, task, (exe, args) => {
      assert.ok(!args.includes('--permission-prompt-tool'));
      setImmediate(() => child.emit('spawn')); return child;
    });
    assert.equal(turn.approve, undefined);
    child.emit('close', 0);
  }
});

test('Claude compaction requires a manual boundary and successful result in the same idle session', async t => {
  const session_id = randomUUID();
  const { home, log, sessions } = claude_home(t, session_id, { pid: 0 });
  writeFileSync(log, line({ cwd: home }));
  const profile = own(session_id);
  const boundary = { type: 'system', subtype: 'compact_boundary', session_id, compact_metadata: { trigger: 'manual' } };
  const success = { type: 'result', subtype: 'success', is_error: false, session_id };
  const spawn_with = (...events) => (exe, args, options) => {
    assert.equal(args[args.indexOf('--resume') + 1], session_id);
    assert.equal(options.cwd, home);
    const child = fake_claude();
    child.stdin.once('data', chunk => {
      assert.equal(JSON.parse(chunk).message.content[0].text, '/compact');
      setImmediate(() => {
        child.stdout.end(events.map(line).join(''));
        child.emit('close', 0);
      });
    });
    return child;
  };
  assert.deepEqual(await claude.session.compact(session_id, { profile, spawn_process: spawn_with(boundary, success) }), { status: 'completed' });
  assert.deepEqual(await claude.session.compact(session_id, { profile, spawn_process: spawn_with(success) }), { status: 'failed' });
  const foreign = { ...boundary, session_id: randomUUID() };
  assert.deepEqual(await claude.session.compact(session_id, { profile, spawn_process: spawn_with(foreign, success) }), { status: 'failed' });
  writeFileSync(join(sessions, `${process.pid}.json`), line({ pid: process.pid, sessionId: session_id }));
  assert.deepEqual(await claude.session.compact(session_id, { profile, spawn_process: () => assert.fail('window still owns the session') }), { status: 'busy' });
});

test('a chat line to an open Claude window goes through its inbox and reports the turn read from the session log', async t => {
  const session_id = randomUUID();
  const inbox = await inbox_server(t);
  const { log } = claude_home(t, session_id, { socket: inbox.socket });
  const { task, seen } = chat_task(t);
  const spawned = [], processes = [];
  task.on_process = handle => processes.push(handle);
  // A console that cannot be reached leaves the turn unstoppable, and no stop handle is given.
  const result = await claude.chat(own(session_id), { session_id }, task, (...args) => { spawned.push(args); throw new Error('no process'); },
    undefined, { console: () => ({ ok: false, terminal: '', reason: 'AttachConsole 错误 5' }) });
  assert.deepEqual(spawned, [], 'no background process beside the open window');
  assert.equal(result.session_id, session_id);
  assert.deepEqual(result.capabilities, { stoppable: false, progress: true });
  assert.deepEqual(processes, []);
  for (let waited = 0; !inbox.received.length && waited < 2000; waited += 20) await delay(20);
  const [[auth, message]] = inbox.received;
  assert.deepEqual(auth, { type: 'auth', token: 'peer-token' });
  assert.match(message.message.content, /^\[codiscuss:chat-12\] .*房主（也就是你的用户）[\s\S]*现在几点？$/);
  appendFileSync(log, line({ type: 'user', message: { role: 'user', content: `Another Claude session sent a message: ${message.message.content}` } })
    + line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date' } }] } })
    + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12:00' }] } })
    + text('现在 12 点。') + turn_end);
  await settled(seen);
  assert.deepEqual(seen.failures, []);
  assert.equal(seen.exits, 1);
  assert.equal(seen.notes.at(-1), '现在 12 点。', 'the last remark is the reply');
  const detail = execution_details('claude', readFileSync(join(task.directory, 'claude-chat-12.log'), 'utf8'));
  assert.deepEqual(detail.entries.map(entry => [entry.kind, entry.title ?? entry.body, entry.state]),
    [['command', 'date', 'done'], ['message', '现在 12 点。', undefined]], 'the window turn shows as its steps');
});

test('a chat line to a Claude member whose window is closed resumes the session in the background', async t => {
  const session_id = randomUUID();
  claude_home(t, session_id, { pid: 0 });
  const { task, seen } = chat_task(t);
  const calls = [];
  const spawn_process = (executable, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: () => true });
    calls.push(args);
    setImmediate(() => {
      child.emit('spawn');
      child.stdout.end(line({ type: 'assistant', message: { content: [{ type: 'text', text: '后台回答' }] } }) + line({ type: 'result', is_error: false, result: '后台回答' }));
      setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    });
    return child;
  };
  const result = await deliver_task(own(session_id), { session_id }, task, spawn_process);
  await settled(seen);
  const args = calls[0];
  assert.equal(args[args.indexOf('--resume') + 1], session_id, 'the same session goes on, unforked');
  assert.ok(!args.includes('--fork-session'));
  assert.deepEqual(result.capabilities, { stoppable: true, progress: true });
  assert.deepEqual(seen.failures, []);
  assert.equal(seen.notes.at(-1), '后台回答');
});

test('headless Claude chat streams one text step and confirms only matching same-turn input replays', async t => {
  const session_id = randomUUID();
  const { task, seen } = chat_task(t);
  const confirmed = [], inputs = [];
  task.on_diagnostic = ({ interjection_confirmed }) => confirmed.push(interjection_confirmed);
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: () => true });
  child.stdin.on('data', chunk => inputs.push(JSON.parse(chunk)));
  const turn = await claude.chat(own(session_id), { session_id }, task, () => {
    setImmediate(() => child.emit('spawn'));
    return child;
  });
  const emit = (...events) => child.stdout.write(events.map(line).join(''));
  const stream = event => ({ type: 'stream_event', session_id, event });
  assert.equal(turn.steer('Use the new code', 17), true);
  assert.equal(turn.steer('Queued for later', 18), true);
  const replay = { ...inputs[1], session_id, isReplay: true };
  emit({ ...replay, session_id: 'different' }, { ...replay, isReplay: false },
    { ...replay, message: { content: 'different' } });
  assert.deepEqual(confirmed, []);
  emit(replay, replay,
    stream({ type: 'message_start', message: { id: 'msg-1' } }),
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '即' } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '时' } }));
  assert.deepEqual(confirmed, [17]);
  assert.deepEqual(execution_details('claude', seen.output).entries.filter(item => item.kind === 'message').map(item => item.body), ['即时']);
  assert.deepEqual(seen.notes, [], 'partial text is not a final reply');
  emit({ type: 'assistant', session_id, message: { id: 'msg-1', content: [{ type: 'text', text: '即时输出' }] } },
    { type: 'result', is_error: false }, { ...inputs[2], session_id, isReplay: true });
  child.stdout.end();
  child.emit('close', 0);
  assert.deepEqual(confirmed, [17]);
  assert.deepEqual(execution_details('claude', seen.output).entries.filter(item => item.kind === 'message').map(item => item.body), ['即时输出']);
  assert.deepEqual(seen.notes, ['即时输出']);
});

test('Claude window confirms a private interjection only after its full marked payload appears in the turn log', async t => {
  const session_id = randomUUID();
  const inbox = await inbox_server(t);
  const { log } = claude_home(t, session_id, { socket: inbox.socket });
  const { task, seen } = chat_task(t);
  const confirmed = [];
  task.on_diagnostic = ({ interjection_confirmed }) => confirmed.push(interjection_confirmed);
  const turn = await claude.chat(own(session_id), { session_id }, task, undefined, undefined,
    { console: () => ({ ok: false }) });
  assert.equal(await turn.steer('Use the new code', 17), true);
  for (let waited = 0; inbox.received.length < 2 && waited < 2000; waited += 20) await delay(20);
  assert.deepEqual(confirmed, [], 'socket write alone is not receipt');
  const [initial, followup] = inbox.received.map(([, message]) => message.message.content);
  const accepted = line({ sessionId: session_id, type: 'attachment', attachment: { type: 'queued_command', prompt: followup } });
  appendFileSync(log, line({ type: 'user', message: { content: initial } })
    + line({ type: 'user', sessionId: 'different', message: { content: followup } })
    + line({ type: 'user', sessionId: session_id, message: { content: followup.split('\n\n')[0] } })
    + accepted + accepted + text('Done') + turn_end);
  await settled(seen);
  assert.deepEqual(confirmed, [17]);
  assert.equal(seen.exits, 1);
});

test('a chat line to an open Claude window without an inbox fails with the reason, instead of forking beside it', async t => {
  const session_id = randomUUID();
  claude_home(t, session_id);
  const { task } = chat_task(t);
  await assert.rejects(deliver_task(own(session_id), { session_id }, task, () => { throw new Error('no process'); }), /窗口开着.*收件箱/);
});

test('window room and private interjections propagate uncertain writes instead of reporting an ended turn', async t => {
  for (const room of [false, true]) await t.test(room ? 'room' : 'private', async t => {
    const session_id = randomUUID(), inbox = await inbox_server(t);
    const { log } = claude_home(t, session_id, { socket: inbox.socket });
    const { task, seen } = chat_task(t, 'uncertain-steer-');
    if (room) Object.assign(task, { id: 'free-21', chat: false, inbox: true, prompt: '读取 free-21.task.json' });
    const result = await (room ? claude.deliver : claude.chat)(own(session_id), { session_id }, task,
      () => { throw new Error('no model process'); }, undefined, { console: () => ({ ok: false }) });
    const original_end = Socket.prototype.end;
    t.mock.method(Socket.prototype, 'end', function (payload, callback, ...rest) {
      if (typeof payload !== 'string' || !payload.includes(`[codiscuss:${task.id}+1]`)) return original_end.call(this, payload, callback, ...rest);
      return original_end.call(this, payload, () => callback(new Error('write confirmation lost')));
    });
    await assert.rejects(result.steer('补充要求'), error => {
      assert.match(error.message, /投递结果不明/);
      assert.equal(error.delivery_status, undefined);
      return true;
    });
    for (let waited = 0; inbox.received.length < 2 && waited < 2000; waited += 20) await delay(20);
    assert.equal(inbox.received.length, 2, 'the receiver got the task and exactly one interjection');
    // Finish the simulated window turn, so its watcher is not left running.
    appendFileSync(log, line({ type: 'user', message: { content: inbox.received[0][1].message.content } }) + text('完成') + turn_end);
    await settled(seen);
    assert.equal(seen.exits, 1);
  });
});

test('a chat line whose inbox cannot be reached says the inbox is not a public interface', async t => {
  const session_id = randomUUID();
  claude_home(t, session_id, { socket: process.platform === 'win32' ? String.raw`\\.\pipe\codiscuss-missing-${randomUUID()}` : '/nonexistent/inbox.sock' });
  const { task } = chat_task(t);
  await assert.rejects(deliver_task(own(session_id), { session_id }, task, () => { throw new Error('no process'); }), /不是 Claude Code 的公开接口/);
});

/** Follow a window turn over a fresh log with a fast poll; returns the log, what it reported and the watch. */
function follow(t, options = {}, pid = process.pid) {
  const home = mkdtempSync(join(tmpdir(), 'claude-watch-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'session.jsonl');
  writeFileSync(file, line({ type: 'user', message: { content: 'an earlier turn naming [codiscuss:chat-3]' } }) + turn_end);
  const seen = { notes: [], failures: [], exits: 0 };
  const watch = watch_window_turn({ file, offset: readFileSync(file).length, pid, marker: options.marker || '[codiscuss:chat-3]' },
    { on_note: note => seen.notes.push(note), on_failure: reason => seen.failures.push(reason), on_exit: () => { seen.exits++; } },
    { interval: 10, ...options });
  return { file, seen, watch };
}

test('a message the window takes between tool calls of a running turn is followed to that turn\'s end (room task)', async t => {
  const { file, seen } = follow(t, { marker: 'free-9.task.json' });
  appendFileSync(file, line({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: '读取 free-9.task.json' })
    + line({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'CoDiscuss 本机服务代房间转达：读取 free-9.task.json', origin: { kind: 'peer' } } })
    + text('好') + turn_end);
  await settled(seen);
  assert.equal(seen.exits, 1, 'a message folded into a running turn no longer hangs until the window closes');
});

test('a window turn that records no turn_duration ends once the registry goes idle after its last entry', async t => {
  const home = mkdtempSync(join(tmpdir(), 'claude-idle-')); mkdirSync(join(home, 'sessions'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const set = (status, updatedAt) => writeFileSync(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, status, updatedAt }));
  const at = Date.now();
  set('idle', at - 1000);
  const { file, seen } = follow(t, { marker: 'free-9.task.json', env: { CLAUDE_CONFIG_DIR: home } });
  appendFileSync(file, line({ type: 'user', timestamp: new Date(at).toISOString(), message: { content: '读取 free-9.task.json' } }));
  await delay(80);
  assert.equal(seen.exits, 0, 'the idle state from before the window took the message does not end the turn');
  const stamped = (entry, offset) => line({ ...entry, timestamp: new Date(at + offset).toISOString() });
  set('busy', at + 10);
  appendFileSync(file, stamped({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }, 20));
  set('idle', at + 30);
  await delay(80);
  assert.equal(seen.exits, 0, 'an idle state while a tool call has not returned ends nothing');
  appendFileSync(file, stamped({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }, 40));
  set('idle', at + 50);
  await delay(80);
  assert.equal(seen.exits, 0, 'after a tool result the assistant still has to write, so idle ends nothing');
  // A bookkeeping entry stamped after the idle state does not hold the turn open.
  appendFileSync(file, stamped({ type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } }, 60));
  set('idle', at + 70);
  appendFileSync(file, stamped({ type: 'system', subtype: 'stop_hook_summary' }, 80));
  await settled(seen);
  assert.equal(seen.exits, 1);
});

test('a stopped room task whose window sits idle with no end in its log is given up as ended, not held busy', async t => {
  const { env, set } = registry(t, 'waiting');
  const { file, seen, watch } = follow(t, { marker: 'free-9.task.json', env, stop_poll: 10, stop_tool_wait: 60 });
  // The log ends on a record the watch knows no end in, and the registry carries no usable time.
  appendFileSync(file, line({ type: 'user', message: { content: '读取 free-9.task.json' } }) + text('好')
    + line({ type: 'user', isMeta: true, message: { content: '回合后的记账' } }));
  watch.stop();
  await delay(200);
  assert.equal(seen.exits, 0, 'a window waiting on a prompt is still in its turn');
  set('idle');
  watch.stop();
  await settled(seen);
  assert.equal(seen.exits, 1);
});

test('a chat turn waits for the turn that takes an interjection posted as it ended', async t => {
  const { file, seen, watch } = follow(t, { chat: true });
  appendFileSync(file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 你好' } }) + text('第一段'));
  await delay(50);
  assert.equal(watch.expect('[codiscuss:chat-3+1]'), true);
  appendFileSync(file, turn_end);
  await delay(80);
  assert.equal(seen.exits, 0, 'the interjection has not been taken yet');
  appendFileSync(file, line({ type: 'user', message: { content: '[codiscuss:chat-3+1] 再补一句' } }) + text('回应插话') + turn_end);
  await settled(seen);
  assert.equal(seen.exits, 1);
  assert.deepEqual(seen.notes, ['第一段', '回应插话']);
  assert.equal(watch.expect('[codiscuss:chat-3+2]'), false, 'an ended turn takes no more interjections');
});

test('a chat turn fails with its reason when the window never takes it, waits on a prompt, or closes', async t => {
  const untaken = follow(t, { chat: true, start_after: 50 });
  await settled(untaken.seen);
  assert.match(untaken.seen.failures[0], /没有开始处理/);

  const pid = 999_000 + Math.floor(Math.random() * 999);
  const home = mkdtempSync(join(tmpdir(), 'claude-wait-')); mkdirSync(join(home, 'sessions'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, status: 'waiting', waitingFor: 'approve Bash' }));
  const waiting = follow(t, { chat: true, waiting_after: 50, env: { CLAUDE_CONFIG_DIR: home } });
  appendFileSync(waiting.file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 跑个命令' } }));
  await settled(waiting.seen);
  assert.match(waiting.seen.failures[0], /停在“approve Bash”/);

  const exited = spawnSync(process.execPath, ['-e', '']).pid || pid;
  const closed = follow(t, { chat: true }, exited);
  await settled(closed.seen);
  assert.match(closed.seen.failures[0], /窗口在这轮私聊结束前关闭/);
});

/** A registry whose record for this process says the window is `status`; `set` changes it. */
function registry(t, status) {
  const home = mkdtempSync(join(tmpdir(), 'claude-state-')); mkdirSync(join(home, 'sessions'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const set = value => writeFileSync(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, status: value }));
  set(status);
  return { env: { CLAUDE_CONFIG_DIR: home }, set };
}
const interrupted = body => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: body }] } });
const tool_call = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'node work.mjs' } }] } });
const tool_return = line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 'PRIME_COUNT 5' }] } });

test('stopping a window chat turn that is writing sends one Esc at once, only while the window is busy, and ends as stopped', async t => {
  const state = registry(t, 'idle');
  const keys = [];
  const { file, seen, watch } = follow(t, { chat: true, env: state.env, stop_poll: 10, stop_key: () => { keys.push(Date.now()); return { ok: true, terminal: 'conhost' }; } });
  appendFileSync(file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 写一长段' } }));
  await delay(40);
  assert.equal(watch.stop(), true);
  watch.stop();
  await delay(80);
  assert.equal(keys.length, 0, 'a window the registry does not call busy gets no key');
  state.set('busy');
  await delay(80);
  watch.stop();
  await delay(80);
  assert.equal(keys.length, 1, 'one stop, one Esc');
  appendFileSync(file, text('写到一半') + interrupted('[Request interrupted by user]'));
  await settled(seen);
  assert.deepEqual(seen.failures, ['已停止'], 'the interrupt entry ends the turn, which records no turn_duration');
  assert.equal(keys.length, 1);
});

test('stopping a window chat turn waits for its running tool to return before the Esc, and gives up after the wait', async t => {
  const state = registry(t, 'busy');
  const keys = [];
  const stop_key = () => { keys.push(Date.now()); return { ok: true, terminal: 'Windows Terminal' }; };
  const running = follow(t, { chat: true, env: state.env, stop_poll: 10, stop_key });
  appendFileSync(running.file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 跑脚本' } }) + tool_call);
  await delay(40);
  running.watch.stop();
  await delay(80);
  assert.equal(keys.length, 0, 'no Esc while the tool runs: it would read as the user refusing the call');
  appendFileSync(running.file, tool_return);
  await delay(80);
  assert.equal(keys.length, 1, 'the Esc goes once the tool returned and the model writes again');
  appendFileSync(running.file, interrupted('[Request interrupted by user]'));
  await settled(running.seen);
  assert.deepEqual(running.seen.failures, ['已停止']);

  const stuck = follow(t, { chat: true, env: state.env, stop_poll: 10, stop_tool_wait: 60, stop_key });
  appendFileSync(stuck.file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 跑脚本' } }) + tool_call);
  await delay(40);
  stuck.watch.stop();
  await settled(stuck.seen);
  assert.deepEqual(stuck.seen.failures, ['工具仍在执行，未能停止']);
  assert.equal(keys.length, 1, 'no Esc went in while the tool still ran');
});

test('stopping a window chat turn whose Esc cannot be written says why', async t => {
  const state = registry(t, 'busy');
  const { file, seen, watch } = follow(t, { chat: true, env: state.env, stop_poll: 10, stop_key: () => ({ ok: false, reason: '无法连接到这个 Claude 窗口的控制台（AttachConsole 错误 5）' }) });
  appendFileSync(file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 写一长段' } }));
  await delay(40);
  watch.stop();
  await settled(seen);
  assert.deepEqual(seen.failures, ['无法连接到这个 Claude 窗口的控制台（AttachConsole 错误 5）']);
});

test('a window turn interrupted in the window ends there: a chat turn fails with the reason, a room task ends', async t => {
  const chat = follow(t, { chat: true });
  appendFileSync(chat.file, line({ type: 'user', message: { content: '[codiscuss:chat-3] 跑脚本' } }) + tool_call
    + line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', is_error: true, content: 'The user doesn\'t want to proceed with this tool use.' }] } })
    + interrupted('[Request interrupted by user for tool use]'));
  await settled(chat.seen);
  assert.deepEqual(chat.seen.failures, ['这一轮在 Claude 窗口里被中断了']);

  const room = follow(t, { marker: 'free-9.task.json' });
  appendFileSync(room.file, line({ type: 'user', message: { content: '读取 free-9.task.json' } }) + interrupted('[Request interrupted by user]'));
  await settled(room.seen);
  assert.equal(room.seen.exits, 1, 'an interrupted room task no longer hangs until the window closes');
});

test('a chat turn in a window whose console is reachable is stoppable; its handle sends the Esc and closes with the turn', async t => {
  const session_id = randomUUID();
  const inbox = await inbox_server(t);
  const { log } = claude_home(t, session_id, { socket: inbox.socket, status: 'busy' });
  const { task, seen } = chat_task(t);
  const calls = [], processes = [];
  task.on_process = handle => processes.push(handle);
  const result = await claude.chat(own(session_id), { session_id }, task, () => { throw new Error('no process'); }, undefined,
    { console: (pid, { escape = false } = {}) => { calls.push({ pid, escape }); return { ok: true, terminal: 'conhost', reason: '' }; } });
  assert.deepEqual(result.capabilities, { stoppable: true, progress: true });
  assert.equal(processes.length, 1);
  const [handle] = processes;
  assert.equal(handle.stop_on_shutdown, false, 'the runner\'s shutdown presses no key in the owner\'s window');
  for (let waited = 0; !inbox.received.length && waited < 2000; waited += 20) await delay(20);
  appendFileSync(log, line({ type: 'user', message: { role: 'user', content: inbox.received[0][1].message.content } }));
  let closed = false;
  handle.once('close', () => { closed = true; });
  handle.kill();
  for (let waited = 0; calls.length < 2 && waited < 4000; waited += 20) await delay(20);
  assert.deepEqual(calls, [{ pid: process.pid, escape: false }, { pid: process.pid, escape: true }]);
  appendFileSync(log, interrupted('[Request interrupted by user]'));
  await settled(seen);
  assert.deepEqual(seen.failures, ['已停止']);
  assert.equal(closed, true);
  assert.match(readFileSync(join(task.directory, 'claude-chat-12.log'), 'utf8'), /"type":"codiscuss.stop","terminal":"conhost","sent":true/);
});

test('a room task in a window whose console is reachable is stoppable and takes interjections; a stop that cannot take keeps following the turn', async t => {
  const session_id = randomUUID();
  const inbox = await inbox_server(t);
  const { log, sessions } = claude_home(t, session_id, { socket: inbox.socket, status: 'busy' });
  const { task, seen } = chat_task(t, 'room-run-');
  Object.assign(task, { id: 'free-21', chat: false, inbox: true, prompt: '请先读取任务文件 free-21.task.json' });
  const calls = [], processes = [];
  task.on_process = handle => processes.push(handle);
  const result = await claude.deliver(own(session_id), { session_id }, task, () => { throw new Error('no process'); }, undefined,
    { console: (pid, { escape = false } = {}) => { calls.push({ pid, escape }); return { ok: true, terminal: 'conhost', reason: '' }; } });
  assert.deepEqual(result.capabilities, { stoppable: true, progress: true });
  const [handle] = processes;
  assert.equal(handle.stop_on_shutdown, false, 'the runner\'s shutdown presses no key in the owner\'s window');
  for (let waited = 0; !inbox.received.length && waited < 2000; waited += 20) await delay(20);
  appendFileSync(log, line({ type: 'user', message: { role: 'user', content: inbox.received[0][1].message.content } }) + tool_call);
  assert.equal(await result.steer('用户插话：先停一下'), true);
  for (let waited = 0; inbox.received.length < 2 && waited < 2000; waited += 20) await delay(20);
  assert.match(inbox.received[1][1].message.content, /^\[codiscuss:free-21\+1\] [\s\S]*用户插话：先停一下$/);
  let closed = false;
  handle.once('close', () => { closed = true; });
  // A tool still runs: no Esc goes in, and the turn is followed on instead of being given up as ended.
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: session_id, status: 'busy', messagingSocketPath: inbox.socket }));
  handle.kill();
  await delay(300);
  assert.deepEqual(calls.filter(call => call.escape), []);
  assert.equal(closed, false);
  assert.equal(seen.exits + seen.failures.length, 0);
  appendFileSync(log, tool_return + line({ type: 'attachment', attachment: { type: 'queued_command', prompt: inbox.received[1][1].message.content } }));
  handle.kill();
  for (let waited = 0; !calls.some(call => call.escape) && waited < 4000; waited += 20) await delay(20);
  assert.equal(calls.filter(call => call.escape).length, 1, 'the Esc goes once the tool returned');
  appendFileSync(log, interrupted('[Request interrupted by user]'));
  await settled(seen);
  assert.equal(seen.exits, 1);
  assert.equal(closed, true, 'the handle closes with the turn, so the runner reports the stop');
});

test('a room task in an open Claude window reports confirmed tool edits and ignores failed or sidechain calls', async t => {
  const session_id = randomUUID();
  const { log, home } = claude_home(t, session_id);
  const { task, seen } = chat_task(t, 'room-edits-');
  const edits = [];
  Object.assign(task, { id: 'free-30', chat: false, on_edits: paths => edits.push(paths) });
  watch_window_turn({ file: log, offset: readFileSync(log).length, pid: process.pid, marker: 'free-30.task.json' }, task, { interval: 10, env: { CLAUDE_CONFIG_DIR: home } });
  appendFileSync(log,
    line({ type: 'user', message: { role: 'user', content: '请处理 free-30.task.json' } })
    + line({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'w1', name: 'Edit', input: { file_path: 'src/window-ok.js' } },
      { type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: 'src/window-fail.js' } },
      { type: 'tool_use', id: 'w3', name: 'Bash', input: { command: 'cp src/in.js out/window-out.js' } },
    ] } })
    + line({ type: 'assistant', isSidechain: true, message: { content: [
      { type: 'tool_use', id: 's1', name: 'Edit', input: { file_path: 'src/sidechain.js' } },
    ] } })
    + line({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'w1', content: 'ok', is_error: false },
      { type: 'tool_result', tool_use_id: 'w2', content: 'denied', is_error: true },
      { type: 'tool_result', tool_use_id: 'w3', content: '', is_error: false },
    ] } })
    + line({ type: 'system', subtype: 'turn_duration', durationMs: 20 }));
  await settled(seen);
  assert.deepEqual(edits, [[], ['src/window-ok.js', 'out/window-out.js']]);
});
