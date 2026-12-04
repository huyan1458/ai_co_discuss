import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { channel_command, CHANNELS, flush_moss_channel_replies, moss_queue_receipts, moss_setup_text, notice_sent,
  moss_send_requirements, receive_replies, route_moss_message, send_notice, store_channel_files } from '../runner/channels.mjs';
import { post_steward_channel_message, steward_status } from '../runner/steward.mjs';

/** A ready fake channel that records what it sent, or fails every send. */
function fake(id, failing = false) {
  const sent = [];
  return { sent, channel: { id, label: id, fields: [], bound: () => true, ready: () => true, status: () => ({ bound: true, ready: true }),
    deliver: async (_home, text) => { if (failing) throw new Error(`${id} down`); sent.push(text); return [`${id}-1`]; },
    receive: async () => {}, command: async () => null, not_ready: '' } };
}

test('group guidance uses adapter and owner instructions and exposes only the current reply reference', t => {
  const home = mkdtempSync(join(tmpdir(), 'moss-guidance-'));
  const { channel } = fake('group-test');
  channel.send_guidance = { 'zh-CN': 'adapter formatting', en: 'adapter formatting' };
  CHANNELS.push(channel);
  t.after(() => { CHANNELS.splice(CHANNELS.indexOf(channel), 1); rmSync(home, { recursive: true, force: true }); });
  const config = { room: 'g', moss_window: { channel: channel.id, chat_id: '42' } };
  const requests = [{ message_id: 3 }, { message_id: 4 }];
  const result = moss_send_requirements(home, config, requests, { instructions: 'local note' });
  assert.deepEqual(Object.keys(result).sort(), ['reply_to', 'requirements', 'target']);
  assert.deepEqual(result.target, config.moss_window);
  assert.equal(result.reply_to, 4);
  const [occasion, platform, owner] = result.requirements.split('\n\n');
  assert.match(occasion, /授权目录外|outside authorized folders/);
  assert.equal(platform, 'adapter formatting');
  assert.equal(owner, 'local note');
  assert.equal(moss_send_requirements(home, config, requests, {
    steward: { group_rules: 'custom rules', platform_formats: { [channel.id]: 'custom format' } }, instructions: 'local note',
  }).requirements, 'custom rules\n\ncustom format\n\nlocal note');
});

test('Feishu notices use text and marked answers use bounded rich-text payloads', async t => {
  const home = mkdtempSync(join(tmpdir(), 'moss-feishu-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'feishu'));
  writeFileSync(join(home, 'feishu', 'account.json'), JSON.stringify({ owner_id: 'ou_test', generation: 'test', app_secret: 'test' }));
  const calls = [];
  const fetch_impl = async (url, request) => {
    if (url.includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'test', expire: 3600 });
    assert.ok(Buffer.byteLength(request.body) <= 30_000);
    calls.push(JSON.parse(request.body));
    return Response.json({ code: 0, data: { message_id: 'm' + calls.length } });
  };
  await send_notice(home, { only: 'feishu', paragraphs: ['# notice'] }, { fetch_impl });
  assert.equal(calls[0].msg_type, 'text');
  const text = '- [link](https://example.org)\n```js\n42\n```\n' + '文"'.repeat(6000);
  const room = { channel_pending: [{ channel: 'feishu', message_id: 10 }] };
  await flush_moss_channel_replies(home, { config: { room: 'moss', site: 'local' }, room, link: '',
    request: async () => ({ text, channel_out: { state: 'pending', channel: 'feishu' } }),
    send: (home, notice, options) => send_notice(home, notice, { ...options, fetch_impl }) });
  assert.ok(calls.length > 2);
  assert.ok(calls.slice(1).every(call => call.msg_type === 'post'));
  const parts = calls.slice(1).map(call => JSON.parse(call.content).zh_cn.content[0][0]);
  assert.ok(parts.every(part => part.tag === 'md'));
  assert.ok(parts.map(part => part.text).join('').endsWith(text));
});

test('a notice goes once to the primary channel, and to the next one in order only when the primary fails', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-channels-'));
  const first = fake('fake_first', true), second = fake('fake_second'), third = fake('fake_third');
  const saved = CHANNELS.splice(0, CHANNELS.length, first.channel, second.channel, third.channel);
  t.after(() => { CHANNELS.splice(0, CHANNELS.length, ...saved); rmSync(home, { recursive: true, force: true }); });

  const notice = { key: 'site/room-a/question-1-v1', room: { site: 's', room: 'room-a', title: 'A' }, paragraphs: ['问题'] };
  assert.equal((await send_notice(home, notice)).channel, 'fake_second', 'the failing primary falls back to the next channel');
  assert.equal(third.sent.length, 0, 'later channels are not used once one succeeds');
  assert.equal(notice_sent(home, notice.key), true);
  assert.equal((await send_notice(home, notice)).status, 'duplicate');

  await channel_command(home, { action: 'arrange', order: ['fake_third', 'fake_first', 'fake_second'], enabled: ['fake_third', 'fake_second'] });
  const { channels } = await channel_command(home, {});
  assert.deepEqual(channels.map(item => [item.id, item.enabled, item.primary]),
    [['fake_third', true, true], ['fake_first', false, false], ['fake_second', true, false]]);
  assert.equal((await send_notice(home, { ...notice, key: 'k2' })).channel, 'fake_third', 'the first enabled channel is the primary');
});

const MOSS_LOCALES = [
  ['zh-CN', '来源渠道：second', 'MOSS 正在处理上一件事，你的消息已排队',
    'MOSS 正在等你在网页回答一个问题，这条消息已排队', 'MOSS 尚未配置', '完整回答请在网页查看'],
  ['en', 'Source channel: second', 'MOSS is still working on the previous request. Your message is queued.',
    'MOSS is waiting for you to answer a question on the website. Your message is queued.',
    'MOSS is not configured', 'Read the full reply on the website'],
];

for (const [locale, source, queued, question_queued, setup, full_reply] of MOSS_LOCALES) {
  test(`MOSS channel receipts, steering, and website-only approvals (${locale})`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'codiscuss-moss-channel-'));
    const old_locale = process.env.CODISCUSS_LANG;
    process.env.CODISCUSS_LANG = locale;
    t.after(() => {
      if (old_locale === undefined) delete process.env.CODISCUSS_LANG;
      else process.env.CODISCUSS_LANG = old_locale;
      rmSync(home, { recursive: true, force: true });
    });
    const config = { site: 'http://site', room: 'moss-room' }, link = 'http://site/?moss=moss-room';
    const view = { title: 'MOSS', free: { requests: [], members: [], questions: [] } };
    const calls = [];
    let busy = false, long = false, raced = false;
    const request = async (_config, path, payload) => {
      if (!path) return view;
      if (path === '/messages/31') return { text: long ? '字'.repeat(3600) : '**answer**\n\nverbatim', summary: 'overview' };
      if (path.startsWith('/messages?')) return { messages: busy ? [] : [{ id: 21 }] };
      calls.push({ path, payload });
      if (path === '/executions/10' && raced) throw new Error('HTTP 409 execution already ended');
      if (path === '/messages') return busy ? { queued: 40 } : { message: { id: 20 } };
      return {};
    };
    const receive = (channel = 'second') => route_moss_message(home, { config, channel, label: channel,
      text: 'original**\n/rooms-overview', request, post: post_steward_channel_message });
    assert.equal(await receive(), '');
    assert.equal(calls[0].payload.text, `${source}\n\noriginal**\n/rooms-overview`);
    assert.equal(calls[0].payload.author, '用户');
    assert.equal(calls[0].payload.queue, true);
    view.free.requests.push({ message_id: 20, execution_id: 10 });
    view.free.members.push({ execution: { id: 10, status: 'started', capabilities: { steer: false } } });
    busy = true;
    assert.equal(await receive(), queued);
    view.free.members[0].execution.capabilities.steer = true;
    assert.equal(await receive(), '');
    assert.equal(calls.at(-1).payload.action, 'interject');
    assert.equal(await receive('first'), queued);
    assert.equal(calls.at(-1).path, '/messages', 'different channel cannot take over a running turn');
    raced = true;
    assert.equal(await receive(), queued, 'finished execution races back to the queue');
    view.free.questions = [{ status: 'waiting_user', blocking: true }];
    raced = false;
    const before_approval = calls.length;
    assert.equal(await receive(), question_queued);
    assert.equal(calls.length, before_approval + 1);
    assert.equal(calls.at(-1).path, '/messages', 'skip steering and submit only an ordinary message');
    assert.equal(calls.at(-1).payload.queue, true);
    assert.equal(calls.at(-1).payload.text, `${source}\n\noriginal**\n/rooms-overview`);
    assert.ok(moss_setup_text(link).startsWith(setup) && moss_setup_text(link).endsWith(link));
    view.free.requests[0].answer_id = 31;
    const deliveries = [];
    const send = async (_home, notice) => { deliveries.push(notice); return { status: 'sent' }; };
    await flush_moss_channel_replies(home, { config, room: view, request, link, send });
    assert.equal(deliveries[0].only, 'second');
    assert.equal(deliveries[0].room.room, 'moss-room');
    assert.ok(deliveries[0].paragraphs[0].endsWith(link));
    assert.ok(!deliveries[0].paragraphs[0].includes('verbatim'));
    assert.equal(deliveries[0].verbatim, true);
    long = true;
    view.free.requests[0].answer_id = null;
    view.free.requests.push({ message_id: 21, answer_id: 31 });
    busy = false;
    // Only resolve the two queued messages from the second channel to this answer.
    const first_submission = calls.find(call => call.payload.text?.includes('first')).payload.submission_id;
    const resolve_queue = (room, path) => path.includes(first_submission) ? { messages: [] } : request(room, path);
    await flush_moss_channel_replies(home, { config, room: view, request: resolve_queue, link, send });
    assert.ok(deliveries[1].paragraphs[0].includes(full_reply) && deliveries[1].paragraphs[0].endsWith(link));
    assert.deepEqual(steward_status(home, {}, config.room).channel_queue_receipts, { total: 4, last_7_days: 4 });
    assert.deepEqual(moss_queue_receipts(home, Date.now() + 8 * 24 * 60 * 60 * 1000), { total: 4, last_7_days: 0 });
  });
}

test('MOSS uses channel limits, records partial delivery as failed, and keeps mixed-source answers in the room', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-moss-parts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = { site: 'http://site', room: 'moss' }, link = 'http://site/?moss=moss';
  const room = { title: 'MOSS', free: { requests: [], members: [], questions: [] } };
  let message_id = 20, body = '', reads = 0, outbound;
  const results = [];
  const request = async (_config, path, payload) => {
    if (!path) return room;
    if (path.endsWith('/result')) { results.push(payload.state); return {}; }
    reads += 1;
    return { text: body, summary: 'Overview', channel_out: outbound };
  };
  const sent = new Map();
  let refused = true;
  const send = async (_home, { key, only, paragraphs: [text] }) => {
    if (sent.has(key)) return { status: 'duplicate' };
    if (refused && key.endsWith(':2') && only === 'discord') throw new Error('try later');
    sent.set(key, text);
    return { status: 'sent' };
  };
  const flush = () => flush_moss_channel_replies(home, { config, room, request, link, send });
  const receive = async (channel, extra = []) => {
    outbound = extra.length ? undefined : { channel, state: 'pending' };
    const id = ++message_id;
    await route_moss_message(home, { config, channel, label: channel, text: 'request', request,
      post: async () => ({ message_id: id }) });
    room.free.requests = [{ message_id: id, answer_id: 100 + id }, ...extra.map(other => ({ message_id: other, answer_id: 100 + id }))];
    return `moss:moss:${100 + id}`;
  };
  body = '🙂'.repeat(2900);
  const discord = await receive('discord');
  await flush();
  assert.deepEqual(results, ['failed']);
  assert.ok(sent.get(discord).length <= 2000);
  refused = false;
  await flush();
  assert.equal(sent.size, 1);
  assert.deepEqual(results, ['failed']);

  body = '字'.repeat(3400);
  const weixin = await receive('weixin');
  await flush();
  assert.ok(Buffer.byteLength(sent.get(weixin)) <= 3500);
  assert.equal([weixin, `${weixin}:2`, `${weixin}:3`].map(key => sent.get(key)).join('').endsWith(body), true);
  body += '字'.repeat(200);
  const overflow = await receive('weixin');
  await flush();
  assert.match(sent.get(overflow), /Overview/);
  assert.ok(sent.get(overflow).endsWith(link));
  assert.equal(sent.has(`${overflow}:2`), false);

  const mixed = await receive('telegram', [999]);
  const previous_reads = reads;
  await flush();
  assert.ok(reads > previous_reads);
  assert.ok(sent.get(mixed).endsWith(link));
});

test('new channel messages go to MOSS, ordinary quoted notices do not, and a web-only notice cannot take replies', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-moss-quotes-'));
  const { channel } = fake('fake');
  let inbound;
  channel.receive = async (_, { on_message }) => { inbound = on_message; };
  const saved = CHANNELS.splice(0, CHANNELS.length, channel);
  t.after(() => { CHANNELS.splice(0, CHANNELS.length, ...saved); rmSync(home, { recursive: true, force: true }); });
  const ordinary = { site: 's', room: 'ordinary' }, moss = { site: 's', room: 'moss' };
  await send_notice(home, { room: ordinary, paragraphs: ['ordinary'], question: { id: 42, version: 3 } });
  await send_notice(home, { key: 'moss:moss:1', room: moss, paragraphs: ['MOSS reply'], verbatim: true });
  await send_notice(home, { room: moss, paragraphs: ['approval http://site/?moss=moss'], web_only: true, verbatim: true });
  const posted = [];
  await receive_replies(home, { on_moss: async reply => { posted.push(reply); return 'new'; },
    on_reply: async reply => { posted.push(reply); return reply.room; } });
  assert.equal(await inbound({ text: 'new' }), 'new');
  assert.deepEqual(posted.at(-1), { channel: 'fake', label: 'fake', text: 'new' });
  assert.equal(await inbound({ text: 'old', quoted: [{ text: 'ordinary' }] }), ordinary.room);
  assert.equal(posted.at(-1).question_id, 42);
  assert.equal(await inbound({ text: 'follow-up', quoted: [{ text: 'MOSS reply' }] }), moss.room);
  assert.equal(await inbound({ text: 'yes', quoted: [{ text: 'approval' }] }), 'approval http://site/?moss=moss');
  assert.equal(posted.length, 3);
  const reason = 'HTTP 502: internal upstream';
  const logs = [];
  const fail = () => { throw new Error(reason); };
  await receive_replies(home, { on_moss: fail, on_reply: fail, log: value => logs.push(value) });
  for (const quoted of [[], [{ text: 'MOSS reply' }]]) {
    const receipt = await inbound({ text: 'retry', quoted });
    assert.match(receipt, /没能发给 MOSS|couldn’t reach MOSS/);
    assert.doesNotMatch(receipt, /HTTP|upstream/);
  }
  assert.equal(logs.filter(value => value.includes(reason)).length, 2);
});

test('oversized channel files are not uploaded even when their length is unknown', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  });
  const stored = await store_channel_files({}, [{ kind: 'file', name: 'big.bin', url: 'https://example.test/files/big' }], 'oversize', {
    fetch_impl: async () => new Response(body),
    fetch_site: async () => assert.fail('a file over 50 MiB must not be uploaded'),
  });
  assert.equal(cancelled, true);
  assert.deepEqual(stored.attachment_ids, []);
  assert.match(stored.text, /50 MiB/);
});

test('files received on a channel become room attachments on the MOSS message, and a failed one leaves a note', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-channel-files-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = { site: 'http://site', room: 'moss', token: 'owner' };
  const uploads = [];
  // The image is a GIF that QQ names `.jpg`, as it does animated stickers; it is stored under its real type.
  const fetch_impl = async url => url === 'https://cdn/a.png' ? new Response(Buffer.from('GIF89a')) : new Response('', { status: 404 });
  const fetch_site = async (url, init) => {
    const query = new URL(url).searchParams;
    uploads.push({ path: new URL(url).pathname, actor: query.get('actor'), name: query.get('file_name'), token: init.headers['X-Discussion-Token'], size: init.body.length });
    return Response.json({ attachment: { id: 'a'.repeat(32) } }, { status: 201 });
  };
  const files = [{ kind: 'image', name: 'a.jpg', url: 'https://cdn/a.png' }, { kind: 'file', name: 'gone.zip', url: 'https://cdn/gone' }, { kind: 'file', name: 'voice.amr', url: '' }];
  const stored = await store_channel_files(config, files, 'submission-1', { fetch_impl, fetch_site });
  assert.deepEqual(uploads, [{ path: '/api/rooms/moss/attachments', actor: '用户', name: 'a.gif', token: 'owner', size: 6 }]);
  assert.deepEqual(stored.attachment_ids, ['a'.repeat(32)]);
  assert.ok(stored.text.startsWith('[图片 #1] ') && stored.text.includes('gone.zip') && stored.text.includes('voice.amr'));

  const calls = [];
  const room = { free: { requests: [], questions: [], members: [{ execution: { id: 9, status: 'started', capabilities: { steer: true } } }] } };
  const request = async (_config, path, payload) => { if (!path) return room; calls.push({ path, payload }); return { message: { id: 30 } }; };
  await route_moss_message(home, { config, channel: 'onebot', label: 'QQ', text: '看图', files, request, post: post_steward_channel_message,
    store_files: async () => ({ attachment_ids: ['b'.repeat(32)], text: '[图片 #1]' }) });
  assert.equal(calls.length, 1, 'a message with files is not sent as an interjection');
  assert.deepEqual(calls[0].payload.attachment_ids, ['b'.repeat(32)]);
  assert.ok(calls[0].payload.text.endsWith('看图\n[图片 #1]'));
});

test('private MOSS accepts a cross-source supplement without moving the original reply', async t => {
  for (const from_web of [true, false]) await t.test(from_web ? 'web answer remains on web' : 'original channel remains the recipient', async subtest => {
    const home = mkdtempSync(join(tmpdir(), 'moss-private-mix-'));
    subtest.after(() => rmSync(home, { recursive: true, force: true }));
    const config = { room: 'private', site: 'http://site.test', steward_private: true };
    const execution = { id: 10, status: 'started', capabilities: { steer: true } };
    const room = { free: { members: [], requests: [] } };
    const calls = [];
    const request = async (_, path, body) => {
      if (!path) return room;
      if (path === '/messages/30') return { text: 'final answer' };
      calls.push([path, body]);
      return { message: { id: 26 } };
    };
    const post = async () => ({ message_id: 20 });
    if (!from_web) await route_moss_message(home, { config, channel: 'first', label: 'first', text: 'original', request, post });
    room.free.members = [{ role: 'host', execution }];
    room.free.requests = [{ message_id: 20, execution_id: 10 }];
    const file = 'b'.repeat(32);
    await route_moss_message(home, { config, channel: 'second', label: 'second', text: 'supplement', files: [{ kind: 'file' }],
      request, post: async () => assert.fail('must not queue'), store_files: async () => ({ attachment_ids: [file], text: '[文件 #1]' }) });
    assert.equal(calls[0][0], '/messages');
    assert.equal(calls[0][1].no_wake, true);
    assert.deepEqual(calls[0][1].attachment_ids, [file]);
    assert.equal(calls[1][0], '/executions/10');
    assert.match(calls[1][1].text, new RegExp(`attachment download ${file}`));
    assert.match(calls[1][1].text, /channel send --channel second/);
    const recipients = [];
    room.free.requests[0].answer_id = 30;
    await flush_moss_channel_replies(home, { config, room, request, link: '', send: async (_, notice) => {
      recipients.push(notice.only); return { status: 'sent' };
    } });
    assert.deepEqual(recipients, from_web ? [] : ['first']);
  });
});
