/** Own the local website and the discussion service it starts; local stop also stops a pre-existing service. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { atomic_json } from './files.mjs';
import { acquire_lock } from './discussion_runner.mjs';
import { assert_shared_home, main as service_main, service_home, service_pid, service_ready, service_stopped_by_user, start_service } from './discussion_service.mjs';
import { detect_python, local_settings } from './discussion_setup.mjs';
import { unlink_machine } from './remote_launch.mjs';
import { tone } from './discussion_tui.mjs';
import { set_owner_protection, signed_site_url, site_fetch } from './entry_client.mjs';
import { t } from './i18n.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const SERVER = fileURLToPath(new URL('../server.py', import.meta.url));
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const START_WAIT_MS = 15000;
// Longer than the discussion service's own stop wait (60 s), which the supervisor waits for while exiting.
const STOP_WAIT_MS = 70000;
const POLL_MS = 200;
// A service that exited without `service stop` (e.g. an old one adopted during an upgrade) is restarted at most this often.
const SERVICE_REVIVE_MS = 10_000;
const CONNECTION_TOKEN_BYTES = 32;
const LOCAL_HELP = t(`用法：codiscuss local open|start|status|stop [--json]
      codiscuss local connect SITE [--setup-key KEY] [--no-open]
      codiscuss local disconnect SITE

connect 把这台电脑绑定到线上网站（只用于外出时中转，网站不存房间、不设账号）：用部署者的一次性绑定令牌登记本机，
  令牌取自 --setup-key，未给出时在本机经 wrangler 直接生成（须是部署网站的电脑且已 wrangler login）；
  之后在电脑本机网页“设置 → 账号 → 添加设备”扫码配对外出设备。自托管 Python 站点则打开连接链接完成接入。
disconnect 撤销该站点的新启动权限（含其他设备经网站转来的启动）；已运行的讨论须另行暂停。
数据保留在服务目录中；重新 connect 会替换该站点的旧连接。
结果摘要写入终端；输出被重定向或加 --json 时 JSON 写入 stdout。
`);

/** Accept an explicit secure website origin; loopback HTTP is available for local deployments. */
export function connection_site(value) {
  const url = new URL(value);
  const local_http = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local_http) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(t('连接站点须为 HTTPS 根地址；本机测试可使用 http://127.0.0.1:端口'));
  }
  return url.origin;
}

/** Save only a token hash, or revoke this site's connection without touching active discussions. */
export function save_site_connection(home, site, token = null) {
  const origin = connection_site(site);
  const release = acquire_lock(join(home, 'connection-lock'));
  try {
    const path = join(home, 'site-connections.json');
    const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { sites: {} };
    if (token) settings.sites[origin] = { token_hash: createHash('sha256').update(token).digest('hex') };
    else { delete settings.sites[origin]; unlink_machine(home, origin); }
    atomic_json(path, settings);
  } finally { release(); }
}

/** Start the local service and open a site-bound connection whose credential stays in the URL fragment. */
async function connect_site(home, site, no_open, setup_key) {
  const origin = connection_site(site);
  const local = await start_local(home);
  // The online website keeps no rooms or accounts: this computer binds itself with the deployer's one-time token.
  const state = await fetch(`${origin}/api/admin`, { redirect: 'error', signal: AbortSignal.timeout(10000) }).then(response => response.json()).catch(() => ({}));
  if (state.devices) {
    await bind_machine(home, origin, setup_key);
    if (!no_open) open_site(signed_site_url(`${local.url}/#settings=devices`, home));
    return { connected: origin, local_url: local.url, url: `${local.url}/#settings=devices`, bound: true };
  }
  const token = randomBytes(CONNECTION_TOKEN_BYTES).toString('hex');
  save_site_connection(home, origin, token);
  const connection = { site: origin, endpoint: local.url, token };
  const url = `${origin}/#codiscuss-connect=${encodeURIComponent(JSON.stringify(connection))}`;
  if (!no_open) open_site(url);
  return { connected: origin, local_url: local.url, url };
}

/**
 * Register this computer with an online website using a one-time setup token, then publish its keys and signed device
 * list. Without a token given, the deploying computer creates one through wrangler, as `codiscuss token` does.
 */
export async function bind_machine(home, origin, setup_key) {
  const { machine_link, sync_remote_launches } = await import('./remote_launch.mjs');
  let key = setup_key;
  if (!key) {
    try { key = (await import('./admin_account.mjs')).create_admin_token().token; }
    catch (error) { throw new Error(t('需要绑定令牌：请在部署网站的电脑上运行 codiscuss token，再执行 codiscuss local connect {value1} --setup-key 令牌（{value2}）', { value1: origin, value2: error.message })); }
  }
  const link = machine_link(home, origin);
  const response = await fetch(`${origin}/api/machines`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...link, setup_key: key }) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || t('绑定失败：HTTP {value1}', { value1: response.status }));
  // From now on this website reaches the local one only as the relay's bridge, never with a browser connection credential.
  (await import('./relay_channel.mjs')).bridge_token(home, origin);
  await sync_remote_launches(home);
  return link.id;
}

/** Read the website supervisor's lock and last startup receipt. */
export function local_status(home = service_home()) {
  const directory = join(home, 'local');
  const pid = service_pid(directory);
  const path = join(directory, 'status.json');
  const status = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const website_running = Boolean(pid && pid === status.pid && status.ready);
  const service = service_pid(home);
  return { ...status, ready: website_running, website_pid: website_running ? status.website_pid : 0,
    website_running, running: website_running && service_ready(home, service), service_pid: service,
    service_error: service ? undefined : status.service_error, pid, home };
}

/** Wait for this Python child to bind, rather than trusting another process on the same port. */
async function wait_website(child, progress, url) {
  for (let waited = 0; waited < START_WAIT_MS; waited += POLL_MS) {
    if (progress.error) throw progress.error;
    if (child.exitCode !== null || child.signalCode) throw new Error(t('本机网站启动失败，请查看 local/website.log（可能端口已占用）'));
    if (progress.ready) {
      const response = await site_fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok && (await response.json()).ok) return;
    }
    await sleep(POLL_MS);
  }
  throw new Error(t('本机网站未在 15 秒内就绪，请查看 local/website.log'));
}

/** Launch the website using the configured Python and explicit package-external database. */
function website_process(home, settings, url) {
  const python = detect_python(settings.python);
  const database = join(home, 'local', 'discuss.sqlite3');
  const child = spawn(python, ['-u', SERVER, '--host', '127.0.0.1', '--port', String(settings.port || 8765),
    '--database', database, '--no-demo', '--local-launch'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DISCUSS_SERVICE_HOME: home, PYTHONDONTWRITEBYTECODE: '1',
      PATH: `${dirname(process.execPath)}${delimiter}${dirname(python)}${delimiter}${process.env.PATH || ''}` } });
  const progress = { ready: false, error: null };
  let recent = '';
  const log = data => {
    // A locked log file (antivirus, indexer) must not take the website down with an uncaught throw.
    try { appendFileSync(join(home, 'local', 'website.log'), data); } catch {}
    recent = (recent + data.toString()).slice(-4096);
    if (recent.includes(`AI CoDiscuss ready at ${url}`)) progress.ready = true;
  };
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  child.on('error', error => { progress.error = error; });
  return { child, progress, database };
}

/** Stop an owned Python child and release only the service acquired by this supervisor. */
async function close_owned(child, owned_service, home) {
  try {
    if (owned_service?.started && service_pid(home) === owned_service.pid) await service_main(['stop'], () => {});
  } finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const exited = new Promise(done => child.once('exit', done));
      child.kill();
      await exited;
    }
  }
}

let revived_at = 0;

/**
 * Start the service on an explicit request, or again when it exited without `service stop`, so replacement
 * ownership stays local and an adopted service that exits later does not leave every room unattended.
 */
async function requested_service(home, status, owned_service) {
  const path = join(home, 'local', 'start.request');
  if (existsSync(path)) unlinkSync(path);
  else if (service_pid(home) || service_stopped_by_user(home) || Date.now() - revived_at < SERVICE_REVIVE_MS) return owned_service;
  revived_at = Date.now();
  const status_path = join(home, 'local', 'status.json');
  try {
    const service = await start_service(home);
    if (service.started || service.pid !== owned_service?.pid) owned_service = service;
    atomic_json(status_path, { ...status, service_pid: service.pid, service_checked_at: Date.now() });
  } catch (error) {
    atomic_json(status_path, { ...status, service_error: error.message, service_checked_at: Date.now() });
  }
  return owned_service;
}

// The computer owner's taskbar icon, with the management panel where gateway/ is present; hosted accounts (with a
// projects root) have neither.
const PANEL_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'admin_panel.mjs');

/** Whether this is the computer owner's own Windows instance (not a hosted account's, a test's or a second copy's). */
function owner_instance(home, settings) {
  return process.platform === 'win32' && !settings.projects_root && resolve(home) === resolve(homedir(), '.codiscuss');
}

/**
 * Whether the owner's site runs protected: while hosting is on, hosted accounts' processes share this loopback and would
 * otherwise reach the owner's site as its implicit administrator. Sets this process's environment, which the website,
 * the discussion service and every member they start inherit, so they all prove themselves.
 */
function apply_owner_protection(home, settings) {
  if (!owner_instance(home, settings)) return Boolean(process.env.DISCUSS_ENTRY_KEY_FILE);
  const key_file = set_owner_protection(home, settings.hosting === true);
  if (key_file) process.env.DISCUSS_ENTRY_KEY_FILE = key_file; else delete process.env.DISCUSS_ENTRY_KEY_FILE;
  return Boolean(key_file);
}

/** Start the taskbar icon (and panel) in the background on the owner's Windows instance; it keeps running on its own. */
function start_panel_icon(home, settings) {
  // Only the owner's default service directory: a test or a second copy elsewhere must not put up another icon.
  if (!owner_instance(home, settings)) return;
  if (!existsSync(PANEL_SCRIPT)) return;
  const child = spawn(process.execPath, [PANEL_SCRIPT, 'start', '--data', home], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

/** Run one supervisor, recording readiness and handling an explicit local stop request. */
async function supervise(home) {
  assert_shared_home(home);
  // Out of the package folder, with the website and service this starts: Windows will not let npm replace a folder that
  // is any process's working directory (the 共议 launcher starts here from the package).
  process.chdir(resolve(home));
  const directory = join(home, 'local');
  const release = acquire_lock(directory);
  const status_path = join(directory, 'status.json');
  const stop_path = join(directory, 'stop.request');
  const settings = local_settings(home);
  const url = `http://127.0.0.1:${settings.port || 8765}`;
  const status = { pid: process.pid, ready: false, url, version: VERSION, protected: apply_owner_protection(home, settings) };
  if (status.protected) process.env.DISCUSS_ENTRY_PORT = String(settings.port || 8765);
  else delete process.env.DISCUSS_ENTRY_PORT;
  if (existsSync(stop_path)) unlinkSync(stop_path);
  atomic_json(status_path, status);
  let website, owned_service, stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    website = website_process(home, settings, url);
    await wait_website(website.child, website.progress, url);
    owned_service = await start_service(home);
    start_panel_icon(home, settings);
    const ready = { ...status, ready: true, database: website.database, website_pid: website.child.pid };
    atomic_json(status_path, { ...ready, service_pid: owned_service.pid });
    while (!stopped && !existsSync(stop_path) && website.child.exitCode === null && !website.child.signalCode) {
      owned_service = await requested_service(home, ready, owned_service);
      await sleep(POLL_MS);
    }
  } catch (error) { atomic_json(status_path, { ...status, error: error.message }); throw error; }
  finally {
    try { await close_owned(website?.child, owned_service, home); }
    finally {
      if (existsSync(stop_path)) unlinkSync(stop_path);
      release();
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}

/** Start once in the background and return only after the website is ready. */
async function start_local(home) {
  const current = local_status(home);
  const settings = local_settings(home);
  if (current.website_running && current.url !== `http://127.0.0.1:${settings.port || 8765}`) {
    throw new Error(t('网站端口配置已改变；请先 codiscuss local stop，再 codiscuss local open。'));
  }
  if (current.running) return current;
  const directory = join(home, 'local');
  mkdirSync(directory, { recursive: true });
  const requested_at = Date.now();
  if (current.website_running) atomic_json(join(directory, 'start.request'), { requested_at });
  let spawned_pid = 0;
  if (!current.pid) {
    const log = openSync(join(directory, 'supervisor.log'), 'a');
    const child = spawn(process.execPath, [SCRIPT, 'run'], { detached: true, windowsHide: true,
      stdio: ['ignore', log, log], env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
    closeSync(log);
    child.unref();
    spawned_pid = child.pid;
  }
  for (let waited = 0; waited < START_WAIT_MS; waited += POLL_MS) {
    const status = local_status(home);
    if (status.running) return status;
    if (status.service_error && status.service_checked_at >= requested_at) throw new Error(status.service_error);
    if (status.error && (!spawned_pid || JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8')).pid === spawned_pid)) throw new Error(status.error);
    await sleep(POLL_MS);
  }
  throw new Error(t('本机启动未完成，请查看 {value1}', { value1: join(directory, 'supervisor.log') }));
}

/** Explain why a running website must restart before this installation's version or port takes effect. */
export function restart_reason(home = service_home()) {
  const current = local_status(home);
  if (!current.website_running) return null;
  const settings = local_settings(home);
  const url = `http://127.0.0.1:${settings.port || 8765}`;
  if (current.url !== url) return t('本机网站正在 {value1} 运行，端口配置已改为 {value2}', { value1: current.url, value2: url });
  // A website started with the retired remote entry is restarted without it.
  if (current.remote_port) return t('本机网站仍开着已停用的远程入口');
  if (owner_instance(home, settings) && Boolean(current.protected) !== (settings.hosting === true)) {
    return settings.hosting === true ? t('托管已开启，本机网站需要以受保护方式重启') : t('托管已关闭，本机网站需要取消保护后重启');
  }
  if (current.version !== VERSION) return t('本机网站正在运行{value1}，当前安装为 {value2}', { value1: current.version ? t('版本 {value1}', { value1: current.version }) : t('未记录版本的旧程序'), value2: VERSION });
  return null;
}

/** Stop the supervisor and any discussion service, retaining the database and user configuration. */
async function stop_local(home) {
  if (local_status(home).pid) {
    atomic_json(join(home, 'local', 'stop.request'), { requested_at: Date.now() });
    for (let waited = 0; waited < STOP_WAIT_MS && local_status(home).pid; waited += POLL_MS) await sleep(POLL_MS);
    if (local_status(home).pid) throw new Error(t('本机服务尚未停止，请查看 local/supervisor.log'));
  }
  if (service_pid(home)) await service_main(['stop'], () => {});
  return local_status(home);
}

/** Open the supervisor's loopback URL or a website explicitly authorized by local connect. */
function open_site(url) {
  const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  const child = spawn(command, args, { detached: true, windowsHide: true, stdio: 'ignore' });
  child.on('error', error => process.stderr.write(t(`无法打开浏览器：{value1}；请访问 {value2}
`, { value1: error.message, value2: url })));
  child.unref();
}

/** Manage local website lifecycle without changing discussion launch semantics. */
/** Print a readable result for people; machine output stays on stdout only when redirected or with --json. */
function local_summary(command, result, opened) {
  const site = tone.cyan(result.url || result.local_url || '');
  const background = tone.dim(t('网站与讨论服务在后台运行，关闭此终端不影响；停止运行 codiscuss local stop'));
  const lines = {
    open: [t('本机网站已就绪：{value1}{value2}', { value1: site, value2: opened ? t('（已在浏览器打开）') : '' }), background],
    start: [t('本机网站已就绪：{value1}（未打开浏览器，可直接访问此地址）', { value1: site }), background],
    status: result.running ? [t('本机网站运行中：{value1}', { value1: site })]
      : result.website_running ? [t('本机网站运行中：{value1}，但讨论服务未运行；运行 codiscuss local open 恢复', { value1: site })]
        : [t('本机网站未运行；运行 codiscuss local open 启动')],
    stop: [t('本机网站与讨论服务已停止；数据已保留，运行 codiscuss local open 重新启动')],
    connect: [t('已连接 {value1}；本机网站 {value2}', { value1: result.connected, value2: tone.cyan(result.local_url || '') }),
      opened ? t('已在浏览器打开连接链接，请在该页面完成接入；连接链接不要转发') : t('请在浏览器打开连接链接完成接入，链接不要转发：{value1}', { value1: result.url })],
    disconnect: [t('已撤销 {value1} 的本机启动权限；正在运行的讨论需在进度看板暂停', { value1: result.disconnected })],
  }[command];
  process.stderr.write(`${lines.join('\n')}\n`);
}

/**
 * Manage local website lifecycle without changing discussion launch semantics.
 * Without an output callback, people get a summary on stderr and scripts get JSON when stdout is redirected or --json is given.
 */
export async function local_main(args, output) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    'no-open': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, 'setup-key': { type: 'string' },
  } });
  const [command = 'open', site] = positionals;
  const home = service_home();
  if (values.help || command === 'help') return process.stdout.write(LOCAL_HELP);
  assert_shared_home(home);
  const report = (result, opened) => {
    if (output) return output(result);
    local_summary(command, result, opened);
    if (values.json || !process.stdout.isTTY) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  };
  if (['connect', 'disconnect'].includes(command)) {
    if (positionals.length !== 2 || (values['no-open'] && command !== 'connect')) throw new Error(LOCAL_HELP);
    const origin = connection_site(site);
    const result = command === 'connect' ? await connect_site(home, origin, values['no-open'], values['setup-key'])
      : (save_site_connection(home, origin), { disconnected: origin });
    report(result, command === 'connect' && !values['no-open']);
    return result;
  }
  if (positionals.length > 1 || values['no-open'] || !['open', 'start', 'status', 'stop'].includes(command)) throw new Error(LOCAL_HELP);
  const result = command === 'status' ? local_status(home) : command === 'stop' ? await stop_local(home) : await start_local(home);
  if (command === 'open') open_site(signed_site_url(result.url, home));
  report(result, command === 'open');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const operation = process.argv[2] === 'run' ? supervise(service_home()) : local_main(process.argv.slice(2));
  operation.catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
