/** Access to the same on-disk cache the Python CLI uses, without passing credentials in process arguments. */
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detect_python, website_python } from './discussion_setup.mjs';
import { t } from './i18n.mjs';

const worker = fileURLToPath(new URL('./attachment_cache.py', import.meta.url));
const WORKER_LIMIT_MS = 20 * 60_000;
const MANAGE_LIMIT_MS = 60_000;
const CACHE_LIMIT_BYTES = 20 * 1024 ** 3;
const SOCKET_TIMEOUT_SECONDS = 60;
export const ATTACHMENT_MAX_BYTES = 2 * 1024 ** 3;
export const CACHE_HEARTBEAT_MS = 60_000;
let python;

const cache_home = config => config.api_home || process.env.DISCUSS_SERVICE_HOME || join(homedir(), '.codiscuss');

export function create_cache_lease(config, lease) {
  if (!/^[a-f0-9]{32}$/.test(lease)) throw new Error(t('附件缓存目录不可用'));
  const home = cache_home(config);
  mkdirSync(home, { recursive: true });
  const root = join(realpathSync(home), 'attachment-cache');
  const key = path => process.platform === 'win32' ? path.toLowerCase() : path;
  mkdirSync(root, { mode: 0o700, recursive: true });
  if (key(realpathSync(root)) !== key(root)) throw new Error(t('附件缓存目录不可用'));
  const directory = join(root, '.leases');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (key(realpathSync(directory)) !== key(directory)) throw new Error(t('附件缓存目录不可用'));
  const path = join(directory, lease);
  try { writeFileSync(path, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST' || key(realpathSync(path)) !== key(path)) throw error; }
  return { lease, path };
}

export function touch_cache_lease({ path }) {
  const time = new Date();
  utimesSync(path, time, time);
}

export function drop_cache_lease({ path }) {
  try { unlinkSync(path); } catch { /* The eviction process treats absent or expired markers as inactive. */ }
}

function cache_worker(request, timeout, executable) {
  return new Promise((done, fail) => {
    const child = spawn(executable, [worker], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...(request.home ? { DISCUSS_SERVICE_HOME: request.home } : {}) } });
    // An executable that cannot start emits close without exit, so clear the deadline on close.
    const deadline = setTimeout(() => child.kill(), timeout).unref();
    const invalid = () => new Error(t('附件缓存写入失败，请稍后重试'));
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 8192) child.kill();
    });
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.once('close', status => {
      clearTimeout(deadline);
      if (status !== 0) return fail(invalid());
      try {
        const result = JSON.parse(stdout);
        if (result.error) return fail(Object.assign(new Error(t(result.error)), {
          http_status: result.http_status, cache_rejected: result.cache_rejected === true,
        }));
        return done(result);
      } catch { return fail(invalid()); }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/** Strictly bound worker output. Fetching file bytes and eviction both happen in the shared cache implementation. */
export async function download_cached_attachment(config, file, lease) {
  const object = file.storage === 'object';
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > (object ? ATTACHMENT_MAX_BYTES : CACHE_LIMIT_BYTES)) {
    throw Object.assign(new Error(object ? t('单个附件不能超过 2 GiB') : t('附件缓存空间不足，正在使用的附件不会清理')),
      { cache_rejected: true });
  }
  const home = cache_home(config);
  const executable = website_python(config.api_home);
  const result = await cache_worker({ home, site: config.site, room: config.room, id: file.id, metadata: file,
    token: config.token, timeout: SOCKET_TIMEOUT_SECONDS, lease }, WORKER_LIMIT_MS, executable).catch(error => {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    throw new Error(t('唤醒前自动下载附件失败：无法启动 Python 3.10+（{path}）。本机可运行 codiscuss setup --python PATH 指定路径；隔离的托管账号请由管理员在管理面板“概览 → 程序副本”安装或同步 Python。', { path: executable }), { cause: error });
  });
  if (typeof result.path !== 'string' || result.cached !== true || result.size !== file.size
      || dirname(result.path) !== join(realpathSync(home), 'attachment-cache', file.id)) throw new Error(t('附件缓存写入失败，请稍后重试'));
  return result;
}

/** Read usage or clear inactive entries in the cache belonging to this OS identity. */
export function manage_attachment_cache(home, clear = false, python_path = '') {
  if (!lstatSync(join(home, 'attachment-cache'), { throwIfNoEntry: false })) {
    return { bytes: 0, files: 0, limit_bytes: CACHE_LIMIT_BYTES, ...(clear ? { freed_bytes: 0, cleared: 0, skipped: 0, failed: 0 } : {}) };
  }
  return cache_worker({ home, action: clear ? 'clear' : 'inspect' }, MANAGE_LIMIT_MS, python_path || (python ||= detect_python()));
}
