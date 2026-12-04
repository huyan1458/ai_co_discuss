/** Provider presets and independent wire protocols; model IDs are never rewritten. */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomic_json } from './files.mjs';

export { API_PROVIDERS } from './adapters/profiles.mjs';
const PROTOCOLS = ['responses', 'chat', 'anthropic', 'gemini'];
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_TOKENS = 8192;
const CHECK_TIMEOUT_MS = 30_000;
const CHECK_TOOL = { name: 'noop', description: '连通性检查，无需调用', parameters: { type: 'object', properties: {} } };

/** Validate an explicit API root, keeping custom gateway paths intact. */
export function api_base_url(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Base URL 须为不含凭据、查询或片段的 HTTP(S) 地址');
  return url.href.replace(/\/+$/, '');
}

/** Check protocol/model independently of provider identity. */
export function validate_api_profile(profile) {
  api_base_url(profile.base_url);
  if (!PROTOCOLS.includes(profile.api_protocol)) throw new Error('请选择 API 请求协议');
  if (!profile.model || typeof profile.model !== 'string') throw new Error('请填写 API 模型 ID');
  if (!/^[a-f0-9-]{36}$/i.test(profile.api_key_ref || '')) throw new Error('请保存此 Base URL 对应的 API Key');
}

/**
 * Save a key privately; browsers and room configuration receive only an opaque reference.
 *
 * `managed: true` marks a key the computer owner gave a hosted account from the management panel: that account's page
 * shows it as provided and does not let it be replaced from a card.
 */
export function save_api_key(home, input) {
  const base_url = api_base_url(input.base_url);
  const api_key = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  if (!api_key || /[\r\n]/.test(api_key)) throw new Error('API Key 不能为空或包含换行');
  const api_key_ref = randomUUID();
  const directory = join(home, 'api-keys');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${api_key_ref}.json`), JSON.stringify({ base_url, api_key, ...(input.managed === true ? { managed: true } : {}) }), { flag: 'wx', mode: 0o600 });
  return { api_key_ref };
}

/** Read a key for the administrator without following links supplied by a hosted account. */
export function admin_key_record(home, ref) {
  if (!/^[a-f0-9-]{36}$/i.test(ref)) return null;
  const directory = join(home, 'api-keys'), path = join(directory, `${ref}.json`);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  let saved;
  try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  if (!saved || typeof saved.base_url !== 'string') return null;
  return { saved, path, time: stat.mtimeMs };
}

/** Replace the saved record atomically without changing its reference or administrator marker. */
export function update_api_key(record, { base_url, api_key }) {
  atomic_json(record.path, { ...record.saved, base_url, api_key, selection_time: record.saved.selection_time ?? record.time });
}

/** The references of keys the computer owner provided (see save_api_key). */
export function managed_api_keys(home) {
  const directory = join(home, 'api-keys');
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name)).filter(name => {
    try { return JSON.parse(readFileSync(join(directory, name), 'utf8')).managed === true; } catch { return false; }
  }).map(name => name.slice(0, -5));
}

/** Map each API root to its newest key reference without changing precedence on edits. */
export function saved_api_keys(home) {
  const directory = join(home, 'api-keys');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return {};
  const saved = readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name)).map(name => {
    const ref = name.slice(0, -5);
    try {
      const record = admin_key_record(home, ref);
      return record && { ref, base_url: record.saved.base_url, time: record.saved.selection_time ?? record.time };
    }
    catch { return null; }
  }).filter(Boolean).sort((a, b) => a.time - b.time || a.ref.localeCompare(b.ref));
  return Object.fromEntries(saved.map(item => [item.base_url, item.ref]));
}

/** Resolve only a validated reference bound to this exact API root. */
export function read_api_key(home, profile) {
  validate_api_profile(profile);
  return read_saved_api_key(home, profile.base_url, profile.api_key_ref);
}

/** Read one saved key by reference, refusing a key saved for a different root. */
export function read_saved_api_key(home, base_url, api_key_ref) {
  return read_saved_api_key_record(home, base_url, api_key_ref).api_key;
}

/** Read a key record and its managed marker with the same address binding as ordinary API keys. */
export function read_saved_api_key_record(home, base_url, api_key_ref) {
  if (!/^[a-f0-9-]{36}$/i.test(api_key_ref || '')) throw new Error('请保存此 Base URL 对应的 API Key');
  let saved;
  try { saved = JSON.parse(readFileSync(join(home, 'api-keys', `${api_key_ref}.json`), 'utf8')); }
  catch { throw new Error('本机 API Key 不存在，请重新保存'); }
  if (saved.base_url !== api_base_url(base_url)) throw new Error('Base URL 已变化，请为新地址重新填写 API Key');
  return saved;
}

/** Convert neutral tool definitions to one provider's request body. */
export function api_request(profile, context) {
  const { system, history, tools } = context;
  const model = profile.model;
  const functions = tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  if (profile.api_protocol === 'responses') return { path: '/responses', body: { model, instructions: system, input: history,
    tools: functions.map(tool => ({ type: 'function', ...tool, strict: false })), store: false,
    include: ['reasoning.encrypted_content'], max_output_tokens: MAX_OUTPUT_TOKENS } };
  if (profile.api_protocol === 'anthropic') return { path: '/messages', body: { model, system, messages: history,
    tools: functions.map(({ parameters, ...tool }) => ({ ...tool, input_schema: parameters })), max_tokens: MAX_OUTPUT_TOKENS } };
  if (profile.api_protocol === 'gemini') return { path: `/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`, body: {
    systemInstruction: { parts: [{ text: system }] }, contents: history,
    tools: [{ functionDeclarations: functions }], generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS } } };
  return { path: '/chat/completions', body: { model, messages: [{ role: 'system', content: system }, ...history],
    tools: functions.map(tool => ({ type: 'function', function: tool })) } };
}

/** Build authentication without encoding keys into URLs. */
function api_headers(protocol, key) {
  if (protocol === 'anthropic') return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  if (protocol === 'gemini') return { 'x-goog-api-key': key };
  return { Authorization: `Bearer ${key}` };
}

/** Say whether fixing the setup or waiting helps; a wait hint never implies an uncertain run may be replayed. */
export function api_status_message(status) {
  const head = `模型 API 返回 HTTP ${status}`;
  if (status === 401 || status === 403) return `${head}：密钥无效或无权访问该模型，请核对 API Key 与模型权限`;
  if (status === 404) return `${head}：地址或模型 ID 不存在，请核对 Base URL、请求协议和模型 ID`;
  if (status === 429) return `${head}：请求过多或额度已用尽，请等待恢复后再试（执行中出现时，先核对房间里是否已有本次内容）`;
  if (status >= 500) return `${head}：服务暂时不可用，请稍后再试（执行中出现时，先核对房间里是否已有本次内容）`;
  return `${head}，请核对地址、密钥、模型和请求协议`;
}

/** A bounded request; errors expose only status, never provider bodies or authorization. */
async function provider_fetch(profile, key, request, signal) {
  let response;
  try {
    response = await fetch(`${api_base_url(profile.base_url)}${request.path}`, {
      method: request.body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...api_headers(profile.api_protocol, key) },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw Object.assign(new Error(signal?.aborted ? 'API 执行已取消' : 'API 请求超时或连接失败：可能是网络暂时不通或 Base URL 有误，请核对'), { retryable: !signal?.aborted });
  }
  if (!response.ok) throw Object.assign(new Error(api_status_message(response.status)), { retryable: response.status === 429 || response.status >= 500 });
  try { return await response.json(); } catch { throw new Error('模型 API 返回的内容不是有效 JSON'); }
}

/** Fetch model IDs as returned by the provider; manual entry remains available. */
export async function api_models(home, profile) {
  const key = read_api_key(home, profile);
  const data = await provider_fetch(profile, key, { path: '/models' });
  const models = (data.data || data.models || []).map(model => ({ id: model.id || model.name?.replace(/^models\//, ''), label: model.displayName || model.name || model.id }))
    .filter(model => typeof model.id === 'string');
  return { adapter: 'api', models, error: '', source: 'api' };
}

/** Send one tiny tool-enabled request so address, key, protocol and model are checked together. */
export async function api_check(home, profile) {
  const key = read_api_key(home, profile);
  const context = { system: '这是连通性检查。', history: api_history(profile, '只回复 OK。'), tools: [CHECK_TOOL] };
  await api_generate(profile, key, context, AbortSignal.timeout(CHECK_TIMEOUT_MS));
  return { ok: true };
}

/** Start protocol-specific history with a user request. */
export function api_history(profile, prompt) {
  return profile.api_protocol === 'gemini' ? [{ role: 'user', parts: [{ text: prompt }] }] : [{ role: 'user', content: prompt }];
}

/** Preserve raw reasoning/signature blocks for subsequent tool turns, without displaying them. */
export function api_response(profile, data, history) {
  if (profile.api_protocol === 'responses') {
    if (data.status === 'incomplete' || data.error) throw new Error('模型 API 未完成回答');
    const output = data.output || [];
    history.push(...output);
    return output.filter(item => item.type === 'function_call').map(item => ({ id: item.call_id, name: item.name, arguments: item.arguments }));
  }
  if (profile.api_protocol === 'anthropic') {
    if (data.stop_reason === 'max_tokens') throw new Error('模型 API 输出超过单次长度限制');
    history.push({ role: 'assistant', content: data.content });
    return (data.content || []).filter(item => item.type === 'tool_use').map(item => ({ id: item.id, name: item.name, arguments: item.input }));
  }
  if (profile.api_protocol === 'gemini') {
    const candidate = data.candidates?.[0];
    if (!candidate?.content || candidate.finishReason === 'MAX_TOKENS') throw new Error('模型 API 未完成回答');
    history.push(candidate.content);
    return (candidate.content.parts || []).filter(item => item.functionCall).map(item => ({ name: item.functionCall.name, arguments: item.functionCall.args }));
  }
  const choice = data.choices?.[0];
  if (!choice?.message || choice.finish_reason === 'length') throw new Error('模型 API 未完成回答');
  history.push(choice.message);
  return (choice.message.tool_calls || []).map(item => ({ id: item.id, name: item.function.name, arguments: item.function.arguments }));
}

/** Append all results together so parallel tool calls retain their protocol's pairing. */
export function api_tool_results(profile, history, results) {
  // A file tool's text result goes as is, so line-numbered content is not JSON-escaped.
  const text = item => (typeof item.result === 'string' ? item.result : JSON.stringify(item.result));
  if (profile.api_protocol === 'anthropic') return history.push({ role: 'user', content: results.map(item => ({ type: 'tool_result', tool_use_id: item.id, content: text(item) })) });
  if (profile.api_protocol === 'gemini') return history.push({ role: 'user', parts: results.map(item => ({ functionResponse: { name: item.name, response: { result: item.result } } })) });
  history.push(...results.map(item => profile.api_protocol === 'responses'
    ? { type: 'function_call_output', call_id: item.id, output: text(item) }
    : { role: 'tool', tool_call_id: item.id, content: text(item) }));
}

/** Generate one tool-call turn with the selected wire protocol. */
export async function api_generate(profile, key, context, signal) {
  const data = await provider_fetch(profile, key, api_request(profile, context), signal);
  return api_response(profile, data, context.history);
}
