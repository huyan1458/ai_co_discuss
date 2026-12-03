/** npm bootstrap and per-user setup; never logs in or starts an AI conversation. */
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

import { atomic_json } from './files.mjs';
import { is_legacy_codiscuss_agy_rule } from './adapters/antigravity_cli.mjs';
import { setup_clients } from './adapters/profiles.mjs';
import { launch_settings, save_launch_settings } from './discussion_launch.mjs';
import { assert_shared_home, service_home } from './discussion_service.mjs';
import { SKILLS, install_optional_skills, install_skills, install_workflows, remove_legacy_skills, retire_steward_skills, shipped_optional_skills, shipped_workflows } from './discussion_skills.mjs';
import { ask, checkbox_prompt, intro, outro, pad, short_path, spinner, step, styled, text_width, tone, tree_prompt } from './discussion_tui.mjs';
import { launcher_installed } from './launcher.mjs';
import { ask_hosting, configure_hosting, finish_hosting, hosting_requested } from './hosting_setup.mjs';
import { t } from './i18n.mjs';
export { checkbox_prompt } from './discussion_tui.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PROBE_TIMEOUT = 10000;
const MIN_NODE_MAJOR = 24;
const DEFAULT_PORT = 8765;
const ATTENTION_EXIT_CODE = 2;
const AGY_SETTINGS = ['.gemini', 'antigravity-cli', 'settings.json'];
const AGY_RULE_RECORD = 'agy-permission.json';
const AGY_SETTINGS_BACKUP = 'agy-settings.backup.json';
const SKILL_RECORD = 'skills-manifest.json';
const CLIENTS = Object.fromEntries(setup_clients().map(client => [client.key, client]));
const OPTIONS = { yes: { type: 'boolean' }, clients: { type: 'string' }, python: { type: 'string' },
  ...Object.fromEntries(Object.keys(CLIENTS).map(key => [key, { type: 'string' }])),
  port: { type: 'string' }, prefix: { type: 'string' }, 'skills-home': { type: 'string' },
  'no-start': { type: 'boolean' }, hosting: { type: 'boolean' }, 'no-hosting': { type: 'boolean' }, 'no-open': { type: 'boolean' }, workflows: { type: 'boolean' }, 'optional-skills': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  'public-host': { type: 'string' }, 'tunnel-name': { type: 'string' }, 'entry-port': { type: 'string' } };
const HELP = t(`用法：codiscuss install [选项] / codiscuss setup [选项]
install 将当前 npm 包安装为持久命令，再运行 setup；setup 配置已有安装。
  --yes                     使用已检测且支持自动接入的软件，冲突保留并报告
  --clients codex,claude,antigravity,grok,codebuddy,cursor  选择 CLI；none 只配置网站
  --python PATH             指定 Python 3.10+ 原生可执行文件
  --codex/--claude/--antigravity/--grok/--codebuddy/--cursor PATH  指定 CLI（Windows 为 .exe，Cursor 也支持 .cmd）
  --port PORT               本机网站端口，默认 8765
  --no-start / --no-open     只配置 / 启动但不打开浏览器
  --prefix DIR              npm 安装前缀（install）
  --skills-home DIR         技能用户根目录（默认当前用户目录）
  --hosting / --no-hosting  在 Windows 上安装 / 跳过托管所需组件，不改变托管服务开关；启用在管理面板 → 设置 → 托管服务
  --entry-port PORT         登录入口端口，默认 8780
  --public-host 域名         外网地址（可选），如 codiscuss.example.com；终端里运行 --hosting 而不给时会询问。域名须已托管在 Cloudflare；会安装 cloudflared、
                            在浏览器里授权 Cloudflare、建固定隧道并添加域名记录，隧道由管理面板运行
  --tunnel-name NAME        Cloudflare 隧道名，默认 codiscuss
  --workflows               安装全部随包工作流，已有同名的覆盖为最新版（原来的先备份到服务目录 backups/）；
                            交互运行时也可在“安装配置”里逐个勾选；不选则不安装，选择不会记住
  --optional-skills         安装全部可选随包技能（如 forum-browsing）到已选软件的技能目录；本地已有改动的保留原件并报告冲突；
                            交互运行时也可在“安装配置”里逐个勾选；不选则不安装，选择不会记住
仅检测 CLI。Antigravity（显示名 Gemini）使用 agy；Grok Build 使用 grok；CodeBuddy Code 使用 codebuddy。
Cursor 当前只安装技能，可手动参与；全自动接入尚未提供。已有软件设置保留。
显式软件路径可更新已支持的 CLI 配置。安装不会开始讨论。
中文摘要写入 stderr；输出被重定向或加 --json 时结果 JSON 写入 stdout；退出码 0=完成，2=配置待处理，1=失败。
`);

/** Read local settings stored outside the npm installation. */
export function local_settings(home = service_home()) {
  const path = join(home, 'local-settings.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

/** Use the instance's configured Python for room commands and their background workers. */
export function website_python(home) {
  return local_settings(home).python || (process.platform === 'win32' ? 'python' : 'python3');
}

/** Validate prerequisites before installing a package or changing configuration. */
function setup_environment(options) {
  if (Number(process.versions.node.split('.')[0]) < MIN_NODE_MAJOR) throw new Error(t('需要 Node.js 24+，请升级后重试。'));
  const home = service_home();
  assert_shared_home(home);
  const previous = local_settings(home);
  const python = detect_python(options.python || previous.python);
  const port = Number(options.port || previous.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('端口必须为 1–65535 的整数'));
  return { home, python, port };
}

/** Summarise the checked runtime in one short line for the styled installer. */
function environment_line(python, port) {
  const probe = spawnSync(python, ['-c', 'import sys; print(".".join(map(str, sys.version_info[:3])))'],
    { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT });
  return t('Node {value1} · Python {value2} · 端口 {value3}', { value1: process.version.slice(1), value2: probe.stdout?.trim() || short_path(python), value3: port });
}

/** Find executable PATH entries, explicitly allowing Cursor's Windows .cmd launcher. */
function* path_programs(name, search_path, allow_cmd = false) {
  const suffixes = process.platform === 'win32' ? (allow_cmd ? ['.exe', '.cmd'] : ['.exe']) : [''];
  for (const directory of search_path.split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const path = join(directory.replace(/^"|"$/g, ''), `${name}${suffix}`);
      try {
        if (!statSync(path).isFile()) continue;
        accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        yield path;
      } catch { /* Continue through PATH when an entry is absent or not executable. */ }
    }
  }
}

function path_program(name, search_path = process.env.PATH || '', allow_cmd = false) {
  return path_programs(name, search_path, allow_cmd).next().value || '';
}

/** Find native Windows executables behind npm shims, skipping upgrade leftovers. */
function npm_native_binary(search_path, [scope, binary]) {
  const roots = search_path.split(delimiter).filter(Boolean)
    .map(directory => join(directory, 'node_modules', scope));
  const queue = roots.filter(existsSync).map(path => [path, 0]);
  for (let index = 0; index < queue.length; index++) {
    const [directory, depth] = queue[index];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isFile() && entry.name === binary) return path;
      if (entry.isDirectory() && !entry.name.startsWith('.') && depth < 7) queue.push([path, depth + 1]);
    }
  }
  return '';
}

/** Probe Python, recording sys.executable so aliases and py launcher arguments are unnecessary later. */
export function detect_python(explicit = '') {
  const candidates = explicit ? [[explicit]] : [['python3'], ['python'], ['py', '-3']];
  for (const [command, ...args] of candidates) {
    const result = spawnSync(command, [...args, '-c',
      'import json,sys; print(json.dumps({"path":sys.executable,"version":list(sys.version_info[:3])}))'],
    { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT });
    if (result.status !== 0) continue;
    try {
      const found = JSON.parse(result.stdout);
      if (found.version[0] === 3 && found.version[1] >= 10 && isAbsolute(found.path)) return found.path;
    } catch { /* Try the next installed Python. */ }
  }
  throw new Error(t('未找到 Python 3.10+；安装后重试，或用 --python 指定可执行文件。'));
}

/** Probe the fixed --version argument; Cursor's Windows launcher runs through a fixed PowerShell command. */
function probe_cli(executable, allow_cmd) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT };
  if (process.platform === 'win32' && /\.cmd$/i.test(executable) && allow_cmd) {
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '& $env:DISCUSS_PROBE_PATH --version; exit $LASTEXITCODE'],
    { ...options, env: { ...process.env, DISCUSS_PROBE_PATH: executable } });
  }
  if (process.platform === 'win32' && !/\.exe$/i.test(executable)) return null;
  return spawnSync(executable, ['--version'], options);
}

function* native_candidates(client, search_path, env) {
  const windows = process.platform === 'win32';
  const defaults = (windows ? client.windows_paths : client.posix_paths) || [];
  for (const command of client.commands) yield* path_programs(command, search_path, client.allow_cmd);
  for (const [root, ...parts] of defaults) if (env[root]) yield join(env[root], ...parts);
  if (windows && client.windows_npm) {
    const path = npm_native_binary(search_path, client.windows_npm);
    if (path) yield path;
  }
}

function find_native_client(client, candidates) {
  for (const path of candidates) {
    const probe = probe_cli(path, client.allow_cmd);
    if (probe?.status === 0 && !client.reject_version?.test((probe.stdout || probe.stderr || '').trim())) return path;
  }
  return '';
}

/** Verify declared CLI entry points, without checking login or calling a model. */
export function detect_clients(options = {}, search_path = process.env.PATH || '', env = process.env) {
  return Object.entries(CLIENTS).map(([key, client]) => {
    const explicit = options[key] && resolve(options[key]);
    const candidates = explicit ? [explicit] : native_candidates(client, search_path, env);
    const executable = find_native_client(client, candidates);
    if (explicit && !executable) throw new Error(t('{value1} 路径无法运行：{value2}', { value1: client.name, value2: explicit }));
    return { ...client, executable: executable || '' };
  });
}

/** Select detected clients interactively or through explicit noninteractive options. */
async function selected_clients(options, detected) {
  let choice = options.clients;
  if (choice === undefined && !options.yes) {
    if (!process.stdin.isTTY) throw new Error(t('非交互终端请使用 --yes 或 --clients；只配置网站可用 --clients none。'));
    const items = detected.map(item => ({ label: item.name, hint: item.executable ? short_path(item.executable) : t('未检测到 CLI'),
      checked: Boolean(item.executable && item.adapter), disabled: !item.executable }));
    const checked = await checkbox_prompt(t('选择要接入的软件'), items);
    choice = detected.filter((_, index) => checked[index]).map(item => item.key).join(',') || 'none';
  } else if (!styled) for (const item of detected) process.stderr.write(`${item.name}：${item.executable || t('未检测到 CLI')}\n`);
  return requested_clients(choice, detected);
}

/**
 * The install settings of this run: which shipped workflows to install, whether to build the 共议 launcher, and whether
 * hosting (the management panel) is on.
 * Workflows: nothing by default; an interactive run offers them unchecked, a non-interactive one installs them only with
 * --workflows. Never remembered.
 * Launcher: always offered to an interactive run on Windows, checked while the exe or its desktop shortcut is missing and
 * unchecked (to rebuild) once both exist; a non-interactive run never builds it (`codiscuss launcher` does).
 * Hosting components: offered unchecked on Windows, unless an explicit option already selects or skips them.
 */
/** Build the unchecked interactive tree group for optional shipped skills in the current CLI language. */
export function optional_skill_group(skills = shipped_optional_skills( undefined ), locale) {
  const list = locale ? shipped_optional_skills(locale) : skills;
  return {
    key: 'optional_skills',
    label: t('可选随包技能', undefined, locale),
    description: t('把安装包附带的可选技能装进已选软件的技能目录；本地已存在且有改动时保留原件并报告冲突，不静默覆盖', undefined, locale),
    items: list.map(item => ({ label: item.label, hint: item.name, description: item.description, checked: false })),
  };
}

async function install_choices(options, home, has_clients = true) {
  const optional_skills = shipped_optional_skills();
  const shipped = shipped_workflows();
  const windows = process.platform === 'win32';
  const offer_optional_skills = options['optional-skills'] === undefined && optional_skills.length > 0 && has_clients;
  const offer_workflows = options.workflows === undefined && shipped.length;
  const offer_hosting = windows && !(options.hosting || options['no-hosting'] || options['public-host'] || options['entry-port']);
  const defaults = { optional_skills: options['optional-skills'] ? optional_skills.map(item => item.name) : [],
    workflows: options.workflows ? shipped.map(item => item.name) : [], launcher: false,
    hosting: hosting_requested(options) };
  // The tree needs key-by-key input; a terminal that cannot give it keeps the default.
  if (options.yes || !process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function'
    || (!offer_optional_skills && !offer_workflows && !windows)) return defaults;
  const installed = windows && launcher_installed(home);
  const groups = [];
  if (offer_optional_skills) groups.push(optional_skill_group(optional_skills));
  if (offer_workflows) groups.push({ key: 'workflows', label: t('随包工作流'),
    description: t('把安装包自带的工作流装进本机工作流库；已有同名的覆盖为最新版，原来那份先备份到服务目录 backups/workflows/'),
    items: shipped.map(item => ({ label: item.label, hint: item.name, description: item.description, checked: false })) });
  if (windows) groups.push({ key: 'launcher', label: t('桌面快捷方式'),
    description: t('在桌面与开始菜单放一个“共议”，双击启动网站与讨论服务；以后也可运行 codiscuss launcher 生成'),
    items: [installed
      ? { label: t('重新生成“共议”快捷方式'), hint: 'launcher', description: t('已经有了；Node 或共议的安装位置变了、双击打不开时再勾选'), checked: false }
      : { label: t('创建“共议”快捷方式'), hint: 'launcher', description: t('用本机自带的 C# 编译器生成 共议.exe，不下载任何东西'), checked: true }] });
  if (offer_hosting) groups.push({ key: 'hosting', label: t('托管服务'),
    items: [{ label: t('安装托管所需组件'), hint: 'hosting', description: t('只安装组件，启用在管理面板 → 设置 → 托管服务'),
      checked: defaults.hosting }] });
  const picked = await tree_prompt(t('安装配置'), groups);
  const chosen = key => picked[groups.findIndex(group => group.key === key)];
  return {
    optional_skills: offer_optional_skills ? optional_skills.filter((_, index) => chosen('optional_skills')[index]).map(item => item.name) : defaults.optional_skills,
    workflows: offer_workflows ? shipped.filter((_, index) => chosen('workflows')[index]).map(item => item.name) : defaults.workflows,
    launcher: windows && chosen('launcher')[0],
    hosting: offer_hosting ? chosen('hosting')[0] : defaults.hosting,
  };
}

/**
 * Build the launcher in a worker thread: it renders the icon with Edge and compiles the exe through synchronous calls that
 * take several seconds, which on the main thread would freeze the spinner and look like a hang.
 */
function install_launcher_in_worker(home) {
  const module = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'launcher.mjs')).href;
  // Only dynamic imports, so the code runs whether Node evaluates it as CommonJS or as a module.
  const code = `import('node:worker_threads').then(async ({ parentPort, workerData }) => {
  try { parentPort.postMessage({ result: (await import(workerData.module)).install_launcher(workerData.home) }); }
  catch (error) { parentPort.postMessage({ error: error.message }); }
});`;
  return new Promise((done, fail) => {
    const worker = new Worker(code, { eval: true, workerData: { module, home } });
    worker.once('message', message => message.error ? fail(new Error(message.error)) : done(message.result));
    worker.once('error', fail);
  });
}

/** Validate an explicit selection without prompting or changing files. */
function requested_clients(choice, detected) {
  const available = detected.filter(item => item.executable);
  const keys = !choice ? available.filter(item => item.adapter).map(item => item.key)
    : choice === 'none' ? [] : choice.split(',').map(item => item.trim());
  for (const key of keys) {
    if (!CLIENTS[key]) throw new Error(t('不支持的软件：{value1}', { value1: key }));
    if (!available.some(item => item.key === key)) throw new Error(t('{value1} 未检测到，请安装其 CLI 或提供路径。', { value1: key }));
  }
  return detected.filter(item => keys.includes(item.key));
}

/** Compare executable destinations, including symlinks and Windows path casing. */
function same_executable(left, right) {
  const canonical = path => {
    if (!path) return '';
    const value = existsSync(path) ? realpathSync(path) : resolve(path);
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  return canonical(left) === canonical(right);
}

/** Resolve an existing profile mismatch without silently switching the user's client. */
async function choose_profile(client, current, options) {
  const detected = { adapter: client.adapter, executable: client.executable };
  if (!client.adapter) return { client: client.name, status: 'manual' };
  const differs = current && (current.adapter !== client.adapter || !same_executable(current.executable, client.executable));
  let update = Boolean(options[client.key]), acknowledged = false;
  if (differs && !update && !options.yes && process.stdin.isTTY) {
    const choice = await ask(t(`{value1} 已有配置：{value2} / {value3}
检测到 CLI：{value4}
保留已有配置或更新为此 CLI？`, { value1: client.name, value2: current.adapter || t('未设置类型'), value3: current.executable || t('未设置路径'), value4: client.executable }), t('[保留/更新，默认保留]'));
    update = ['更新', 'update', 'u'].includes(choice.trim().toLowerCase());
    acknowledged = !choice.trim() || ['保留', 'keep', 'k'].includes(choice.trim().toLowerCase());
  }
  if (differs && !update) return { client: client.name, status: acknowledged ? 'retained' : 'pending',
    effective: { adapter: current.adapter, executable: current.executable }, detected,
    action: t('如需更新，运行 codiscuss setup --clients {value1} --{value2} "{value3}"；交互 setup 也可确认保留。', { value1: client.key, value2: client.key, value3: client.executable }) };
  return { client: client.name, status: 'configured', effective: detected };
}

/**
 * Remove global agy rules that earlier versions added; agy permissions now live only in each discussion project.
 * Only rules recorded by the installer are removed, after a backup; other settings and user rules stay untouched.
 */
export function remove_legacy_agy_rules(home, user_home) {
  const record = join(home, AGY_RULE_RECORD);
  const has_record = existsSync(record);
  const path = join(user_home, ...AGY_SETTINGS);
  if (!has_record && !existsSync(path)) return null;
  const saved = has_record ? JSON.parse(readFileSync(record, 'utf8')) : {};
  const legacy = saved.rules || (saved.rule ? [saved.rule] : []);
  let settings = {};
  try { if (existsSync(path)) settings = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return has_record ? { client: 'Antigravity', status: 'invalid', path } : null; }
  const allow = settings.permissions?.allow ?? [];
  if (!Array.isArray(allow)) return has_record ? { client: 'Antigravity', status: 'invalid', path } : null;
  const next = allow.filter(rule => !legacy.includes(rule) && !is_legacy_codiscuss_agy_rule(rule));
  if (next.length !== allow.length) {
    mkdirSync(home, { recursive: true });
    copyFileSync(path, join(home, AGY_SETTINGS_BACKUP));
    atomic_json(path, { ...settings, permissions: { ...settings.permissions, allow: next } });
  }
  if (has_record) rmSync(record);
  if (!has_record && next.length === allow.length) return null;
  return { client: 'Antigravity', status: next.length !== allow.length ? 'removed' : 'unchanged', path };
}

/** Follow a linked skill directory so clients sharing one folder install a single copy. */
function real_directory(path) {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/** True when an entry's include_only/exclude patterns let agy load every discussion skill; invalid patterns count as filtering. */
function entry_loads_skills(entry) {
  const matches = (patterns, name) => patterns.some(pattern => {
    try { return new RegExp(`^(?:${pattern})$`).test(name); } catch { return true; }
  });
  const include = Array.isArray(entry.include_only) ? entry.include_only : null;
  const exclude = Array.isArray(entry.exclude) ? entry.exclude : [];
  return SKILLS.every(name => (!include || matches(include, name)) && !matches(exclude, name));
}

/** Absolute directories in the client's skill config; on Windows it leaves ~/ unexpanded. */
function configured_skill_entries(user_home, config_path) {
  if (!config_path) return [];
  const path = join(user_home, ...config_path);
  let config;
  try { config = JSON.parse(readFileSync(path, 'utf8')); } catch { return []; }
  return (Array.isArray(config?.entries) ? config.entries : [])
    .filter(entry => typeof entry?.path === 'string' && entry_loads_skills(entry)).map(entry => entry.path)
    .map(value => process.platform !== 'win32' && value.startsWith('~/') ? join(user_home, value.slice(2)) : value)
    .filter(value => isAbsolute(value)).map(real_directory);
}

/** Pick the directory each client really reads; agy reuses a skills.json entry instead of its own folder. */
function skill_targets(selected, user_home) {
  const own = new Map(selected.map(client => [client.key, real_directory(join(user_home, ...client.skills))]));
  return selected.map(client => {
    const directory = own.get(client.key);
    const entries = configured_skill_entries(user_home, client.skills_config);
    if (!entries.length) return { client, directory, own: directory };
    const others = selected.filter(item => item.key !== client.key).map(item => own.get(item.key));
    return { client, directory: entries.find(entry => others.includes(entry)) || entries[0], own: directory };
  });
}

/** Save the selected effective profiles and copy complete skills without overwriting edits. */
async function configure_clients(home, selected, options, existing, optional_skill_names = []) {
  const participants = { ...existing };
  const skills = [], optional_skills = [], profiles = [];
  const user_home = resolve(options['skills-home'] || homedir());
  const record = join(home, SKILL_RECORD), installed = new Map();
  for (const { client, directory, own } of skill_targets(selected, user_home)) {
    const profile = await choose_profile(client, participants[client.name], options);
    profiles.push(profile);
    if (profile.status === 'configured') participants[client.name] = { ...participants[client.name], ...profile.effective };
    if (!installed.has(directory)) installed.set(directory, {
      retired: retire_steward_skills(directory, record),
      results: install_skills(directory, record),
      optional: optional_skill_names.length ? install_optional_skills(directory, record, optional_skill_names) : [],
    });
    const retired = [client.legacy_skills && real_directory(join(user_home, ...client.legacy_skills)), own]
      .filter(path => path && path !== directory);
    const current = installed.get(directory);
    skills.push({ client: client.name, results: current.results,
      legacy: [...current.retired, ...retired.flatMap(path => [...retire_steward_skills(path, record), ...remove_legacy_skills(path, record)])] });
    if (current.optional.length) optional_skills.push({ client: client.name, results: current.optional });
  }
  save_launch_settings(home, { participants });
  const legacy = remove_legacy_agy_rules(home, user_home);
  return { skills, ...(optional_skills.length ? { optional_skills } : {}), profiles, permissions: legacy ? [legacy] : [] };
}

/** Exclude npm exec's temporary command wrappers when checking persistent availability. */
function persistent_search_path() {
  return (process.env.PATH || '').split(delimiter).filter(path => !path.split(/[\\/]/).includes('_npx')).join(delimiter);
}

/** Verify the resolved persistent npm command belongs to this installation and can run. */
export function check_command(search_path = persistent_search_path()) {
  const executable = path_program('codiscuss', search_path, true);
  const cli = join(ROOT, 'runner', 'codiscuss.mjs');
  const package_root = resolve(ROOT);
  const prefix = basename(dirname(package_root)) === 'node_modules' ? dirname(dirname(package_root)) : '';
  const directory = prefix ? (process.platform === 'win32' ? prefix : join(dirname(prefix), 'bin')) : '';
  if (!executable) return { status: 'missing', directory,
    action: directory ? t('将 {value1} 加入 PATH，重新打开终端后运行 codiscuss setup。', { value1: directory })
      : t('尚未找到持久命令，请先运行 install，再重新打开终端运行 codiscuss setup。') };
  const target = process.platform === 'win32' ? join(dirname(executable), 'node_modules', 'ai_co_discuss', 'runner', 'codiscuss.mjs') : executable;
  const shim_matches = process.platform !== 'win32' || (/\.cmd$/i.test(executable)
    && readFileSync(executable, 'utf8').replaceAll('\\', '/').includes('node_modules/ai_co_discuss/runner/codiscuss.mjs'));
  if (!shim_matches || !same_executable(target, cli)) return { status: 'shadowed', path: executable, directory,
    action: t('PATH 中的 {value1} 未指向本次安装；{value2}，再运行 setup。', { value1: executable, value2: directory ? t('将 {value1} 放在旧入口之前', { value1: directory }) : t('先运行 install 安装本版本') }) };
  const probe = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '& $env:DISCUSS_COMMAND_PATH --help; exit $LASTEXITCODE'],
      { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT, env: { ...process.env, PATH: search_path, DISCUSS_COMMAND_PATH: executable } })
    : spawnSync(executable, ['--help'], { encoding: 'utf8', timeout: PROBE_TIMEOUT, env: { ...process.env, PATH: search_path } });
  return probe.status === 0 ? { status: 'ready', path: executable }
    : { status: 'failed', path: executable, action: t('命令无法运行：{value1}；请在终端运行此入口的 --help 检查 Node 和执行权限，再运行 setup。', { value1: executable }) };
}

/** Collect only unresolved setup work, keeping actual AI execution a separate validation. */
function setup_issues(result) {
  const issues = result.profiles.filter(profile => profile.status === 'pending')
    .map(profile => t('{value1} 保留了与检测结果不同的配置。{value2}', { value1: profile.client, value2: profile.action }));
  for (const group of [...result.skills, ...(result.optional_skills || [])]) for (const skill of group.results) {
    if (skill.status === 'conflict') issues.push(t('{value1} 技能冲突，已保留 {value2}；请核对并移走需替换的旧副本，再运行 setup。', { value1: group.client, value2: skill.path }));
  }
  for (const group of result.skills) for (const skill of group.legacy) {
    if (skill.status === 'kept') issues.push(t('{value1} 旧技能目录中的副本有改动，已保留 {value2}；软件会同时加载新旧两份，请核对后删除。', { value1: group.client, value2: skill.path }));
  }
  for (const permission of result.permissions) {
    if (permission.status === 'invalid') issues.push(t('{value1} 设置文件无法解析，未能移除旧版全局放行规则：{value2}；修复后重新运行 setup，否则全自动讨论会拒绝交付给 agy。', { value1: permission.client, value2: permission.path }));
  }
  if (result.command.status !== 'ready') issues.push(result.command.action);
  return issues;
}

/** Ask before restarting a running website; non-interactive runs never stop it and report the pending restart instead. */
async function confirm_restart(reason, options) {
  if (options.yes || !process.stdin.isTTY) return false;
  const choice = await ask(t(`{value1}
重启后生效。重启会暂停进行中的讨论；进行中的执行会中断，随后在原会话里自动续跑。现在重启？`, { value1: reason }), t('[Y/N，默认 Y]'));
  return !choice.trim() || ['重启', 'restart', 'r', 'y', 'yes'].includes(choice.trim().toLowerCase());
}

/** Configure Python, selected clients and skills, returning partial results on startup failure. */
async function setup(options) {
  intro(t('配置 AI CoDiscuss'), PACKAGE.version, t('让不同 AI 在各自软件中协作的共享讨论空间'));
  const { home, python, port } = setup_environment(options);
  if (styled && !process.env.CODISCUSS_TUI_NESTED) step(t('运行环境就绪'), [environment_line(python, port)]);
  const scan = spinner(t('检测已安装的 AI 软件'));
  const detected = detect_clients(options);
  const width = Math.max(...detected.map(item => text_width(item.name)));
  const listed = options.clients !== undefined || options.yes
    ? detected.map(item => `${pad(item.name, width)}  ${tone.dim(item.executable ? short_path(item.executable) : t('未检测到 CLI'))}`) : [];
  scan.done(t('检测到 {value1} 个可接入的 CLI', { value1: detected.filter(item => item.executable).length }), listed);
  const selected = await selected_clients(options, detected);
  const choices = await install_choices(options, home, selected.length > 0);
  const workflow_names = choices.workflows;
  const configured = await configure_clients(home, selected, options, launch_settings(home).participants, choices.optional_skills);
  // The remote entry is retired: a saved remote_port from an older version is dropped here.
  const { remote_port: retired, ...kept } = local_settings(home);
  atomic_json(join(home, 'local-settings.json'), { ...kept, python, port });
  step(t('已写入软件配置与技能'), configured.skills.map(group => `${pad(group.client, width)}  ${tone.dim(short_path(dirname(group.results[0].path)))}`));
  // Shipped workflows are installed only when asked for each time, so a copy the user or a host edited is never replaced unasked.
  const workflows = workflow_names.length ? install_workflows(home, workflow_names) : [];
  // Model API members run in Pi, which codiscuss installs itself, at the release this version pins.
  let pi = null, pi_error = '';
  // A given Pi (CODISCUSS_PI_CLI, as in tests) is used as it is.
  if (!process.env.CODISCUSS_PI_CLI) {
    const pi_step = spinner(t('安装 Pi（模型 API 成员的运行框架）'));
    try {
      pi = await (await import('./pi_runtime.mjs')).install_pi(home);
      pi_step.done(`Pi ${pi.version}${pi.updated ? t(' 已安装') : t(' 已就绪')}`);
    } catch (error) { pi_error = error.message; pi_step.fail(t('Pi 安装失败：{value1}', { value1: error.message })); }
  }
  let launcher = null, launcher_error = '';
  if (choices.launcher) {
    const work = spinner(t('生成“共议”程序与桌面快捷方式'));
    try {
      launcher = await install_launcher_in_worker(home);
      work.done(t('“共议”快捷方式已就绪'), [tone.dim(short_path(launcher.shortcuts[0]))]);
    } catch (error) { launcher_error = error.message; work.fail(error.message); }
  }
  // Hosting asked for: the entry, its optional outside address and starting with Windows, before the service starts.
  const hosting_setup = choices.hosting;
  let hosting = null;
  if (hosting_setup) {
    // The outside address is asked here when not given (a terminal run): the domain, the tunnel name, the Cloudflare checks.
    const show = (title, lines) => styled ? step(title, lines, tone.yellow('▲')) : process.stderr.write(`${[title, ...lines].join('\n')}\n`);
    await ask_hosting(home, options, { ask, show });
    // No spinner: installing cloudflared and signing in to Cloudflare print and wait for the owner.
    hosting = await configure_hosting(home, options, { already_enabled: kept.hosting === true, say: line => process.stderr.write(`${line}\n`) });
    step(hosting.issues.length ? t('登录入口已设置，有待处理项') : t('登录入口已设置'), [...hosting.lines, ...hosting.issues]);
  }
  const result = { home, python, clients: selected.map(item => item.name), ...configured, workflows, ...(kept.hosting === true ? { hosting: true } : {}),
    command: check_command(), ai_verified: false, ...(pi ? { pi: pi.version } : {}), ...(launcher ? { launcher: launcher.shortcuts[0] } : {}),
    ...(hosting ? { hosting_setup: hosting.lines } : {}) };
  result.issues = [...setup_issues(result), ...(hosting?.issues || [])];
  if (pi_error) result.issues.push(t('Pi 安装失败（{value1}）；模型 API 成员首次执行时会再试，或检查网络与 npm 后重新运行 setup。', { value1: pi_error }));
  if (launcher_error) result.issues.push(t('未能创建“共议”快捷方式（{value1}）；可稍后运行 codiscuss launcher 重试。', { value1: launcher_error }));
  result.configured = result.issues.length === 0;
  result.status = result.configured ? 'configured' : 'needs_attention';
  if (!options['no-start']) {
    const { local_main, restart_reason } = await import('./discussion_local.mjs');
    const reason = restart_reason(home);
    if (reason && !await confirm_restart(reason, options)) {
      result.issues.push(t('{value1}；重启后才生效。重启会暂停进行中的讨论，进行中的执行会中断并在原会话里自动续跑。确认后运行 codiscuss local stop，再运行 codiscuss local open。', { value1: reason }));
      result.configured = false;
      result.status = 'needs_attention';
      return result;
    }
    const launch = spinner(reason ? t('重启本机网站与讨论服务') : t('启动本机网站与讨论服务'));
    try {
      if (reason) await local_main(['stop'], () => {});
      result.local = await local_main([options['no-open'] ? 'start' : 'open'], () => {});
      launch.done(t('网站与讨论服务已在后台运行'), [`${tone.cyan(result.local.url)}${options['no-open'] ? tone.dim(t('  未打开浏览器，可直接访问此地址')) : tone.dim(t('  已在浏览器打开'))}`]);
      if (result.configured) result.status = 'ready';
      if (hosting_setup && local_settings(home).hosting === true) {
        const check = spinner(t('重启管理面板并检查登录入口（外网检查最多 2 分钟）'));
        const checked = await finish_hosting(home);
        check.done(checked.issues.length ? t('登录入口检查未全部通过') : t('登录入口检查通过'), [...checked.lines, ...checked.issues]);
        result.hosting_setup.push(...checked.lines);
        if (checked.issues.length) { result.issues.push(...checked.issues); result.configured = false; result.status = 'needs_attention'; }
      }
    } catch (error) {
      launch.fail(error.message);
      result.status = 'start_failed';
      result.issues.push(t('本机启动失败：{value1}；配置已保存，修复后重新运行 setup。', { value1: error.message }));
    }
  }
  return result;
}

const WORKFLOW_STATUS = { installed: t('已安装'), updated: t('已覆盖为最新版，原来的备份在'), unchanged: t('已是最新') };

/** One line naming each shipped workflow and what setup did with it. */
function workflow_summary(workflows) {
  return workflows.map(item => `${item.name} ${WORKFLOW_STATUS[item.status]}${item.backup ? `：${item.backup}` : ''}`).join(' · ');
}

/** One line naming each selected optional skill and its status across configured clients. */
function optional_skill_summary(groups) {
  const status_labels = {
    installed: t('已安装'),
    updated: t('已更新'),
    unchanged: t('已是最新'),
    conflict: t('冲突，已保留原件'),
  };
  return groups.map(group => `${group.client} ${group.results.map(item =>
    t('{value1}（{value2}）', { value1: item.name, value2: status_labels[item.status] })).join(', ')}`).join(' · ');
}

/** Print a concise human receipt while keeping stdout machine-readable. */
function report_setup(result, options = {}) {
  if (styled) return report_styled(result, options);
  const labels = { ready: t('安装配置完成，网站与讨论服务已就绪'), configured: t('配置完成，本次未启动网站'),
    needs_attention: t('配置待处理'), start_failed: t('本机启动失败') };
  const lines = [labels[result.status]];
  for (const profile of result.profiles) lines.push(profile.status === 'manual'
    ? t('{value1}：仅安装技能，可手动参与，尚不支持全自动接入。', { value1: profile.client })
    : `${profile.client}：${profile.status === 'configured' ? t('CLI 已配置') : t('沿用已有配置')}（${profile.effective.adapter} / ${profile.effective.executable || t('未设置路径')}）`);
  for (const permission of result.permissions) {
    if (permission.status === 'removed') lines.push(t('{value1}：已移除旧版全局放行规则（{value2}）', { value1: permission.client, value2: permission.path }));
  }
  for (const group of result.skills) lines.push(t('{value1} Skill：{value2}/{value3} 份文件就绪，目录 {value4}', { value1: group.client, value2: group.results.filter(skill => skill.status !== 'conflict').length, value3: group.results.length, value4: dirname(group.results[0].path) }));
  if (result.optional_skills?.length) lines.push(t('可选技能：{value1}', { value1: optional_skill_summary(result.optional_skills) }));
  if (result.workflows.length) lines.push(t('内置工作流：{value1}', { value1: workflow_summary(result.workflows) }));
  if (result.launcher) lines.push(t('快捷方式：{value1}（双击启动共议）', { value1: result.launcher }));
  if (result.hosting) lines.push(t('托管管理：已打开，在管理面板中可用'));
  for (const line of result.hosting_setup || []) lines.push(t('托管：{value1}', { value1: line }));
  if (result.command.path) lines.push(t('持久命令：{value1}（{value2}）', { value1: result.command.path, value2: result.command.status }));
  if (result.local?.running) {
    lines.push(t('本机网站：{value1}{value2}', { value1: result.local.url, value2: options['no-open'] ? '' : t('（已在浏览器打开）') }),
      t('网站与讨论服务在后台运行，关闭此终端不影响；查看状态 codiscuss local status，停止 codiscuss local stop；电脑重启后运行 codiscuss local open 重新启动并打开浏览器（codiscuss local start 不打开浏览器）；codiscuss service restart 重启讨论服务（使新环境变量生效）')
      + (process.platform === 'win32' ? t('；codiscuss service autostart on 登录时自动启动。') : '。'));
  }
  lines.push(...result.issues, t('真实 AI 执行尚未验证；可从网页创建讨论，或在新会话调用 Skill。'));
  if (result.skills.length) lines.push(t('若新会话未发现技能，请让 AI 读取上述目录内的 discuss-host/SKILL.md 和 discuss-participant/SKILL.md。'));
  process.stderr.write(`${lines.join('\n')}\n`);
}

/** Close the styled installer with aligned results, open issues and the commands to manage the site. */
function report_styled(result, options) {
  const titles = { ready: [t('安装完成'), tone.green('◆')], configured: [t('配置完成，本次未启动网站'), tone.green('◆')],
    needs_attention: [t('配置完成，仍有待处理项'), tone.yellow('▲')], start_failed: [t('本机启动失败'), tone.red('■')] };
  const [title, mark] = titles[result.status];
  const rows = [];
  if (result.local?.running) rows.push([t('网站'), tone.cyan(result.local.url), options['no-open'] ? '' : t('已在浏览器打开')]);
  for (const profile of result.profiles) rows.push(profile.status === 'manual' ? [profile.client, t('仅安装技能，可手动参与'), t('尚不支持全自动接入')]
    : [profile.client, `${profile.status === 'configured' ? t('CLI 已配置') : t('沿用已有配置')} · ${profile.effective.adapter}`, short_path(profile.effective.executable) || t('未设置路径')]);
  for (const permission of result.permissions) {
    if (permission.status === 'removed') rows.push([permission.client, t('已移除旧版全局放行规则'), short_path(permission.path)]);
  }
  if (result.skills.length) rows.push([t('技能'), result.skills.map(group => `${group.client} ${group.results.filter(skill => skill.status !== 'conflict').length}/${group.results.length}`).join(' · '), SKILLS.join(' · ')]);
  if (result.optional_skills?.length) rows.push([t('可选技能'), optional_skill_summary(result.optional_skills), '']);
  if (result.workflows.length) rows.push([t('工作流'), workflow_summary(result.workflows), '']);
  if (result.launcher) rows.push([t('快捷方式'), t('双击“共议”启动'), short_path(result.launcher)]);
  if (result.hosting) rows.push([t('托管管理'), t('已打开'), t('在管理面板中可用')]);
  for (const line of result.hosting_setup || []) rows.push([t('托管'), line, '']);
  if (result.command.path) rows.push([t('命令'), `codiscuss ${tone.dim(`(${result.command.status})`)}`, short_path(result.command.path)]);
  const notes = result.issues.map(issue => tone.yellow(`▲ ${issue}`));
  if (result.local?.running) {
    const commands = [['codiscuss local status', t('查看状态')], ['codiscuss local stop', t('停止')], ['codiscuss local open', t('启动并打开浏览器（重启电脑后用）')],
      ['codiscuss local start', t('启动但不打开浏览器')],
      ['codiscuss service restart', t('重启讨论服务（使新环境变量生效）')]];
    if (process.platform === 'win32') commands.push(['codiscuss service autostart on', t('登录时自动启动')]);
    const width = Math.max(...commands.map(([command]) => command.length)) + 2;
    notes.push(tone.dim(t('网站与讨论服务在后台运行，关闭此终端不影响')),
      ...commands.map(([command, label]) => `${tone.cyan(command.padEnd(width))}${tone.dim(label)}`));
  }
  const closing = result.local?.running ? t('在网页新建讨论，或在 AI 会话里调用 {value1} {value2}', { value1: tone.cyan('discuss-host'), value2: tone.dim(t('· 真实 AI 执行尚未验证')) })
    : t('运行 {value1} 启动网站', { value1: tone.cyan('codiscuss local open') });
  outro(title, rows, notes, closing, mark);
}

/** Locate npm's JavaScript entrypoint so paths with spaces never need shell quoting. */
function npm_entry() {
  const candidates = [process.env.npm_execpath, join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const executable = path_program('npm');
  if (executable) candidates.push(realpathSync(executable));
  const entry = candidates.find(path => path && /\.(?:c?js|mjs)$/.test(path) && existsSync(path));
  if (!entry) throw new Error(t('未找到 npm；请安装带 npm 的 Node.js 24+ 后重试。'));
  return entry;
}

/** Execute npm without lifecycle scripts asynchronously, so a progress spinner can animate. */
function npm_run(entry, args) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [entry, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', fail);
    child.on('close', code => (code === 0 ? done(stdout.trim()) : fail(new Error(stderr || t('npm 执行失败')))));
  });
}

/** Install a real package copy, never a symlink into a disposable npx cache. */
async function install(args, options) {
  intro(t('安装 AI CoDiscuss'), PACKAGE.version, PACKAGE.description);
  const { python, port } = setup_environment(options);
  requested_clients(options.clients, detect_clients(options));
  if (styled) step(t('运行环境就绪'), [environment_line(python, port)]);
  const entry = npm_entry();
  const temporary = mkdtempSync(join(tmpdir(), 'codiscuss-install-'));
  const prefix = options.prefix ? ['--prefix', resolve(options.prefix)] : [];
  const progress = spinner(t('安装 codiscuss 命令'));
  try {
    const packed = JSON.parse(await npm_run(entry, ['pack', ROOT, '--ignore-scripts', '--json', '--pack-destination', temporary]));
    await npm_run(entry, ['install', '--global', ...prefix, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed[0].filename)]);
    // npm masks UUID-like path segments as *** in its output, so an explicit prefix is resolved locally.
    const install_prefix = options.prefix ? resolve(options.prefix) : await npm_run(entry, ['prefix', '--global']);
    const global_root = process.platform === 'win32' ? join(install_prefix, 'node_modules') : join(install_prefix, 'lib', 'node_modules');
    const installed = join(global_root, 'ai_co_discuss', 'runner', 'codiscuss.mjs');
    const directory = process.platform === 'win32' ? install_prefix : join(install_prefix, 'bin');
    progress.done(t('已安装 codiscuss 命令'), [tone.dim(short_path(directory))]);
    if (!styled) process.stderr.write(t(`命令目录：{value1}
`, { value1: directory }));
    const result = spawnSync(process.execPath, [installed, 'setup', ...args], { stdio: 'inherit', windowsHide: true,
      env: { ...process.env, PATH: persistent_search_path(), CODISCUSS_TUI_NESTED: '1' } });
    process.exitCode = result.status ?? 1;
    if (result.error) throw result.error;
  } catch (error) { progress.fail(error.message); throw error; }
  finally { rmSync(temporary, { recursive: true, force: true }); }
}

/** Dispatch bootstrap or setup, leaving website and launch commands untouched. */
export async function setup_main(command, args) {
  const { values } = parseArgs({ args, options: OPTIONS });
  if (values.help) return process.stdout.write(HELP);
  if (command === 'install') return install(args, values);
  const result = await setup(values);
  report_setup(result, values);
  if (values.json || !process.stdout.isTTY) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.status === 'start_failed' ? 1 : result.status === 'needs_attention' ? ATTENTION_EXIT_CODE : 0;
  return result;
}
