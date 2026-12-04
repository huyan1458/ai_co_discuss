/**
 * `codiscuss admin`: every operation of the management panel from a command line (for instance over SSH), through the
 * running panel's own interface, so a command does exactly what the same click does.
 *
 * It opens the panel the way the taskbar icon does, with the key in the owner's service directory
 * (`admin-panel.json`, readable by the owner only), so only the computer's owner can use it. Browser windows the panel
 * opens appear in the owner's desktop session, not in this terminal. Steps that need administrator rights run in this
 * command when it already has them (an elevated terminal, an administrator's SSH session), through the panel's own
 * operations; otherwise the panel asks on the desktop.
 *
 * Starting, stopping, restarting and updating work without the panel running: `start` launches everything in the owner's
 * desktop session (from an SSH session, through a one-time scheduled task that runs there), so the taskbar icon appears
 * and nothing ends when the SSH connection closes; `stop` ends the panel with its icon, the entry, the tunnel and the
 * owner's service, keeping every setting, so the next `start` brings back what was running.
 */
import { checked_limit, checked_quota, checked_retention, checked_threshold } from './attachment_policy.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { data_home, entry_settings, entry_status, stop_entry } from '../gateway/gateway.mjs';
import { local_status } from './discussion_local.mjs';
import { relay_health_text } from './relay_health_text.mjs';
import { stop_tunnel } from './hosting_tunnel.mjs';
import { launcher_path } from './launcher.mjs';
import { running_elevated } from './os_users.mjs';
import { resolve_locale, t } from './i18n.mjs';

const STATE_FILE = 'admin-panel.json';
const OWNER = 'owner';
// What needs administrator rights (creating or removing an account's Windows user, which registers its instance task).
const ELEVATED_PATHS = /^(accounts\/[^/]+\/os-user(\/remove)?|drives\/restrict)$/;
const LOGIN_WAIT_MS = 60_000, UPDATE_WAIT_MS = 10 * 60_000, START_WAIT_MS = 90_000, POLL_MS = 1500;
const RUNNER = dirname(fileURLToPath(import.meta.url));
const DESKTOP_TASK = 'CoDiscuss start (one time)';

export const HELP = t(`用法：codiscuss admin <命令> [参数]（与管理面板的操作一一对应；除启动与退出外，需管理面板正在运行）
需要管理员权限的步骤（建或删 Windows 用户），在管理员终端或管理员的 SSH 会话里直接执行；否则在电脑桌面上弹出确认。

启动与退出（不需要面板在运行）
  start                                    启动共议：服务、管理面板与任务栏图标、登录入口与隧道（在桌面会话里启动）
  stop                                     彻底退出：管理面板与图标、登录入口、隧道、共议服务；托管账号的实例照常运行
  restart                                  stop 后 start
  update [check|versions|<版本>]           检查更新；versions 列出可安装的版本（最近 10 个）；不带参数安装最新版，带版本号（如 0.5.65）安装该版本，可用于退回旧版（面板未运行时先启动）并等待每一步结果

本机
  status [--full]                          概览：服务、LibreOffice 安装状态、中转状态、自托管站点版本比对、开机自启、登录入口、托管账号；--full 输出面板的完整状态
  service start|stop|restart               只启停共议服务（网站与讨论服务）
  autostart on|off                         登录 Windows 时自动启动
  hosting on|off                           开关托管服务并重启本机网站（仅 Windows）

管理员入口
  site status                              本地网页地址与线上网站地址
  site connect <接入码|线上网站地址> [绑定令牌]     绑定自建中转（管理员外出、邀请外部专家用）；在部署该网站的电脑上只填线上网站地址即可
  site disconnect                          解绑自建中转，已配对的设备不能再连到这台电脑
  site origins [list|add <url> [--subdomains]|remove <url>] 管理其他访问地址；仅撤销失去覆盖的设备
  site region [地区]                       查看或设置中转地区（auto、apac、apac-ne、apac-se、wnam、enam、weur、eeur、oc、sam、afr、me）
  site network [--since TIME] [--until TIME] [--by 10m|1h]  网络异常与分段耗时报告
  site reconnect                           立即重连已绑定的自建中转

登录入口与访问方式（需打开托管管理）
  entry start|stop                         启动或停止登录入口
  entry open|close relay|tunnel            开启或关闭访问方式：自建中转 | Cloudflare 隧道，两种可同时开启
  entry join <接入码>                       用接入码绑定自建中转并开启托管账号入口
  entry code [--config <wrangler.jsonc>] [--site <地址>]   在部署线上站点的电脑上生成接入码（不填用上次的）
  entry tunnel <域名> [隧道名]              设置 Cloudflare 隧道，输出授权链接；域名须已托管在 Cloudflare
  entry tunnel reconnect                   重新连接隧道，保留登录会话
  entry tunnel status                      查看 Cloudflare 隧道设置的进度
  runtime sync                             同步隔离账号的程序副本
  drives restrict                          只允许隔离账号用系统盘：其他固定磁盘对它们的 Windows 用户拒绝访问（需管理员权限，之后重启它们的实例）

托管账号
  account list
  account add <名> [--no-isolate] [--no-start]   创建、隔离、初始化 AI 环境、开启入口保护、启动；输出一次性密码。
                                           中途失败时解决后重新执行同一命令，从缺少的步骤接着做
  account start|stop|disable|enable|remove|password <名>
  account isolate|unisolate|protect|unprotect <名>

命令行登录（目标 owner 为管理员自己，否则为托管账号名）
  login status <目标>                       各程序的登录状态，以及每个程序可用的登录方式
  login set <目标> <claude|codex> <方式> --set 字段=值 ...   如 login set alice claude setup_token --set token=sk-ant-oat01-…
  login start <目标> <程序> <方式>          浏览器登录：输出链接，之后用 login submit 提交授权码或回调地址
  login submit <作业> <文本>  /  login progress <作业>  /  login cancel <作业>
  logout <目标> <程序>

API 密钥、技能、工作流、系统提示词（目标同上）
  key list <目标>  /  key add <目标> --base-url <地址> --key-file <文件|->  /  key remove <目标> <编号>
  key show <目标> <编号>  /  key edit <目标> <编号> [--base-url <地址>] [--key-file <文件|->]
  请从文件读取密钥，或用 --key-file - 从标准输入读取，避免在命令行中写入明文。
  skill library  /  skill import <文件夹或.zip>  /  skill delete <名>
  skill list <目标>  /  skill install <目标> <名>...  /  skill remove <目标> <名>...
  workflow list <目标>  /  workflow install <目标>  /  workflow update <目标>
  prompt get <账号>  /  prompt set <账号> --file <文件>   托管账号的系统提示词（管理员本人的成员用 codiscuss launch prompts）
  prompt default get  /  prompt default set --file <文件>             新托管账号的默认系统提示词

结果以 JSON 输出。--data 指定管理员服务目录（默认 ~/.codiscuss）。
`) + t('  room-links A    查看父子房间') + '\n' + t('  storage [clean | repair [logs --confirm]]  查看用量、安全清理或深度修理日志') + '\n'
  + t('  quota-usage [--weeks N]  查看订阅利用情况') + '\n'
  + t('  storage attachment-limit [MiB]  查看或调整单个附件上限') + '\n'
  + t('  storage analyze  让 MOSS 盘点共议占用') + '\n'
  + t('  storage cache [clear] [--account NAME]  查看附件缓存或清理未使用的本机副本') + '\n'
  + t('  notify groups CHANNEL；notify group-enable|group-disable|group-clear-pending CHANNEL CHAT_ID  管理 MOSS 群窗口') + '\n'
  + t('托管账号请使用管理员云空间；独立存储须使用独立的存储桶和 Key') + '\n'
  + '  storage object --provider s3 --url HTTPS_URL --region REGION --bucket BUCKET --key-file JSON_FILE [--account NAME]\n'
  + t('  storage object [--account NAME] [[--url URL --key-file FILE|- | --use-admin] [--retention-days N] [--quota-mib N] [--threshold-mib N] | --test | --clear]  管理云空间') + '\n'
  + t('  storage object [list | link ID | delete ID [--purge]] [--account NAME]  查看、下载或删除云空间文件') + '\n'
  + t('  storage object [trash | restore ID [--folder]] [--account NAME]  列出回收站或还原，删除默认进回收站') + '\n'
  + t('  storage object [share ID [--days N] | shares ID | revoke-share ID SHARE_ID] [--account NAME]  管理云空间分享链接') + '\n'
  + t('    大附件保留 1–90 天（默认 7 天），空间上限默认 10240 MiB，走云空间门槛默认 20 MiB 且不超过附件上限') + '\n'
  + t('  storage attachments [ROOM [clear ID... --confirm]]  按房间查看附件占用、列出某房间附件或清理所选附件原件') + '\n'
  + t('  storage attachments clear-batch --file FILE --confirm  按 JSON 中的 rooms、room_id 和 ids 批量清理附件原件') + '\n'
  + t('  account add <名> --project-data-root <目录>   将新账号的项目、工作区和成员草稿放在指定目录') + '\n'
  + t('  account migrate-data <名> --project-data-root <目录>   停止实例并迁移项目数据') + '\n'
  + t('  account migration-backups <名>   查看各迁移备份的位置与字节数') + '\n'
  + t('  account release-backup <名> <迁移编号> <目录类别> --confirm   停止实例并释放指定备份') + '\n'
  + t('  skill install <目标> --group <组名>  安装该组官方随包技能') + '\n'
  + t('  skill official  查看官方随包技能；skill install <目标> <名>... [--source official|library]  安装或更新，同名时需指定来源') + '\n'
  + t('  shell <账号>  在管理面板的 Windows 桌面会话打开隔离托管账号的终端') + '\n';

/** A client of the running panel: enters with the owner key and keeps the session for the requests that follow. */
export async function panel_client(data) {
  let state;
  try { state = JSON.parse(readFileSync(join(data, STATE_FILE), 'utf8')); } catch { state = null; }
  if (!state?.port || !state?.key) throw new Error(t('管理面板没有在运行：在这台电脑的桌面上运行 codiscuss panel open，或从任务栏图标打开'));
  const origin = `http://127.0.0.1:${state.port}`;
  let entered;
  try { entered = await fetch(`${origin}/enter?key=${state.key}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }); }
  catch { throw new Error(t('管理面板没有响应：在这台电脑的桌面上运行 codiscuss panel open')); }
  const cookie = (entered.headers.get('set-cookie') || '').split(';')[0];
  if (entered.status !== 302 || !cookie) throw new Error(t('管理面板拒绝了钥匙（面板可能刚重启）：稍后重试'));
  return async function call(path, body) {
    const init = { headers: { cookie }, signal: AbortSignal.timeout(15 * 60_000) };
    if (body !== undefined) Object.assign(init, { method: 'POST', body: JSON.stringify(body),
      headers: { cookie, origin, 'x-codiscuss-panel': '1', 'content-type': 'application/json' } });
    const response = await fetch(`${origin}/api/${path}`, init);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = (result.error_text ? t(result.error_text.template, result.error_text.params) : result.error)
        || t('管理面板返回 {value1}', { value1: response.status });
      throw Object.assign(new Error(message), typeof result.code === 'string' ? { code: result.code } : {});
    }
    return result;
  };
}

const wait = ms => new Promise(done => setTimeout(done, ms));
const need = (value, usage) => { if (!value) throw new Error(t('缺少参数：{value1}', { value1: usage })); return value; };
const is_owner = target => target === OWNER;

/**
 * Create an account the way the panel's wizard does, step by step. Run again for an account that exists, it goes on
 * from the first step missing; the password is reported once created, even if a later step fails.
 */
async function add_account(call, name, { isolate, start, project_data_root }) {
  const steps = [];
  const existing = (await call('state')).accounts?.find(item => item.name === name);
  if (existing && project_data_root && (!existing.project_data_root || relative(existing.project_data_root, project_data_root))) {
    throw new Error(t('已有账号使用不同的数据目录，请用 account migrate-data 显式迁移。'));
  }
  let password = '';
  if (existing) steps.push(t('账号已存在，从缺少的步骤接着做（密码不变；需要新密码用 account password）'));
  else { password = (await call('accounts', { name, ...(project_data_root ? { project_data_root } : {}) })).password; steps.push(t('已创建账号与文件夹')); }
  const report = extra => ({ name, ...(password ? { password } : {}), steps, ...extra });
  try {
    if (isolate && !existing?.os_user) {
      await call(`accounts/${name}/os-user`, {});
      steps.push(running_elevated() ? t('已创建独立的 Windows 用户') : t('已创建独立的 Windows 用户（电脑上的管理员确认已通过）'));
    }
    if (isolate) {
      const state = await call('state');
      if (!state.clis?.app || !state.clis?.python) { await call('clis/install', {}); steps.push(t('已安装隔离账号的程序副本')); }
    }
    await call(`accounts/${name}/env/init`, {});
    steps.push(isolate ? t('已初始化 AI 环境') : t('已安装随包工作流'));
    if (process.platform === 'win32' && !existing?.protected) { await call(`accounts/${name}/protect`, { on: true }); steps.push(t('已开启入口保护')); }
    if (start && !existing?.running) { await call(`accounts/${name}/start`, {}); steps.push(t('已启动实例')); }
  } catch (error) {
    const rights = /管理员权限/.test(error.message) ? t('在管理员终端或管理员的 SSH 会话里执行，或在电脑桌面上确认提权，') : '';
    return report({ failed: error.message, next: t('{value1}解决后重新执行 codiscuss admin account add {value2}，会从这一步接着做', { value1: rights, value2: name }) });
  }
  return report({});
}

const ACCOUNT_ACTIONS = { start: 'start', stop: 'stop', disable: 'disable', enable: 'enable', remove: 'remove', password: 'password',
  isolate: 'os-user', unisolate: 'os-user/remove' };

async function account_command(call, [action, name, id, kind], values) {
  if (action === 'list') return (await call('state')).accounts;
  need(name, t('account {value1} <名>', { value1: action }));
  if (action === 'add') return add_account(call, name, { isolate: !values['no-isolate'], start: !values['no-start'], project_data_root: values['project-data-root'] });
  if (action === 'migrate-data') return call(`accounts/${name}/migrate-data`, { project_data_root: need(values['project-data-root'], '--project-data-root') });
  if (action === 'migration-backups') return call(`accounts/${name}/migration-backups`);
  if (action === 'release-backup') return call(`accounts/${name}/release-backup`, { id, kind, confirm: values.confirm === true });
  if (action === 'protect' || action === 'unprotect') return call(`accounts/${name}/protect`, { on: action === 'protect' });
  if (!ACCOUNT_ACTIONS[action]) throw new Error(HELP);
  return call(`accounts/${name}/${ACCOUNT_ACTIONS[action]}`, {});
}

/** Start a browser sign-in and wait until its link (or its end) is there. */
async function start_login(call, target, cli, method) {
  const { id } = await call(`logins/${target}/${cli}/start`, { method });
  for (let waited = 0; waited < LOGIN_WAIT_MS; waited += POLL_MS) {
    await wait(POLL_MS);
    const progress = await call(`login-jobs/${id}`);
    if (progress.link || progress.ended) return { job: id, ...progress };
  }
  return { job: id, link: '', note: t('一分钟内没有出现登录链接，可用 login progress 继续查看') };
}

async function login_command(call, [action, ...rest], values) {
  const target = (name) => (is_owner(name) ? '_' : need(name, t('目标')));
  if (action === 'status') {
    const [status, state] = await Promise.all([call(`logins/${target(rest[0])}`), call('state')]);
    return { status, methods: login_methods(state.login_methods) };
  }
  if (action === 'set') {
    const [who, cli, method] = rest;
    const fields = Object.fromEntries((values.set || []).map(pair => { const at = pair.indexOf('='); return [pair.slice(0, at), pair.slice(at + 1)]; }));
    return call(`logins/${target(who)}/${need(cli, t('程序'))}/apply`, { method: need(method, t('方式')), ...fields });
  }
  if (action === 'start') return start_login(call, target(rest[0]), need(rest[1], t('程序')), need(rest[2], t('方式')));
  if (action === 'submit') return call(`login-jobs/${need(rest[0], t('作业'))}/submit`, { text: need(rest.slice(1).join(' '), t('文本')) });
  if (action === 'progress') return call(`login-jobs/${need(rest[0], t('作业'))}`);
  if (action === 'cancel') return call(`login-jobs/${need(rest[0], t('作业'))}/cancel`, {});
  throw new Error(HELP);
}

/** The ways each program signs in, as `login set` (filled-in fields) or `login start` (in a browser) takes them. */
function login_methods(methods = {}) {
  return Object.fromEntries(Object.entries(methods).map(([cli, list]) => [cli, list.map(item => (item.interactive
    ? t('{value1}：{value2}（login start <目标> {value3} {value4}）', { value1: item.key, value2: item.label, value3: cli, value4: item.key })
    : t('{value1}：{value2}（login set <目标> {value3} {value4} {value5}）', { value1: item.key, value2: item.label, value3: cli, value4: item.key, value5: (item.fields || []).map(field => `--set ${field}=…`).join(' ') })))]));
}

/** Read a plain-text API key from a file or standard input without echoing it. */
function read_key_input(file) {
  try { return readFileSync(file === '-' ? 0 : file, 'utf8').trim(); }
  catch { throw new Error(t('无法读取 API 密钥，请检查文件或标准输入')); }
}

async function key_command(call, [action, who, ref], values) {
  const base = is_owner(need(who, t('目标'))) ? 'owner/keys' : `accounts/${who}/keys`;
  const key_file = values['key-file'];
  if (action === 'list') return call(base);
  if (action === 'add') return call(base, { base_url: need(values['base-url'], '--base-url'), api_key: read_key_input(need(key_file, '--key-file')) });
  if (action === 'show') return call(`${base}/${encodeURIComponent(need(ref, t('编号')))}`);
  if (action === 'edit') {
    if (values['base-url'] === undefined && key_file === undefined) throw new Error(HELP);
    return call(`${base}/edit`, { ref: need(ref, t('编号')), base_url: values['base-url'], api_key: key_file === undefined ? undefined : read_key_input(need(key_file, '--key-file')) });
  }
  if (action === 'remove') return call(`${base}/remove`, { ref: need(ref, t('编号')) });
  throw new Error(HELP);
}

/** A skill folder as the panel's drop zone sends it: every file with its path and base64 content. */
function folder_files(folder) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push({ path: relative(folder, path).replaceAll('\\', '/'), data: readFileSync(path).toString('base64') });
    }
  };
  walk(folder);
  return files;
}

async function skill_command(call, [action, who, ...names], source, group) {
  if (group !== undefined && (action !== 'install' || (source && source !== 'official'))) {
    throw new Error(t('--group 仅用于安装官方技能。'));
  }
  if (action === 'library') return call('skill-library');
  if (action === 'official') return call(`official-skills?lang=${resolve_locale()}`);
  if (action === 'import') {
    const path = need(who, t('文件夹或 .zip'));
    const body = statSync(path).isDirectory() ? { name: basename(path), files: folder_files(path) } : { zip: readFileSync(path).toString('base64') };
    return call('skill-library', body);
  }
  if (action === 'delete') return call(`skill-library/${need(who, t('名'))}/remove`, {});
  const base = is_owner(need(who, t('目标'))) ? 'owner/env' : `accounts/${who}/env`;
  if (action === 'list') return (await call(base)).skills.map(skill => ({
    ...skill, source_label: skill.discussion ? t('共议内置') : skill.official ? t('官方随包')
      : skill.library ? t('技能库') : is_owner(who) ? t('手动安装') : t('账号自行安装'),
  }));
  if (action === 'install' || action === 'remove') {
    if (group !== undefined) {
      const query = group.trim().toLowerCase();
      const catalogs = await Promise.all(['zh-CN', 'en'].map(lang => call(`official-skills?lang=${lang}`)));
      const entries = catalogs.flat();
      const matches = entries.filter(skill => [skill.group, skill.group_label].some(label => label.toLowerCase() === query));
      if (!matches.length) {
        const available = [...new Set(entries.map(skill => skill.group))].join(', ') || '—';
        throw new Error(t('没有匹配的官方技能组：{group}。可用组：{available}', { group, available }));
      }
      return call(`${base}/skills`, { install: [...new Set([...names, ...matches.map(skill => skill.name)])], source: 'official' });
    }
    need(names[0], t('名'));
    return call(`${base}/skills`, action === 'install' ? { install: names, source } : { remove: names });
  }
  throw new Error(HELP);
}

async function workflow_command(call, [action, who]) {
  const base = is_owner(need(who, t('目标'))) ? 'owner/workflows' : `accounts/${who}/workflows`;
  if (action === 'list') return call(base);
  if (action === 'install') return call(`${base}/install`, {});
  if (action === 'update') return call(`${base}/update`, {});
  throw new Error(HELP);
}

async function prompt_command(call, [action, who], values) {
  if (action === 'default') {
    if (who === 'get') return call('hosted-prompt');
    if (who === 'set') return call('hosted-prompt', { text: readFileSync(need(values.file, '--file'), 'utf8') });
    throw new Error(HELP);
  }
  need(who, t('目标'));
  // The admin's own CLAUDE.md / AGENTS.md are also read by plain AI windows, so CoDiscuss no longer writes them
  // (user 2026-11-25): the admin's members take their prompts from `codiscuss launch prompts` instead.
  if (is_owner(who)) throw new Error(t('管理员本人的系统提示词改用 codiscuss launch prompts 设置，不再修改 CLAUDE.md、AGENTS.md'));
  if (action === 'get') return { prompt: (await call(`accounts/${who}/env`)).prompt };
  if (action === 'set') return call(`accounts/${who}/env/prompt`, { text: readFileSync(need(values.file, '--file'), 'utf8') });
  throw new Error(HELP);
}

// ---- Starting and quitting, without the panel ----

function panel_state(data) {
  try { return JSON.parse(readFileSync(join(data, STATE_FILE), 'utf8')); } catch { return null; }
}

function alive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Run a program in the owner's desktop session. From an SSH session (no desktop) a one-time scheduled task of the owner,
 * interactive only, runs it there and is removed again; elsewhere it is started directly.
 */
function start_in_desktop(program, args) {
  if (!(process.platform === 'win32' && process.env.SSH_CONNECTION)) {
    spawn(program, args, { stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  const quote = text => `'${String(text).replaceAll("'", "''")}'`;
  const script = `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${quote(program)} -Argument ${quote(args.map(arg => `"${arg}"`).join(' '))}
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName ${quote(DESKTOP_TASK)} -Action $action -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName ${quote(DESKTOP_TASK)}
Start-Sleep -Seconds 3
Unregister-ScheduledTask -TaskName ${quote(DESKTOP_TASK)} -Confirm:$false`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(t('没能在桌面会话里启动（需要这台电脑上有人登录着 Windows）：{value1}', { value1: (result.stderr || result.error?.message || '').trim().split(/\r?\n/)[0] }));
  }
}

/** Start everything as the 共议 launcher does at login, and wait until the service and the panel answer. */
async function start_all(data) {
  if (local_status(data).running && panel_state(data)?.pid && alive(panel_state(data).pid)) return { started: false, note: t('已在运行') };
  const launcher = launcher_path(data);
  if (existsSync(launcher)) start_in_desktop(launcher, ['--start']);
  else start_in_desktop(process.execPath, [join(RUNNER, 'discussion_local.mjs'), 'start']);
  for (let waited = 0; waited < START_WAIT_MS; waited += POLL_MS) {
    await wait(POLL_MS);
    const state = panel_state(data);
    if (local_status(data).running && state?.pid && alive(state.pid)) return { started: true, service: local_status(data).url, panel: state.port };
  }
  throw new Error(t('启动超过 {value1} 秒没有完成：查看 {value2} 与 admin-panel.log', { value1: START_WAIT_MS / 1000, value2: join(data, 'local', 'supervisor.log') }));
}

/** Quit everything but the hosted accounts' instances, keeping every setting (what ran comes back with the next start). */
async function stop_all(data) {
  const steps = [];
  const panel = panel_state(data);
  // The panel first: it would start the entry and the tunnel again.
  if (panel?.pid && alive(panel.pid)) { process.kill(panel.pid); steps.push(t('已关闭管理面板与任务栏图标')); }
  rmSync(join(data, STATE_FILE), { force: true });
  if ((await entry_status(data)).running) { await stop_entry(data); steps.push(t('已停止登录入口')); }
  if (entry_settings(data).tunnel) { stop_tunnel(data); steps.push(t('已停止隧道')); }
  if (local_status(data).pid || local_status(data).service_pid) {
    const result = spawnSync(process.execPath, [join(RUNNER, 'discussion_local.mjs'), 'stop'], { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, DISCUSS_SERVICE_HOME: data }, timeout: 120_000 });
    if (result.status !== 0) throw new Error(t('共议服务没有停下：{value1}', { value1: (result.stderr || '').trim() }));
    steps.push(t('已停止共议服务'));
  }
  return { stopped: true, steps: steps.length ? steps : [t('原本就没有在运行')] };
}

/** Install the latest version, or `version` when given, and wait for the panel, which restarts on it, to report every step. */
async function update(call, data, version) {
  await call('update', version ? { version: version.replace(/^v/, '') } : {});
  for (let waited = 0; waited < UPDATE_WAIT_MS; waited += POLL_MS) {
    await wait(POLL_MS);
    try { const job = await (await panel_client(data))('update/progress'); if (job.status === 'done') return job; } catch { /* restarting */ }
  }
  throw new Error(t('更新超过 10 分钟没有完成：之后用 codiscuss admin status 查看版本'));
}

async function entry_command(call, [action, first, second], values) {
  if (action === 'start' || action === 'stop') return call(`entry/${action}`, {});
  if (action === 'open' || action === 'close') return call('entry/way', { way: need(first, 'relay|tunnel'), enabled: action === 'open' });
  if (action === 'join') return call('relay/join', { code: need(first, t('接入码')) });
  if (action === 'code') return call('site/code', { config: values.config || '', site: values.site || '' });
  if (action === 'tunnel' && first === 'reconnect') return call('tunnel/reconnect', {});
  if (action === 'tunnel') return first === 'status' ? call('tunnel/setup') : setup_tunnel(call, need(first, t('域名')), second || '');
  throw new Error(HELP);
}

/** The owner's own ways in: the local page and the online site this computer is bound to. */
async function site_command(call, [action, first, second], subdomains) {
  if (!action || action === 'status') {
    const state = await call('state');
    return { local: state.service.url || null, online: state.online_site || null };
  }
  if (action === 'connect') return call('site/connect', { site: need(first, t('站点')), setup_key: second || '' });
  if (action === 'disconnect') return call('site/disconnect', {});
  if (action === 'origins') {
    if ((!first || first === 'list') && !second) return call('site/origins');
    if (['add', 'remove'].includes(first) && second) return call('site/origins', { action: first, origin: second, subdomains });
    throw new Error(HELP);
  }
  if (action === 'region') return call('site/region', first === undefined ? undefined : { region: first });
  if (action === 'reconnect') return call('site/reconnect', {});
  throw new Error(HELP);
}

/** Start setting up the owner's domain and wait for the Cloudflare authorization link (or the end). */
async function setup_tunnel(call, host, name) {
  await call('tunnel/setup', { host, name });
  for (let waited = 0; waited < LOGIN_WAIT_MS; waited += POLL_MS) {
    await wait(POLL_MS);
    const job = await call('tunnel/setup');
    if (job.url) return { ...job, note: t('用任一浏览器打开 url，登录 Cloudflare 并选择这个域名授权；之后用 entry tunnel status 查看进度') };
    if (job.status !== 'running') return job;
  }
  return { ...(await call('tunnel/setup')), note: t('仍在进行，用 entry tunnel status 查看进度') };
}

/** Localize the direct site version results for the short admin status. */
function site_version_summary(row) {
  const comparisons = { unreadable: t('无法读取'), site_older: t('站点较旧'), computer_older: t('电脑较旧'), equal: t('一致') };
  return { ...row, site_version: row.site_version || comparisons.unreadable, comparison: comparisons[row.comparison],
    ...(row.comparison === 'site_older' ? {
      hint: t('请按部署文档 Docker 部分的“更新”一节更新站点：https://github.com/huyan1458/ai_co_discuss/blob/main/docs/deployment.md#docker'),
    } : {}) };
}

/** The overview at a glance: what runs, where users sign in, and each account in one line. */
function summary(state) {
  const { entry, service } = state;
  const tunnel = entry?.tunnel ? (entry.tunnel.connected ? t('已连接') : entry.tunnel.running ? t('连接中') : t('未运行')) : undefined;
  return { libreoffice: state.libreoffice, hosting: state.hosting, version: state.version, autostart: state.autostart,
    service: { running: service.running, url: service.url, version: service.version, error: service.error || undefined },
    online_site: state.online_site || undefined, relay_health: state.relay_health || undefined,
    self_hosted_sites: state.self_hosted_sites.map(site_version_summary),
    ...(state.hosting ? {
      entry: entry && { running: entry.running, relay_enabled: entry.relay_enabled, tunnel_enabled: entry.tunnel_enabled, address: entry.address || undefined, tunnel, problem: entry.relay?.problem || undefined },
      runtime: state.clis,
      accounts: state.accounts.map(item => ({ name: item.name, isolated: Boolean(item.os_user), protected: item.protected, running: item.running, disabled: item.disabled, last_restart: item.last_restart })),
    } : {}) };
}

/**
 * The panel's client, with the steps that need administrator rights done in this command when it already has them: an
 * administrator's SSH session has no desktop to answer the panel's prompt.
 */
async function with_elevation(call, data) {
  if (!running_elevated()) return call;
  const { create_panel } = await import('./admin_panel.mjs');
  const { api } = create_panel({ data, key: '', port: 0 });
  return (path, body) => (body !== undefined && ELEVATED_PATHS.test(path) ? api('POST', `/api/${path}`, body) : call(path, body));
}

/** Format UTC buckets with segment percentiles in milliseconds, followed by timestamped evidence. */
function format_network_report({ periods, events }) {
  const lines = [t('UTC 时段 | 站点 | 请求 | 失败 | 断线 | 手机/网站/中转链路 p50,p90 毫秒 | 最高 p90')];
  for (const row of periods) {
    const timings = Object.values(row.segments).map(v => v.n ? `${v.p50},${v.p90}` : '—');
    lines.push([row.at, row.site, row.requests, row.failures, row.disconnects, ...timings, row.worst_p90 || '—'].join(' | '));
  }
  if (!periods.length) lines.push(t('所选时段没有已写入的五分钟摘要'));
  for (const { at, site, event, ...details } of events) lines.push(`${at} ${site} ${event} ${JSON.stringify(details)}`);
  return lines.join('\n') + '\n';
}

function cloud_settings_flags(values) {
  const fields = [['retention-days', 'retention_days', checked_retention], ['quota-mib', 'quota_mib', checked_quota],
    ['threshold-mib', 'object_threshold_mib', checked_threshold]];
  return Object.fromEntries(fields.filter(([flag]) => values[flag] !== undefined).map(([flag, field, validate]) =>
    [field, validate(/^\d+$/.test(values[flag]) ? Number(values[flag]) : NaN)]));
}

/** Run the object storage command through the same authenticated routes as the panel. */
function read_s3_key(file) {
  try {
    const record = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
    if (typeof record?.access_key === 'string' && record.access_key.trim() &&
        typeof record?.secret_key === 'string' && record.secret_key.trim()) return record;
  } catch { /* Never include parse or filesystem errors containing private input. */ }
  throw new Error(t('无法读取 S3 密钥文件，请提供含非空 access_key 和 secret_key 的 JSON'));
}

async function object_storage_command(call, values, action) {
  const { url, 'key-file': key_file, 'use-admin': use_admin, test, clear, account } = values;
  if (values.provider === 's3') {
    if (!url || !key_file || !values.bucket || !values.region || test || clear || use_admin || action.length) throw new Error(HELP);
    const credentials = read_s3_key(key_file);
    const target = account && !is_owner(account) ? `accounts/${encodeURIComponent(account)}` : 'owner';
    return call(target === 'owner' ? 'storage/object' : `${target}/object-storage`, { ...cloud_settings_flags(values), provider: 's3', base_url: url, region: values.region, bucket: values.bucket, access_key: credentials.access_key, secret_key: credentials.secret_key });
  }
  const target = account && !is_owner(account) ? `accounts/${encodeURIComponent(account)}` : 'owner';
  const path = is_owner(target) ? 'storage/object' : `${target}/object-storage`;
  const settings = cloud_settings_flags(values), has_settings = Object.keys(settings).length > 0;
  if (use_admin && (is_owner(target) || url || key_file))
    throw new Error(t('--use-admin 须指定托管账号，不能与 --url 或 --key-file 合用'));
  const setting = Boolean(url || key_file || use_admin) || has_settings;
  if (values.days !== undefined && action[0] !== 'share') throw new Error(HELP);
  if (action.length) {
    if (setting || test || clear) throw new Error(HELP);
    return cloud_file_command(call, `${path}/files`, action, values);
  }
  if (Number(setting) + Number(Boolean(test)) + Number(Boolean(clear)) > 1 || Boolean(url) !== Boolean(key_file))
    throw new Error(t('绑定云空间密钥须同时提供 --url 和 --key-file，设置参数不能与 --test 或 --clear 合用'));
  if (test || clear) return call(`${path}/${test ? 'test' : 'clear'}`, {});
  if (use_admin) return call(path, { ...settings, mode: 'admin' });
  if (!url) return call(path, has_settings ? settings : undefined);
  const api_key = readFileSync(key_file === '-' ? 0 : key_file, 'utf8').trim();
  const { api_key_ref } = await call(`${target}/keys`, { base_url: url, api_key });
  return call(path, { ...settings, provider: 'resource_center', base_url: url, api_key_ref });
}

function cloud_file_command(call, path, action, { days, purge, folder }) {
  const [command, id] = action;
  if (['share', 'shares', 'revoke-share'].includes(command)) return cloud_share_command(call, path, action, days);
  if (action.length === 1 && command === 'list') return call(path);
  if (action.length === 1 && command === 'trash') return call(`${path}/trash`);
  if (action.length !== 2 || !/^[a-f0-9]{32}$/.test(id)) throw new Error(HELP);
  if (command === 'link') return call(`${path}/link`, { id });
  if (command === 'delete') return call(`${path}/delete`, { id, ...(purge ? { permanent: true } : {}) });
  if (command === 'restore') return call(`${path}/restore`, { id, ...(folder ? { folder: true } : {}) });
  throw new Error(HELP);
}

function cloud_share_command(call, path, action, days) {
  const [command, file_id, share_id] = action, id = /^[a-f0-9]{32}$/;
  if (!id.test(file_id) || action.length > 3) throw new Error(HELP);
  const route = `${path}/${file_id}/shares`;
  if (command === 'shares' && action.length === 2) return call(route);
  if (command === 'revoke-share' && action.length === 3 && id.test(share_id)) return call(`${route}/${share_id}/revoke`, {});
  if (command === 'share' && action.length === 2) {
    if (days !== undefined && (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 30))
      throw new Error(t('分享有效期须为 1 到 30 天'));
    return call(route, days === undefined ? {} : { days: Number(days) });
  }
  throw new Error(HELP);
}

const MEDIA_ADMIN_ACTIONS = new Set(['image-settings', 'image-check', 'image-generate', 'model-settings', 'video-settings', 'video-check', 'video-generate', 'media-job']);

/** Use the authenticated admin panel session before calling the same local media service as the website. */
async function admin_media(call, data, [action], file) {
  if (!MEDIA_ADMIN_ACTIONS.has(action) || ((action.endsWith('-generate') || action === 'media-job') && !file) || (action.endsWith('-check') && file))
    throw new Error(t('用法：codiscuss admin media <image-settings|image-check|image-generate|model-settings|video-settings|video-check|video-generate|media-job> [--file FILE]'));
  await call('state');
  const { media_command } = await import('./discussion_launch.mjs');
  let input = file ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : null;
  if (action === 'model-settings' && input && !process.env.DISCUSS_ACCESS_FILE) {
    const { seal_admin_model_settings } = await import('./model_service.mjs');
    input = seal_admin_model_settings(data, input);
  }
  return media_command(data, action, input);
}

/** Run one `codiscuss admin` command and print its result as JSON. */
export async function admin_cli(args, { client = panel_client, print = text => process.stdout.write(text) } = {}) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    subdomains: { type: 'boolean' }, data: { type: 'string' }, help: { type: 'boolean', short: 'h' }, 'no-isolate': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    since: { type: 'string' }, until: { type: 'string' }, by: { type: 'string' }, weeks: { type: 'string' },
    'project-data-root': { type: 'string' },
    confirm: { type: 'boolean' },
    provider: { type: 'string' }, region: { type: 'string' }, bucket: { type: 'string' },
    url: { type: 'string' }, 'key-file': { type: 'string' }, 'use-admin': { type: 'boolean' }, 'retention-days': { type: 'string' }, test: { type: 'boolean' }, clear: { type: 'boolean' }, account: { type: 'string' },
    'quota-mib': { type: 'string' }, 'threshold-mib': { type: 'string' },
    days: { type: 'string' }, purge: { type: 'boolean' }, folder: { type: 'boolean' },
    set: { type: 'string', multiple: true }, 'base-url': { type: 'string' }, file: { type: 'string' }, group: { type: 'string' },
    full: { type: 'boolean' }, config: { type: 'string' }, site: { type: 'string' }, source: { type: 'string' },
  } });
  const [command, ...rest] = positionals;
  if (!command || values.help || command === 'help') return print(HELP +
    t('  media <image-settings|image-check|image-generate|model-settings|video-settings|video-check|video-generate|media-job> [--file FILE]  管理本机媒体服务\n'));
  if (command === 'shell') {
    need(rest[0], t('账号'));
    if (rest.length !== 1) throw new Error(HELP);
  }
  if (values.source !== undefined && !(command === 'skill' && rest[0] === 'install')) throw new Error(HELP);
  const cloud_action = command === 'storage' && rest[0] === 'object' ? rest[1] : null;
  if (values.purge && cloud_action !== 'delete' || values.folder && cloud_action !== 'restore') throw new Error(HELP);
  const data = data_home(values.data);
  // These work without the panel; update starts it first when it is not running.
  const lifecycle = {
    start: () => start_all(data),
    stop: () => stop_all(data),
    restart: async () => ({ stop: await stop_all(data), start: await start_all(data) }),
  };
  if (command === 'update' && !['check', 'versions'].includes(rest[0]) && !alive(panel_state(data)?.pid || 0)) await start_all(data);
  if (lifecycle[command]) {
    const result = await lifecycle[command]();
    print(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  const call = await with_elevation(await client(data), data);
  if (command === 'quota-usage' && !rest.length) {
    const result = await call('site/quota-usage', { weeks: values.weeks });
    print(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  if (command === 'room-links') {
    if (rest.length !== 1 || rest.some(id => !/^[a-zA-Z0-9_-]{1,64}$/.test(id))) throw new Error(HELP);
    const result = await call(`room-links/${command}`, { room: rest[0] });
    print(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  if (command === 'site' && rest.join(' ') === 'network') {
    const { since, until, by } = values;
    const result = await call('site/network', { since, until, by });
    print(format_network_report(result));
    return result;
  }
  const commands = {
    media: () => rest.length === 1 ? admin_media(call, data, rest, values.file) : Promise.reject(new Error(HELP)),
    notify: () => {
      const [action, channel, chat_id] = rest;
      if (!(action === 'groups' && rest.length === 2 || ['group-enable', 'group-disable', 'group-clear-pending'].includes(action) && rest.length === 3)) throw new Error(HELP);
      return call('notify/moss-groups', { action, channel, ...(chat_id ? { chat_id } : {}) });
    },
    storage: () => {
      if (!rest.length) return call('storage');
      if (rest.length === 1 && rest[0] === 'analyze') return call('storage/steward', {});
      if (rest[0] === 'cache') {
        const account = values.account;
        const path = account && !is_owner(account) ? `accounts/${encodeURIComponent(account)}/storage/cache` : 'storage/cache';
        if (rest.length === 1) return call(path);
        if (rest.length === 2 && rest[1] === 'clear') return call(`${path}/clear`, {});
        throw new Error(HELP);
      }
      if (rest[0] === 'object') return object_storage_command(call, values, rest.slice(1));
      if (rest[0] === 'attachment-limit' && rest.length <= 2)
        return call('storage/attachment-limit', rest.length === 2 ? { limit_mib: checked_limit(Number(rest[1])) } : undefined);
      if (rest.join(' ') === 'repair') return call('storage/repair', {});
      if (rest.join(' ') === 'repair logs' && values.confirm) return call('storage/repair', { logs: true, confirm: true });
      if (rest.length === 1 && rest[0] === 'clean') return call('storage/clean', {});
      if (rest[0] === 'attachments') {
        const [, room_id, action, ...ids] = rest;
        if (room_id === 'clear-batch') {
          if (action || !values.file || !values.confirm) throw new Error(HELP);
          return call('storage/attachments/clear-batch', JSON.parse(readFileSync(values.file, 'utf8').replace(/^\uFEFF/, '')));
        }
        if (!room_id) return call('storage').then(report => report.attachment_rooms || []);
        if (!action) return call('storage/attachments', { room_id });
        if (action === 'clear' && ids.length && values.confirm) return call('storage/attachments/clear', { room_id, ids });
      }
      throw new Error(HELP);
    },
    status: async () => {
      const { login_methods: _methods, providers: _providers, ...state } = await call('state');
      state.self_hosted_sites = await call('state/self-hosted-sites');
      if (state.online_site) {
        const { label, detail } = relay_health_text(state.online_site, state.relay_health, t);
        state.relay_health = { state: 'unknown', ...state.relay_health, label, detail };
      }
      // The state leaves out the entry's checks over the network; they are asked apart.
      if (state.hosting) {
        state.entry = await call('entry');
        for (const account of state.accounts) {
          const restart = account.last_restart;
          if (restart) account.last_restart = { at: new Date(restart.at).toISOString(), result: restart.result,
            reason: t(restart.reason.template, restart.reason.params), blocked: restart.blocked,
            error: restart.error && t(restart.error.template, restart.error.params) };
        }
      }
      return values.full ? state : summary(state);
    },
    service: () => call(`service/${need(rest[0], 'start|stop|restart')}`, {}),
    autostart: () => call('autostart', { on: need(rest[0], 'on|off') === 'on' }),
    hosting: () => {
      if (rest.length !== 1 || !['on', 'off'].includes(rest[0])) throw new Error(t('用法：codiscuss admin hosting on|off'));
      return call('hosting', { on: rest[0] === 'on' });
    },
    update: () => (rest[0] === 'check' ? call('update/check') : rest[0] === 'versions' ? call('update/versions') : update(call, data, rest[0])),
    site: () => site_command(call, rest, values.subdomains),
    entry: () => entry_command(call, rest, values),
    runtime: () => (rest[0] === 'sync' ? call('clis/install', {}) : Promise.reject(new Error(HELP))),
    drives: () => (rest[0] === 'restrict' ? call('drives/restrict', {}) : Promise.reject(new Error(HELP))),
    account: () => account_command(call, rest, values),
    shell: () => call(`accounts/${encodeURIComponent(rest[0])}/shell?lang=${resolve_locale()}`, {}),
    login: () => login_command(call, rest, values),
    logout: () => call(`logins/${is_owner(need(rest[0], t('目标'))) ? '_' : rest[0]}/${need(rest[1], t('程序'))}/logout`, {}),
    key: () => key_command(call, rest, values),
    skill: () => skill_command(call, rest, values.source, values.group),
    workflow: () => workflow_command(call, rest),
    prompt: () => prompt_command(call, rest, values),
  };
  if (!commands[command]) throw new Error(HELP);
  const result = await commands[command]();
  print(`${JSON.stringify(result, null, 2)}\n`);
  // A step that failed part way (account add) is reported in the result, and in the exit code for scripts.
  if (result?.failed) process.exitCode = 1;
  return result;
}
