import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { account_space } from './account_space.mjs';
import { adapter_capabilities, adapter_profile, lockdown_support } from './adapters/profiles.mjs';
import { moss_queue_receipts } from './channels.mjs';
import { moss_habits_patch, moss_windows_patch } from './moss_windows.mjs';
import { acquire_lock, api, check_extra_directories } from './discussion_runner.mjs';
import { local_settings } from './discussion_setup.mjs';
import { access_levels, PROJECT_ACCESS } from './expert_prompts.mjs';
import { proactive_patch, proactive_settings, scheduled_duties } from './steward_proactive.mjs';
import { resolve_locale, t } from './i18n.mjs';
import { parse_markdown } from './workflows.mjs';

const PROJECT = dirname(dirname(fileURLToPath(import.meta.url)));
const PARTICIPANT_SKILL = 'discuss-participant';
const MEMORY_MAX_BYTES = 20 * 1024;
const MEMORY_NAME = 'MEMORY.md';
const CONFIRMATION_SKILLS = ['local-stt-setup', 'local-tts-setup', 'notify-setup', 'cloudflare-deploy'];
const SKILLS = ['rooms-overview', 'codiscuss-help', 'dispatch-analysis', 'share-card', 'discuss-report', 'codiscuss-draft-cleanup', ...CONFIRMATION_SKILLS];
const platform_skill = id => CONFIRMATION_SKILLS.includes(id.toLowerCase());
const FIELDS = ['adapter', 'model', 'effort', 'cwd', 'skills', 'create_rooms'];

/** Room delegation never enables unrelated host permissions. */
export function steward_room_permissions(settings) {
  return { items: settings.steward?.create_rooms === false ? [] : ['create_rooms'] };
}

function read_steward_settings(config) {
  const path = config.api_home && join(config.api_home, 'launch-settings.json');
  return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/** Publish the currently saved owner permission on each task. */
export function steward_task_permissions(config) {
  return steward_room_permissions(read_steward_settings(config) || {}).items;
}

export function steward_task_proactive(config) {
  const { duties, mutes } = proactive_settings(read_steward_settings(config)?.steward?.proactive);
  return { duties: duties.filter(item => !item.schedule), mutes };
}

/** Resolve only shipped steward skills in the package's dedicated directory. */
export function steward_skill(skill, project = PROJECT) {
  if (!SKILLS.includes(skill)) return '';
  const path = join(project, '.agents', 'steward-skills', skill, 'SKILL.md');
  return existsSync(path) && statSync(path).isFile() ? path : '';
}

/** Resolve local defaults without creating a directory or returning private software settings. */
export function steward_defaults(home, settings, project = PROJECT) {
  const saved = settings.steward || {};
  const adapter = saved.adapter || '';
  const [, profile = {}] = steward_software(settings, adapter);
  const available = SKILLS.filter(skill => steward_skill(skill, project));
  return {
    adapter, model: saved.model ?? profile.model ?? '', effort: saved.effort ?? profile.effort ?? '',
    project_access: steward_access(adapter), cwd: saved.cwd || join(account_space(home).workspace, 'steward'),
    extra_directories: saved.extra_directories || [],
    skills: saved.skills ?? available, create_rooms: saved.create_rooms !== false, proactive: scheduled_duties(home, proactive_settings(saved.proactive)),
    habits: saved.habits || { private: '', group: '' },
    windows: saved.windows || {},
  };
}

/** Return skill availability separately from the owner's allowed IDs. */
export function steward_status(home, settings, room_id) {
  const view = steward_defaults(home, settings);
  const duty_runs = Object.fromEntries(view.proactive.duties.filter(duty => duty.schedule)
    .map(({ id, last_run, next_run, skipped_at }) => [id, { last_run: last_run ?? null, next_run, skipped_at: skipped_at ?? null }]));
  return { configured: Boolean(view.adapter), room_id: room_id || null, settings: { ...view, private: {
      ...steward_private_defaults(home, settings), room_id: settings.steward?.private?.room_id || null } },
    duty_runs, channel_queue_receipts: moss_queue_receipts(home), group_skills: steward_group_skill_choices(),
    group_adapters: [...new Set(Object.values(settings.participants || {}).map(profile => profile.adapter)
      .filter(adapter => !adapter_capabilities(adapter).no_sandbox && lockdown_support(adapter, { project_access: 'read' }).supported))],
    skills: SKILLS.map(id => ({ id, available: Boolean(steward_skill(id)), allowed: view.skills.includes(id), platform: platform_skill(id) })) };
}

/** Offer non-platform packaged skills and installed global skills for owner selection. */
function steward_group_skill_choices() {
  const root = join(homedir(), '.agents', 'skills');
  let names = [];
  try { names = readdirSync(root); } catch { /* No discoverable global skills. */ }
  const ids = [...new Set([...SKILLS.filter(id => steward_skill(id)), ...names.filter(id => /^[a-z0-9][a-z0-9_-]*$/i.test(id) &&
    existsSync(join(root, id, 'SKILL.md')))])];
  return ids.map(id => ({ id, platform: platform_skill(id) }));
}

/** Require an explicit software choice before opening the room or starting any work. */
export function require_steward_software(view) {
  if (view.adapter) return;
  const template = '请先在“MOSS”页面选择软件';
  throw Object.assign(new Error(t(template)), { code: 'steward_not_configured', error_text: { template, params: {} } });
}

/** Reject disallowed or unavailable skills before starting anything on the computer. */
export function require_steward_skill(settings, skill, project = PROJECT, window = 'main') {
  const saved = window === 'private' ? settings.steward?.private : settings.steward;
  if ((window === 'private' && CONFIRMATION_SKILLS.includes(skill)) || !steward_skill(skill, project) ||
      (saved?.skills && !saved.skills.includes(skill))) {
    throw new Error(t('MOSS 未获准使用技能，或本机未安装此技能：{skill}', { skill: String(skill ?? '') }));
  }
}

/**
 * MOSS's project access: always the highest level its software has (全放开 where there is one), never a setting. As the
 * standing steward it installs, configures, deploys and cleans up on this computer itself (user 2026-11-28, #15951).
 */
export function steward_access(adapter) {
  const levels = access_levels(adapter);
  return PROJECT_ACCESS.findLast(level => levels.includes(level)) || 'full';
}

/** Validate a partial settings update, keeping private room bookkeeping outside the caller's input. */
export function steward_settings_patch(input) {
  const patch = Object.fromEntries(FIELDS.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
  const invalid = Object.entries(patch).some(([key, value]) => key !== 'skills'
    && typeof value !== (key === 'create_rooms' ? 'boolean' : 'string'));
  if (invalid || (patch.adapter && !adapter_profile(patch.adapter)) || (patch.cwd && !isAbsolute(patch.cwd)) ||
      (Object.hasOwn(patch, 'skills') && patch.skills !== null &&
        (!Array.isArray(patch.skills) || patch.skills.some(skill => !SKILLS.includes(skill))))) {
    throw new Error(t('MOSS 设置无效'));
  }
  if (Array.isArray(patch.skills)) patch.skills = [...new Set(patch.skills)];
  if (Object.hasOwn(input, 'proactive')) patch.proactive = proactive_patch(input.proactive);
  if (Object.hasOwn(input, 'habits')) patch.habits = moss_habits_patch(input.habits);
  if (Object.hasOwn(input, 'windows')) patch.windows = moss_windows_patch(input.windows);
  if (Object.hasOwn(input, 'private')) patch.private = steward_private_patch(input.private);
  if (Object.hasOwn(input, 'extra_directories')) patch.extra_directories = input.extra_directories;
  return patch;
}

/** Private preferences never inherit the main member or expose its platform skills. */
export function steward_private_patch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(t('MOSS 设置无效'));
  const { adapter, model, effort, skills, project_access, extra_directories } = input;
  if (project_access !== undefined && !['read', 'auto'].includes(project_access) ||
      Array.isArray(skills) && skills.some(id => CONFIRMATION_SKILLS.includes(id))) throw new Error(t('MOSS 设置无效'));
  const patch = steward_settings_patch(Object.fromEntries(Object.entries({ adapter, model, effort, skills, extra_directories }).filter(([, value]) => value !== undefined)));
  return { ...patch, ...(project_access !== undefined ? { project_access } : {}) };
}

export function steward_private_defaults(home, settings) {
  const saved = settings.steward?.private || {};
  const view = steward_defaults(home, { ...settings, steward: saved });
  return { adapter: view.adapter, model: view.model, effort: view.effort, project_access: saved.project_access || 'read',
    cwd: join(account_space(home).workspace, 'steward-private'), extra_directories: view.extra_directories,
    skills: view.skills.filter(id => !CONFIRMATION_SKILLS.includes(id)) };
}

/** Return the single memory file in this registered window's workspace. */
export function steward_memory_path(cwd) {
  return join(cwd, MEMORY_NAME);
}

function read_steward_memory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(t('MOSS 记忆必须是窗口目录内的普通文件。'));
  if (stat.size > MEMORY_MAX_BYTES) throw new Error(t('MOSS 记忆最多 20 KiB。'));
  return readFileSync(path, 'utf8');
}

/** The caller has already resolved and authenticated the window, never from a supplied file path. */
export function edit_steward_memory(cwd, action = 'view', text) {
  const path = steward_memory_path(cwd);
  const result = body => ({ path, text: body, bytes: Buffer.byteLength(body), limit: MEMORY_MAX_BYTES });
  if (action === 'view') return result(read_steward_memory(path));
  if (!['append', 'replace'].includes(action) || typeof text !== 'string') throw new Error(t('MOSS 记忆操作无效。'));
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const release = acquire_lock(join(cwd, '.memory-write'));
  try {
    const current = read_steward_memory(path);
    const body = action === 'append' && current && text ? `${current}${current.endsWith('\n') ? '' : '\n'}${text}`
      : action === 'append' && !text ? current : text;
    if (Buffer.byteLength(body) > MEMORY_MAX_BYTES) throw new Error(t('MOSS 记忆最多 20 KiB。'));
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, body, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
    return result(body);
  } finally { release(); }
}

/** Save the new window settings with a no-overwrite move, keeping the old file if saving fails. */
export function move_steward_memory(from, to, save) {
  const source = steward_memory_path(from), target = steward_memory_path(to);
  if (relative(from, to) === '' || !lstatSync(source, { throwIfNoEntry: false })) return { settings: save() };
  const release_source = acquire_lock(join(from, '.memory-write'));
  try {
    if (!lstatSync(source, { throwIfNoEntry: false })) return { settings: save() };
    if (lstatSync(target, { throwIfNoEntry: false })) return { settings: save(), memory_move: 'target_exists' };
    read_steward_memory(source);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const release_target = acquire_lock(join(to, '.memory-write'));
    try {
      try { copyFileSync(source, target, constants.COPYFILE_EXCL); }
      catch (error) {
        if (error.code === 'EEXIST') return { settings: save(), memory_move: 'target_exists' };
        throw error;
      }
      let settings;
      try { settings = save(); }
      catch (error) { unlinkSync(target); throw error; }
      try { unlinkSync(source); }
      catch { return { settings, memory_move: 'source_retained' }; }
      return { settings, memory_move: 'moved' };
    } finally { release_target(); }
  } finally { release_source(); }
}

/** Refresh only package-owned folders in the main workspace. */
export function sync_steward_platform_skills(home, project = PROJECT, refresh = true) {
  const workspace = account_space(home).workspace;
  const root = join(workspace, 'steward', 'skills');
  for (const id of CONFIRMATION_SKILLS) {
    const source = steward_skill(id, project);
    if (!source) continue;
    if (!refresh && existsSync(join(root, id, 'SKILL.md'))) continue;
    mkdirSync(root, { recursive: true });
    if (relative(realpathSync(workspace), realpathSync(root)) !== join('steward', 'skills')) throw new Error(t('MOSS 设置无效'));
    const target = join(realpathSync(root), id);
    if (existsSync(target) && relative(realpathSync(root), realpathSync(target)) !== id) throw new Error(t('MOSS 设置无效'));
    rmSync(target, { recursive: true, force: true });
    cpSync(dirname(source), target, { recursive: true });
  }
}

/** What the owner asks for when starting a skill from a page button, written in the owner's own voice. */
const SKILL_REQUESTS = {
  'dispatch-analysis': locale => [t('帮我分析这段时间主持人的派活情况。', {}, locale), ''],
  'share-card': locale => [t('帮我给这个房间做一张分享卡。', {}, locale), ''],
  'notify-setup': locale => [t('帮我配置通知渠道。我还没选渠道，先看现状、推荐合适的渠道并讲清前提，等我选定再动手。', {}, locale),
    t('我同意你为此更改本机的通知设置。', {}, locale)],
  'local-stt-setup': locale => [t('帮我安装本机语音输入。', {}, locale), t('我同意你为此在本机安装和配置所需程序。', {}, locale)],
  'local-tts-setup': locale => [t('帮我安装本机朗读。', {}, locale), t('我同意你为此在本机安装和配置所需程序。', {}, locale)],
  'cloudflare-deploy': locale => [t('帮我部署线上站点。', {}, locale), t('我同意你为此更改本机配置和 Cloudflare 上的部署。', {}, locale)],
};

/** Build the ordinary user message, with the skill on its own first line. */
export function steward_message(skill, context, lang, confirmed = false) {
  const locale = /^en(?:-|$)/i.test(lang || '') ? 'en' : 'zh-CN';
  const empty = context == null || context === '' || (typeof context === 'object' && !Object.keys(context).length);
  const words = typeof context === 'string' && !empty;
  const [request, consent] = SKILL_REQUESTS[skill]?.(locale)
    || [words ? context : t('请用这个技能处理，结果在这里回复我。', {}, locale), ''];
  // A sentence from the caller is shown as written; structured data from scripts keeps its labelled JSON block.
  const detail = empty || request === context ? '' : words ? context
    : t('任务上下文：\n{context}', { context: JSON.stringify(context, null, 2) }, locale);
  const confirmation = confirmed === true ? consent : '';
  return [`/${skill}`, [request, confirmation].filter(Boolean).join(locale === 'en' ? ' ' : ''), detail]
    .filter(Boolean).join('\n\n');
}

/** Advertise skill descriptions and paths, never the bodies of skills not named by the request. */
export function steward_task_catalog(config, window = 'main', key = '') {
  const settings = read_steward_settings(config);
  const allowed = window === 'group' ? settings?.steward?.windows?.[key]?.skills || [] : window === 'private'
    ? settings?.steward?.private?.skills ?? SKILLS : settings ? settings.steward?.skills ?? SKILLS : config.steward_skills || [];
  const ids = window === 'group' ? allowed : SKILLS.filter(id => allowed.includes(id));
  return ids.filter(id => window === 'main' || !CONFIRMATION_SKILLS.includes(id.toLowerCase())).flatMap(id => {
    const managed = window === 'main' && config.api_home && CONFIRMATION_SKILLS.includes(id);
    const path = managed ? join(account_space(config.api_home).workspace, 'steward', 'skills', id, 'SKILL.md')
      : steward_skill(id, config.project) || (window === 'group' && /^[a-z0-9][a-z0-9_-]*$/i.test(id)
        ? join(homedir(), '.agents', 'skills', id, 'SKILL.md') : '');
    if (!path || !existsSync(path) || !statSync(path).isFile()) return [];
    const { fields } = parse_markdown(readFileSync(path, 'utf8'), path);
    return [{ id, description: String(fields.description || ''), path }];
  });
}

/** Preload only the allowed, locally available skill named on each request's first line. */
export function steward_task_skills(config, request_texts, catalog = steward_task_catalog(config), window = 'main') {
  const root = join(config.project, '.agents', 'skills', PARTICIPANT_SKILL);
  const paths = new Map(catalog.map(({ id, path }) => [id, path]));
  const selected = request_texts.map(text => /^\/([a-z0-9-]+)[ \t]*(?:\r?\n|$)/.exec(text)?.[1])
    .map(skill => paths.get(skill)).filter(Boolean);
  return [join(root, 'SKILL.md'), join(root, 'references', 'room.md'),
    ...(['main', 'private'].includes(window) ? [join(config.project, '.agents', 'steward-skills', 'moss-core', window === 'main' ? 'SKILL.md' : 'dispatch.md')] : []), ...new Set(selected)];
}

/** Keep the steward on this account's own website, including when called through the paired-device relay. */
export function steward_site(home) {
  return `http://127.0.0.1:${local_settings(home).port || 8765}`;
}

/** Identify the configured platform behind the selected adapter, without opening its work directory. */
export function steward_software(settings, adapter) {
  const facts = adapter_profile(adapter);
  const entries = Object.entries(settings.participants || {});
  return facts ? entries.find(([, profile]) => profile.adapter === adapter) || entries.find(([name]) => name === facts.platform) || [] : [];
}

/** Resolve the single member's profile and do not inherit a conversation or directory from another room. */
export function steward_profile(home, settings, view, resolve_profile) {
  const [platform, saved] = steward_software(settings, view.adapter);
  if (!saved) throw new Error(t('请先配置MOSS的本机软件'));
  const access = view.project_access;
  if (view.cwd === join(account_space(home).workspace, 'steward-private')) {
    if (!access_levels(view.adapter).includes(access)) throw new Error(t('MOSS 设置无效'));
    mkdirSync(view.cwd, { recursive: true });
  } else if (!settings.steward?.cwd) mkdirSync(view.cwd, { recursive: true });
  const { cwd, session_id, source_thread_id, project_name, project_id, allowed_tools, ...base } = saved;
  const profile = { ...base, adapter: view.adapter, cwd: view.cwd, model: view.model, effort: view.effort, project_access: access };
  const extra_directories = check_extra_directories(view.cwd, view.extra_directories || []);
  return { platform, profile: resolve_profile(platform, {}, { participants: { [platform]: profile }, cwd: view.cwd, extra_directories, entry: 'web' }, false) };
}

/** Submit once as the user. Retries with the same submission ID use the server's ordinary deduplication. */
export async function post_steward_request(config, input) {
  const result = await api(config, '/messages', {
    author: '用户', submitted_by: '用户', kind: 'chat', text: steward_message(input.skill, input.context, input.lang, input.confirmed),
    queue: false, submission_id: input.submission_id || randomUUID(),
  });
  return { room_id: config.room, message_id: result.message?.id ?? result.id };
}

/** Queue trusted channel text as the owner, without wrapping it in a skill invocation. */
export async function post_steward_channel_message(config, { text, submission_id }, request = api) {
  const result = await request(config, '/messages', { author: '用户', submitted_by: '用户',
    kind: 'chat', text, queue: true, submission_id });
  return { message_id: result.message?.id ?? result.id, queued: result.queued };
}

/** Translate CLI clock and weekday flags into the steward-duty payload. */
export function duty_schedule_options(values) {
  if (values.at === undefined && values.weekdays === undefined && values.deliver === undefined) return {};
  return { schedule: { at: values.at, ...(values.weekdays === undefined ? {} :
    { weekdays: values.weekdays.split(',').map(day => /^[0-6]$/.test(day) ? Number(day) : -1) }) }, deliver: values.deliver };
}

/** Parse the public CLI into the same local actions the browser calls. */
export async function steward_cli(args, dispatch) {
  const help = () => process.stdout.write(t('用法：codiscuss steward status | settings [--adapter ID --model MODEL --effort LEVEL --cwd DIR --skills SKILL,... --create-rooms on|off] | ask SKILL [--room ROOM --note TEXT --confirm] | history | delete ROOM --confirm') + '\n');
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, adapter: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
    cwd: { type: 'string' }, skills: { type: 'string' }, room: { type: 'string' },
    note: { type: 'string' }, confirm: { type: 'boolean' }, 'create-rooms': { type: 'string' },
    proactive: { type: 'string' }, 'active-hours': { type: 'string' }, 'digest-at': { type: 'string' },
    at: { type: 'string' }, weekdays: { type: 'string' }, deliver: { type: 'string' }, text: { type: 'string' }, id: { type: 'string' }, reason: { type: 'string' }, private: { type: 'boolean' }, window: { type: 'string' }, 'project-access': { type: 'string' },
  } });
  const [command, target, ...extra] = positionals;
  if (!command || command === 'help' || values.help) {
    help();
    process.stdout.write(t('开始新会话：codiscuss steward renew [--window main|private|CHANNEL:CHAT] [--adapter ID] [--model MODEL] [--effort LEVEL]') + '\n');
    process.stdout.write(t('清空窗口对话：codiscuss steward clear --window main|private|CHANNEL:CHAT --confirm') + '\n');
    process.stdout.write(t('私信设置：codiscuss steward settings --private [--adapter ID --model MODEL --effort LEVEL --project-access read|auto --skills SKILL,...]') + '\n');
    return process.stdout.write(t('主动汇报：settings --proactive on|off --active-hours 09:00-22:00 --digest-at 21:00；duty add --text 正文 [--at HH:MM --weekdays 0,1 --deliver channel|window] | duty remove --id ID | duty list；mute MESSAGE_ID --reason 原因') + '\n');
  }
  if (command === 'duty' && ['add', 'remove', 'list'].includes(target) && extra.length <= 1) {
    return dispatch('steward-duty', { action: target, ...(target === 'add' ? { text: values.text ?? extra[0], ...duty_schedule_options(values) } : target === 'remove' ? { id: values.id ?? extra[0] } : {}) });
  }
  if (command === 'mute' && target && !extra.length) return dispatch('steward-mute', { message_id: Number(target), reason: values.reason });
  if (extra.length || (target && !['ask', 'delete'].includes(command))) throw new Error(t('MOSS 命令参数无效'));
  const window = values.window ? { window: values.window } : values.private ? { window: 'private' } : {};
  if (command === 'status') return dispatch('steward', window);
  if (command === 'renew') {
    const { adapter, model, effort } = values;
    const selection = Object.fromEntries(Object.entries({ adapter, model, effort }).filter(([, value]) => value !== undefined));
    return dispatch('steward-renew', { ...window, ...selection });
  }
  if (command === 'history') return dispatch('steward-history', window);
  if (command === 'clear') {
    if (!values.confirm) throw new Error(t('清空 MOSS 对话前须用 --confirm 确认'));
    return dispatch('steward-window-clear', window);
  }
  if (command === 'delete') {
    if (!target) throw new Error(t('MOSS 命令参数无效'));
    if (!values.confirm) throw new Error(t('删除旧 MOSS 对话前须用 --confirm 确认'));
    return dispatch('steward-delete', { ...window, room_id: target });
  }
  if (command === 'settings') {
    const { adapter, model, effort, cwd, skills } = values;
    const create = values['create-rooms'];
    const { proactive, 'active-hours': hours, 'digest-at': digest } = values;
    if (proactive !== undefined && !['on', 'off'].includes(proactive)) throw new Error(t('--proactive 只能指定 on 或 off'));
    if (hours !== undefined && hours.split('-').length !== 2) throw new Error(t('MOSS 主动汇报设置无效，时间须为 HH:MM'));
    const report = { ...(proactive !== undefined ? { enabled: proactive === 'on' } : {}),
      ...(hours !== undefined ? { active_hours: { start: hours.split('-')[0], end: hours.split('-')[1] } } : {}),
      ...(digest !== undefined ? { digest_at: digest } : {}) };
    if (Object.keys(report).length) proactive_patch(report);
    if (create !== undefined && !['on', 'off'].includes(create)) throw new Error(t('--create-rooms 只能指定 on 或 off'));
    const patch = Object.fromEntries(Object.entries({ adapter, model, effort, cwd,
      create_rooms: create === undefined ? undefined : create === 'on',
      proactive: Object.keys(report).length ? report : undefined,
      skills: skills?.split(',').map(item => item.trim()).filter(Boolean) }).filter(([, value]) => value !== undefined));
    if (values.private && values['project-access'] !== undefined) patch.project_access = values['project-access'];
    return Object.keys(patch).length ? dispatch('steward-settings', { ...patch, ...window }) : dispatch('steward', window);
  }
  if (command !== 'ask' || !target) throw new Error(t('MOSS 命令参数无效'));
  const skill = target;
  if (CONFIRMATION_SKILLS.includes(skill) && !values.confirm) throw new Error(t('安装、配置或部署会更改本机或远端，请使用 --confirm 确认本次请求'));
  const context = Object.fromEntries([['room_id', values.room], ['note', values.note]].filter(([, value]) => value !== undefined));
  try {
    return await dispatch('steward-request', { ...window, skill, context: Object.keys(context).length ? context : null, lang: resolve_locale(),
      ...(values.confirm ? { confirmed: true } : {}) });
  } catch (error) {
    if (error.code !== 'steward_not_configured') throw error;
    throw new Error(t('请先用 codiscuss steward settings --adapter 选择软件'));
  }
}
