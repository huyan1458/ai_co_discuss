/**
 * Run what other devices relay through a paired website: room launches, and every other local-service operation as an
 * end-to-end encrypted command that only this computer can read; directories and credentials stay here.
 */
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { http_result } from './network_log.mjs';
import { adapter_profile } from './adapters/profiles.mjs';
import { atomic_json } from './files.mjs';
import { saved_api_keys } from './discussion_api.mjs';
import { launch_projects, launch_settings, paired_media_payload } from './discussion_launch.mjs';
import { t } from './i18n.mjs';
import { service_home } from './discussion_service.mjs';
import { claim_relayed_command } from './remote_policy.mjs';
import { audit, DEVICE_ACTIONS, device_command, open_signed_request, signed_device_list } from './device_auth.mjs';
import { answer_external, external_entries, is_external_request } from './external_gateway.mjs';

const MACHINE_TOKEN_BYTES = 32;
const MACHINE_NAME_MAX = 60;
const SYNC_TIMEOUT_MS = 10000;
const LINKS_FILE = 'machine-links.json';
// The website holds a claim this long when nothing is queued, so a waiting device is answered at once.
export const COMMAND_WAIT_SECONDS = 20;
const COMMAND_REQUEST_MARGIN_MS = 10000;
// Matches LOCAL_LAUNCH_TIMEOUT in backend/server.py, which runs the same entrypoint for the local website.
const COMMAND_TIMEOUT_MS = 60000;
const MEDIA_TIMEOUT_MS = 960_000;
const MEDIA_GENERATION_COMMANDS = ['image-generate', 'video-generate'];
const MEDIA_ROOM_COMMANDS = [...MEDIA_GENERATION_COMMANDS, 'media-job'];
const RELAY_CIPHER_INFO = 'codiscuss-relay-v1';
const LAUNCH_SCRIPT = fileURLToPath(new URL('./discussion_launch.mjs', import.meta.url));
// What a connected browser may ask the local bridge for, minus the folder dialog nobody would see and pairing itself.
export const RELAYED_ACTIONS = new Set([...MEDIA_ROOM_COMMANDS, 'room-patch', 'model-settings', 'video-settings', 'video-check', 'settings', 'templates', 'launch', 'wipe-histories', 'room-models', 'quota-refresh', 'room-member', 'room-member-access', 'room-member-adapter',
  'room-member-model', 'room-profiles', 'room-skills', 'room-files', 'share-job', 'room-page', 'room-media', 'execution-details', 'room-restore', 'room-fork', 'models', 'sessions', 'api-key', 'api-check', 'object-storage-settings', 'scheduler-check', 'image-check', 'image-settings', 'tts-settings', 'tts', 'tts-release', 'local-speech', 'stt', 'weixin', 'notify', 'projects', 'presets', 'workflows', 'room-workflow', 'room-settings', 'browse-directory', 'room-invite', 'room-invites', 'room-invite-revoke', 'guest-invite',
  'project-cloud', 'project-cloud-upload', 'project-cloud-land', 'project-cloud-status', 'storage', 'storage-clean', 'steward', 'steward-settings', 'steward-request', 'steward-history', 'steward-delete', 'steward-duty', 'steward-mute', 'steward-renew', 'steward-window-clear', 'steward-memory', 'site-stage', 'site-publish', 'site-list', 'site-diagnose', 'site-renew', 'site-rollback', 'site-revoke',
  // Rooms on other computers this one was invited to (runner/external_client.mjs): its paired devices manage them as here.
  'invited-list', 'invited-join', 'invited-trust', 'invited-ai', 'invited-pause', 'invited-approve', 'invited-refuse', 'invited-lend', 'invited-leave', 'invited-remove', 'invited-room']);
export const ROOM_ACTIONS = new Set([...MEDIA_ROOM_COMMANDS, 'room-patch', 'launch', 'room-models', 'quota-refresh', 'room-member', 'room-member-access', 'room-member-adapter',
  'room-member-model', 'room-profiles', 'room-skills', 'room-files', 'share-job', 'room-page', 'room-media', 'execution-details', 'room-restore', 'room-fork', 'room-workflow', 'room-settings', 'workflows',
  'project-cloud', 'project-cloud-upload', 'project-cloud-land', 'site-stage', 'site-publish', 'site-list', 'site-diagnose', 'site-renew', 'site-rollback', 'site-revoke',
  // Invites to members on other computers: paired devices issue them as this computer does (PLAN §4.2 item 1).
  'room-invite', 'room-invites', 'room-invite-revoke',
  // An external user's link (.dev/plans/临时外部用户/API.md §2): a paired device invites as this computer does.
  'guest-invite']);

// On Windows the file holding this computer's private keys and tokens is sealed with DPAPI for the signed-in user, so a
// copy of the file alone is useless elsewhere; other systems rely on the file's 0600 mode.
const DPAPI = process.platform === 'win32';
const DPAPI_SCRIPT = mode => 'Add-Type -AssemblyName System.Security;'
  + '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());'
  + `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${mode}($bytes,$null,'CurrentUser'))`;
// What the file held when last read or written here, so reading it again does not start PowerShell.
const links_cache = new Map();

/** Seal or open bytes with DPAPI for the current Windows user. */
function dpapi(mode, base64) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT(mode)],
    { input: base64, encoding: 'utf8', windowsHide: true }).trim();
}

/**
 * Open a sealed identity file. One this Windows user cannot open while its own sealing works was sealed by another user
 * (a hosted account's home written by the owner before the account had its own user); that is reported with the code
 * `links_unreadable`, any other failure as it came.
 */
function unseal_links(sealed) {
  try { return Buffer.from(dpapi('Unprotect', sealed), 'base64').toString('utf8'); }
  catch (error) {
    let own_sealing_works = false;
    try { own_sealing_works = dpapi('Unprotect', dpapi('Protect', 'cHJvYmU=')) === 'cHJvYmU='; } catch { /* report the original */ }
    if (!own_sealing_works) throw error;
    throw Object.assign(new Error('身份文件由另一个 Windows 用户加密，当前用户无法打开'), { code: 'links_unreadable' });
  }
}

/**
 * Move an identity file this user cannot open out of the way, kept beside it for the user who sealed it, so a new
 * identity can be made. Returns the name it was kept under.
 */
export function set_aside_machine_links(home) {
  const path = join(home, LINKS_FILE);
  const kept = `${path}.unreadable-${Date.now()}`;
  renameSync(path, kept);
  links_cache.delete(path);
  return kept;
}

/**
 * Read a service home's identity file as this user without sealing it again, for handing it to another Windows user.
 * Null when there is none, or this user cannot open or parse it (it is then left for whoever can).
 */
export function readable_machine_links(home) {
  try {
    const stored = JSON.parse(readFileSync(join(home, LINKS_FILE), 'utf8'));
    return stored.dpapi ? JSON.parse(unseal_links(stored.dpapi)) : stored;
  } catch { return null; }
}

/** Drop a service home's identity file; used when it holds nothing worth handing on. */
export function discard_machine_links(home) {
  const path = join(home, LINKS_FILE);
  rmSync(path, { force: true });
  links_cache.delete(path);
}

/** Save every site this computer is paired with, sealed on Windows. */
export function save_machine_links(home, links) {
  const path = join(home, LINKS_FILE);
  const text = JSON.stringify(links);
  const stored = DPAPI ? { dpapi: dpapi('Protect', Buffer.from(text).toString('base64')) } : links;
  atomic_json(path, stored);
  links_cache.set(path, { raw: readFileSync(path, 'utf8'), text });
}

/** Read every site this computer is paired with; a file saved in the clear by an older version is sealed on first read. */
export function machine_links(home) {
  const path = join(home, LINKS_FILE);
  if (!existsSync(path)) return { sites: {} };
  const raw = readFileSync(path, 'utf8');
  const cached = links_cache.get(path);
  if (cached?.raw === raw) return JSON.parse(cached.text);
  const stored = JSON.parse(raw);
  if (stored.dpapi) {
    const text = unseal_links(stored.dpapi);
    links_cache.set(path, { raw, text });
    return JSON.parse(text);
  }
  if (DPAPI) save_machine_links(home, stored);
  else links_cache.set(path, { raw, text: JSON.stringify(stored) });
  return stored;
}

/** A fresh P-256 key pair as JWKs; the private half never leaves this computer. */
function p256_pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  return { public: { kty, crv, x, y }, private: privateKey.export({ format: 'jwk' }) };
}

/** One key pair to decrypt relayed commands and one to sign the device list the website checks devices against. */
function command_keys() {
  const command = p256_pair(), signing = p256_pair();
  return { public_key: command.public, private_key: command.private, sign_public_key: signing.public, sign_private_key: signing.private };
}

/** Give every paired site both key pairs, kept beside its token; older pairings gain the missing ones on first use. */
export function keyed_links(home) {
  const links = machine_links(home);
  const missing = Object.values(links.sites).filter(link => !link.private_key || !link.sign_private_key);
  for (const link of missing) {
    const keys = command_keys();
    Object.assign(link, link.private_key ? { sign_public_key: keys.sign_public_key, sign_private_key: keys.sign_private_key } : keys);
  }
  if (missing.length) save_machine_links(home, links);
  return links;
}

/** Return this computer's identity for one site, creating it on first use; the browser then pairs it as administrator. */
export function machine_link(home, site) {
  const origin = new URL(site).origin;
  const links = machine_links(home);
  links.sites[origin] ||= { id: randomUUID().replaceAll('-', ''), token: randomBytes(MACHINE_TOKEN_BYTES).toString('hex'),
    name: (hostname() || '本机').slice(0, MACHINE_NAME_MAX), ...command_keys() };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  save_machine_links(home, links);
  // The browser forwards this to the website, so the private key stays out of it.
  const { id, token, name } = links.sites[origin];
  return { id, token, name };
}

/**
 * The direct identity of a hosted account whose computer is reached on its owner's domain (#5588): an id, a token and
 * both key pairs like a site's, kept in the same sealed file but outside `sites`, so syncing, the relay and command
 * polling never use it. Only invites and the direct receiver (runner/direct_entry.mjs) do. Null when there is none.
 */
export function direct_link(home) {
  return machine_links(home).direct || null;
}

/** Create (or keep, for the same address) the direct identity for `site`, the owner's domain; returns its public part. */
export function create_direct_link(home, site) {
  const origin = new URL(site).origin;
  const links = machine_links(home);
  if (links.direct?.site !== origin) {
    links.direct = { site: origin, id: randomUUID().replaceAll('-', ''), token: randomBytes(MACHINE_TOKEN_BYTES).toString('hex'),
      name: (hostname() || '本机').slice(0, MACHINE_NAME_MAX), ...command_keys() };
    mkdirSync(home, { recursive: true, mode: 0o700 });
    save_machine_links(home, links);
  }
  const { id, public_key, sign_public_key } = links.direct;
  return { id, site: origin, public_key, sign_key: sign_public_key };
}

/** Forget the direct identity; invites issued with it stop working. */
export function remove_direct_link(home) {
  const links = machine_links(home);
  if (!links.direct) return;
  delete links.direct;
  save_machine_links(home, links);
}

/** Forget a site's pairing so it can no longer hand launches to this computer. */
export function unlink_machine(home, site) {
  const links = machine_links(home);
  if (!links.sites[site]) return;
  delete links.sites[site];
  save_machine_links(home, links);
}

/** Resolve the API key saved for a profile's base URL, as the connected browser does. */
function api_key_ref(profile, keys) {
  if (profile.api_key_ref || !profile.base_url) return profile.api_key_ref;
  try { return keys[new URL(profile.base_url).href.replace(/\/+$/, '')]; } catch { return undefined; }
}

/** Platforms this computer can wake without further setup, and the client each uses. */
export function ready_clients(home) {
  const keys = saved_api_keys(home);
  return Object.fromEntries(Object.entries(launch_settings(home).participants).filter(([, profile]) => {
    const facts = adapter_profile(profile.adapter);
    if (!facts) return false;
    // A model API needs its endpoint and key; other software needs its installed location.
    return facts.kind === 'api' ? Boolean(profile.base_url && profile.api_protocol && profile.model && api_key_ref(profile, keys))
      : Boolean(profile[facts.location]);
  }).map(([name, profile]) => [name, profile.adapter]));
}

async function machine_request(site, link, path, body, { timeout = SYNC_TIMEOUT_MS, signal, health, home, log } = {}) {
  const started = Date.now();
  const operation = path === '/sync' ? 'sync' : path === '/commands/claim' ? 'claim' : 'command_response';
  try {
    const response = await fetch(`${site}/api/machines/${link.id}${path}`, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      headers: { 'Content-Type': 'application/json', 'X-Machine-Token': link.token }, body: JSON.stringify(body) });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw Object.assign(new Error(`HTTP ${response.status}: ${result?.error || '请求失败'}`), { status: response.status });
    }
    const result = await response.json();
    if (home) http_result(home, site, operation, Date.now() - started, null, log);
    health?.http(site, link.id);
    return result;
  } catch (error) {
    if (home && !signal?.aborted) http_result(home, site, operation, Date.now() - started, error, log);
    if (!signal?.aborted) health?.http(site, link.id, error);
    throw error;
  }
}

/**
 * Publish projects, clients and this computer's key to each paired site. Launch tasks a site returns are never run:
 * every remote operation must arrive as a device-signed command, and a site's own answer proves nothing.
 */
export async function sync_remote_launches(home, { log, throttle = false, health } = {}) {
  const projects = launch_projects(home).projects.filter(project => project.id).map(({ id, name }) => ({ id, name }));
  const clients = ready_clients(home);
  for (const [site, link] of Object.entries(keyed_links(home).sites)) {
    let launches, sync_seconds;
    // The device list is signed here, so the website can check devices against it but never add one itself.
    const payload = { projects, clients, public_key: link.public_key, sign_key: link.sign_public_key,
      devices: await signed_device_list(home, link, Date.now(), external_entries(home, site)) };
    // The service's 3-second loop sends only what changed, plus a heartbeat at the interval the website asks for
    // (an older website gives none, which keeps 3 seconds); explicit calls after a change always send (#5500).
    const key = [home, site].join('|'), content = JSON.stringify(payload), last = last_syncs.get(key);
    if (throttle && last?.content === content && Date.now() - last.at < last.interval * 1000) continue;
    try { ({ launches, sync_seconds } = await machine_request(site, link, '/sync', payload, { health, log, home: log || health ? home : undefined })); }
    catch { continue; }
    const interval = Number.isFinite(sync_seconds) ? Math.min(Math.max(sync_seconds, SYNC_MIN_SECONDS), SYNC_MAX_SECONDS) : SYNC_MIN_SECONDS;
    last_syncs.set(key, { content, at: Date.now(), interval, region: link.relay_region ?? 'apac' });
    if (launches?.length) log?.(`${site}: 网站返回了 ${launches.length} 个旧格式启动任务，已忽略；远程启动须由已配对设备签名`);
  }
}
// The last state each service directory sent each site: { content, at, interval }.
const last_syncs = new Map();

/** Region acknowledged by the site in this service process. */
export function synced_relay_region(home, site) {
  return last_syncs.get([home, site].join('|'))?.region;
}
const SYNC_MIN_SECONDS = 3;
const SYNC_MAX_SECONDS = 600;

/** The AES-GCM key shared with one sending device, derived from its ephemeral key and this computer's private key. */
export async function relay_cipher(private_jwk, public_jwk) {
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const own = await crypto.subtle.importKey('jwk', private_jwk, curve, false, ['deriveBits']);
  const peer = await crypto.subtle.importKey('jwk', public_jwk, curve, false, []);
  const material = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, own, 256), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(RELAY_CIPHER_INFO) },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypt a value bound to its command, so the site cannot swap one command's content into another. */
export async function seal(key, value, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(label) }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') };
}

/** Decrypt a value sealed for the same command label. */
export async function unseal(key, envelope, label) {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64'), additionalData: new TextEncoder().encode(label) },
    key, Buffer.from(envelope.data, 'base64'));
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Turn a relayed action into the local entrypoint call the local website makes, pinned to the relaying site. */
export function relayed_command(site, action, payload) {
  if (!RELAYED_ACTIONS.has(action)) throw new Error('该操作不能经其他设备执行');
  if (payload === undefined ? !['settings', 'templates', 'storage', 'steward', 'steward-history'].includes(action) : !payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('命令内容无效');
  if (['launch', 'room-settings'].includes(action) && Object.hasOwn(payload, 'model_specialist') && Object.hasOwn(payload, 'access_file'))
    throw new Error(t('仅房主可指定建模专家'));
  let input = payload;
  if (['presets', 'workflows'].includes(action) && (payload?.cwd || payload?.extra_directories?.length)) throw new Error('其他设备须使用项目编号或房间编号');
  if (ROOM_ACTIONS.has(action) || (action === 'presets' && payload.room_id)) {
    const { access_file, _moss_owner, ...rest } = payload;
    input = { ...rest, site, entry: 'web' };
  }
  // A path names a folder on the computer itself; another device sends the files it opened.
  if (action === 'workflows' && payload.folder) throw new Error('其他设备请选择 zip 或文件夹导入工作流');
  const member_credential = (action === 'room-patch' || MEDIA_ROOM_COMMANDS.includes(action))
    && ('access_file' in payload || '_moss_owner' in payload);
  return { command: action === 'launch' ? 'start' : action, input, browser: action === 'launch',
    ...(member_credential ? { member_credential: true } : {}) };
}

function refuse_media_owner() {
  const template = '媒体生成须使用房间控制凭据';
  return { status: 403, body: { code: 'media_owner_required', error: template, error_text: { template, params: {} } } };
}

/** Keep the stable media refusal after a decrypted request fails pairing verification. */
export async function open_relay_request(home, id, sealed, machine_id) {
  try { return await open_signed_request(home, id, sealed, machine_id); }
  catch (error) {
    let request;
    try { request = JSON.parse(sealed?.body); } catch { throw error; }
    const { action, payload } = request || {};
    if (MEDIA_ROOM_COMMANDS.includes(action) || (action === 'room-api' && payload?.method === 'POST'
        && /^\/api\/rooms\/[^/]+\/messages$/.test(payload.path || '') && payload.body?.no_wake === true)) {
      error.media_refusal = refuse_media_owner();
      if (error.need) error.media_refusal.body.need = error.need;
    }
    throw error;
  }
}

/** Run the local entrypoint as the local website does, under the limits for other devices, and answer in its HTTP shape. */
export function run_launch_command({ command, input, browser, device, member_credential }) {
  return new Promise(resolve => {
    const media = MEDIA_ROOM_COMMANDS.includes(command);
    const patch = command === 'room-patch';
    const refuse_patch = () => ({ status: 403, body: { code: 'owner_required', error: t('应用或撤销补丁须使用房间控制凭据') } });
    if (patch && (member_credential || process.env.DISCUSS_ACCESS_FILE)) return resolve(refuse_patch());
    if (device && command === 'room-settings' && Object.hasOwn(input, 'model_specialist') && !input.token) {
      try { input = paired_media_payload(service_home(), input); } catch { input = null; }
      if (!input) return resolve({ status: 403, body: { error: t('仅房主可指定建模专家') } });
    }
    if ((patch || command === 'quota-refresh') && device && !input?.token) {
      try { input = paired_media_payload(service_home(), input); }
      catch {
        return resolve(patch ? refuse_patch() : { status: 403, body: { error: t('刷新账号额度需要本机已登记的房间') } });
      }
    }
    if (patch && !input?.token) return resolve(refuse_patch());
    if (media && (member_credential || process.env.DISCUSS_ACCESS_FILE)) return resolve(refuse_media_owner());
    if (media && !device && (input?.token === '' || input?.token === undefined)) return resolve(refuse_media_owner());
    if (media && device && input) {
      try { input = paired_media_payload(service_home(), input); }
      catch { return resolve(refuse_media_owner()); }
      if (!input) return resolve(refuse_media_owner());
    }
    if (device && input?.room_id && !input.token && ['room-member-access', 'room-member-model', 'room-member-adapter', 'room-settings'].includes(command)) {
      input = { ...input, _moss_owner: true };
    }
    const args = [LAUNCH_SCRIPT, command, '--remote', ...(device ? ['--device', device] : []), ...(browser ? ['--browser'] : []),
      ...(input === undefined ? [] : ['--stdin'])];
    const child = spawn(process.execPath, args, { windowsHide: true });
    let stdout = '', stderr = '', timed_out = false;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const long_media = MEDIA_GENERATION_COMMANDS.includes(command) && input?.async !== true;
    const timer = setTimeout(() => { timed_out = true; child.kill(); }, long_media ? MEDIA_TIMEOUT_MS : COMMAND_TIMEOUT_MS);
    child.on('error', error => { clearTimeout(timer); resolve({ status: 400, body: { error: error.message } }); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timed_out) return resolve(media ? { status: 504, body: { error: '媒体生成结果未确认，请勿直接重试',
        error_text: { template: '媒体生成结果未确认，请勿直接重试', params: {} } } }
        : { status: 400, body: { error: '启动结果未确认，请核对房间状态后沿用原配置重试' } });
      try {
        if (!code) return resolve({ status: 200, body: JSON.parse(stdout) });
        const body = JSON.parse(stderr.trim());
        const status = (media || patch) && Number.isInteger(body.http_status) && body.http_status >= 400 && body.http_status < 600
          ? body.http_status : 400;
        if (media || patch) delete body.http_status;
        resolve({ status, body });
      }
      catch { resolve({ status: 400, body: { error: stderr.trim() || '本机操作失败' } }); }
    });
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}

/** Decrypt one claimed command, run it, and return the encrypted answer to the device waiting on it. */
async function answer_command(home, site, link, { id, envelope }, { run, log, health }) {
  let key, sealed;
  try {
    key = await relay_cipher(link.private_key, envelope.key);
    sealed = await unseal(key, envelope, id);
  } catch { return log(`${site}: 远程命令 ${id} 无法解密，已忽略`); }
  let response;
  try {
    // An external member may only redeem an invite this way; external_gateway.mjs answers it and nothing else runs.
    if (is_external_request(sealed)) ({ response } = await answer_external(home, { machine_id: link.id, link, on_change: () => sync_remote_launches(home) }, id, sealed));
    else {
      const { request, device_id } = await open_relay_request(home, id, sealed, link.id);
      claim_relayed_command(home, id, request.sent_at);
      response = DEVICE_ACTIONS.has(request.action) ? await device_command(home, { site, machine_id: link.id, device_id, on_change: () => sync_remote_launches(home) }, request.action, request.payload)
        : await run({ ...relayed_command(site, request.action, request.payload), device: device_id });
      if (!DEVICE_ACTIONS.has(request.action)) audit(home, { event: 'command', action: request.action, route: '', device: device_id, status: response.status });
    }
  }
  catch (error) { response = error.media_refusal || { status: 400, body: { error: error.message, ...(error.need ? { need: error.need } : {}) } }; }
  try { await machine_request(site, link, `/commands/${encodeURIComponent(id)}`, { envelope: await seal(key, response, `${id}:response`) }, { health, home, log }); }
  catch { /* machine_request recorded the failed delivery. */ }
}

/**
 * Wait on every paired site for relayed commands and start each one; resolves once the claims return, with the commands
 * still running in `running` so a slow model list never holds up the next claim. `on_failure` hears a claim that failed,
 * so the caller can wait before retrying while a successful claim is followed at once.
 */
export async function relay_commands(home, { run = run_launch_command, log = () => {}, wait = COMMAND_WAIT_SECONDS, signal, running = new Set(), on_failure = () => {}, skip = new Set(), health } = {}) {
  // Keys are created by the sync, which publishes them; a site without one yet has nothing to claim. A site reached
  // through its live relay channel needs no D1 polling.
  await Promise.all(Object.entries(machine_links(home).sites).filter(([site, link]) => link.private_key && !skip.has(site)).map(async ([site, link]) => {
    let commands;
    try { ({ commands } = await machine_request(site, link, '/commands/claim', { wait }, { timeout: wait * 1000 + COMMAND_REQUEST_MARGIN_MS, signal, health, home, log })); }
    catch { if (!signal?.aborted) on_failure(); return; }
    for (const command of commands) {
      // A pairing removed or replaced while the claim waited ends here, as on the live channel.
      const current = machine_links(home).sites[site];
      if (current?.token !== link.token || current?.private_key?.d !== link.private_key?.d) { log(`${site}: 配对已撤销或更换，忽略远程命令 ${command.id}`); continue; }
      health?.request(site, link.id);
      const task = answer_command(home, site, link, command, { run, log, health }).finally(() => running.delete(task));
      running.add(task);
    }
  }));
  return running;
}
