/**
 * Windows system users for hosted accounts, and the AI command-line programs signed in under them.
 *
 * Each ordinary account can get its own Windows user, so Windows itself keeps that account's AI out of the computer
 * owner's files. The owner's management panel creates the user (one elevation prompt), runs programs as it with the
 * stored password, installs the command-line programs where every user can run them, and signs them in.
 *
 * The password is kept in the owner's service directory, which only the owner and administrators can read, encrypted with
 * Windows DPAPI for this computer. The computer scope, not the owner's own, because an administrator signed in over SSH
 * with a key has no user DPAPI key (Windows answers "Access is denied"; seen 2026-11-15 on the hosting test computer),
 * and hosted computers are managed over SSH. Passwords saved earlier with the owner's scope still work where that scope
 * does. Everything here is Windows only.
 */
import { find_system_soffice } from './soffice.mjs';
import { object_quota_path, policy_path } from './attachment_policy.mjs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NO_DESKTOP_VARIABLE } from './adapters/profiles.mjs';
import { t } from './i18n.mjs';

const USERS_FILE = 'os-users.json';
const USER_PREFIX = 'cd-';
// Windows local user names are at most 20 characters.
const MAX_USER_NAME = 20;
const SHARED_ROOT = join(process.env.ProgramData || 'C:\\ProgramData', 'CoDiscuss');
const CLI_ROOT = join(SHARED_ROOT, 'cli');
const APP_ROOT = join(SHARED_ROOT, 'app');
const PYTHON_ROOT = join(SHARED_ROOT, 'python');
// Holds the codiscuss command; an account's instance puts it on PATH so the AI members it starts can run it.
const COMMAND_ROOT = join(SHARED_ROOT, 'bin');
// Marks the root of Codex's standalone install: bin\codex.exe needs the helper programs and resources packaged around it.
const CODEX_PACKAGE_FILE = 'codex-package.json';
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// What an account's instance runs from the shared copy of this program.
const APP_PARTS = ['package.json', 'server.py', 'runner', 'gateway', 'backend', 'web', 'frontend/locales/en', '.agents', 'workflows', 'skills'];
// Parts of a Python installation the website does not need; site-packages is most of its size.
const PYTHON_SKIP = new Set(['site-packages', 'Doc', 'include', 'libs', 'tcl', 'share', 'Scripts', 'test', 'idlelib', 'tkinter', 'turtledemo', '__pycache__']);
const JOB_ROOT = join(SHARED_ROOT, 'jobs');
// The owner's own scripts run from the owner's private temporary folder, never from the shared one: they are what secures
// the shared folder, so they cannot depend on it already being secure.
const OWNER_JOB_ROOT = join(tmpdir(), 'codiscuss-owner-jobs');
const POWERSHELL = 'powershell.exe';
// Stored passwords encrypted for this computer start with this; older ones are the owner's DPAPI (ConvertFrom-SecureString).
const MACHINE_SECRET = 'machine:';
const SECRET_ENTROPY = 'AI CoDiscuss hosted account';
const DEFAULT_TIMEOUT_MS = 120_000;
const ELEVATED_TIMEOUT_MS = 300_000;
const SHELL_START_TIMEOUT_MS = 10_000;
const SHELL_DESKTOP_REQUIRED = 0x10000001;
const SHELL_AUTH_FAILED = 0x10000002;
const SHELL_LAUNCH_FAILED = 0x10000003;
// Tagged positive PID band inside signed 32-bit Windows exit codes so untagged exit codes (e.g. 0, 1) are never mistaken for PIDs.
const SHELL_PID_TAG = 0x20000000;
const SHELL_PID_MAX = 0x0fffffff;
const JOB_OUTPUT_LIMIT = 2 * 1024 * 1024;
const PIN_NEW_READ_ONLY = constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL;

/** Where the owner's own copies of the command-line programs are, and where the shared copy of each goes. */
export function cli_sources(home = homedir(), env = process.env) {
  const app_data = env.APPDATA || join(home, 'AppData', 'Roaming');
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const codex = codex_source(app_data, env, home);
  return {
    claude: { label: 'Claude Code', source: installed_program(join(home, '.local', 'bin', 'claude.exe'), 'claude.exe', env), target: join(CLI_ROOT, 'claude.exe'), adapter: 'claude' },
    codex: codex.single
      ? { label: 'Codex', source: codex.program, target: join(CLI_ROOT, 'codex', 'codex.exe'), adapter: 'codex_cli' }
      : { label: 'Codex', source: codex.folder, program: codex.program, target: join(CLI_ROOT, 'codex'), executable: join(CLI_ROOT, 'codex', 'bin', 'codex.exe'),
        adapter: 'codex_cli', folder: true },
    agy: { label: 'Antigravity CLI', source: installed_program(join(local, 'agy', 'bin', 'agy.exe'), 'agy.exe', env), target: join(CLI_ROOT, 'agy.exe'), adapter: 'antigravity_cli' },
  };
}

/** The first `name` on PATH, or ''. */
function on_path(name, env) {
  const found = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, env }).stdout?.split(/\r?\n/).find(Boolean);
  return found?.trim() || '';
}

/** A program at its installer's usual place, else the one on PATH; the usual place when neither is there. */
function installed_program(usual, name, env) {
  return existsSync(usual) ? usual : on_path(name, env) || usual;
}

const CODEX_PLATFORM = process.arch === 'arm64' ? ['codex-win32-arm64', 'aarch64-pc-windows-msvc'] : ['codex-win32-x64', 'x86_64-pc-windows-msvc'];

/**
 * Codex's native program as installed. npm puts it in a platform package with the tools it runs beside it (the whole
 * folder is what the shared copy takes): nested under @openai/codex, or beside it with newer npm, in the npm folder the
 * codex command is in (any prefix) or the default one. The standalone installer's release folder is taken whole too, found
 * through the links it puts on PATH; any other codex.exe on PATH is taken alone (`single`). Returns { folder, program,
 * single }; when Codex is not installed, the default npm place, so a message names where it was looked for.
 */
function codex_source(app_data, env, home) {
  const [platform, triple] = CODEX_PLATFORM;
  const command = on_path('codex.cmd', env);
  const npm_folders = [...new Set([command ? dirname(command) : '', join(app_data, 'npm')].filter(Boolean))];
  const folders = npm_folders.flatMap(npm => [join(npm, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', platform, 'vendor', triple),
    join(npm, 'node_modules', '@openai', platform, 'vendor', triple)]);
  const folder = folders.find(item => existsSync(join(item, 'bin', 'codex.exe')));
  if (folder) return { folder, program: join(folder, 'bin', 'codex.exe'), single: false };
  // An SSH session's PATH can lack the installer's folder, so its usual place is looked at as well.
  const usual = join(home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex.exe');
  const standalone = on_path('codex.exe', env) || (existsSync(usual) ? usual : '');
  if (standalone) {
    const release = dirname(dirname(realpathSync(standalone)));
    if (existsSync(join(release, CODEX_PACKAGE_FILE))) return { folder: release, program: join(release, 'bin', 'codex.exe'), single: false };
    return { folder: dirname(standalone), program: standalone, single: true };
  }
  return { folder: folders.at(-2), program: join(folders.at(-2), 'bin', 'codex.exe'), single: false };
}

/** The shared program each adapter runs for accounts with their own Windows user. */
export function shared_executables() {
  return Object.fromEntries(Object.values(cli_sources()).map(cli => [cli.adapter, cli.executable || cli.target]));
}

/** The Windows user name of one account. */
export function os_user_name(account) {
  const name = `${USER_PREFIX}${account}`;
  if (name.length > MAX_USER_NAME) throw new Error(`账号名过长：Windows 用户名最多 ${MAX_USER_NAME} 个字符，账号名请不超过 ${MAX_USER_NAME - USER_PREFIX.length} 个字符`);
  return name;
}

function users_path(data) {
  return join(data, USERS_FILE);
}

/** The accounts that have a Windows user: { account: { user, secret } }, secret being the DPAPI-encrypted password. */
export function read_os_users(data) {
  const path = users_path(data);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

function write_os_users(data, users) {
  const path = users_path(data), draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(users, null, 2)}\n`, { mode: 0o600 });
  renameSync(draft, path);
}

const quote = text => `'${String(text).replaceAll("'", "''")}'`;

let elevated_already = null;

/**
 * Whether this process already runs with administrator rights (an elevated terminal, or an administrator's SSH session,
 * which Windows gives the full token): an elevated script then runs directly, with no prompt nobody could answer.
 */
export function running_elevated() {
  if (elevated_already === null) elevated_already = process.platform === 'win32' && spawnSync('net', ['session'], { stdio: 'ignore', windowsHide: true }).status === 0;
  return elevated_already;
}

/**
 * Run a PowerShell script and return what it printed.
 *
 * Args:
 *   script: The script text; written to a file with a byte-order mark, since Windows PowerShell 5.1 reads one without it
 *     in the ANSI code page.
 *   elevated: Run through a UAC prompt (directly when this process is already elevated); output then comes back through
 *     a file.
 */
export function run_powershell(script, { elevated = false, timeout = DEFAULT_TIMEOUT_MS, spawn = spawnSync } = {}) {
  if (elevated && running_elevated()) elevated = false;
  mkdirSync(OWNER_JOB_ROOT, { recursive: true });
  const job = join(OWNER_JOB_ROOT, `owner-${process.pid}-${randomBytes(6).toString('hex')}`);
  mkdirSync(job);
  // A script may carry a password, so only the owner may open this one.
  try {
    const acl = spawn('icacls', [job, '/inheritance:r', '/grant:r', `${process.env.USERNAME || 'Administrator'}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F'], { windowsHide: true });
    if (acl.status !== 0) throw windows_operation_error('未能保护 PowerShell 临时作业目录');
    const file = join(job, 'script.ps1'), output = join(job, 'output.txt');
    // Output and errors in UTF-8: in the console's code page, the Chinese messages arrive garbled.
    writeFileSync(file, `\ufeff[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\ntry {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\n`, 'utf8');
    if (!elevated) {
      const result = spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true, timeout });
      if (result.status !== 0) throw new Error((result.stderr || result.error?.message || 'PowerShell 失败').trim());
      return result.stdout.trim();
    }
    const wrapper = `$process = Start-Process ${POWERSHELL} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',${quote(`& ${quote(file)} *> ${quote(output)}; exit $LASTEXITCODE`)}
exit $process.ExitCode`;
    const result = spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', wrapper], { encoding: 'utf8', windowsHide: true, timeout: ELEVATED_TIMEOUT_MS });
    const text = existsSync(output) ? read_output(output).trim() : '';
    if (result.status !== 0) throw new Error(text || (result.stderr || '').trim() || '没有获得管理员权限（提权确认被取消或超时）');
    return text;
  } finally { rmSync(job, { recursive: true, force: true }); }
}

/** A password encrypted with DPAPI for this computer; what keeps it private is the owner-only file it is stored in. */
function protect(password) {
  return MACHINE_SECRET + run_powershell(`Add-Type -AssemblyName System.Security
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes(${quote(password)}), [Text.Encoding]::UTF8.GetBytes(${quote(SECRET_ENTROPY)}), 'LocalMachine'))`);
}

/** A PowerShell expression giving the stored password back as a SecureString (either encryption). */
function secure_secret(secret) {
  if (!secret.startsWith(MACHINE_SECRET)) return `(ConvertTo-SecureString ${quote(secret)})`;
  return `(& { Add-Type -AssemblyName System.Security; ConvertTo-SecureString ([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String(${quote(secret.slice(MACHINE_SECRET.length))}), [Text.Encoding]::UTF8.GetBytes(${quote(SECRET_ENTROPY)}), 'LocalMachine'))) -AsPlainText -Force })`;
}

/** Embed text as data, including PowerShell's Unicode quote characters. */
function shell_text(text) {
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`;
}

function account_shell_command(account, user, locale) {
  const hint = t('社区查逛：进入 {value1}，运行 python scripts/check.py --site v2ex,hackernews,reddit 检查站点。需要登录时，请按技能说明运行对应脚本的 login 子命令。', { value1: '~\\.agents\\skills\\forum-browsing' }, locale);
  const script = `[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = ${shell_text(`CoDiscuss · ${account} (${user})`)}
Set-Location -LiteralPath $env:USERPROFILE
Write-Host (${shell_text(t('当前 Windows 用户：{value1}', { value1: '{0}' }, locale))} -f [Security.Principal.WindowsIdentity]::GetCurrent().Name)
Write-Host (${shell_text(t('个人目录：{value1}', { value1: '{0}' }, locale))} -f $env:USERPROFILE)
if (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.agents\\skills\\forum-browsing') -PathType Container) {
  Write-Host ${shell_text(hint)}
}`;
  return Buffer.from(script, 'utf16le').toString('base64');
}

function windows_operation_error(template, params = {}) {
  return Object.assign(new Error(t(template, params)), { error_text: { template, params } });
}

// Clear the launcher's standard handles before Start-Process. Windows then supplies the new
// console's own keyboard and screen handles, even under Windows PowerShell 5.1.
const KEEP_LAUNCHER_PIPES_PRIVATE = `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CoDiscussLauncherPipes {
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetStdHandle(int id, IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  public static void Detach() {
    const uint HANDLE_FLAG_INHERIT = 1;
    foreach (int id in new int[] { -10, -11, -12 }) {
      IntPtr handle = GetStdHandle(id);
      if (handle != IntPtr.Zero && handle != new IntPtr(-1) && !SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (!SetStdHandle(id, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@`;

/** Run the launcher from stdin, returning a tagged PID in its Windows exit status rather than over a pipe. */
export function run_account_shell_launcher(script, { spawn = spawnSync } = {}) {
  const input = `& {
$ErrorActionPreference = 'Stop'
try {
${KEEP_LAUNCHER_PIPES_PRIVATE}
[CoDiscussLauncherPipes]::Detach()
$receipt = & {
${script}
}
if ($receipt -eq 'desktop-required') { [Environment]::Exit(${SHELL_DESKTOP_REQUIRED}) }
$pidValue = 0
if ([int]::TryParse([string]$receipt, [ref]$pidValue) -and $pidValue -gt 0 -and $pidValue -le ${SHELL_PID_MAX}) {
  [Environment]::Exit(${SHELL_PID_TAG} + $pidValue)
}
[Environment]::Exit(${SHELL_LAUNCH_FAILED})
} catch {
  $err = $_.Exception
  while ($err) {
    if ($err -is [Security.Cryptography.CryptographicException]) { [Environment]::Exit(${SHELL_AUTH_FAILED}) }
    if ($err -is [ComponentModel.Win32Exception] -and @(1326, 1327, 1328, 1329, 1330, 1331, 1385, 1909) -contains $err.NativeErrorCode) {
      [Environment]::Exit(${SHELL_AUTH_FAILED})
    }
    $err = $err.InnerException
  }
  [Environment]::Exit(${SHELL_LAUNCH_FAILED})
}
}

`;
  // Windows PowerShell can leave extra inherited handles open. With no stdout/stderr pipes
  // spawnSync waits for the launcher itself, not for any handles the new terminal holds.
  const result = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '-'],
    { input, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: SHELL_START_TIMEOUT_MS });
  if (result.error?.code === 'ETIMEDOUT') throw windows_operation_error('打开托管账号终端超时');
  if (result.error) throw windows_operation_error('未能启动托管账号终端');
  if (result.status === SHELL_DESKTOP_REQUIRED) return 'desktop-required';
  if (result.status === SHELL_AUTH_FAILED) throw windows_operation_error('托管账号 Windows 凭据认证失败，请重新隔离该账号后再试');
  if (Number.isInteger(result.status) && result.status > SHELL_PID_TAG && result.status <= SHELL_PID_TAG + SHELL_PID_MAX) {
    return result.status - SHELL_PID_TAG;
  }
  throw windows_operation_error('未能启动托管账号终端');
}

/** Open a visible PowerShell in the current desktop under the isolated Windows identity. */
export function open_account_shell(data, account, { run = run_account_shell_launcher, locale } = {}) {
  if (process.platform !== 'win32') throw windows_operation_error('打开托管账号终端仅支持 Windows');
  const users = read_os_users(data);
  const record = Object.hasOwn(users, account) && users[account];
  if (!record?.user) throw windows_operation_error('托管账号不存在或未隔离：{value1}', { value1: account });
  const command = account_shell_command(account, record.user, locale);
  const output = run(`if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or -not [Environment]::UserInteractive) {
  'desktop-required'; return
}
$credential = New-Object System.Management.Automation.PSCredential(${shell_text(record.user)}, ${secure_secret(record.secret)})
$exe = Join-Path $PSHOME 'powershell.exe'
$process = Start-Process -FilePath $exe -Credential $credential -LoadUserProfile -WorkingDirectory $env:SystemRoot -WindowStyle Normal -PassThru -ArgumentList @('-NoProfile','-NoExit','-EncodedCommand','${command}')
$process.Id`);
  if (output === 'desktop-required') throw windows_operation_error('请在交互式 Windows 桌面会话中运行管理面板，再打开终端');
  const pid = Number(output);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw windows_operation_error('未能获取托管账号终端的进程编号');
  return { ok: true, account, user: record.user, pid };
}

/**
 * Create the Windows user of one account and let it work in the account's folder.
 *
 * The user is an ordinary member of Users. It gets modify rights on the account's folder only; the owner's own profile
 * stays closed to it, and Windows lets it reach its folder inside that profile without listing anything on the way.
 */
export function create_os_user(data, account, account_folder, { run = run_powershell, project_data_root = '' } = {}) {
  const user = os_user_name(account);
  if (read_os_users(data)[account]) throw new Error(`账号 ${account} 已有 Windows 用户 ${user}`);
  const password = `Cd!${randomBytes(18).toString('base64url')}`;
  // Encrypted before anything changes, so a failure here leaves the computer as it was.
  const secret = protect(password);
  run(`$secure = ConvertTo-SecureString ${quote(password)} -AsPlainText -Force
if (Get-LocalUser -Name ${quote(user)} -ErrorAction SilentlyContinue) { Set-LocalUser -Name ${quote(user)} -Password $secure }
else { New-LocalUser -Name ${quote(user)} -Password $secure -PasswordNeverExpires -UserMayNotChangePassword -Description 'AI CoDiscuss hosted account' | Out-Null }
if (-not (Get-LocalGroupMember -Group 'Users' -Member ${quote(user)} -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group 'Users' -Member ${quote(user)} }
# Once the other drives are closed to hosted accounts (restrict_other_drives), a new account is closed out too.
if ((Get-LocalGroup -Name ${quote(HOSTED_GROUP)} -ErrorAction SilentlyContinue) -and -not (Get-LocalGroupMember -Group ${quote(HOSTED_GROUP)} -Member ${quote(user)} -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group ${quote(HOSTED_GROUP)} -Member ${quote(user)} }
icacls ${quote(account_folder)} /grant ${quote(`${user}:(OI)(CI)M`)} /T /C /Q | Out-Null
${project_data_root ? `if ((Get-Item -LiteralPath ${quote(project_data_root)} -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid project root' }
icacls ${quote(project_data_root)} /grant:r ${quote(`${user}:(OI)(CI)M`)} /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw '无法设置项目目录权限 / Failed to grant project access' }` : ''}
${register_task_script(account, user, '$secure', owner_sid({ run }))}
'ok'`, { elevated: true });
  write_os_users(data, { ...read_os_users(data), [account]: { user, secret } });
  return { user };
}

// Every account's Windows user joins this group; drives other than the system drive deny it, not Users, so the owner
// and other people on the computer keep their access.
export const HOSTED_GROUP = 'CoDiscussHosted';

/** The drive letter of a path (`D:`), upper case; '' for a path without one. */
const drive_of = path => { const match = /^([a-z]):/i.exec(String(path)); return match ? `${match[1].toUpperCase()}:` : ''; };

/**
 * The paths hosted accounts need that lie on another drive than the system drive. Denying that drive would leave
 * their instances unable to start, so the restriction is refused while any is listed.
 *
 * Args:
 *   paths: What the accounts run and keep: the shared programs, Node, the owner's service directory, the account folders.
 */
export function blocking_paths(paths, system_drive = process.env.SystemDrive || 'C:') {
  const system = drive_of(system_drive) || 'C:';
  return [...new Set(paths.filter(Boolean).map(path => { try { return realpathSync(path); } catch { return path; } }))]
    .filter(path => drive_of(path) && drive_of(path) !== system);
}

/**
 * Keep every account's Windows user off the drives other than the system drive: the users join `HOSTED_GROUP`, and the
 * root of each other fixed drive denies that group (inherited by what lies below). Safe to repeat; an account given its
 * Windows user later joins the group when it is created. A user's new group takes effect at its next sign-in, so
 * running instances are restarted by the caller.
 *
 * Returns:
 *   { drives: ['D:', …], users: ['cd-…', …] }.
 */
export function restrict_other_drives(data, needed, { run = run_powershell } = {}) {
  if (process.platform !== 'win32') throw new Error('只有 Windows 托管机需要限制磁盘');
  // Claude Code on Windows runs Git's bash: where Git lies matters as much as the programs themselves.
  const git = process.platform === 'win32' ? on_path('git.exe', process.env) : '';
  const blocking = blocking_paths([SHARED_ROOT, dirname(process.execPath), data, git && dirname(git), ...needed]);
  if (blocking.length) throw new Error(`以下托管账号要用的位置不在系统盘上，限制后实例将无法启动，请先移到系统盘：${blocking.join('；')}`);
  const users = Object.values(read_os_users(data)).map(record => record.user);
  const output = run(`if (-not (Get-LocalGroup -Name ${quote(HOSTED_GROUP)} -ErrorAction SilentlyContinue)) { New-LocalGroup -Name ${quote(HOSTED_GROUP)} -Description 'AI CoDiscuss hosted accounts' | Out-Null }
foreach ($user in @(${users.map(quote).join(', ')})) {
  if (-not (Get-LocalGroupMember -Group ${quote(HOSTED_GROUP)} -Member $user -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group ${quote(HOSTED_GROUP)} -Member $user }
}
$system = $env:SystemDrive.TrimEnd('\\').ToUpper()
$drives = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { $_.DeviceID.ToUpper() } | Where-Object { $_ -ne $system })
foreach ($drive in $drives) {
  icacls "$drive\\" /deny ${quote(`${HOSTED_GROUP}:(OI)(CI)F`)} /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "无法修改 $drive 的权限" }
}
$drives -join ','`, { elevated: true });
  return { drives: output ? output.split(',').filter(Boolean) : [], users };
}

/** Delete one account's Windows user and its profile folder; the account's own folder stays. */
export function remove_os_user(data, account, { run = run_powershell } = {}) {
  const record = read_os_users(data)[account];
  if (!record) throw new Error(`账号 ${account} 没有 Windows 用户`);
  run(`Unregister-ScheduledTask -TaskName ${quote(task_name(account))} -Confirm:$false -ErrorAction SilentlyContinue
$user = Get-LocalUser -Name ${quote(record.user)} -ErrorAction SilentlyContinue
if ($user) {
  Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value | Remove-CimInstance
  Remove-LocalUser -Name ${quote(record.user)}
}
'ok'`, { elevated: true });
  const { [account]: removed, ...rest } = read_os_users(data);
  write_os_users(data, rest);
}

let shared_root_secured = false;

/**
 * A job folder for one run as the account's user: the owner writes the script, its input and any control files into it,
 * and the account's user may only read them; what the script writes goes to its `out` folder, the one place it may write.
 *
 * Nothing the owner writes is ever in a folder the account can change, so the account cannot redirect those writes
 * (for instance by replacing the folder with a junction). The shared folder is secured once per process first.
 */
function job_folder(user, { run = run_powershell } = {}) {
  // Every folder on the way is secured and checked: the shared folder, then the jobs folder within it.
  if (!shared_root_secured) {
    secure_shared_root({ run });
    secure_folder(JOB_ROOT, [`(New-Object Security.Principal.SecurityIdentifier('${USERS_SID}'))`], { run });
    shared_root_secured = true;
  }
  mkdirSync(JOB_ROOT, { recursive: true });
  const folder = join(JOB_ROOT, `${user}-${randomBytes(6).toString('hex')}`);
  mkdirSync(folder);
  try {
    const me = process.env.USERNAME || 'Administrator';
    const sealed = spawnSync('icacls', [folder, '/inheritance:r', '/grant:r', `${me}:(OI)(CI)F`, `${user}:(OI)(CI)RX`, 'SYSTEM:(OI)(CI)F'], { windowsHide: true });
    if (sealed.status !== 0) throw new Error('作业目录的权限没有设置成功，已停止');
    const out = join(folder, 'out');
    mkdirSync(out);
    const opened = spawnSync('icacls', [out, '/grant', `${user}:(OI)(CI)M`], { windowsHide: true });
    if (opened.status !== 0) throw new Error('作业目录的权限没有设置成功，已停止');
    return folder;
  } catch (error) {
    clean_account_job(folder);
    throw error;
  }
}

function clean_account_job(folder) {
  try { rmSync(folder, { recursive: true, force: true }); } catch { /* a process can hold it open until the next cleanup */ }
}

/**
 * Start a PowerShell script as the account's user.
 *
 * Args:
 *   script: Runs with $Job set to its job folder; input files can be placed there first through `files` (name → text)
 *     and `folders` (name → a folder of the owner's, copied in, as the account's user cannot read the owner's files).
 *   visible: Show its window on this desktop instead of running hidden (for programs that need a person to type).
 *   wait: Wait for it and return its output; otherwise return { folder } at once, and the caller reads output.txt later.
 */
export function run_as_user(data, account, script, { files = {}, folders = {}, visible = false, wait = true, timeout = DEFAULT_TIMEOUT_MS, run = run_powershell } = {}) {
  const record = read_os_users(data)[account];
  if (!record) throw new Error(`账号 ${account} 还没有 Windows 用户，请先隔离这个账号`);
  const folder = job_folder(record.user, { run });
  return execute_account_job(folder, record, script, { files, folders, visible, wait, timeout, run });
}

/** Prepare and execute a job in its already secured directory, cleaning it unless a background job took it over. */
export function execute_account_job(folder, record, script, { files = {}, folders = {}, visible = false, wait = true, timeout = DEFAULT_TIMEOUT_MS, run = run_powershell } = {}) {
  const job = join(folder, 'job.ps1');
  // The account cannot rename entries in the job root. The result gets a separate write grant, without delete access.
  const output = wait ? join(folder, 'output.txt') : join(folder, 'out', 'output.txt');
  let handed_off = false, fd;
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text, 'utf8');
    for (const [name, source] of Object.entries(folders)) cpSync(source, join(folder, name), { recursive: true });
    writeFileSync(job, `\ufeff[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$Job = ${quote(folder)}\n$Out = ${quote(join(folder, 'out'))}\n${script}\n`, 'utf8');
    if (wait && !visible) {
      // Out-File allows readers but not other writers. Create the file exclusively with a read-only handle.
      fd = openSync(output, PIN_NEW_READ_ONLY);
      const grant = spawnSync('icacls', [output, '/grant:r', `${record.user}:W`], { windowsHide: true });
      if (grant.status !== 0) throw job_output_error('账号作业结果文件的权限设置失败');
    }
    const started = start_account_job(folder, record, { job, output, visible, wait, timeout, run });
    if (!wait) {
      handed_off = true;
      return { folder, output, pid: Number(String(started).trim().split(/\s+/).pop()) || 0 };
    }
    return fd === undefined ? '' : read_output(output, fd).trim();
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!handed_off) clean_account_job(folder);
  }
}

function start_account_job(folder, record, { job, output, visible, wait, timeout, run }) {
  const command = visible ? `-NoProfile -ExecutionPolicy Bypass -NoExit -File ${quote(job)}`
    : `-NoProfile -ExecutionPolicy Bypass -Command & ${quote(job)} *> ${quote(output)}`;
  // Start-Process -Credential hands the new process this PowerShell's standard output and error, which are the pipes the
  // caller's spawnSync reads to their end: a process left running would hold this start (and the panel's whole event
  // loop) until its timeout (seen 2026-11-15: a sign-in froze the panel and its taskbar icon for two minutes). Not waiting,
  // they go to files in the job folder instead, which only the owner writes.
  const detach = wait ? '' : `-RedirectStandardOutput ${quote(join(folder, 'start-out.txt'))} -RedirectStandardError ${quote(join(folder, 'start-error.txt'))}`;
  const start = `$credential = New-Object System.Management.Automation.PSCredential(${quote(record.user)}, ${secure_secret(record.secret)})
$process = Start-Process ${POWERSHELL} -Credential $credential -LoadUserProfile -WorkingDirectory ${quote(folder)} -PassThru ${visible ? '' : '-WindowStyle Hidden'} ${detach} -ArgumentList ${quote(command)}
${wait ? `if (-not $process.WaitForExit(${timeout})) { $process.Kill(); throw '运行超时' }` : ''}
$process.Id`;
  return run(start, { timeout: timeout + 10_000 });
}

function job_output_error(template) {
  return Object.assign(new Error(t(template)), { error_text: { template, params: {} } });
}

function output_file(path) {
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw job_output_error('账号作业结果路径无效');
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n) {
    throw job_output_error('账号作业结果路径无效');
  }
  return file;
}

/**
 * What a job script printed. Windows PowerShell 5.1 writes `*>` redirections as UTF-16 with a byte-order mark; anything
 * else is read as UTF-8.
 */
export function read_output(path, pinned) {
  const expected = output_file(path);
  const fd = pinned ?? openSync(path, 'r');
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.dev !== expected.dev || file.ino !== expected.ino) {
      throw job_output_error('账号作业结果路径无效');
    }
    if (file.size > BigInt(JOB_OUTPUT_LIMIT)) throw job_output_error('账号作业结果超过 2 MiB');
    const buffer = Buffer.allocUnsafe(Number(file.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > JOB_OUTPUT_LIMIT || fstatSync(fd, { bigint: true }).size > BigInt(JOB_OUTPUT_LIMIT)) {
      throw job_output_error('账号作业结果超过 2 MiB');
    }
    return decode_output(buffer.subarray(0, length));
  } finally { if (pinned === undefined) closeSync(fd); }
}

function decode_output(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  return bytes.toString('utf8').replace(/^﻿/, '');
}

// ---- Folders no hosted account can change ----

// Well-known SIDs: the local Users group (every hosted account's Windows user belongs to it).
const USERS_SID = 'S-1-5-32-545';
const KEY_FILE = 'entry-key.json';
const STORAGE_TOKEN_FILE = 'object-storage-admin.json';

/**
 * Make `path` a folder whose rights the owner alone decides, and check what is actually in force afterwards.
 *
 * The folder must not be a link; its owner becomes the current user; inheritance is cut; the current user, SYSTEM and
 * Administrators get full control and each of `readers` read-and-run only. The ACL is then read back: an owner other
 * than those three, inheritance still on, or any other principal allowed more than read-and-run stops with an error,
 * and so does any failure to set it, so nothing is written into a folder that is not as intended.
 *
 * Args:
 *   readers: PowerShell expressions for the identities that may read, e.g. a SecurityIdentifier or NTAccount.
 */
export function secure_folder(path, readers = [], { run = run_powershell } = {}) {
  return run(`$path = ${quote(path)}
# No folder on the way may be a link either: each ancestor is checked, up to the drive.
$parent = [IO.Path]::GetDirectoryName($path)
while ($parent) {
  if ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "受保护目录 $path 的上级 $parent 是一个链接，已停止" }
  $next = [IO.Path]::GetDirectoryName($parent)
  if (-not $next -or $next -eq $parent) { break }
  $parent = $next
}

if (Test-Path -LiteralPath $path) {
  if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "受保护目录 $path 是一个链接，已停止" }
} else { New-Item -ItemType Directory -Path $path | Out-Null }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$trusted = @($me.Value, $system.Value, $admins.Value)
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
# Only the owner and the access list are written (not the audit list, which would need a privilege the owner lacks).
$item = Get-Item -LiteralPath $path -Force
$sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
$acl = $item.GetAccessControl($sections)
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($rule) }
$acl.SetOwner($me)
foreach ($sid in @($me, $system, $admins)) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inherit, 'None', 'Allow'))) }
foreach ($reader in @(${readers.join(', ')})) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($reader, 'ReadAndExecute', $inherit, 'None', 'Allow'))) }
$item.SetAccessControl($acl)
$read = Get-Acl -LiteralPath $path
$owner = (New-Object Security.Principal.NTAccount($read.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
if ($trusted -notcontains $owner) { throw "受保护目录 $path 的所有者不对：$($read.Owner)" }
if (-not $read.AreAccessRulesProtected) { throw "受保护目录 $path 仍在继承上级权限" }
$allowed = [long]([Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize')
foreach ($rule in $read.Access) {
  $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
  if ($trusted -contains $sid -or $rule.AccessControlType -ne 'Allow') { continue }
  # Rights are a 32-bit mask; generic rights come back negative as Int32, so they are widened before the comparison.
  $rights = [long]([int]$rule.FileSystemRights); if ($rights -lt 0) { $rights += 4294967296 }
  if (($rights -band (-bnot $allowed)) -ne 0) { throw "受保护目录 $path 上 $($rule.IdentityReference) 有超出读取的权限" }
}
'ok'`);
}

function project_acl(script) {
  const encoded = Buffer.from(`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
try { ${script} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`, 'utf16le').toString('base64');
  const result = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr || 'Project ACL failed');
}

/** Refuse to copy while a detached editor, AI CLI or any other process still runs as the tenant. */
export function require_idle_os_user(user, { run = run_powershell } = {}) {
  run(`$account = "$env:COMPUTERNAME\\" + ${quote(user)}
$active = @(Get-Process -IncludeUserName -ErrorAction Stop | Where-Object UserName -eq $account)
if ($active.Count) { throw ("请先结束账号进程 / Close tenant processes: " + ($active.ProcessName -join ', ')) }`, { elevated: true });
}

/** Seal a newly allocated project directory before creating any account files in it. */
export function secure_project_root(path, user = '', { run = project_acl } = {}) {
  if (process.platform !== 'win32') return;
  run(`$drive = [IO.Path]::GetPathRoot(${quote(path)})
$denied = (Get-Acl -LiteralPath $drive).Access | Where-Object {
  $_.AccessControlType -eq 'Deny' -and ($_.IdentityReference.Value -split '\\\\')[-1] -eq ${quote(HOSTED_GROUP)}
}
if ($denied) { throw '托管账号已被禁止访问该卷 / Hosted accounts are blocked on this volume' }`);
  secure_folder(path, [], { run });
  if (user) run(`icacls ${quote(path)} /grant:r ${quote(`${user}:(OI)(CI)M`)} /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw '无法设置项目目录权限 / Failed to grant project access' }`);
}

/** The shared folder, made one that only the owner can change: every account may read and run what is in it. */
export function secure_shared_root({ root = SHARED_ROOT, run = run_powershell } = {}) {
  return secure_folder(root, [`(New-Object Security.Principal.SecurityIdentifier('${USERS_SID}'))`], { run });
}

/** Where an account's instance reads its key: inside the shared folder, in a folder only that account may read. */
export function instance_key_file(account, root = SHARED_ROOT) {
  return join(root, 'keys', account, KEY_FILE);
}

/** Read the capability from the administrator-owned directory secured for this account. */
export function instance_storage_token(account, root = SHARED_ROOT) {
  try { return JSON.parse(readFileSync(join(root, 'keys', account, STORAGE_TOKEN_FILE), 'utf8')).token; }
  catch { return null; }
}

/**
 * Place an account's instance key where its instance (and its members' command lines) can read it and nothing hosted
 * can change it: the shared folder and the account's key folder are secured and checked first, then the key is written
 * by the owner. An account without its own Windows user runs as the owner, so its folder has no extra reader.
 *
 * Returns:
 *   The key file's path.
 */
export function place_instance_key(data, account, key, { root = SHARED_ROOT, run = run_powershell } = {}) {
  if (!/^[0-9a-f]{64}$/.test(String(key))) throw new Error('实例密钥格式不对');
  return place_account_file(data, account, KEY_FILE, `${JSON.stringify({ key })}\n`, { root, run });
}

/**
 * Write one file into the account's folder of the shared folder, which only the owner can change and only the account's
 * Windows user (if any) can read: the folder and every level above are secured and checked first.
 *
 * Returns:
 *   The file's path.
 */
function place_account_file(data, account, file_name, text, { root = SHARED_ROOT, run = run_powershell } = {}) {
  // Each level is secured and checked in turn: the shared folder, the keys folder, then the account's own.
  secure_shared_root({ root, run });
  secure_folder(join(root, 'keys'), [`(New-Object Security.Principal.SecurityIdentifier('${USERS_SID}'))`], { run });
  const user = read_os_users(data)[account]?.user;
  const folder = join(root, 'keys', account);
  secure_folder(folder, user ? [`(New-Object Security.Principal.NTAccount(${quote(user)}))`] : [], { run });
  // A new file of its own (never one that was already there, which could carry its own grants), then only the folder's
  // inherited rights on the final file, checked.
  const path = join(folder, file_name), draft = join(folder, `${randomBytes(12).toString('hex')}.tmp`);
  writeFileSync(draft, text, { flag: 'wx' });
  renameSync(draft, path);
  run(`$file = ${quote(path)}
& icacls $file /reset /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "文件的权限没有重置成功" }
$read = Get-Acl -LiteralPath $file
if ($read.AreAccessRulesProtected) { throw "文件没有沿用所在目录的权限" }
foreach ($rule in $read.Access) { if (-not $rule.IsInherited) { throw "文件带有单独的授权：$($rule.IdentityReference)" } }
'ok'`);
  return path;
}

/** Where the shared copies of this program and of Python are, for accounts with their own Windows user. */
export function shared_paths() {
  return { app: APP_ROOT, local_script: join(APP_ROOT, 'runner', 'discussion_local.mjs'), env_script: join(APP_ROOT, 'runner', 'account_env.mjs'),
    python: join(PYTHON_ROOT, 'python.exe') };
}

/** Copy a folder over an older copy, reporting a file in use (a running instance holds Python) instead of failing. */
function copy_over(source, target, filter) {
  try { cpSync(source, target, { recursive: true, force: true, filter }); return ''; }
  catch (error) { return error.code === 'EBUSY' || error.code === 'EPERM' ? '部分文件正被运行中的实例使用，停止实例后再更新一次' : error.message; }
}

/** Replace the packaged skills tree, including removals, while keeping the old copy if the swap fails. */
export function sync_shared_skills(source, target) {
  const stage = mkdtempSync(join(dirname(target), '.shipped-skills-'));
  const next = join(stage, 'next'), old = join(stage, 'previous');
  let moved_old = false;
  try {
    const packaged = existsSync(source);
    if (packaged) cpSync(source, next, { recursive: true });
    if (existsSync(target)) { renameSync(target, old); moved_old = true; }
    if (packaged) renameSync(next, target);
    moved_old = false;
  } catch (error) {
    if (moved_old) { renameSync(old, target); moved_old = false; }
    throw error;
  } finally {
    if (!moved_old) try { rmSync(stage, { recursive: true, force: true }); } catch { /* a service may still hold the old copy */ }
  }
}

/**
 * Copy what an account's own Windows user needs to run to a folder every user can read: the owner's command-line
 * programs, this program (the owner's npm folder is inside the owner's profile, which other users cannot open) and the
 * Python the owner's instance uses, without its third-party packages, tests and documentation (the website needs only
 * the standard library).
 *
 * Returns:
 *   { installed: [label], missing: [label], warnings: [text] }.
 */
export function install_shared_runtime(python_source = '', { run = run_powershell } = {}) {
  const installed = [], missing = [], warnings = [];
  // Secured before anything is copied in: a file another user put there first would stay theirs.
  secure_shared_root({ run });
  for (const cli of Object.values(cli_sources())) {
    if (!existsSync(cli.source)) { missing.push(cli.label); continue; }
    mkdirSync(dirname(cli.target), { recursive: true });
    const failed = cli.folder ? copy_over(cli.source, cli.target) : (() => { try { cpSync(cli.source, cli.target, { force: true }); return ''; } catch (error) { return error.message; } })();
    // Rooms created from a lone copy keep naming target\codex.exe in their saved settings: its helpers go beside it.
    const legacy_failed = !failed && cli.folder && existsSync(join(cli.target, 'codex.exe')) ? copy_over(join(cli.source, 'bin'), cli.target) : '';
    if (failed || legacy_failed) warnings.push(`${cli.label}：${failed || legacy_failed}`); else installed.push(cli.label);
  }
  mkdirSync(APP_ROOT, { recursive: true });
  let app_failed = APP_PARTS.filter(part => part !== 'skills' && existsSync(join(PACKAGE_ROOT, part)))
    .map(part => copy_over(join(PACKAGE_ROOT, part), join(APP_ROOT, part))).find(Boolean);
  if (!app_failed) {
    try { sync_shared_skills(join(PACKAGE_ROOT, 'skills'), join(APP_ROOT, 'skills')); }
    catch (error) { app_failed = error.message; }
  }
  if (app_failed) warnings.push(`共议程序：${app_failed}`); else installed.push('共议程序');
  // The owner's npm command is inside the owner's profile, out of reach of an account's Windows user.
  mkdirSync(COMMAND_ROOT, { recursive: true });
  writeFileSync(join(COMMAND_ROOT, 'codiscuss.cmd'), `@"${process.execPath}" "${join(APP_ROOT, 'runner', 'codiscuss.mjs')}" %*\r\n`);
  // Members whose shell is Git Bash (Pi for model API members, Claude Code) call plain `codiscuss`, and bash does not try
  // `.cmd`: without this script they find no command (found 2026-11-29 on the test machine, a model API member under
  // an isolated account could neither read the room nor answer).
  const posix = path => path.replaceAll('\\', '/');
  writeFileSync(join(COMMAND_ROOT, 'codiscuss'),
    `#!/bin/sh\nexec "${posix(process.execPath)}" "${posix(join(APP_ROOT, 'runner', 'codiscuss.mjs'))}" "$@"\n`);
  if (python_source && existsSync(python_source)) {
    const failed = copy_over(dirname(python_source), PYTHON_ROOT, source => !PYTHON_SKIP.has(basename(source)));
    if (failed) warnings.push(`Python：${failed}`); else installed.push('Python');
  } else missing.push('Python');
  return { installed, missing, warnings };
}

/** The AI programs the owner upgraded after the shared copy was made: they update themselves, apart from this program. */
export function outdated_programs(clis = cli_sources()) {
  const modified = path => { try { return statSync(path).mtimeMs; } catch { return 0; } };
  return Object.values(clis).filter(cli => {
    const copy = modified(cli.executable || cli.target);
    return copy > 0 && modified(cli.program || cli.source) > copy;
  }).map(cli => cli.label);
}

/** Which shared programs are installed ({ claude, codex, agy, app, python } booleans), the shared program's version, and which are behind. */
export function shared_cli_state() {
  const paths = shared_paths();
  let app_version = '';
  try { app_version = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')).version; } catch { /* not installed */ }
  return { ...Object.fromEntries(Object.entries(cli_sources()).map(([key, cli]) => [key, existsSync(cli.executable || cli.target)])),
    app: existsSync(paths.local_script), python: existsSync(paths.python), app_version, outdated: outdated_programs() };
}

// ---- The instance of an account with its own Windows user: a scheduled task ----
//
// The instance runs as a scheduled task of the account's Windows user that runs whether or not anyone is signed in: it
// is then in a session of its own with no desktop, out of reach of the owner's windows, keyboard and clipboard (a
// program started with the user's credentials on the owner's desktop would share them), and it comes back when the
// computer starts. The task runs START_SCRIPT from the account's folder of the shared folder, which only the owner can
// change; it starts the instance only while RUN_FLAG is there (the owner's start puts it, the owner's stop removes it),
// so an instance the owner stopped stays stopped after a restart.

const START_SCRIPT = 'start-instance.ps1';
const RUN_FLAG = 'run.flag';
const TASK_PREFIX = 'CoDiscuss instance ';

/** The scheduled task of one account's instance. */
export function task_name(account) {
  return `${TASK_PREFIX}${account}`;
}

let cached_owner_sid = '';

/** The owner's own security identifier (granted by the elevated scripts, even when another administrator elevates). */
function owner_sid({ run = run_powershell } = {}) {
  if (!cached_owner_sid) cached_owner_sid = run('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
  return cached_owner_sid;
}

/**
 * PowerShell defining `[CoDiscussLsa]::Grant(sid, right)`, which gives a user a logon right. The instance task logs its
 * user on as a batch job, which Windows (Pro) allows only Administrators, Backup Operators and Performance Log Users by
 * default: without the right the task never runs (event 4625, logon type 4; seen 2026-11-14 on the hosting test
 * computer), and Register-ScheduledTask does not grant it.
 */
const BATCH_LOGON_SCRIPT = `if (-not ('CoDiscussLsa' -as [type])) { Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class CoDiscussLsa {
  [StructLayout(LayoutKind.Sequential)] struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LsaAttributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public int Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, int access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LsaString[] rights, int count);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  const int POLICY_CREATE_ACCOUNT = 0x10, POLICY_LOOKUP_NAMES = 0x800;
  public static void Grant(string sid, string right) {
    var attributes = new LsaAttributes();
    IntPtr policy;
    uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES, out policy);
    if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    var text = new LsaString { Buffer = Marshal.StringToHGlobalUni(right), Length = (ushort)(right.Length * 2), MaximumLength = (ushort)((right.Length + 1) * 2) };
    try {
      var id = new SecurityIdentifier(sid);
      var bytes = new byte[id.BinaryLength];
      id.GetBinaryForm(bytes, 0);
      status = LsaAddAccountRights(policy, bytes, new[] { text }, 1);
      if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    } finally { Marshal.FreeHGlobal(text.Buffer); LsaClose(policy); }
  }
}
'@ }`;

/**
 * PowerShell, run elevated, that (re)registers the account's instance task as `user` with the SecureString in
 * `password_variable`, and lets the owner (`sid`) start it without elevation.
 */
function register_task_script(account, user, password_variable, sid) {
  const script = join(SHARED_ROOT, 'keys', account, START_SCRIPT);
  return `${BATCH_LOGON_SCRIPT}
[CoDiscussLsa]::Grant((New-Object Security.Principal.NTAccount(${quote(user)})).Translate([Security.Principal.SecurityIdentifier]).Value, 'SeBatchLogonRight')
$action = New-ScheduledTaskAction -Execute ${quote(POWERSHELL)} -Argument ${quote(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`)}
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR(${password_variable}))
Register-ScheduledTask -TaskName ${quote(task_name(account))} -Action $action -Trigger $trigger -Settings $settings -User ${quote(user)} -Password $plain -RunLevel Limited -Force | Out-Null
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$task = $service.GetFolder('\').GetTask(${quote(task_name(account))})
$task.SetSecurityDescriptor($task.GetSecurityDescriptor(4) + '(A;;GRGX;;;${sid})', 0)`;
}

/** Register the instance task of an account isolated before instances ran as tasks (one elevation prompt). */
function register_instance_task(data, account, { run = run_powershell } = {}) {
  const record = read_os_users(data)[account];
  run(`$secure = ${secure_secret(record.secret)}
${register_task_script(account, record.user, '$secure', owner_sid({ run }))}
'ok'`, { elevated: true });
}

/**
 * Start one account's instance as its Windows user, in the background: write its start script and run flag, then start
 * its task. The instance keeps running after this returns; a protected instance, and every member it starts, gets the
 * key file it proves itself with.
 */
/**
 * Set only in an instance running as an account's own Windows user, whose home holds nothing of the owner's: the one
 * place where destroying all rooms may clear its AI software's conversations, and where kept scheduling feedback goes.
 */
export const ISOLATED_ACCOUNT_VARIABLE = 'CODISCUSS_ISOLATED_ACCOUNT';

export function start_instance_as_user(data, account, service_home, local_script, node = process.execPath, { key_file = '', panel_port, run = run_powershell } = {}) {
  const record = read_os_users(data)[account];
  if (!record) throw new Error(`账号 ${account} 还没有 Windows 用户，请先隔离这个账号`);
  const storage_file = panel_port ? place_account_file(data, account, STORAGE_TOKEN_FILE,
    JSON.stringify({ account, port: panel_port, token: randomBytes(32).toString('hex') }), { run }) : '';
  const soffice = find_system_soffice();
  place_account_file(data, account, START_SCRIPT, `﻿$flag = ${quote(join(SHARED_ROOT, 'keys', account, RUN_FLAG))}
if (-not (Test-Path -LiteralPath $flag)) { exit 0 }
$env:DISCUSS_SERVICE_HOME = ${quote(service_home)}
$env:DISCUSS_ATTACHMENT_POLICY_FILE = ${quote(policy_path(data))}
$env:DISCUSS_OBJECT_STORAGE_QUOTA_FILE = ${quote(object_quota_path(data, account))}
${storage_file ? `$env:DISCUSS_OBJECT_STORAGE_ADMIN_FILE = ${quote(storage_file)}\n` : ''}$env:Path = ${quote(`${COMMAND_ROOT};`)} + $env:Path${soffice ? ' + ' + quote(';' + dirname(soffice)) : ''}
$env:${NO_DESKTOP_VARIABLE} = '1'
$env:${ISOLATED_ACCOUNT_VARIABLE} = '1'
${key_file ? `$env:DISCUSS_ENTRY_KEY_FILE = ${quote(key_file)}\n` : ''}Set-Location -LiteralPath ${quote(service_home)}
& ${quote(node)} ${quote(local_script)} run
exit $LASTEXITCODE
`, { run });
  writeFileSync(join(SHARED_ROOT, 'keys', account, RUN_FLAG), `${Date.now()}\n`);
  const name = quote(task_name(account));
  const found = run(`if (Get-ScheduledTask -TaskName ${name} -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`);
  if (found !== 'yes') register_instance_task(data, account, { run });
  run(`Start-ScheduledTask -TaskName ${name}
'ok'`);
}

/** Whether the owner requested that this isolated instance keep running. */
export function instance_flag_set(account) {
  return existsSync(join(SHARED_ROOT, 'keys', account, RUN_FLAG));
}

/** Withdraw the owner's request to run this isolated instance. */
export function clear_instance_flag(account) {
  rmSync(join(SHARED_ROOT, 'keys', account, RUN_FLAG), { force: true });
}
