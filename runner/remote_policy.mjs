/**
 * What another device may ask this computer to do. Folders stay inside the saved projects (which only this computer
 * can widen), software locations, tool approvals and full access are set only here, and each relayed command runs once
 * within a short time window. Enforced in this process, never by the website or the page.
 */
import { existsSync, opendirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

const DIRECTORY_PAGE_SIZE = 200;
// Stop reading a huge folder after this many entries; the listing says it was cut short.
const DIRECTORY_SCAN_LIMIT = 5000;
// A relayed command older or newer than this is refused; its id is remembered for twice as long.
export const COMMAND_MAX_AGE_MS = 10 * 60 * 1000;
const COMMANDS_FILE = 'relay-commands.json';
// Fields naming a program location: another device may only repeat what this computer already saved.
const SOFTWARE_FIELDS = ['executable', 'ipc_directory'];
// Actions that repair this computer's own software setup: never from another device.
const LOCAL_ONLY_ACTIONS = new Set(['room-config']);
// A private, loopback or link-local host: another device may not make this computer contact one by joining an invite.
const PRIVATE_HOST = /^(localhost|.*\.localhost|127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[(::1?|f[cd][0-9a-f]*:.*|fe80:.*)\]$)/i;
// Commands that put a member to work in a room with the access they name.
const WRITE_COMMANDS = new Set(['start', 'room-member', 'room-member-access', 'room-restore', 'room-fork']);

/** True when `target` is `root` or lies inside it; Windows compares without case. */
function inside(root, target) {
  const path = relative(root, target);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

/** Reject network shares, device names, stream suffixes and relative paths before touching the disk. */
function plain_absolute(path) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return false;
  // \\server\share and \\?\ or \\.\ device paths would make Windows contact other machines or raw devices.
  if (/^[\\/]{2}/.test(path)) return false;
  if (process.platform === 'win32' && (path.indexOf(':', 2) >= 0 || !/^[A-Za-z]:[\\/]/.test(path))) return false;
  return isAbsolute(path);
}

/** The real folders other devices may work in: the saved projects that still exist here. */
export function remote_roots(projects) {
  const roots = [];
  for (const project of projects || []) {
    try {
      const real = realpathSync(project.path);
      if (statSync(real).isDirectory()) roots.push({ name: project.name, path: real });
    } catch { /* A project moved away grants nothing. */ }
  }
  return roots;
}

/**
 * Resolve a folder another device named, through links, and require it to sit inside a saved project and outside this
 * service's own directory. Returns the real path.
 */
export function remote_directory(path, { roots, home }) {
  // Say why and exactly how to allow it: the device asking cannot change the list itself (Design_远程访问安全.md).
  // The page shows it in its own language from the template; the message itself follows this computer's language.
  const template = '出于安全考虑，手机、平板等其他设备不能新增这台电脑“常用项目”以外的目录，「{path}」不在其中，所以没有执行。房间和分组里已有的目录仍可使用或移除；要新增这个路径，请回到这台电脑上打开共议网页：在“新建房间”的项目目录里填入它，点路径右侧的“加入常用项目”，之后其他设备就能直接选它；也可以加入它的上级目录。';
  const params = { path: typeof path === 'string' ? path : '' };
  const refused = Object.assign(new Error(t(template, params)), { error_text: { template, params } });
  if (!plain_absolute(path)) throw refused;
  let real;
  try { real = realpathSync(path); } catch { throw refused; }
  if (!plain_absolute(real) || !statSync(real).isDirectory()) throw refused;
  if (!roots.some(root => inside(root.path, real))) throw refused;
  let service;
  try { service = realpathSync(home); } catch { service = home; }
  if (inside(service, real)) throw refused;
  return real;
}

/** Whether two folder paths name the same folder as written; Windows compares without case or separator style. */
function same_directory(left, right) {
  const key = path => {
    const text = String(path).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? text.replace(/\//g, '\\').toLowerCase() : text;
  };
  return typeof left === 'string' && typeof right === 'string' && key(left) === key(right);
}

/**
 * Require each folder another device names to be inside a saved project, unless it is one of `kept`: folders this
 * computer already holds for the room or group, which may stay in use or be removed but never be added to from afar.
 */
export function guard_remote_directories(paths, { projects, home, kept = [] }) {
  const roots = remote_roots(projects);
  for (const path of paths || []) {
    if (!kept.some(item => same_directory(item, path))) remote_directory(path, { roots, home });
  }
}

/** Whether another device may see what was made in a folder: it still exists here, inside a saved project. */
export function remote_allows(path, options) {
  try { remote_directory(path, options); return true; } catch { return false; }
}

/** Visit every value under `value`, calling `visit(key, item)` for each object property. */
function walk(value, visit) {
  if (Array.isArray(value)) return value.forEach(item => walk(item, visit));
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    visit(key, item);
    walk(item, visit);
  }
}

/**
 * Refuse a relayed request that would reach past what this computer granted: a folder outside the saved projects,
 * a program location not already saved here, or 全放开 saved as a default. A device reaches this point only unlocked
 * by its passkey that day (or, lacking passkey support, paired at this computer), so a room may be given any level.
 */
export function guard_remote_request(command, input, { projects, participants, home, kept = [] }) {
  if (LOCAL_ONLY_ACTIONS.has(command)) throw new Error('此操作只能在这台电脑上执行');
  if (!input || typeof input !== 'object') return;
  if (['image-generate', 'video-generate', 'media-job'].includes(command) && (input.access_file || input._moss_owner))
    throw new Error(t('媒体生成须使用房间控制凭据'));
  const roots = remote_roots(projects);
  const saved = Object.values(participants || {});
  const known = Object.fromEntries(SOFTWARE_FIELDS.map(field => [field, new Set(saved.map(profile => profile[field]).filter(Boolean))]));
  walk(input, (key, value) => {
    if (['cwd', 'read_directory'].includes(key) && value) guard_remote_directories([value], { projects, home, kept });
    else if (['extra_directories', 'read_directories'].includes(key) && Array.isArray(value))
      guard_remote_directories(value.map(item => typeof item === 'string' ? item : item?.path), { projects, home, kept });
    else if (SOFTWARE_FIELDS.includes(key) && value && !known[key].has(value)) throw new Error(`其他设备不能更改软件位置（${key}），请在电脑上设置`);
    // 全放开 may be given to a room's member; it never becomes a saved default from afar.
    else if (key === 'project_access' && value === 'full' && !WRITE_COMMANDS.has(command)) throw new Error('“全放开”不能从其他设备存为默认设置');
    // `own` comes only from taking over a session on this computer; it may write, so another device cannot claim it.
    else if (key === 'project_access' && value === 'own') throw new Error('沿用原会话权限（own）只能在电脑上接管会话时产生');
  });
  // Joining a room on another computer from afar contacts only a public HTTPS site, never this computer's own network.
  if (command === 'invited-join') remote_invite_site(input);
  // A saved project only widens what other devices reach, so a new or moved one must already lie inside the old ones.
  if (command === 'projects' && Array.isArray(input.projects)) {
    const existing = new Map((projects || []).map(project => [project.id, project.path]));
    for (const project of input.projects) {
      if (existing.get(project?.id) !== project?.path) remote_directory(project?.path, { roots, home });
    }
  }
}

/** The site an invite joined from another device names (link origin, else `site`): public HTTPS only. */
function remote_invite_site({ invite, site }) {
  const text = String(invite || '').trim();
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : String(site || '')); } catch { url = null; }
  if (!url || url.protocol !== 'https:' || url.username || url.password || PRIVATE_HOST.test(url.hostname)) {
    throw new Error('其他设备只能加入公网 HTTPS 线上站点发来的邀请');
  }
}

/**
 * List the sub-folders another device may browse: the saved projects at the top, then folders inside them, one page
 * at a time. Only folder names are returned, never file names or contents.
 */
export function list_remote_directories({ path = '', offset = 0 } = {}, { projects, home }) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('目录分页位置无效');
  const roots = remote_roots(projects);
  if (!path) return { path: '', parent: null, entries: roots.map(root => ({ name: root.name, path: root.path })), next_offset: null, truncated: false };
  const folder = remote_directory(path, { roots, home });
  const names = [];
  let scanned = 0, truncated = false;
  const directory = opendirSync(folder);
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (++scanned > DIRECTORY_SCAN_LIMIT) { truncated = true; break; }
      // Links are not followed, so browsing never leaves the granted folders.
      if (entry.isDirectory()) names.push(entry.name);
    }
  } finally { directory.closeSync(); }
  names.sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true }));
  const page = names.slice(offset, offset + DIRECTORY_PAGE_SIZE);
  const parent = roots.some(root => relative(root.path, folder) === '') ? '' : dirname(folder);
  return { path: folder, parent, entries: page.map(name => ({ name, path: join(folder, name) })),
    next_offset: offset + page.length < names.length ? offset + page.length : null, truncated };
}

/**
 * Accept a relayed command id once: it must carry a send time within the window, and an id already run inside the
 * window is refused. Ids are kept on disk so a restart does not reopen the window.
 */
export function claim_relayed_command(home, id, sent_at, now = Date.now()) {
  if (typeof id !== 'string' || !id) throw new Error('远程命令缺少编号');
  if (!Number.isFinite(sent_at) || Math.abs(now - sent_at) > COMMAND_MAX_AGE_MS) {
    throw new Error('远程命令已过期或设备时间偏差过大，请核对手机时间后重试');
  }
  const path = join(home, COMMANDS_FILE);
  let seen = {};
  try { if (existsSync(path)) seen = JSON.parse(readFileSync(path, 'utf8')).ids || {}; } catch { seen = {}; }
  if (seen[id]) throw new Error('远程命令已执行过，不再重复执行');
  const kept = Object.fromEntries(Object.entries(seen).filter(([, time]) => now - time <= 2 * COMMAND_MAX_AGE_MS));
  kept[id] = now;
  atomic_json(path, { ids: kept });
}
