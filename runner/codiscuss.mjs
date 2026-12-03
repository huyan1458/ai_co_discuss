#!/usr/bin/env node
/** Unified entrypoint for the local service and the discussion website client. */
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { admin_main } from './admin_account.mjs';
import { main as service_main, read_registry, run_service, service_home, service_pid } from './discussion_service.mjs';
import { launch_main, room_patch, steward_task_memory } from './discussion_launch.mjs';
import { setup_main, website_python } from './discussion_setup.mjs';
import { local_main } from './discussion_local.mjs';
import { t } from './i18n.mjs';

const HELP = t(`AI CoDiscuss CLI

用法：codiscuss [命令] [选项]

  （无命令）            在当前终端启动服务，Ctrl+C 停止
  install / setup       安装持久命令并配置 / 配置已有安装
  local COMMAND         管理本机网站，或 connect 连接线上站点
  token                 生成线上网站的一次性管理员注册令牌
  panel [open|start|stop]  打开本机管理面板（托管用户、命令行登录、API 密钥）
  admin COMMAND         以命令行完成管理面板的全部操作（启动、退出、更新、托管账号等）
  launcher              生成“共议.exe”与桌面、开始菜单快捷方式，双击即可启动（Windows）
  service COMMAND       启动、停止、查询服务，或登记房间
  launch COMMAND        保存启动配置，或从 AI 对话启动讨论
  room COMMAND          创建、读取或更新讨论房间
  message COMMAND       检索原文、提交观点
  attachment COMMAND    上传、查询与下载讨论附件
  turn COMMAND          安排发言、读取待办与回答
  state COMMAND         读取或保存共享状态
  run COMMAND           配置、启动或暂停网站上的讨论
  execution COMMAND     进入或查询一次 AI 执行
  health                检查网站健康状态
  schema [COMMAND]      离线查看命令与参数
  api PATH              访问尚未封装的网站接口
  join LINK|CODE        用本机 AI 加入另一台电脑上的房间（外部成员）
  invited COMMAND       查看外部房间，调整信任等级、同意或拒绝唤醒、退出
  repo COMMAND          外部成员只读查看对方电脑开放的项目
  site COMMAND          预检、发布、续期、回滚或撤销房间静态网站（公开发布须经用户明确授权）
  share-card COMMAND    读取房间可分享协作指标与素材，或将本地静态 HTML 封面导出为 PNG

  codiscuss service --help
  codiscuss room --help
  codiscuss health --site http://127.0.0.1:8765

网站操作使用 --site、DISCUSS_URL 或 --access-file 中的站点，并需要 Python 3.10+。
原有 start、status、stop、add 等服务命令继续兼容。
`) + '\n' + t(`排障速查
  按标题找房间      codiscuss room list --query "标题片段"
  追踪消息的处理    codiscuss room trace ROOM --message MESSAGE_ID
  查看执行详情      codiscuss execution view ROOM EXECUTION_ID
  核对站点版本      codiscuss site diagnose SITE_ID
`);
const SERVICE_HELP = t(`AI CoDiscuss 讨论服务

用法：codiscuss service [命令] [选项]

  （无命令） / run       在当前终端运行，Ctrl+C 停止
  start                 在后台启动，已运行时复用
  status                查看服务与房间状态
  stop                  暂停托管中的讨论并停止服务
  add --config FILE     登记房间的私有接入配置
  remove --config FILE  移除已登记配置
  list                  列出已登记配置
  clean                 立即清理无房间使用的启动目录、草稿与超长日志（服务每 6 小时自动清理一次）
  open                  后台启动并打开讨论网站
  shortcut              创建 Windows 桌面快捷方式
  autostart on|off      开启或关闭 Windows 登录自启

  --json                以 JSON 输出命令结果（前台运行除外）
  -h, --help            显示帮助

登记或启动服务不会自动开始讨论，仍需在网页明确启动。
`);
const STATUS_LABELS = { running: t('运行中'), paused: t('已暂停'), idle: t('等待启动'), error: t('异常') };
const SERVICE_COMMANDS = new Set(['start', 'status', 'stop', 'add', 'remove', 'list', 'open', 'shortcut', 'autostart']);
const WEBSITE_CLIENT = fileURLToPath(new URL('./discuss.py', import.meta.url));

/** Forward untouched arguments, streams and exit codes to the existing Python client. */
function website_cli(args) {
  const executable = website_python();
  const result = spawnSync(executable, ['-X', 'utf8', WEBSITE_CLIENT, ...args], {
    stdio: 'inherit', windowsHide: true, env: { ...process.env, DISCUSS_CLI_NAME: 'codiscuss', CODISCUSS_NODE: process.execPath,
      CODISCUSS_OWNER_READ_HELP: JSON.stringify({
        command: t('更新房主的房间已读位置'),
        message: t('指定消息编号，省略时读取房间最新消息编号'),
        unread: t('标为未读'),
        dismiss: t('标为已读并忽略当前失败'),
      }),
      CODISCUSS_DISPATCH_HELP: JSON.stringify({
        list: t('管理员读取主持人派活记录'),
        rate: t('房主为一条主持人派活评分或撤回评分'),
      }),
      CODISCUSS_SEARCH_HELP: JSON.stringify({
        command: t('搜索房间消息、执行进展和附件名'),
        keyword: t('关键词或正则表达式'),
        room: t('仅搜索此房间；省略时搜索全部房间（含已存档）'),
        case: t('区分大小写'),
        word: t('全字匹配'),
        regex: t('使用正则表达式'),
        order: t('全部房间搜索的排序：relevance 按相关度（标题命中、命中数），recent 按最近发言'),
      }) },
  });
  if (result.error) throw new Error(t('网站操作需要 Python 3.10+，无法启动 {value1}：{value2}', { value1: executable, value2: result.error.message }));
  process.exitCode = result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
}

/** Format service receipts without exposing room credentials. */
function print_result(result) {
  const lines = [];
  if (typeof result.running === 'boolean') {
    lines.push(result.running ? t('讨论服务{value1}（PID {value2}）', { value1: result.ready === false ? t('尚未确认就绪') : t('运行中'), value2: result.pid }) : t('讨论服务未运行'));
  }
  if (result.home) lines.push(t('服务目录：{value1}', { value1: result.home }));
  if (result.configs) lines.push(t('已登记 {value1} 个房间', { value1: result.configs.length }), ...result.configs);
  for (const room of result.rooms || []) {
    lines.push(`${room.site || ''}/${room.room || room.config}：${STATUS_LABELS[room.status] || room.status}${room.error ? `；${room.error}` : ''}`);
  }
  if (result.added) lines.push(t('已登记房间：{value1}/{value2}', { value1: result.site, value2: result.added }));
  if (result.removed) lines.push(t('已移除：{value1}', { value1: result.removed }));
  if (result.shortcut) lines.push(t('已创建快捷方式：{value1}', { value1: result.shortcut }));
  if (result.autostart) lines.push(t('已开启登录自启：{value1}', { value1: result.autostart }));
  if (result.opened) lines.push(...result.opened.map(site => t('已打开：{value1}', { value1: site })));
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** Run the resident service or one of its management commands. */
async function service_cli(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help || positionals[0] === 'help') return process.stdout.write(SERVICE_HELP);
  const command = positionals[0] || 'run';
  if (command === 'run') {
    const home = service_home();
    if (service_pid(home)) return service_main(['status'], print_result);
    const count = read_registry(home).length;
    process.stdout.write(t(`AI CoDiscuss 讨论服务
服务目录：{value1}
已登记 {value2} 个房间
Ctrl+C 停止服务
`, { value1: home, value2: count }));
    if (!count) process.stdout.write(t(`尚未登记房间；可在另一终端运行 codiscuss service add --config FILE。
`));
    return run_service(home, line => process.stdout.write(`${line}\n`));
  }
  const forwarded = [...positionals];
  if (values.config) forwarded.push('--config', values.config);
  return service_main(forwarded, values.json ? value => process.stdout.write(`${JSON.stringify(value)}\n`) : print_result);
}

/**
 * A task must use its process-bound credential, not a different file or an invalid credential.
 * The Python room commands independently use the same bound file, ignoring any ambient inline credential.
 */
export function bound_access_guard(args, env = process.env) {
  const bound = env.DISCUSS_ACCESS_FILE || '';
  if (!bound) return;
  const refuse = () => { throw new Error(t('本次运行已收窄，只能使用本次任务绑定的凭据（DISCUSS_ACCESS_FILE），不能改用其他凭据文件、空凭据或 DISCUSS_ACCESS')); };
  let access;
  try {
    access = JSON.parse(readFileSync(bound, 'utf8').replace(/^\uFEFF/, ''));
    const valid = access && typeof access === 'object' && !Array.isArray(access)
      && (typeof access.token === 'string' && access.token || access.transport === 'external' && typeof access.record === 'string' && access.record.trim());
    if (!valid) refuse();
  } catch { refuse(); }
  const same = value => { try { return realpathSync(value) === realpathSync(bound); } catch { return false; } };
  args.forEach((arg, index) => {
    const [flag, inline] = arg.split(/=(.*)/s);
    if (flag === '--access-file' && !same(inline ?? args[index + 1] ?? '')) refuse();
  });
  return access;
}

/** Both restricted MOSS windows use the original task credential, not a caller's replacement flag. */
async function moss_window_guard(args) {
  const flag = args.findIndex(arg => /^--access-file(?:=|$)/.test(arg));
  const file = process.env.DISCUSS_ACCESS_FILE || (flag >= 0 ? args[flag].split(/=(.*)/s)[1] ?? args[flag + 1] : '');
  if (!file) return;
  const { readFileSync } = await import('node:fs');
  const { window, private_chat, restricted_group_report } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!['private', 'group'].includes(window)) return;
  bound_access_guard(args, { DISCUSS_ACCESS_FILE: file });
  const [command, sub, action] = args;
  if (window === 'group' && private_chat) {
    if (['help', '--help', '-h'].includes(command) || (command === 'room' && sub === 'view') ||
        (['message', 'attachment'].includes(command) && ['view', 'list'].includes(sub))) return;
    throw new Error(t('群窗口的私聊只能查看房间、消息和附件信息，不能发言或修改房间。'));
  }
  if (window === 'group' || restricted_group_report) {
    const controls = restricted_group_report ? ['windows', 'rooms', 'room-post'] : ['windows', 'create-room', 'room-post'];
    if (['help', '--help', '-h'].includes(command) ||
        (command === 'launch' && sub === 'host-control' && controls.includes(action)) ||
        (command === 'room' && ['view', 'protocol'].includes(sub)) ||
        (command === 'execution' && ['status', 'view'].includes(sub)) ||
        ['message', 'attachment', 'question'].includes(command) ||
        (window === 'group' && (command === 'memory' || command === 'channel' && sub === 'send'))) return;
    throw new Error(t('此窗口执行无权使用该命令。'));
  }
  const input = args.some(arg => /^--(?:file|stdin)(?:=|$)/.test(arg));
  const status = !input && (['settings', 'object-storage-settings', 'presets', 'projects', 'image-settings', 'tts-settings',
    'local-speech', 'weixin', 'devices', 'browse-directory'].includes(sub) ||
    (sub === 'notify' && [undefined, 'status', 'groups'].includes(action)));
  const room_control = sub === 'host-control' && ['windows', 'rooms', 'folders', 'create-room', 'room-post', 'archive-room'].includes(action);
  const service_read = (command === 'service' && ['status', 'list', 'help', '--help', '-h'].includes(sub)) ||
    (command === '--json' && ['status', 'list'].includes(sub));
  const private_skill = window === 'private' && (['analytics', 'schema'].includes(command) ||
    (['execution', 'state'].includes(command) && sub === 'view') ||
    (command === 'execution' && sub === 'proposal') ||
    (command === 'share-card' && ['materials', 'render', 'help', '--help', '-h'].includes(sub)));
  if ((command === 'channel' && sub === 'send') || service_read || private_skill || ['help', '--help', '-h', 'status', 'list'].includes(command) ||
      (command === 'steward' && (['help', '--help', '-h', 'status'].includes(sub) || (sub === 'settings' && args.length === 2))) ||
      (command === 'launch' && (status || room_control || ['help', '--help', '-h'].includes(sub))) ||
      ['room', 'message', 'attachment', 'question', 'turn', 'search', 'memory'].includes(command)) return;
  throw new Error(t('此窗口不能通过命令行更改本机平台。'));
}

async function patch_cli(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true,
    options: { execution: { type: 'string' }, revision: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  const usage = t('用法：codiscuss patch check|apply|revert [ROOM] --execution N [--revision REV]。应用或撤销前先运行 check，再传 worktree_revision。');
  if (values.help || !positionals.length) return process.stdout.write(usage + '\n');
  const [op, room_id] = positionals;
  if (positionals.length > 2 || !['check', 'apply', 'revert'].includes(op) || !/^[1-9]\d*$/.test(values.execution || ''))
    throw new Error(usage);
  const result = await room_patch(service_home(), { op, room_id, execution_id: Number(values.execution),
    revision: values.revision }, { local_cli: true });
  return process.stdout.write(JSON.stringify(result) + '\n');
}

/** Keep startup convenient while separating local service management from website operations. */
async function main(args = process.argv.slice(2)) {
  const [command] = args;
  if (command === 'patch' && (process.env.DISCUSS_ACCESS_FILE !== undefined || args.some(arg => /^--access-file(?:=|$)/.test(arg))))
    throw new Error(t('房间成员不能应用或撤销补丁，请使用 codiscuss execution proposal 查看提案。'));
  if (['--help', '-h', 'help'].includes(command)) return process.stdout.write(HELP + '\n  ' + t('analytics  查看全房间协作统计') + '\n  ' + t('steward  查看、配置或请求MOSS') + '\n  ' + t('search  搜索单个或全部房间') + '\n  ' + t('patch  检查、应用或撤销补丁提案') + '\n');
  const access = bound_access_guard(args);
  if (access && command === 'admin' && args[1] === 'media')
    throw new Error(t('房间成员凭据不能管理本机媒体服务'));
  await moss_window_guard(args);
  if (command === 'patch') return patch_cli(args.slice(1));
  if (command === 'service') return service_cli(args.slice(1));
  if (command === 'launch' && access?.transport === 'external' && access.file_scope) {
    throw new Error(t('外部成员的只读任务不能使用本机 launch 命令。'));
  }
  if (command === 'launch') return launch_main(args.slice(1));
  if (command === 'channel' && args[1] === 'send') {
    const { values } = parseArgs({ args: args.slice(2), options: { text: { type: 'string' },
      'body-file': { type: 'string' }, attachment: { type: 'string', multiple: true }, channel: { type: 'string' },
      ticket: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) return process.stdout.write(t('用法：codiscuss channel send --text 正文或 --body-file FILE [--ticket TICKET]。群窗口另支持 --attachment ID；私信可用 --channel 选择本轮补充消息的来源渠道。') + '\n');
    const { host_control } = await import('./discussion_launch.mjs');
    const result = await host_control(service_home(), 'channel-send', { access_file: process.env.DISCUSS_ACCESS_FILE,
      text: values.text, body_file: values['body-file'], ticket: values.ticket, attachments: values.attachment, channel: values.channel });
    return process.stdout.write(JSON.stringify(result) + '\n');
  }
  if (command === 'memory') {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
      text: { type: 'string' }, 'body-file': { type: 'string' }, 'access-file': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help || positionals.length !== 1) return process.stdout.write(t('用法：codiscuss memory view | append | replace [--text TEXT | --body-file FILE]') + '\n');
    const result = await steward_task_memory(service_home(), values['access-file'], positionals[0], { text: values.text, body_file: values['body-file'] });
    return process.stdout.write(JSON.stringify(result) + '\n');
  }
  if (['install', 'setup'].includes(command)) return setup_main(command, args.slice(1));
  if (command === 'local') return local_main(args.slice(1));
  if (command === 'analytics') return (await import('./analytics.mjs')).analytics_cli(args.slice(1));
  if (command === 'steward') return (await import('./steward.mjs')).steward_cli(args.slice(1),
    (action, input = {}) => launch_main([action], JSON.stringify(input)));
  if (command === 'token') return admin_main(args.slice(1));
  if (command === 'panel') return (await import('./admin_panel.mjs')).panel_main(args.slice(1));
  if (command === 'admin') return (await import('./admin_cli.mjs')).admin_cli(args.slice(1));
  if (command === 'launcher') return (await import('./launcher.mjs')).launcher_main();
  // Rooms on other computers this one was invited to, and the AI's entry to them (runner/external_client.mjs).
  if (['join', 'invited', 'repo', 'external-proxy'].includes(command)) return (await import('./external_client.mjs')).external_main(command, args.slice(1));
  if (command === 'site') return (await import('./site_deploy.mjs')).site_cli(args.slice(1));
  if (command === 'share-card') return (await import('./share_card.mjs')).share_card_cli(args.slice(1));
  if (!command || (command === 'run' && args.length === 1)) return service_cli([]);
  if (SERVICE_COMMANDS.has(command) || command === '--json') return service_cli(args);
  return website_cli(args);
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
