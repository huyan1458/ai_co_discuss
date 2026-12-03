/**
 * QQ through a personal QQ account: the owner runs a OneBot 11 implementation (NapCat, SnowLuma, LLOneBot…) that logs
 * in a QQ account and serves a forward WebSocket; this channel connects to it with Node's built-in WebSocket. Unlike the
 * official QQ bot, the account is an ordinary QQ user, so it may message the owner at any time; the cost is an
 * unofficial protocol (the login can be invalidated or the account restricted), which the settings page states.
 *
 * OneBot 11: events arrive as JSON (`post_type: "message"`); actions are `{action, params, echo}` answered by
 * `{status, retcode, data, echo}`. The access token goes in the `access_token` query parameter, which the standard
 * accepts and which Node's WebSocket can send without custom headers.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { bot_channel } from './channel_bot.mjs';
import { t } from './i18n.mjs';
import { QQ_FACE_NAMES } from './qq_faces.mjs';

const ACTION_TIMEOUT_MS = 15_000;
const GROUP_MEMBER_CHECK_MS = 4_000;
const GROUP_MEMBER_CHECK_CONCURRENCY = 6;
const TEXT_LIMIT = 4_000;
const MEDIA_LIMIT = 4 * 1024 * 1024;
const MEDIA = { images: true, files: true, max_bytes: MEDIA_LIMIT };

/** The WebSocket address with the access token, from a saved `ws://` or `wss://` URL. */
function socket_url(account) {
  const url = new URL(account.url);
  if (account.token) url.searchParams.set('access_token', account.token);
  return url.href;
}

function valid_url(value) {
  try { return ['ws:', 'wss:'].includes(new URL(value).protocol); } catch { return false; }
}

/** Open a socket and resolve once it is open; rejects with the close reason otherwise. */
function open_socket(account, signal) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(socket_url(account));
    const fail = reason => { socket.close(); reject(new Error(reason)); };
    socket.addEventListener('open', () => resolve(socket), { once: true });
    socket.addEventListener('error', () => fail(t('连不上 OneBot 地址，请确认 NapCat 等程序在运行、地址与令牌正确。')), { once: true });
    signal?.addEventListener('abort', () => fail('aborted'), { once: true });
  });
}

/** Call one OneBot action on its own short-lived connection; returns its `data`. */
async function call(account, action, params, options = {}) {
  const socket = await open_socket(account, options.signal);
  const echo = randomUUID();
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(t('OneBot 未在 15 秒内响应 {action}。', { action }))), ACTION_TIMEOUT_MS);
      socket.addEventListener('message', event => {
        let reply;
        try { reply = JSON.parse(String(event.data)); } catch { return; }
        if (reply.echo !== echo) return;
        clearTimeout(timer);
        if (reply.status === 'ok' || reply.retcode === 0) resolve(reply.data ?? {});
        else reject(Object.assign(new Error(t('OneBot 拒绝了 {action}（{code}）：{message}', { action, code: reply.retcode,
          message: reply.wording || reply.message || reply.msg || '' })), { code: reply.retcode, detail: reply.wording || reply.message || '' }));
      });
      socket.addEventListener('close', () => { clearTimeout(timer); reject(new Error(t('OneBot 连接已断开。'))); }, { once: true });
      socket.send(JSON.stringify({ action, params, echo }));
    });
  } finally { socket.close(); }
}

const unescape_cq = value => value.replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
const web_link = value => /^https?:\/\//i.test(String(value || '')) ? String(value) : '';

/**
 * A shared card (a link shared from another app, e.g. Xiaohongshu or Bilibili) as plain text: title, description and
 * link. QQ sends it as an ark `json` segment whose `meta` holds one object (`news`, `detail_1`…); the standard OneBot
 * `share` segment carries the same fields directly. Returns '' when nothing readable is in it.
 */
function card_text(type, data) {
  let fields = data || {};
  if (type === 'json') {
    let ark;
    try { ark = JSON.parse(String(data?.data ?? '')); } catch { return ''; }
    fields = Object.values(ark?.meta || {}).find(item => item && typeof item === 'object') || {};
    fields = { ...fields, source: fields.tag || (fields.qqdocurl ? fields.title : '') };
  }
  const url = web_link(fields.qqdocurl) || web_link(fields.jumpUrl) || web_link(fields.url);
  const title = String((fields.qqdocurl ? fields.desc : fields.title) || '').trim();
  const desc = String((fields.qqdocurl ? '' : fields.desc || fields.content) || '').trim();
  if (!url && !title) return '';
  const head = fields.source && fields.source !== title
    ? t('分享了一张{source}卡片：{title}', { source: fields.source, title })
    : t('分享了一张卡片：{title}', { title });
  return [head, desc, url].filter(Boolean).join('\n');
}

// `mface` is a sticker from the QQ sticker store; it arrives with an image address like an animated sticker.
const FILE_SEGMENTS = new Set(['image', 'mface', 'file', 'record', 'video']);

/** One received image, sticker, file, voice or video segment: its kind, a display name and whatever locates its bytes. */
function file_part(segment_type, data = {}) {
  const type = segment_type === 'mface' ? 'image' : segment_type;
  if (segment_type === 'mface' && !web_link(data.url)) return null;
  const name = String(data.name || data.file_name || data.file || '').split(/[\\/]/).pop().trim()
    || { mface: 'sticker.gif', image: 'image.jpg', record: 'voice.amr', video: 'video.mp4' }[segment_type] || 'file';
  return { kind: type === 'image' ? 'image' : 'file', type, name: name.replace(/^\{|\}(?=\.)/g, ''),
    url: web_link(data.url), file: String(data.file || ''), file_id: String(data.file_id || data.id || ''),
    ...(data.busid != null ? { busid: Number(data.busid) } : {}) };
}

/** The `key=value` parameters of one CQ code. */
function cq_params(body) {
  return Object.fromEntries(body.split(',').slice(1).map(pair => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at), unescape_cq(pair.slice(at + 1))];
  }));
}

/**
 * The words a segment adds in place: its text, a system face as its name, and the caption QQ gives a sticker
 * (an animated sticker is an image with `sub_type: 1`; a store sticker is `mface`), whose picture is also kept as a file.
 */
function inline_text(type, data = {}) {
  if (type === 'text') return data.text ?? '';
  if (type === 'face') {
    const name = QQ_FACE_NAMES[Number(data.id)];
    return name ? t('[QQ表情：{name}]', { name }) : t('[QQ表情 {id}]', { id: data.id ?? '' });
  }
  if (type === 'mface' || type === 'image' && Number(data.sub_type) === 1) return String(data.summary || '');
  return '';
}

/**
 * The text, quoted message ids and received files of a OneBot message, whether it came as segments or as a CQ-code
 * string. `media` marks a message with nothing readable.
 */
export function message_parts(message) {
  if (Array.isArray(message)) {
    const cards = message.filter(part => ['json', 'share'].includes(part.type)).map(part => card_text(part.type, part.data));
    const typed = message.map(part => inline_text(part.type, part.data)).join('').trim();
    const text = [typed, ...cards].filter(Boolean).join('\n');
    const quoted = message.filter(part => part.type === 'reply' && part.data?.id != null).map(part => ({ id: String(part.data.id), text: '' }));
    const files = message.filter(part => FILE_SEGMENTS.has(part.type)).map(part => file_part(part.type, part.data)).filter(Boolean);
    return { text, quoted, files, media: !text && !files.length && message.some(part => part.type !== 'reply') };
  }
  const raw = String(message ?? '');
  const quoted = [...raw.matchAll(/\[CQ:reply,(?:[^\]]*,)?id=(-?\d+)[^\]]*\]/g)].map(match => ({ id: match[1], text: '' }));
  const cards = [...raw.matchAll(/\[CQ:json,data=([^\]]*)\]/g)].map(match => card_text('json', { data: unescape_cq(match[1]) }));
  const files = [...raw.matchAll(/\[CQ:(image|mface|file|record|video)((?:,[^\]]*)?)\]/g)]
    .map(match => file_part(match[1], cq_params(match[0].slice(4, -1)))).filter(Boolean);
  // Escaped text and the words of faces and stickers, in the order they were written.
  const typed = raw.split(/(\[CQ:[^\]]*\])/).map(piece => {
    const code = piece.match(/^\[CQ:(\w+)((?:,[^\]]*)?)\]$/);
    return code ? inline_text(code[1], cq_params(piece.slice(4, -1))) : unescape_cq(piece);
  }).join('').trim();
  const text = [typed, ...cards].filter(Boolean).join('\n');
  return { text, quoted, files, media: !text && !files.length && /\[CQ:/.test(raw) };
}

/**
 * Give each received file a download address. Images and files usually carry one; a voice message is resolved with
 * `get_file`, and a private or group file without one with the matching `get_*_file_url` action. A file that cannot
 * be resolved keeps an empty `url`, and the router says it could not be saved.
 */
async function resolve_files(account, item, signal) {
  if (!item?.files?.length) return item;
  const files = await Promise.all(item.files.map(async file => {
    if (file.url) return file;
    const attempt = async (action, params) => web_link((await call(account, action, params, { signal }).catch(() => ({}))).url);
    const url = file.type === 'file' && file.file_id
      ? item.chat?.kind === 'group'
        ? await attempt('get_group_file_url', { group_id: Number(item.chat.id), file_id: file.file_id, ...(file.busid != null ? { busid: file.busid } : {}) })
        : await attempt('get_private_file_url', { user_id: Number(item.sender_id), file_id: file.file_id })
      : file.file ? await attempt('get_file', { file: file.file, file_id: file.file }) : '';
    return { ...file, url };
  }));
  return { ...item, files };
}

/** A private message from a person, in the shape `channel_bot.mjs` routes. */
function owner_message(event) {
  if (event?.post_type !== 'message' || event.message_type !== 'private' || event.user_id == null) return null;
  const id = String(event.user_id);
  return { sender_id: id, chat_id: id, sent_at: Number(event.time) * 1000,
    chat: { kind: 'private', id, title: '' }, sender: { id, name: String(event.sender?.nickname || id) },
    ...(event.message_id != null ? { message_id: String(event.message_id) } : {}),
    ...message_parts(event.message ?? event.raw_message) };
}

/** Normalize group events without treating mentions or quoted text as plain messages. */
export function onebot_group_message(event, self_id) {
  if (event?.post_type !== 'message' || event.message_type !== 'group'
      || event.group_id == null || event.user_id == null || event.message_id == null
      || !self_id || String(event.user_id) === String(self_id)) return null;
  const raw = event.message ?? event.raw_message;
  const { text, quoted, files } = message_parts(raw);
  if (!text && !files.length) return null;
  const sender_id = String(event.user_id);
  const mentions = Array.isArray(raw) ? raw.filter(part => part.type === 'at').map(part => String(part.data?.qq))
    : [...String(raw ?? '').matchAll(/\[CQ:at,qq=(\d+)(?:,[^\]]*)?\]/g)].map(match => match[1]);
  return { chat: { kind: 'group', id: String(event.group_id), title: String(event.group_name || '') },
    sender: { id: sender_id, name: String(event.sender?.card || event.sender?.nickname || sender_id) },
    sender_id, text, quoted, files, mentioned: mentions.includes(String(self_id)), message_id: String(event.message_id) };
}

/** Read memberships live from the logged-in OneBot instance. */
async function groups(account, options) {
  const result = await call(account, 'get_group_list', {}, options);
  if (!Array.isArray(result)) throw new Error(t('OneBot 未返回群列表。'));
  const entries = result.filter(item => item?.group_id != null);
  const listed = entries.map(item => ({ id: String(item.group_id), title: String(item.group_name || item.group_id) }));
  if (options?.check_owner !== false) await check_group_owners(account, entries, listed, options?.signal);
  return listed;
}

/** Check membership as best effort without delaying the group list for every provider timeout. */
async function check_group_owners(account, entries, listed, parent_signal) {
  const deadline = AbortSignal.timeout(GROUP_MEMBER_CHECK_MS);
  const signal = parent_signal ? AbortSignal.any([parent_signal, deadline]) : deadline;
  let next = 0;
  const check = async () => {
    while (!signal.aborted && next < entries.length) {
      const index = next++;
      const entry = entries[index];
      const members = await call(account, 'get_group_member_list', { group_id: Number(entry.group_id) },
        { signal: AbortSignal.any([signal]) }).catch(() => null);
      if (!Array.isArray(members)) continue;
      const ids = members.map(member => String(member?.user_id ?? ''));
      if (ids.includes(String(account.owner_id))) listed[index].owner_in_group = true;
      else if (ids.includes(String(account.self_id)) && ids.every(id => /^\d+$/.test(id)) &&
          !(Number(entry.member_count) > new Set(ids).size)) listed[index].owner_in_group = false;
    }
  };
  await Promise.all(Array.from({ length: Math.min(entries.length, GROUP_MEMBER_CHECK_CONCURRENCY) }, check));
}

function media_segment({ path, name, type }) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MEDIA_LIMIT) throw new Error(t('附件超过渠道大小上限，未发送。'));
  const data = readFileSync(path);
  if (data.length > MEDIA_LIMIT) throw new Error(t('附件超过渠道大小上限，未发送。'));
  const file = `base64://${data.toString('base64')}`;
  if (type === 'image') return { type, data: { file } };
  if (type === 'file') return { type, data: { file, name } };
  throw new Error(t('此渠道不支持发送该类型的附件。'));
}

/** Send one group message; an unknown or empty receipt is a failure, never a retry. */
async function send_group(account, text, options) {
  const { chat, reply_to, mention, media = [] } = options;
  const message = [
    ...(reply_to ? [{ type: 'reply', data: { id: String(reply_to) } }] : []),
    ...[mention].flat().filter(Boolean).map(qq => ({ type: 'at', data: { qq: String(qq) } })),
    ...(text ? [{ type: 'text', data: { text } }] : []),
    ...media.map(media_segment),
  ];
  const data = await call(account, 'send_group_msg', { group_id: Number(chat.id), message }, options)
    .catch(error => { throw media.length ? new Error(t('OneBot 群附件发送未获确认。')) : error; });
  if (data.message_id == null || String(data.message_id).trim() === '') throw new Error(t('OneBot 未返回消息编号。'));
  return [String(data.message_id)];
}

/** Hold one event connection until it closes or `signal` aborts. */
async function listen(account, options) {
  const socket = await open_socket(account, options.signal);
  await new Promise(resolve => {
    let queue = Promise.resolve();
    socket.addEventListener('message', event => {
      let data;
      try { data = JSON.parse(String(event.data)); } catch { return; }
      const parsed = owner_message(data) || (options.accept_group ? onebot_group_message(data, account.self_id) : null);
      if (parsed) queue = queue.then(() => resolve_files(account, parsed, options.signal)).then(item => {
        if (item.chat?.kind !== 'group') return options.accept(item);
        const current = group_account(options.home);
        if (options.signal.aborted || !current?.owner_id || current.generation !== account.generation) return;
        return options.accept_group({ ...item, owner: item.sender.id === current.owner_id, owner_id: current.owner_id });
      }).catch(error => options.log(error.message));
    });
    socket.addEventListener('close', resolve, { once: true });
    options.signal.addEventListener('abort', () => socket.close(), { once: true });
  });
  if (!options.signal.aborted) throw new Error(t('OneBot 连接已断开，稍后重连。'));
}

async function send(account, text, options) {
  if (options?.chat?.kind === 'group') return send_group(account, text, options);
  const ids = [];
  const chars = Array.from(text);
  for (let start = 0; start < chars.length; start += TEXT_LIMIT) {
    const data = await call(account, 'send_private_msg', { user_id: Number(account.chat_id),
      message: [{ type: 'text', data: { text: chars.slice(start, start + TEXT_LIMIT).join('') } }] }, options);
    if (data.message_id == null) throw new Error(t('OneBot 未返回消息编号。'));
    ids.push(String(data.message_id));
  }
  return ids;
}

const channel = bot_channel({
  id: 'onebot', label: t('QQ（个人号）'),
  valid_token: () => true,
  hint: account => account?.self_id
    ? t('用你自己的 QQ 私聊机器人账号 {id}，发送绑定码。', { id: account.self_id })
    : t('用你自己的 QQ 私聊机器人账号，发送绑定码。'),
  not_ready: t('请先用你的 QQ 私聊机器人账号，发送绑定码。'),
  async verify(token, input) {
    const url = String(input.values?.url ?? '').trim();
    if (!valid_url(url)) throw new Error(t('OneBot 地址须以 ws:// 或 wss:// 开头，例如 ws://127.0.0.1:3001。'));
    const login = await call({ url, token }, 'get_login_info', {}, input);
    return { url, self_id: login.user_id == null ? '' : String(login.user_id), nickname: login.nickname || '' };
  },
  send, listen,
});

function group_account(home) {
  try { return JSON.parse(readFileSync(join(home, 'onebot', 'account.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export const onebot_channel = { ...channel,
  send_guidance: { 'zh-CN': 'QQ 按纯文本显示。用短段落和裸链接。群里能用两三句说完就不分段。', en: 'QQ displays plain text. Use short paragraphs and bare URLs. Keep brief group replies in one paragraph.' },
  capabilities: { groups: true, text_limit: TEXT_LIMIT, media: MEDIA },
  status(home) {
    const status = channel.status(home);
    const account_id = status.bound && group_account(home)?.self_id;
    return account_id ? { ...status, account_id: String(account_id) } : status;
  },
  owner_id: home => group_account(home)?.owner_id || '',
  groups(home, options) {
    const account = group_account(home);
    if (!account?.owner_id) throw new Error(channel.not_ready);
    return groups(account, options);
  },
  receive(home, options) {
    return channel.receive(home, { ...options, home, accept_group: options.on_group });
  },
  fields: [{ key: 'url', label: t('OneBot 地址（如 ws://127.0.0.1:3001）') }, { key: 'token', label: t('访问令牌（没有可留空）'), secret: true, optional: true }] };
