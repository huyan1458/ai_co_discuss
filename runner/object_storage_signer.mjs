import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_STORAGE_RESERVED_NAME, object_key, object_quota_path, object_storage_quota } from './attachment_policy.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

const MIB = 1024 ** 2;
const MAX_BYTES = 2 * 1024 * MIB;
const PENDING_MS = 24 * 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 5_000;
const COPY_TIMEOUT_MS = 30_000;
const MAX_COPY_RESPONSE_BYTES = 64 * 1024;
const DOWNLOAD_SECONDS = 600;
const STORAGE_ACTIONS = new Set(['upload-credential', 'presigned-download-url', 'file-info', 'file', 'copy']);

function cloud_error(status, template, params = {}) {
  return Object.assign(new Error(t(template, params)), { status, error_text: { template, params } });
}

const unavailable = () => cloud_error(503, '对象存储暂不可用');
const ledger_directory = data => join(data, 'local', 'object-storage-admin');
const grant_path = (data, account) => join(ledger_directory(data), account + '.grant');
const ledger_path = (data, account) => join(ledger_directory(data), account + '.json');

/** Keep authorization and quota accounting outside all hosted users' writable directories. */
export function grant_admin_storage(data, account, enabled) {
  const path = grant_path(data, account);
  if (enabled) {
    mkdirSync(ledger_directory(data), { recursive: true, mode: 0o700 });
    atomic_json(path, true);
  } else {
    rmSync(path, { force: true });
  }
}

export function admin_storage_granted(data, account) {
  if (account === CLOUD_STORAGE_RESERVED_NAME) return false;
  try { return JSON.parse(readFileSync(grant_path(data, account), 'utf8')) === true; }
  catch { return false; }
}

function authenticate(token_for, data, account, authorization) {
  if (typeof account === 'string' && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(account) &&
      typeof authorization === 'string' && /^Bearer [0-9a-f]{64}$/.test(authorization) && admin_storage_granted(data, account)) {
    const token = token_for(account);
    if (typeof token === 'string' && /^[0-9a-f]{64}$/.test(token) &&
        timingSafeEqual(Buffer.from(token), Buffer.from(authorization.slice(7)))) return;
  }
  throw cloud_error(403, '管理员云空间代签未授权');
}

function checked_name(account, name) {
  if (typeof name !== 'string' || !name.startsWith('codiscuss/' + account + '/') ||
      Buffer.byteLength(name, 'utf8') > 1024 || /[\\\p{Cc}\p{Cs}]|%[0-9a-f]{2}/iu.test(name) ||
      name.includes('$' + '{filename}') ||
      name.split('/').some(part => !part || part === '.' || part === '..'))
    throw cloud_error(403, '对象路径不在本账号的云空间内');
  return name;
}

async function center_request(credentials, action, name, payload, download_name) {
  if (credentials.provider === 's3') return s3_request(credentials, action, name, payload, download_name);
  const method = action === 'file' ? 'DELETE' : payload ? 'POST' : 'GET';
  const params = new URLSearchParams({ fileName: name });
  if (action === 'presigned-download-url') params.set('expiresIn', String(DOWNLOAD_SECONDS));
  const body = payload && JSON.stringify(action === 'copy' ? { sourceFileName: payload.source_name, destFileName: name }
    : { fileName: name, maxSizeBytes: payload.size, contentType: payload.content_type });
  let response, result;
  try {
    response = await fetch(credentials.base_url + '/' + action + (body ? '' : '?' + params), {
      method, body: body || undefined, redirect: 'error',
      signal: AbortSignal.timeout(action === 'copy' ? COPY_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS),
      headers: { 'X-Api-Key': credentials.api_key.trim(), Accept: 'application/json', 'Content-Type': 'application/json' },
    });
    result = response.status === 404 ? null : await response.json();
  } catch { throw unavailable(); }
  if (action !== 'upload-credential' && (response.status === 404 || result?.code === 404 || result?.code === '404'))
    throw cloud_error(404, '文件已不在对象存储中');
  if (!response.ok || result?.succeed !== true) throw unavailable();
  return result.data;
}

function checked_ticket(ticket, name, size, now) {
  // The client may change form values. Require the signed policy to constrain the exact key and size.
  const { key, url, policy, qAk, qKeyTime, qSignature, qSignAlgorithm } = ticket ?? {};
  if (![key, url, policy, qAk, qKeyTime, qSignature, qSignAlgorithm].every(value => typeof value === 'string' && value) ||
      (key !== name && !key.endsWith('/' + name))) throw unavailable();
  let parsed;
  try { parsed = JSON.parse(Buffer.from(policy, 'base64').toString('utf8')); }
  catch { throw unavailable(); }
  const { expiration, conditions } = parsed ?? {};
  const expires = Date.parse(expiration);
  if (!Number.isFinite(expires) || expires <= now || !Array.isArray(conditions) ||
      !conditions.some(rule => rule?.key === key || rule?.[0] === 'eq' && rule[1] === '$key' && rule[2] === key) ||
      !conditions.some(rule => rule?.[0] === 'content-length-range' && Number.isSafeInteger(rule[2]) && rule[2] <= size))
    throw unavailable();
  return { expires, ticket: { key, url, policy, qAk, qKeyTime, qSignature, qSignAlgorithm } };
}

function read_ledger(path, base_url) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(record.entries)) throw unavailable();
    const ledger = new Map(record.entries);
    if (ledger.size && record.base_url !== base_url) throw unavailable();
    return ledger;
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw unavailable();
  }
}

function check_quota({ account, data, ledger }, size) {
  const quota_mib = object_storage_quota(object_quota_path(data, account));
  const used = [...ledger.values()].reduce((total, row) => total + row.size, 0);
  if (used + size > quota_mib * MIB)
    throw cloud_error(409, '云空间已用 {used} 字节，上限 {quota} MiB，请先清理云空间', { used, quota: quota_mib });
}

function object_size(result) {
  // The resource center answers the size as a decimal string ("5"), though its guide shows a number.
  const size = typeof result?.size === 'string' && /^\d+$/.test(result.size) ? Number(result.size) : result?.size;
  if (!Number.isSafeInteger(size) || size < 0 || result?.isDirectory) throw unavailable();
  return size;
}

async function remove_object(credentials, name) {
  try { await center_request(credentials, 'file', name); }
  catch (error) { if (error.status !== 404) throw error; }
}

async function sweep_account(credentials, ledger, save, now) {
  let failure;
  for (const [name, row] of ledger) {
    if (row.expires > now || (!row.deleting && (row.stored || row.started + PENDING_MS > now))) continue;
    try {
      await remove_object(credentials, name);
      ledger.delete(name);
      save();
    } catch (error) { failure = error; }
  }
  if (failure) throw failure;
}

async function issue_ticket(context, name, upload) {
  const { credentials, ledger, save, now } = context;
  const { size, content_type } = upload;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES ||
      typeof content_type !== 'string' || content_type.length > 127 ||
      !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(content_type))
    throw cloud_error(400, '云空间上传参数无效');
  const existing = ledger.get(name);
  if (existing && (existing.deleting || existing.copy_source || existing.size !== size))
    throw cloud_error(409, '云空间上传预留不匹配');
  if (!existing) check_quota(context, size);
  const raw = await center_request(credentials, 'upload-credential', name, upload);
  const result = credentials.provider === 's3' ? { expires: now + DOWNLOAD_SECONDS * 1000, ticket: raw } : checked_ticket(raw, name, size, now);
  // Persist before the ticket crosses the trust boundary. A timeout, restart or lost reply cannot skip accounting.
  ledger.set(name, { ...(existing || { size, started: now }), expires: Math.max(existing?.expires || 0, result.expires) });
  save();
  return result.ticket;
}

async function copy_object(context, name, { source_name, size }) {
  const { credentials, ledger, now, save } = context;
  if (name === source_name || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES)
    throw cloud_error(400, '云空间复制参数无效');
  const existing = ledger.get(name);
  if (existing && (existing.deleting || existing.copy_source !== source_name || existing.size !== size))
    throw cloud_error(409, '云空间复制目标已存在');
  if (!existing) check_quota(context, size);
  let target_size;
  try { target_size = object_size(await center_request(credentials, 'file-info', name)); }
  catch (error) { if (error.status !== 404) throw error; }
  if (target_size !== undefined) {
    if (!existing) throw cloud_error(409, '云空间复制目标已存在');
    if (target_size !== size) throw unavailable();
  } else {
    const source = ledger.get(source_name);
    if (source?.deleting) throw cloud_error(404, '文件已不在对象存储中');
    // Check the real source size and any still-live upload cap before reserving or copying.
    if (object_size(await center_request(credentials, 'file-info', source_name)) !== size ||
        (source?.expires > now && source.size > size)) throw unavailable();
    // An interrupted request can still finish upstream. Keep charging it until the sweep can delete it again.
    ledger.set(name, { size, started: now, expires: now + PENDING_MS, copy_source: source_name });
    save();
    await center_request(credentials, 'copy', name, { source_name });
    if (object_size(await center_request(credentials, 'file-info', name)) !== size) throw unavailable();
    if (!existing) ledger.get(name).expires = 0;
  }
  ledger.get(name).stored = true;
  save();
  return { size };
}

async function access_object(context, action, name, download_name) {
  const { credentials, ledger, save, now } = context;
  const row = ledger.get(name);
  if (action === 'file') {
    if (row && !row.deleting) { row.deleting = true; save(); }
    await remove_object(credentials, name);
    if (row && row.expires <= now) { ledger.delete(name); save(); }
    return null;
  }
  const result = await center_request(credentials, action, name, undefined, download_name);
  if (action === 'presigned-download-url') return { url: result?.url, expiresAt: result?.expiresAt };
  const size = object_size(result);
  if (row && !row.deleting && !row.stored) {
    if (size === row.size) row.stored = true;
    else row.deleting = true;
    save();
  }
  return { size };
}

/** Authorize the account, scope every operation and serialize all changes to an account's quota. */
export function create_object_storage_signer(data, token_for, clock = Date.now) {
  const queues = new Map();
  function serialized(account, run) {
    const pending = (queues.get(account) || Promise.resolve()).catch(() => {}).then(run);
    queues.set(account, pending);
    return pending.finally(() => { if (queues.get(account) === pending) queues.delete(account); });
  }
  function open_account(account) {
    const credentials = object_key(data);
    if (!credentials) throw unavailable();
    const base_url = credentials.provider === 's3' ? `${credentials.base_url}/${credentials.bucket}#${credentials.region}` : credentials.base_url;
    const path = ledger_path(data, account), ledger = read_ledger(path, base_url);
    return { account, data, credentials, ledger, now: clock(), save: () => atomic_json(path, { base_url, entries: [...ledger] }) };
  }
  return {
    request(action, body, authorization) {
      const { account, name, download_name } = body ?? {};
      if (download_name !== undefined && (typeof download_name !== 'string' || download_name.length > 1024)) throw unavailable();
      authenticate(token_for, data, account, authorization);
      checked_name(account, name);
      if (!STORAGE_ACTIONS.has(action)) throw cloud_error(404, '接口不存在');
      if (action === 'copy') checked_name(account, body.source_name);
      return serialized(account, async () => {
        authenticate(token_for, data, account, authorization);
        const context = open_account(account);
        if (action === 'copy') return copy_object(context, name, body);
        if (action === 'upload-credential') return issue_ticket(context, name, body);
        return access_object(context, action, name, download_name);
      });
    },
    async sweep() {
      let paths;
      try { paths = readdirSync(ledger_directory(data)); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      const accounts = paths.filter(path => /^[a-z0-9][a-z0-9_-]{1,31}\.json$/.test(path) && path !== CLOUD_STORAGE_RESERVED_NAME + '.json')
        .map(path => path.slice(0, -5));
      const results = await Promise.allSettled(accounts.map(account => serialized(account, async () => {
        const { credentials, ledger, save, now } = open_account(account);
        await sweep_account(credentials, ledger, save, now);
      })));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}


const aws_encode = value => encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
const sha256 = value => createHash('sha256').update(value).digest('hex');
/** Derive an AWS SigV4 signing key from date, region and service. */
export function s3_signing_key(secret, date, region) {
  let key = Buffer.from('AWS4' + secret);
  for (const value of [date, region, 's3', 'aws4_request']) key = createHmac('sha256', key).update(value).digest();
  return key;
}
/** Build a path-style S3 POST form or presigned URL using only built-in crypto. */
export function s3_signature(credentials, method, name, upload, options = {}) {
  const { now = new Date(), download_name, headers = {} } = options instanceof Date ? { now: options } : options;
  const { base_url, bucket, region, access_key, secret_key } = credentials;
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, ''), date = stamp.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`, key = s3_signing_key(secret_key, date, region);
  const sign = value => createHmac('sha256', key).update(value).digest('hex');
  const url = base_url + '/' + bucket;
  const expiresAt = new Date(now.getTime() + DOWNLOAD_SECONDS * 1000).toISOString();
  if (upload) {
    const fields = { key: name, 'Content-Type': upload.content_type, 'x-amz-algorithm': 'AWS4-HMAC-SHA256',
      'x-amz-credential': `${access_key}/${scope}`, 'x-amz-date': stamp };
    fields.policy = Buffer.from(JSON.stringify({ expiration: expiresAt,
      conditions: [{ bucket }, ...Object.entries(fields).map(([key, value]) => ({ [key]: value })),
        ['content-length-range', 1, upload.size]] })).toString('base64');
    fields['x-amz-signature'] = sign(fields.policy);
    return { url, fields };
  }
  const target = new URL(url + '/' + name.split('/').map(aws_encode).join('/'));
  const canon_headers = { host: target.host, ...headers };
  const header_names = Object.keys(canon_headers).sort();
  const signed_headers = header_names.join(';');
  const header_lines = header_names.map(key => `${key}:${canon_headers[key]}\n`).join('');
  const params = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${access_key}/${scope}`,
    'X-Amz-Date': stamp, 'X-Amz-Expires': String(DOWNLOAD_SECONDS), 'X-Amz-SignedHeaders': signed_headers };
  if (method === 'GET' && download_name !== undefined) params['response-content-disposition'] = "attachment; filename*=UTF-8''" + aws_encode(download_name);
  const query = Object.entries(params).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => aws_encode(key) + '=' + aws_encode(value)).join('&');
  const canonical = `${method}\n${target.pathname}\n${query}\n${header_lines}\n${signed_headers}\nUNSIGNED-PAYLOAD`;
  return { url: target.href + '?' + query + '&X-Amz-Signature=' + sign(`AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${sha256(canonical)}`), expiresAt };
}

async function s3_copy(credentials, name, source_name) {
  const headers = { 'x-amz-copy-source': '/' + credentials.bucket + '/' + source_name.split('/').map(aws_encode).join('/') };
  const { url } = s3_signature(credentials, 'PUT', name, undefined, { headers });
  try {
    const response = await fetch(url, { method: 'PUT', headers, redirect: 'error', signal: AbortSignal.timeout(COPY_TIMEOUT_MS) });
    if (response.status === 404) throw cloud_error(404, '文件已不在对象存储中');
    if (!response.ok || !response.body) throw unavailable();
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_COPY_RESPONSE_BYTES) throw unavailable();
      chunks.push(chunk);
    }
    const xml = Buffer.concat(chunks).toString('utf8').trim();
    // CopyObject can return an XML Error with HTTP 200.
    if (!/^(?:<\?xml\s[^?]*\?>\s*)?<CopyObjectResult(?:\s[^>]*)?>[\s\S]*<\/CopyObjectResult>$/.test(xml)) throw unavailable();
  } catch (error) { if (error.status === 404) throw error; throw unavailable(); }
  return null;
}

/** Execute provider operations, treating missing deletes as successful. */
export async function s3_request(credentials, action, name, payload, download_name) {
  if (action === 'copy') return s3_copy(credentials, name, payload.source_name);
  if (payload) return s3_signature(credentials, 'POST', name, payload);
  const method = action === 'file' ? 'DELETE' : action === 'file-info' ? 'HEAD' : 'GET';
  const signed = s3_signature(credentials, method, name, undefined, { download_name });
  if (method === 'GET') return signed;
  let response;
  try { response = await fetch(signed.url, { method, redirect: 'error', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) }); }
  catch { throw unavailable(); }
  if (response.status === 404 && method === 'DELETE') return null;
  if (response.status === 404) throw cloud_error(404, '文件已不在对象存储中');
  if (!response.ok) throw unavailable();
  if (method === 'DELETE') return null;
  const raw = response.headers.get('content-length');
  const size = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(size) || size < 0) throw unavailable();
  return { size };
}
