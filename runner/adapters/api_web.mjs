/**
 * Web tools of a model API member: web_search and web_fetch. Claude Code, Codex and Antigravity bring their own; a model
 * API brings none, so the runner supplies them at every project access level (not on a task confined to the room).
 * They follow DeepSeek Harness's defaults (packages/web, https://github.com/deepseek-ai/deepseek-harness at 39163dd30f,
 * MIT License, Copyright (c) 2026 DeepSeek): search uses the DeepSeek Search API, and fetch tries an anonymous local
 * request before falling back to the DeepSeek Fetch API when configured.
 *
 * Input: a search query, or a public http(s) address. Output: search results, or the page as plain text in slices.
 * Fetches leave from this computer, which also runs the site and other private services, so an address that resolves
 * to loopback, a private network or Tailscale is refused at connection time, on every redirect. Node's built-in modules
 * only.
 */
import { lookup } from 'node:dns';
import { request as http_request } from 'node:http';
import { request as https_request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { read_saved_api_key, saved_api_keys } from '../discussion_api.mjs';

const REQUEST_TIMEOUT_MS = 20_000;
const SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search';
const FETCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/fetch';
const SEARCH_KEY_HOST = 'api.deepseek.com';
const SEARCH_TIMEOUT_MS = 60_000;
const SEARCH_ERROR_CHARS = 300;
const MAX_REDIRECTS = 5;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PAGE_CHARS = 20_000;
const MAX_PAGE_CHARS = 60_000;
const DEFAULT_RESULTS = 8;
const MAX_RESULTS = 50;
const MAX_QUERY_CHARS = 128;
const MAX_SEARCH_CONTENT_CHARS = 2_000;
const MAX_SEARCH_TOTAL_CONTENT_CHARS = 12_000;
const MAX_SEARCH_RESULT_CHARS = 60_000;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_FETCH_URL_CHARS = 8192;
const CHARSET_SNIFF_BYTES = 2048;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|ld\+json|rss\+xml|atom\+xml)\b)/i;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', middot: '·', hellip: '…', mdash: '—', ndash: '–',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', times: '×', plusmn: '±', deg: '°', le: '≤', ge: '≥', copy: '©', reg: '®' };

// 198.18.0.0/15 stays open: Clash in TUN fake-ip mode answers every public name from that range.
const BLOCKED = new BlockList();
const FAKE_IP = new BlockList();
FAKE_IP.addSubnet('198.18.0.0', 15, 'ipv4');
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]]) BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) BLOCKED.addSubnet(network, prefix, 'ipv6');

/** Whether an IP address belongs to this computer or a private network rather than the public internet. */
export function is_private_address(address) {
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  if (BLOCKED.check(address, family)) return true;
  const local = new BlockList();
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const item of interfaces) local.addAddress(item.address, item.family.toLowerCase());
  }
  return local.check(address, family);
}

/** A DNS lookup that fails when any address of the name is private, so the checked address is the one connected to. */
function guarded_lookup(is_blocked, on_checked) {
  return (hostname, options, callback) => lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length) return callback(new Error('网页域名没有可用地址'));
    if (addresses.some(item => is_blocked(item.address))) return callback(new Error(`不能访问本机或内网地址：${hostname}`));
    on_checked();
    return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
}

/** The address to request, refused unless it is public http(s) without embedded credentials. */
function public_url(address, is_blocked) {
  let url;
  try { url = new URL(address); } catch { throw new Error(`网址无效：${address}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能访问 http 或 https 网址');
  if (url.username || url.password) throw new Error('网址不能包含账号或密码');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family && (is_blocked(host) || FAKE_IP.check(host, family === 6 ? 'ipv6' : 'ipv4'))) {
    throw new Error(`不能访问本机或内网地址：${host}`);
  }
  return url;
}

/** Read a response body up to the page limit, decompressing it; a longer page is kept up to the limit. */
function read_body(response, url) {
  const decoders = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };
  const decoder = decoders[String(response.headers['content-encoding'] || '').toLowerCase()]?.();
  const stream = decoder ? response.pipe(decoder) : response;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = truncated => resolve({ status: response.statusCode, headers: response.headers, url: url.href, body: Buffer.concat(chunks), truncated });
    stream.on('data', chunk => {
      if (size >= MAX_PAGE_BYTES) return;
      chunks.push(chunk.subarray(0, MAX_PAGE_BYTES - size));
      size += chunk.length;
      if (size < MAX_PAGE_BYTES) return;
      response.destroy();
      finish(true);
    });
    stream.on('end', () => finish(false));
    stream.on('error', reject);
    response.on('error', reject);
  });
}

/** One request without following redirects. */
async function request_once(url, signal, is_blocked) {
  const send = url.protocol === 'https:' ? https_request : http_request;
  let checked = Boolean(isIP(url.hostname.replace(/^\[|\]$/g, '')));
  const result = await new Promise((resolve, reject) => {
    const request = send(url, { method: 'GET', signal, agent: false, lookup: guarded_lookup(is_blocked, () => { checked = true; }),
      headers: { 'user-agent': USER_AGENT,
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', 'accept-encoding': 'gzip, deflate, br' } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        resolve({ redirect: response.headers.location });
      } else read_body(response, url).then(resolve, reject);
    });
    request.on('error', reject);
    request.end();
  }).catch(error => {
    if (!checked) throw error;
    throw new PageNetworkError(url, signal.aborted ? '本机抓取超时' : '本机抓取网络失败');
  });
  return result;
}

class PageNetworkError extends Error {
  constructor(url, message) {
    super(message);
    this.checked_url = url;
  }
}

/**
 * Fetch a public page, checking every redirect's target.
 *
 * @param {string} address - the http(s) address.
 * @param {{signal?: AbortSignal, is_blocked?: function(string): boolean}} [options] - stops the request; which IPs to refuse.
 * @returns {Promise<{status: number, headers: object, url: string, body: Buffer, truncated: boolean}>} the final response.
 */
export async function fetch_page(address, { signal, is_blocked = is_private_address } = {}) {
  const limit = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  let next = address;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = public_url(next, is_blocked);
    const outcome = await request_once(url, combined, is_blocked);
    if (!outcome.redirect) return outcome;
    next = new URL(outcome.redirect, url).href;
  }
  throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}

/** Decode a page by its declared charset (header, then meta tag), so GBK sites read correctly. */
function decode_page(body, content_type) {
  const declared = /charset=["']?([\w-]+)/i.exec(content_type)?.[1] || /charset=["']?([\w-]+)/i.exec(body.subarray(0, CHARSET_SNIFF_BYTES).toString('latin1'))?.[1];
  try { return new TextDecoder(declared || 'utf-8').decode(body); } catch { return new TextDecoder().decode(body); }
}

/** Replace HTML entities with their characters; an unknown one stays as written. */
function decode_entities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (entity, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? entity;
    const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

/** Inline HTML as one line of text. */
function inline_text(html) {
  return decode_entities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** The readable text of an HTML page, keeping line structure, list items and table cells. */
export function html_text(html) {
  const text = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/t[dh]\s*>/gi, ' | ').replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|section|article|main|aside|header|footer|nav|ul|ol|table|tr|h[1-6]|blockquote|pre|dl|dt|dd|form|figure)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decode_entities(text).split('\n').map(line => line.replace(/[ \t 　]+/g, ' ').trim()).filter(Boolean).join('\n');
}

/**
 * The DeepSeek API key web_search bills: the member's own when it runs on DeepSeek, else the one saved on this computer.
 *
 * @param {string} home - the service directory holding saved keys.
 * @param {{base_url?: string}} profile - the member's model API settings.
 * @param {string} member_key - the member's own API key.
 * @returns {string} the key, or '' when this computer has none, which withholds web_search.
 */
export function web_search_key(home, profile, member_key) {
  const on_deepseek = address => { try { return new URL(address).hostname === SEARCH_KEY_HOST; } catch { return false; } };
  if (member_key && on_deepseek(profile?.base_url)) return member_key;
  try {
    const saved = saved_api_keys(home);
    const root = Object.keys(saved).find(on_deepseek);
    return root ? read_saved_api_key(home, root, saved[root]) : '';
  } catch { return ''; }
}

/** Remove the current credential from tool output, without modifying the outbound request. */
function redact_key(value, key) {
  return key && typeof value === 'string' ? value.replaceAll(key, '[已隐藏]') : value;
}

/** Decode DeepSeek JSON within a byte budget and redact strings before truncation or paging. */
async function read_tool_json(response, max_bytes, key) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max_bytes) {
      await reader.cancel();
      throw new Error('响应体积超过上限');
    }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8'), (_field, value) => redact_key(value, key)); } catch { return null; }
}

/** Call only the fixed DeepSeek endpoints without following redirects or returning transport diagnostics. */
async function deepseek_tool(endpoint, payload, signal, key, max_bytes) {
  const label = endpoint === SEARCH_ENDPOINT ? 'DeepSeek 搜索' : 'DeepSeek 抓取';
  const limit = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload) });
  } catch {
    signal?.throwIfAborted();
    throw new Error(`${label}${limit.aborted ? '超时' : '请求失败（网络错误或服务端重定向）'}`);
  }
  if (!response.ok) {
    const body = await read_tool_json(response, MAX_PAGE_BYTES, key).catch(() => null);
    const detail = endpoint === SEARCH_ENDPOINT
      ? String(body?.error?.message || '').slice(0, SEARCH_ERROR_CHARS) : '';
    throw new Error(`${label}返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
  }
  return read_tool_json(response, max_bytes, key).catch(() => {
    signal?.throwIfAborted();
    throw new Error(`${label}${limit.aborted ? '超时' : '响应体过大或读取失败'}`);
  });
}

/** Validate the provider's character limits without splitting Unicode code points. */
function search_phrase(value, field) {
  const phrase = String(value ?? '').trim();
  if (!phrase) throw new Error(`${field} 不能为空`);
  if ([...phrase].length > MAX_QUERY_CHARS) throw new Error(`${field} 不能超过 ${MAX_QUERY_CHARS} 个字符`);
  return phrase;
}

/** Search with optional excerpts and a shared output budget for full-text results. */
async function run_search(args, signal, key) {
  const query = search_phrase(args.query, 'query');
  const count = Math.min(Math.max(Math.trunc(Number(args.limit)) || DEFAULT_RESULTS, 1), MAX_RESULTS);
  const need_content = args.need_content === true;
  const localization = args.localization?.trim();
  if (localization && !isIP(localization)) throw new Error('localization 必须是 IPv4 或 IPv6 地址');
  const body = await deepseek_tool(SEARCH_ENDPOINT, { query, count, need_content,
    ...(args.ori_question != null ? { ori_question: search_phrase(args.ori_question, 'ori_question') } : {}),
    ...(localization ? { localization } : {}) }, signal, key, MAX_SEARCH_BYTES);
  if (!Array.isArray(body?.results)) throw new Error('DeepSeek 搜索的返回格式无法识别');
  let remaining = MAX_SEARCH_TOTAL_CONTENT_CHARS;
  let result_budget = MAX_SEARCH_RESULT_CHARS;
  const results = [];
  for (const item of body.results.slice(0, count)) {
    if (typeof item?.url !== 'string' || !item.url) continue;
    const raw = need_content && typeof item.content === 'string' ? item.content : '';
    const content = raw.slice(0, Math.min(remaining, MAX_SEARCH_CONTENT_CHARS));
    const result = { title: String(item.title || ''), url: item.url, snippet: String(item.snippet || ''),
      ...(item.summary ? { summary: String(item.summary) } : {}), ...(item.date ? { date: String(item.date) } : {}),
      ...(content ? { content } : {}), ...(raw.length > content.length ? { content_truncated: true } : {}) };
    result_budget -= JSON.stringify(result).length + 1;
    if (result_budget < 0) return { query, results, results_truncated: true };
    remaining -= content.length;
    results.push(result);
  }
  return { query, results };
}

/** Keep identical paging semantics for local text and remote Markdown. */
function page_slice(args, page, text) {
  const offset = Math.max(Math.trunc(Number(args.offset)) || 0, 0);
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || DEFAULT_PAGE_CHARS, 1), MAX_PAGE_CHARS);
  const end = Math.min(offset + limit, text.length);
  return { ...page, total_chars: text.length, text: text.slice(offset, end), ...(end < text.length ? { next_offset: end } : {}) };
}

/** Hand off only the specific URL that passed the local connection checks. */
async function fallback_fetch(args, signal, key, url, reason) {
  signal?.throwIfAborted();
  const target = new URL(url);
  target.hash = '';
  if (target.href.length > MAX_FETCH_URL_CHARS) throw new Error(`${reason}；网址超过 DeepSeek 抓取的长度上限`);
  try {
    const body = await deepseek_tool(FETCH_ENDPOINT, { url: target.href }, signal, key, MAX_PAGE_BYTES);
    if (typeof body?.content !== 'string' || !body.content.trim()) throw new Error('DeepSeek 未返回可读的 Markdown 正文');
    return page_slice(args, { url, source: 'deepseek', title: typeof body.title === 'string' ? body.title : '',
      content_type: 'text/markdown', fallback_reason: reason }, body.content);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`${reason}；兜底失败：${error.message}`);
  }
}

/** A script alone is not a shell when the locally extracted body is already readable. */
function is_html_shell(html, text) {
  const body = text.replace(/\s+/g, ' ').trim();
  const loading = /^(?:loading|加载中|正在加载)[\s.…。!！]*$/i;
  const javascript_required = /^(?:(?:please )?enable javascript\b|(?:this (?:site|app) )?requires? javascript\b|请(?:开启|启用)\s*javascript)(?:[^\n.!?。！？]{0,60})[.!。！]?$/i;
  if (javascript_required.test(body)) return true;
  if (body && !loading.test(body)) return false;
  return /<script\b|\bid=["'](?:app|root|__next)["']|(?:enable|requires?)\s+javascript/i.test(html);
}

async function run_fetch(args, signal, key, options) {
  let page;
  try {
    page = await fetch_page(String(args.url || ''), { ...options, signal });
  } catch (error) {
    if (!key || !(error instanceof PageNetworkError)) throw error;
    return fallback_fetch(args, signal, key, error.checked_url.href, error.message);
  }
  if (page.status >= 400) {
    const reason = `网页返回 HTTP ${page.status}`;
    if (key && page.status < 600) return fallback_fetch(args, signal, key, page.url, reason);
    throw new Error(reason);
  }
  const content_type = String(page.headers['content-type'] || '');
  if (content_type && !TEXT_TYPES.test(content_type)) {
    return { url: page.url, source: 'local', content_type, readable: false, reason: '不是文本网页（如 PDF、图片、压缩包），读不到内容；在回答里说明没有读取' };
  }
  const decoded = decode_page(page.body, content_type);
  const is_html = /html/i.test(content_type) || /^\s*<(!doctype|html)/i.test(decoded);
  const text = is_html ? html_text(decoded) : decoded;
  const local = page_slice(args, { url: page.url, source: 'local',
    title: is_html ? inline_text(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(decoded)?.[1] || '') : '',
    content_type, ...(page.truncated ? { page_truncated: true } : {}) }, redact_key(text, key));
  if (!key || !is_html || !is_html_shell(decoded, text)) return local;
  try {
    return await fallback_fetch(args, signal, key, page.url, '本机抓取的网页疑似依赖 JavaScript 渲染');
  } catch (error) {
    signal?.throwIfAborted();
    if (!text.trim()) throw error;
    return { ...local, fallback_error: error.message };
  }
}

const WEB_TOOLS = [
  { name: 'web_search', description: `搜索网页，返回标题、网址与摘要。摘要不等于原文：要引用的内容用 web_fetch 核实。limit 默认 ${DEFAULT_RESULTS}，最多 ${MAX_RESULTS}`,
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS },
      limit: { type: 'integer', minimum: 1, maximum: MAX_RESULTS }, need_content: { type: 'boolean', description: '附带截断后的正文，默认不附带' },
      ori_question: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS, description: '可选的用户原始问题，不填写私密内容' },
      localization: { type: 'string', description: '可选的本地化搜索 IP 地址' } }, required: ['query'], additionalProperties: false } },
  { name: 'web_fetch', description: `读取公开网页正文（http 或 https），先在本机匿名读取，配置 DeepSeek Key 时可用 DeepSeek 兜底。不能访问本机或内网地址，也不读取 PDF、图片等非文本文件。用 offset 和 limit（默认 ${DEFAULT_PAGE_CHARS}，最多 ${MAX_PAGE_CHARS}）按 next_offset 续读`,
    parameters: { type: 'object', properties: { url: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_CHARS } }, required: ['url'], additionalProperties: false } },
];

/** The web tools this task may use: none when confined to the room (`no_web`), and no search without a DeepSeek key. */
export function web_tools(context) {
  if (context.no_web) return [];
  return context.web_search_key ? WEB_TOOLS : WEB_TOOLS.filter(item => item.name !== 'web_search');
}

/** Whether a tool name is one of the web tools. */
export function is_web_tool(name) {
  return WEB_TOOLS.some(item => item.name === name);
}

/** Run one web tool; a failure is thrown for the caller to hand back to the model. */
export async function run_web_tool(name, args, signal, search_key = '', fetch_options) {
  try {
    const result = await (name === 'web_search' ? run_search(args, signal, search_key) : run_fetch(args, signal, search_key, fetch_options));
    return search_key ? JSON.parse(JSON.stringify(result, (_field, value) => redact_key(value, search_key))) : result;
  } catch (error) {
    const message = error?.message ?? String(error);
    const safe_message = redact_key(message, search_key);
    throw safe_message === message ? error : new Error(safe_message);
  }
}
