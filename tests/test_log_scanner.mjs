import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  adoption_adapter, close_log_worker, observe_session, recover_turn, resolve_adoption_adapter,
  session_preview, session_settings, session_usage, software_sessions,
} from '../runner/adapters/index.mjs';
import { read_rollout_record, rollout_ranges, scan_turns, with_rollout } from '../runner/adapters/codex_rollout.mjs';

const SESSION = 'thread-fixture';
const MIB = 1024 * 1024;
const marker = 'free-7.task.json';
const unknown = { status: 'unknown', exact: false };
const entry = (type, payload) => ({ type, payload });
const event = (type, fields) => entry('event_msg', { type, ...fields });
const root = (type, extra) => event(type, { turn_id: 'target', root_turn_id: 'target', ...extra });
const user = content => entry('response_item', { type: 'message', role: 'user', content });
const typed = text => ({ type: 'input_text', text });
const image = image_url => ({ type: 'input_image', image_url });
const jsonl = records => records.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n') + '\n';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-rollout-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'sessions'), env = { CODEX_HOME: home };
  mkdirSync(directory);
  const file = join(directory, 'rollout-' + SESSION + '.jsonl'), log_path = join(home, 'execution.log');
  const meta = entry('session_meta', { id: SESSION, cwd: home });
  const recover = { kind: 'codex_turn', rollout_path: file, thread_id: SESSION, turn_id: 'target' };
  return { file, meta, env, log_path, recover, save: (...records) => writeFileSync(file, jsonl(records)) };
}

function count(inputs, cached, outputs, last = { input_tokens: 5 }) {
  return event('token_count', {
    info: { total_token_usage: { input_tokens: inputs, cached_input_tokens: cached, output_tokens: outputs },
      last_token_usage: last, model_context_window: 1000 },
    rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: 20 }, plan_type: 'plus' },
  });
}

const settings = extra => entry('turn_context', {
  model: 'test-model', collaboration_mode: { settings: { reasoning_effort: 'high' } }, ...extra,
});
const expected_settings = { model: 'test-model', effort: 'high' };

test('one reverse snapshot sees settings, account, context and turn around large image records', async t => {
  t.after(close_log_worker);
  const { file, meta, env, log_path, save } = fixture(t);
  const img = 'a'.repeat(5 * MIB);
  const thread = service_tier => event('thread_settings_applied', { thread_settings: { service_tier } });
  const picture = text => user([image(img), typed(text)]);
  writeFileSync(log_path, jsonl([{ type: 'codiscuss.entry', thread_id: SESSION, turn_id: 'target' }]));
  save(meta, settings(), thread('priority'), count(20, 3, 4), picture('before'),
    root('task_started'), picture('within'), count(33, 7, 10), root('task_complete'), picture('after'));
  const options = { include_usage: true, env, log_path };
  const observed = await observe_session('codex', SESSION, options);
  assert.deepEqual(observed.settings, { ...expected_settings, service_tier: 'priority', service_tier_source: 'thread' });
  assert.deepEqual(observed.usage, {
    context: { used: 5, window: 1000 },
    account: { windows: [{ kind: 'five_hour', minutes: 300, used: .25, resets_at: 20, group: '', models: [] }], plan: 'plus' },
    turn: { input: 9, cache_read: 4, cache_write: 0, output: 6 },
  });
  assert.deepEqual(session_preview('codex_cli', SESSION, { env }).messages.map(message => message.text), ['before', 'within', 'after']);
  appendFileSync(file, jsonl([thread(undefined)]));
  assert.deepEqual((await observe_session('codex_cli', SESSION, options)).settings, expected_settings);
  appendFileSync(file, jsonl([settings({ service_tier: 'default' }), thread('priority')]));
  assert.deepEqual(session_settings('codex_cli', SESSION, { env }), { ...expected_settings, service_tier: 'default' });

  appendFileSync(file, jsonl([event('token_count', { info: { last_token_usage: { input_tokens: 7 }, model_context_window: 2000 } })]));
  assert.deepEqual((await observe_session('codex_cli', SESSION, options)).usage, {
    context: { used: 7, window: 2000 }, turn: observed.usage.turn,
  });
  save(meta, settings());
  assert.deepEqual(await observe_session('codex_cli', SESSION, options), { settings: expected_settings, usage: null });
});

test('the inherited fork counter needs first-call usage and a nonnegative delta', t => {
  const { meta, env, log_path, save } = fixture(t);
  const options = { env, log_path };
  writeFileSync(log_path, jsonl([{ type: 'codiscuss.turn', thread_id: SESSION, turn_id: 'target' }]));
  const run = (before, first, end) => {
    save(meta, ...before, root('task_started'), first, end, root('task_complete'));
    const usage = session_usage('codex_cli', SESSION, options);
    assert.equal(usage.context.used, 5);
    assert.equal(usage.account.plan, 'plus');
    return usage.turn;
  };
  const input = { input_tokens: 4, cached_input_tokens: 2, output_tokens: 1 };
  assert.deepEqual(run([count(100, 70, 15)], count(105, 72, 16, input), count(111, 75, 21)), {
    input: 6, cache_read: 5, cache_write: 0, output: 6,
  });
  const inherited = { input: 5, cache_read: 5, cache_write: 0, output: 6 };
  assert.deepEqual(run([], count(105, 72, 16, input), count(111, 75, 21)), inherited);
  assert.equal(run([], count(105, 72, 16, null), count(111, 75, 21)), undefined);
  assert.equal(run([], count(105, 72, 16, input), count(80, 75, 1)), undefined);
  assert.deepEqual(run([event('token_count', {})], count(105, 72, 16, input), count(111, 75, 21)), inherited);
  const quota_only = event('token_count', {
    info: null, rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: 20 } },
  });
  assert.deepEqual(run([quota_only], count(105, 72, 16, input), count(111, 75, 21)), inherited);
});

test('window alignment, CRLF, split UTF-8 and valid final record without LF', t => {
  const { file } = fixture(t);
  const first = JSON.stringify({ blank: 'a'.repeat(65515), text: '\u6c49' });
  assert.equal(Buffer.byteLength(first.slice(0, first.indexOf('\u6c49'))), 65535);
  const second = JSON.stringify({ type: 'session_meta' });
  writeFileSync(file, first + '\r\n' + second + '\r\n{"partial":');
  with_rollout(file, snapshot => {
    const read = options => [...rollout_ranges(snapshot, options)].map(({ start, end }) =>
      read_rollout_record(snapshot.fd, { start, end }));
    assert.deepEqual(read(), [JSON.parse(first), JSON.parse(second), undefined]);
    assert.deepEqual(read({ start: Buffer.byteLength(first) + 2 }), [JSON.parse(second), undefined]);
    assert.deepEqual(read({ reverse: true }), [undefined, JSON.parse(second), JSON.parse(first)]);
    assert.deepEqual(read({ start: 1 }), [JSON.parse(second), undefined]);
    appendFileSync(file, 'true}');
    assert.deepEqual(read({ reverse: true }), [undefined, JSON.parse(second), JSON.parse(first)]);
  });
  with_rollout(file, snapshot => {
    const last = rollout_ranges(snapshot, { reverse: true }).next().value;
    assert.deepEqual(read_rollout_record(snapshot.fd, last), { partial: true });
  });
});

test('large messages match only contiguous decoded user text and preview after cleanup', t => {
  const { file, meta, env, save } = fixture(t);
  const large = 'a'.repeat(600_000);
  const spliced = 'fre' + large + 'e-7.task.json';
  const apparent_event = '{"type":"event_msg","payload":{"type":"task_started","turn_id":"fake"}}';
  const cleaned = '<system-reminder>' + large + '</system-reminder>' + ' '.repeat(600_000)
    + '\u6c49 \u5b57' + ' '.repeat(400_000);
  const real = JSON.stringify(user([image(marker + large), typed(' '.repeat(65524) + 'prefix ' + marker)]))
    .replace('prefix free-7', 'prefix free\\u002d7');
  const split_text = user([image(large), typed(' '.repeat(65535) + '\u6c49')]);
  save(meta, root('task_started'), user([image(marker + large), typed(cleaned)]),
    user([typed(spliced)]), entry('response_item', { type: 'function_call_output', output: marker + apparent_event + large }),
    split_text, root('task_started', { turn_id: 'next' }), real);
  assert.deepEqual(scan_turns(file, [marker]), { turns: ['target', 'next'], cut: 1 });
  const preview = session_preview('codex_cli', SESSION, { env });
  assert.equal(preview.title, '\u6c49 \u5b57');
  assert.deepEqual(preview.messages.map(({ text, cut }) => [text, cut]), [
    ['\u6c49 \u5b57', undefined], [spliced.slice(0, 2000), true], ['\u6c49', undefined], ['prefix ' + marker, undefined],
  ]);
  assert.equal(software_sessions('codex_cli', { env }).sessions[0]?.title, '\u6c49 \u5b57');
});

test('preview still returns the latest 40 messages across a large image', t => {
  const { meta, env, save } = fixture(t);
  const messages = Array.from({ length: 41 }, (_, index) => user([typed(String(index))]));
  messages.splice(39, 0, user([image('x'.repeat(5 * MIB))]));
  save(meta, ...messages);
  const preview = session_preview('codex_cli', SESSION, { env });
  assert.equal(preview.truncated, true);
  assert.deepEqual(preview.messages.map(value => value.text), Array.from({ length: 40 }, (_, index) => String(index + 1)));
});

test('large recovery checks unique ordered root evidence, invalid bytes, and late desktop metadata', async t => {
  t.after(close_log_worker);
  const { file, meta, env, recover, save } = fixture(t);
  const padded = 'x'.repeat(600_000);
  const long_meta = entry('session_meta', { other: padded, id: SESSION, originator: 'Codex Desktop' });
  const start = root('task_started'), end = event('task_complete', {
    last_agent_message: padded + '\u6c49', turn_id: 'target', root_turn_id: 'target',
  });
  const reordered = { payload: { last_agent_message: end.payload.last_agent_message, turn_id: 'target', root_turn_id: 'target', type: 'task_complete' }, type: 'event_msg' };
  save(long_meta, start, reordered);
  assert.equal(await resolve_adoption_adapter('codex', SESSION, { env }), 'codex');
  assert.equal(adoption_adapter('codex', SESSION, { env }), 'codex');
  assert.deepEqual(await recover_turn('codex_cli', recover), { status: 'completed', exact: true, text: padded + '\u6c49' });
  for (const records of [
    [meta, start, end, end], [meta, end, start], [meta, start, '', end],
    [meta, start, root('task_complete', { parent_turn_id: 'parent' })],
    [entry('session_meta', { id: 'wrong' }), start, end],
    [entry('session_meta', { id: SESSION, source: { subagent: 'review' } }), start, end],
    [meta, start, end, '{"bad":"' + padded + '\\ugggg"}'],
    [meta, start, end, '{"bad":"' + padded + '\x01"}'],
    [meta, start, end, '{"bad":"' + padded],
  ]) {
    save(...records);
    assert.deepEqual(await recover_turn('codex_cli', recover), unknown);
  }
  save(meta, start, end);
  appendFileSync(file, Buffer.concat([Buffer.from('{"bad":"' + padded), Buffer.from([0xff]), Buffer.from('"}')]));
  assert.deepEqual(await recover_turn('codex_cli', recover), unknown);
});

function write_large_noise(file, mib) {
  const fd = openSync(file, 'a'), buffer = Buffer.alloc(MIB, 'q');
  try {
    writeSync(fd, '{"type":"response_item","payload":{"type":"function_call_output","output":"');
    for (let chunk = 0; chunk < mib; chunk++) writeFileSync(fd, buffer);
    writeSync(fd, '"}}\n');
  } finally { closeSync(fd); }
}

test('128 MiB multipart line stays bounded and worker recovery scans past 512 MiB', t => {
  const { file, meta, log_path } = fixture(t);
  const chunk = '"' + 'a'.repeat(128 * 1024) + '",';
  writeFileSync(file, jsonl([meta, settings({ service_tier: 'default' }), root('task_started'), count(25, 7, 4)]));
  appendFileSync(file, '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","data":[');
  for (let index = 0; index < 1024; index++) appendFileSync(file, chunk);
  appendFileSync(file, 'null]},{"type":"input_text","text":"real user text"}]}}\n');
  write_large_noise(file, 385);
  appendFileSync(file, jsonl([root('task_complete', { last_agent_message: 'finished' })]));
  assert.ok(statSync(file).size > 512 * MIB);
  writeFileSync(log_path, jsonl([{ type: 'codiscuss.turn', thread_id: SESSION, turn_id: 'target' }]));

  const probe = new URL(import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', probe_source, probe, file, log_path], {
    encoding: 'utf8', timeout: 30_000,
  });
  const { maximum_ms, ticks, peak_mib } = JSON.parse(output);
  t.diagnostic('isolated 513 MiB rollout: ticks=' + ticks + ', max interval=' + maximum_ms.toFixed(1) + ' ms, peak RSS=' + peak_mib.toFixed(1) + ' MiB');
  assert.ok(ticks >= 4, 'worker must yield to timers while scanning');
  assert.ok(maximum_ms < 250, 'the main-thread probe must stay responsive');
  assert.ok(peak_mib < 220, 'the multipart record must not accumulate its strings');
});

const probe_source = String.raw`
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { dirname } from 'node:path';
const [test_url, file, log_path] = process.argv.slice(1);
const { observe_session, recover_turn, session_preview } =
  await import(new URL('../runner/adapters/index.mjs', test_url));
const env = { CODEX_HOME: dirname(dirname(file)) };
let previous = performance.now(), maximum_ms = 0, ticks = 0;
const timer = setInterval(() => {
  const now = performance.now();
  maximum_ms = Math.max(maximum_ms, now - previous);
  previous = now;
  ticks++;
}, 5);
const [observed, recovered] = await Promise.all([
  observe_session('codex_cli', 'thread-fixture', { env, log_path, include_usage: true }),
  recover_turn('codex_cli', { kind: 'codex_turn', rollout_path: file, thread_id: 'thread-fixture', turn_id: 'target' }),
]);
clearInterval(timer);
maximum_ms = Math.max(maximum_ms, performance.now() - previous);
assert.equal(observed.settings.model, 'test-model');
assert.equal(observed.usage.context.used, 5);
assert.deepEqual(recovered, { status: 'completed', exact: true, text: 'finished' });
assert.equal(session_preview('codex_cli', 'thread-fixture', { env }).messages[0].text, 'real user text');
console.log(JSON.stringify({ maximum_ms, ticks, peak_mib: process.resourceUsage().maxRSS / 1024 }));
`;
