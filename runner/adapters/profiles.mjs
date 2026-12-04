/** Built-in room-host advice, keyed by explicit standard model IDs only. */
export const HOST_MODEL_RULES = Object.freeze([Object.freeze({
  id: 'neon-ui-delivery', role: 'host', model: 'gemini-4-neon',
  label: 'Gemini 4 Neon',
  text: '界面活能由同一席实现并核验就一次交回。派前查工具、权限及可邀或请回席位，缺条件不单人硬扛。写清谁验、验哪些状态和签收证据；修复后查最终产物，不能漏验。同环境失败先确认条件有变再派。',
}), Object.freeze({
  id: 'carbon-single-stage', role: 'host', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon',
  text: '手上的活告一段落就先交回并向用户汇报，要接着做用 `--continue`，不要把几批工作攒在一次执行里做完才开口：用户看不到进展就没法介入。用户提问、表示没看懂或叫停时，先停手用两三句回答。汇报先写结论和要用户决定的事；校验值、脚本输出和命令参数只写给用得上的成员。',
})]);

const HOST_MODEL_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HOST_MODEL_RULE_PREFIX = 'model:';

/** Return the rule key shared by a model and its named effort variants. */
export function host_model_rule_id(model) {
  const effort = HOST_MODEL_EFFORTS.find(value => model.endsWith(`-${value}`));
  return HOST_MODEL_RULE_PREFIX + (effort ? model.slice(0, -effort.length - 1) : model);
}

/** Extract a canonical model ID from a custom rule key, or return an empty string. */
export function custom_host_rule_model(id) {
  if (!id.startsWith(HOST_MODEL_RULE_PREFIX)) return '';
  const model = id.slice(HOST_MODEL_RULE_PREFIX.length);
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,255}$/.test(model) && host_model_rule_id(model) === id ? model : '';
}

/** Whether delivery can apply the model configured on the member card. Project ownership alone is not a model choice. */
export function uses_configured_model(profile, { inbox = false } = {}) {
  const facts = adapter_profile(profile?.adapter);
  return Boolean(facts && facts.kind !== 'app' && profile.project_access !== 'own' && !inbox);
}

/** Project the rule editor and CLI view from bundled defaults and local overrides. */
export function effective_host_model_rules(overrides = {}) {
  const builtins = HOST_MODEL_RULES.map(rule => {
    const custom = overrides?.[rule.id];
    return { ...rule, text: custom?.text ?? rule.text, enabled: custom?.enabled !== false, modified: typeof custom?.text === 'string' };
  });
  const custom = Object.entries(overrides ?? {}).flatMap(([id, value]) => {
    const model = custom_host_rule_model(id);
    if (!model || !value) return [];
    return [{ id, model, role: 'host', label: model, text: value.text ?? '', enabled: value.enabled !== false, custom: true }];
  });
  return [...builtins, ...custom];
}

/** Resolve declared variants without matching unrelated IDs or guessing aliases. */
export function host_model_rules(model_identity, role, overrides) {
  const id = model_identity?.id;
  return effective_host_model_rules(overrides).filter(rule => rule.enabled && rule.text && rule.role === role && (id === rule.model
    || HOST_MODEL_EFFORTS.some(effort => id === `${rule.model}-${effort}`)));
}

/**
 * What each supported software is and can do, as plain data: the adapter layer's static facts. Imports nothing, so the
 * runner, the launch settings and the web page (bundled by Vite) all read the same table; behaviour lives in each
 * software's own module (see index.mjs). Product code reads these fields, never a software name (AGENTS.md red line 9).
 *
 * Fields of one profile:
 * - `platform`: the AI platform it serves (`Codex`, `Claude`, `Antigravity`); '' serves any platform (model API).
 * - `label`: display name. `kind`: `cli` (a process the runner starts), `app` (a desktop App) or `api` (a model API the runner calls through Pi).
 * - `location`: the config field locating the installed software (`executable`, `ipc_directory`), or '' when none.
 * - `fields`: further config fields the user may set for it.
 * - `efforts`: thinking levels it accepts, or null when chosen inside the App or with the model itself; `efforts_per_model`:
 *   the levels are read from the software for the chosen model. `models`: whether its CLI lists models (an API member's
 *   model is a typed ID).
 * - `access_levels`: project access levels it can enforce per run, or null when the App or API decides; `access_hints`
 *   says what each level does in it (checked on Claude Code 2.1.332, Codex CLI 0.169.1, agy 1.5.20, Pi 1.5.2,
 *   2026-11-30) and
 *   `unsupported_hints` why a level it lacks is disabled.
 *   改这里时同步主持技能 references/control.md“按需配置权限”里的表。
 * - `client`: the software a manual member says it runs in when it registers (`codex`, `claude`, `antigravity`).
 * - `adopt`: an existing conversation can be taken over: `session`, or `own_cwd` when it must resume in the directory it
 *   was made in; '' when it cannot. `host_existing`: it may also host from, or be bound to, an existing conversation.
 *   `own_project_when_bound`: bound to an existing conversation, it keeps that conversation's project and permissions.
 *   `restore_manual`: a restored room keeps it manual, never taken over (a background resume would fork the session
 *   away from its original window).
 *   `resume_command(session_id)`: a command the owner can copy to reopen a restored manual conversation.
 *   `browse_sessions`: its stored conversations can be listed and previewed on this machine, so the owner picks the one a
 *   new member resumes from a browsing window instead of typing its ID; a picked conversation may be bound even without
 *   `host_existing`.
 *   `copy_bound`: a woken member bound to an existing conversation (picked in that window, given by ID or restored)
 *   works in a copy of it made at its first turn, so the original stays as it was: resuming it in the background beside
 *   a window still open on it would split it. A taken-over manual member (`own`) keeps its original conversation.
 * - `defaults_by_query`: its default model is read by running it (seconds), so a quick read leaves it for later.
 * - `capabilities`: `delivery` `{stoppable, progress}` of a usual delivery (each delivery reports its own); `rewind`: `cut`
 *   (the runner cuts the session), `fresh` (context rebuilt each time) or `kept` (cannot be cut here); `project` (works in
 *   a project directory); `images` (a usual delivery takes the woken messages' images with the prompt, as a
 *   screenshot pasted into the software does; measured on Claude Code 2.1.325 and Codex CLI 0.163, 2026-11-14;
 *   `'configured'` when the member's own `image_input` setting says its model reads images, see `takes_images`); `access_env` (its process takes the credential file by environment); `enforces_read_only`
 *   (its sandbox enforces a read-only project); `confines_reads` (the read tier confines local reads to the allowed directories);
 *   `windows_sandbox_separate_user` (Windows sandbox commands cannot access the logged-in user's DPAPI secrets).
 *   `ripgrep` (bundles rg on Windows); `file_tools` (works on
 *   the project only through the runner's file tools, running no commands); `limits_directories` (a directory it may
 *   only read stays read-only at the write level); `sandbox_commands` (general commands at the write level run in a
 *   sandbox that enforces directory limits); `chat` (the owner's private chat runs as a turn of its own session and its reply is
 *   read from the software's output); `resume` (a stopped turn can go on in the same session, so the owner may pause
 *   a room execution from the private chat without ending it; not yet measured on real software); `close_grace_ms` (after a
 *   normal completion its process is left this long to record the receipt it got before it is stopped; measured per
 *   software, absent means it is stopped at once). `schedule_reports`: where a schedule the member set in its own
 *   software can be followed when it fires, so the host's comes into the room (`'window'`: only a delivery into its open
 *   window; absent: none).
 * - `capabilities.system_prompt`: where the member's own prompt can go into the software's system prompt: `session`
 *   (set when the runner starts a new session and kept by it after: Claude Code's snapshot, a Codex thread's developer
 *   instructions, the first system message of a Pi session, which a changed prompt only follows as an addendum the model
 *   may weigh below the original, measured 2026-11-25; a changed prompt then also goes into the next task text, saying it
 *   replaces the earlier one), `launch` (rebuilt at every launch, so always current; no software declares it now);
 *   absent when it cannot, and the prompt goes into the first task sent to each session instead.
 * - `session_family`: profiles sharing one session store; switching among them keeps the conversation.
 * - `windows_command`: how its shell names the codiscuss CLI on Windows.
 * - `task_rules(cli, {runs_commands})`: fixed task text this software needs, added by the runner so no member prompt drops it;
 *   built from `rules`: each `{ id, when, text(cli) }`, `when` being `always` or `read_only` (only while general
 *   commands are unavailable). The settings page shows each by its `id` with a line for people (SystemPrompts.vue).
 * - `sandbox_needs_desktop`: its sandbox cannot start in a background session without a desktop, so there it runs without
 *   one and `adapter_capabilities` reports `no_sandbox` and no enforced limits (see `NO_DESKTOP_VARIABLE`).
 */
const ALL_ACCESS = ['read', 'write', 'auto', 'full'];
// Identity marker so check_locales.mjs indexes hover hints while profiles.mjs stays import-free.
const t = text => text;
/**
 * The card shows only the software's text between tool calls, not its thinking (Claude Code, measured 2026-11-21; agy
 * 1.5.16 gives only a thinking token count, 2026-11-25): without this rule a user waiting sees nothing of its progress.
 */
const PROGRESS_RULE = { id: 'progress', when: 'always', text: () => '多步任务中，转入新的一段工作时（如读完代码开始修改、改完开始验证）先用一句话说明再继续：'
  + '用户等待时网页卡片只显示这些话，看不到你的思考。用请求者的语言写，即使代码和工具输出是英文；一句即可，不打断手头的工作。' };
/** The fixed task text of a software's rules that apply now. */
function rules_text(rules, cli, { runs_commands }) {
  return rules.filter(rule => rule.when === 'always' || !runs_commands).map(rule => rule.text(cli)).join('');
}
/**
 * Set to '1' by the start script of an instance running as a background task of its own Windows user. Codex CLI 0.169's
 * sandbox process exits with 0xC0000142 there, while the same settings start on a desktop (tested 2026-11-18).
 */
export const NO_DESKTOP_VARIABLE = 'CODISCUSS_NO_DESKTOP';
/** Whether the runner is marked as running without a desktop. The web bundle has no process. */
export const no_desktop = () => globalThis.process?.env?.[NO_DESKTOP_VARIABLE] === '1';
/** API slot defaults; identity and wire protocol stay independent, and a custom slot starts without a provider. */
export const API_PROVIDERS = {
  Codex: { label: 'OpenAI', base_url: 'https://api.openai.com/v1', api_protocol: 'responses', models: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna'] },
  Claude: { label: 'Anthropic', base_url: 'https://api.anthropic.com/v1', api_protocol: 'anthropic', models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'] },
  Antigravity: { label: 'Google', base_url: 'https://generativelanguage.googleapis.com/v1beta', api_protocol: 'gemini', models: ['gemini-4-argon', 'gemini-3.8-flash'] },
  DeepSeek: { label: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', api_protocol: 'chat', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  Qwen: { label: '阿里云百炼', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', api_protocol: 'chat', models: ['qwen3.8-flash', 'qwen3.7-plus', 'qwen3.8-max'] },
  Grok: { label: 'xAI', base_url: 'https://api.x.ai/v1', api_protocol: 'responses', models: ['grok-4.7'] },
  OpenAI: { label: 'OpenAI', base_url: 'https://api.openai.com/v1', api_protocol: 'responses', models: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna'] },
  Custom: { label: '自定义 API', base_url: '', api_protocol: 'chat', models: [] },
};
/**
 * Image models this computer's image service (image_service.mjs) offers for the Images API, newest first: 2.6 adds
 * complexity, SVG and GIF output; 2.5 and 2.6 take markup edits and the xhigh / max qualities (OpenAI docs, 2026-11-10).
 * Any other ID may still be typed in.
 */
export const IMAGE_MODELS = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
  'gpt-image-2', 'gpt-image-1.5', 'gpt-image-1-mini', 'chatgpt-image-latest'];
/** Suggested model IDs for compatible video gateways; an installation can set a different ID. */
export const VIDEO_MODELS = ['sora-2', 'sora-2-pro'];
/** Model requests one model-API execution may make unless the room sets its own; 0 means no limit, up to the maximum. */
export const DEFAULT_API_MAX_REQUESTS = 300;
export const MAX_API_MAX_REQUESTS = 1000;
const PROCESS = { stoppable: true, progress: true };
const IN_APP = { stoppable: false, progress: false };
// `capture`: what the runner saves as the answer (`source: auto`) when the software ends normally while the service has no
// answer for the execution and no refused submit from it; false when the delivery never captures (spec #3262 items 3, 7).
const FINAL_REMARK = 'final_remark';
const CODEX_PLANS = { promax: 'Pro Max', pro_max: 'Pro Max', edu: 'Edu', chatgptteam: 'Team' };
const CLAUDE_PLANS = { max_5x: 'Max 5x', max_20x: 'Max 20x', max5x: 'Max 5x', max20x: 'Max 20x' };
const COMMON_PLANS = Object.fromEntries(
  ['Free', 'Plus', 'Pro', 'Max', 'Ultra', 'Team', 'Business', 'Enterprise'].map(label => [label.toLowerCase(), label]),
);
const GOOGLE_PLANS = [
  ['free', 'Free', 'Free'], ['plus', 'Plus', 'Google AI Plus'], ['pro', 'Pro', 'Google AI Pro'],
  ['ultra_5x', 'Ultra 5x', 'Google AI Ultra 5x'], ['ultra_20x', 'Ultra 20x', 'Google AI Ultra 20x'],
].map(([value, short, label]) => ({ value, short, label }));

const DEFAULT_TERMINAL = { command: 'Command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '●', accent: 'var(--ui-primary)' };

/** Setup can also install skills for a client without an automatic adapter. */
export function setup_clients() {
  const clients = Object.entries(ADAPTER_PROFILES).flatMap(([adapter, profile]) => profile.setup_probe
    ? [{ ...profile.setup_probe, name: profile.platform, adapter }] : []);
  return [...clients, { key: 'cursor', name: 'Cursor CLI', commands: ['agent', 'cursor-agent'],
    skills: ['.cursor', 'skills'], allow_cmd: true, reject_version: /^grok\s/i }];
}

/** Presentation of this adapter's steps in the private transcript. */
export function terminal_style(id) {
  return ADAPTER_PROFILES[id]?.terminal ?? DEFAULT_TERMINAL;
}

export const ADAPTER_PROFILES = {
  codex_cli: {
    setup_probe: { key: 'codex', commands: ['codex'], skills: ['.agents', 'skills'],
      windows_npm: ['@openai', 'codex.exe'] },
    terminal: { command: 'Shell', edit: 'Patch', search: 'Search', plan: 'Plan', bullet: '›', accent: '#539bc5' },
    plan_labels: CODEX_PLANS,
    platform: 'Codex', label: 'Codex CLI', kind: 'cli', location: 'executable', fields: ['project_id', 'project_name'],
    service_tiers: ['default', 'priority', 'ultrafast'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], models: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('只读沙箱：限制本机写入目录（草稿与可写额外目录除外）；命令可在沙箱内运行并联网，可能通过已登录账号修改远端数据'),
      write: t('项目可写沙箱：可在沙箱内运行测试与命令，禁止写项目外与只读目录；命令可联网并可能通过已登录账号修改远端数据'),
      auto: t('软件自动审批：从项目沙箱起步，越界操作由模型申请提权并经 Codex 自动审核放行（可能修改项目外文件）'),
      full: t('全放开：无沙箱、无审批（--dangerously-bypass-approvals-and-sandbox），不强制保护只读额外目录'),
    },
    client: 'codex', adopt: 'session', host_existing: true, session_family: 'codex', browse_sessions: true, copy_bound: true,
    sandbox_needs_desktop: true,
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, delivery: PROCESS, rewind: 'cut', project: true, access_env: true, enforces_read_only: true, limits_directories: true, sandbox_commands: true, ripgrep: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      windows_sandbox_separate_user: true, system_prompt: 'session', native_image_gen: true,
      // Codex CLI 0.163 records a command's output in its session about 0.1 s after reporting it done (2026-11-15).
      close_grace_ms: 1500 },
  },
  codex: {
    terminal: { command: 'Shell', edit: 'Patch', search: 'Search', plan: 'Plan', bullet: '›', accent: '#539bc5' },
    plan_labels: CODEX_PLANS,
    platform: 'Codex', label: 'Codex App', kind: 'app', location: 'executable', fields: ['source_thread_id', 'project_id', 'project_name'],
    efforts: null, models: false, access_levels: null,
    client: 'codex', adopt: 'session', host_existing: true, session_family: 'codex', browse_sessions: true,
    capabilities: { delivery: IN_APP, rewind: 'cut', project: true, chat: true, capture: false },
  },
  claude: {
    setup_probe: { key: 'claude', commands: ['claude'], skills: ['.claude', 'skills'],
      windows_paths: [['USERPROFILE', '.local', 'bin', 'claude.exe']], posix_paths: [['HOME', '.local', 'bin', 'claude']] },
    terminal: { command: 'Bash', edit: 'Update', search: 'Search', plan: 'Plan', bullet: '●', accent: '#d77757' },
    plan_labels: CLAUDE_PLANS,
    platform: 'Claude', label: 'Claude Code', kind: 'cli', location: 'executable', fields: [],
    // `models_open`: the listed models are its picker's aliases and the CLI also takes full model IDs, so a model missing
    // from the list is not known to be unavailable.
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: true, models_open: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令'),
      auto: t('Claude 自动审批：由分类器判断放行命令与越界操作（实测项目外写入和联网可能放行，不强制保护只读额外目录）'),
      full: t('全放开（bypassPermissions）：跳过命令与目录权限审批，不承诺保护只读额外目录'),
    },
    client: 'claude', adopt: 'own_cwd', host_existing: true, restore_manual: true, browse_sessions: true, copy_bound: true,
    resume_command: session_id => `claude --resume ${session_id}`,
    // Claude Code runs commands through bash on Windows too, where the npm shim works without .cmd.
    windows_command: 'codiscuss',
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, interactive_approval: true,
      delivery: PROCESS, rewind: 'cut', project: true, access_env: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      limits_directories: true, confines_reads: true, system_prompt: 'session',
      // Only the window's session log marks a fire; a `-p` process loses its schedules when it exits (2.1.326).
      schedule_reports: 'window' },
    // The card shows only Claude's text between tool calls, not its thinking; without this rule it wrote one line per
    // five to fourteen calls, often in English (2026-11-21 session record).
    rules: [PROGRESS_RULE],
    task_rules(cli, options) { return rules_text(this.rules, cli, options); },
  },
  // WorkBuddy's engine as a CLI (CodeBuddy Code 2.188.1, measured 2026-12-03 against a local mock model, Windows).
  codebuddy: {
    setup_probe: { key: 'codebuddy', commands: ['codebuddy'], skills: ['.codebuddy', 'skills'],
      windows_paths: [['LOCALAPPDATA', 'codebuddy', 'bin', 'codebuddy.exe']],
      posix_paths: [['HOME', '.local', 'bin', 'codebuddy']] },
    terminal: { command: 'Bash', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '●', accent: '#2f7cf6' },
    platform: 'CodeBuddy', label: 'CodeBuddy Code（WorkBuddy）', kind: 'cli', location: 'executable', fields: [],
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], models: true, models_open: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令'),
      auto: t('CodeBuddy 自动审批：由它自带的审核模型判断放行（未经真实模型实测）'),
      full: t('全放开（bypassPermissions）：跳过命令与目录审批，高危命令在后台仍可能被拒，不承诺保护只读额外目录'),
    },
    client: 'codebuddy', adopt: 'own_cwd', host_existing: true, restore_manual: true, browse_sessions: true, copy_bound: true,
    resume_command: session_id => `codebuddy --resume ${session_id}`,
    windows_command: 'codiscuss',
    // An interjection interrupts the running turn (control request `interrupt`) and is answered next in the same process,
    // confirmed by the CLI's reply to the interrupt; read and write confine shell reads with the lockdown hook (2026-12-03).
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, delivery: PROCESS, rewind: 'cut', project: true,
      access_env: true, limits_directories: true, confines_reads: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      system_prompt: 'launch' },
    rules: [PROGRESS_RULE],
    task_rules(cli, options) { return rules_text(this.rules, cli, options); },
  },
  grok_cli: {
    setup_probe: { key: 'grok', commands: ['grok'], skills: ['.grok', 'skills'],
      windows_paths: [['USERPROFILE', '.grok', 'bin', 'grok.exe']], posix_paths: [['HOME', '.grok', 'bin', 'grok']] },
    terminal: { command: 'Shell', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: 'var(--ui-primary)' },
    platform: 'Grok', label: 'Grok Build CLI', kind: 'cli', location: 'executable', fields: [],
    client: 'grok', efforts: null, models: true, access_levels: ['full'], host_existing: false, copy_bound: true,
    browse_sessions: true,
    access_hints: { full: t('全放开：禁用 Grok 沙箱并自动批准工具调用') },
    capabilities: { delivery: PROCESS, rewind: 'kept', project: true, access_env: true, resume: true,
      live_details: true, capture: FINAL_REMARK, close_grace_ms: 1500, chat: true, compact_context: true, system_prompt: 'session' },
    rules: [PROGRESS_RULE],
    task_rules(cli, options) { return rules_text(this.rules, cli, options); },
  },
  deepseek_harness: {
    setup_probe: { key: 'dsh', commands: ['dsh'], skills: ['.agents', 'skills'], allow_cmd: true },
    terminal: { command: 'Shell', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: 'var(--ui-primary)' },
    platform: 'DeepSeek', label: 'DeepSeek Harness', kind: 'cli', location: 'executable', fields: [],
    client: 'dsh', efforts: null, access_levels: ['full'], host_existing: false,
    access_hints: { full: t('全放开：禁用 DeepSeek Harness 沙箱，不进行工具审批') },
    capabilities: { delivery: PROCESS, rewind: 'kept', project: true, access_env: true, resume: true,
      live_details: true, capture: FINAL_REMARK },
    rules: [PROGRESS_RULE],
    task_rules(cli, options) { return rules_text(this.rules, cli, options); },
  },
  antigravity_cli: {
    setup_probe: { key: 'antigravity', commands: ['agy'], skills: ['.gemini', 'config', 'skills'],
      windows_paths: [['LOCALAPPDATA', 'agy', 'bin', 'agy.exe']], posix_paths: [['HOME', '.local', 'bin', 'agy']],
      skills_config: ['.gemini', 'config', 'skills.json'],
      legacy_skills: ['.gemini', 'antigravity-cli', 'skills'] },
    terminal: { command: 'run_command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: '#9272bc' },
    plan_options: GOOGLE_PLANS,
    platform: 'Antigravity', label: 'Antigravity CLI', kind: 'cli', location: 'executable', fields: ['project_id', 'project_name'],
    // agy names the thinking level inside the model ID (gemini-4-neon-xhigh) and, since 1.5, refuses a separate --effort
    // that disagrees with it, so the level is chosen with the model and no effort is offered.
    efforts: null, models: true, defaults_by_query: true,
    // Headless agy refuses `--mode auto` ("not available for this account", 1.4.10–1.4.11 and 1.5.16), so 自动 is not offered.
    access_levels: ['read', 'write', 'full'],
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令，未放行命令或越界读取会中断当轮并自动续接提示改正'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令，未放行命令或越界读取会中断当轮并自动续接提示改正'),
      full: t('全放开：跳过权限确认（--dangerously-skip-permissions），放开全部命令与 MCP 工具，不承诺保护只读额外目录'),
    },
    unsupported_hints: { auto: t('agy 只在交互窗口提供自动模式，后台运行（-p）不支持') },
    // Only a conversation this tool created gets its session rules; an existing one keeps its own project and permissions.
    client: 'antigravity', adopt: 'session', host_existing: false, own_project_when_bound: true, browse_sessions: true, copy_bound: true,
    capabilities: { steer_receipt: false, live_details: true, compact_context: false, delivery: PROCESS, rewind: 'cut', project: true, access_env: true, limits_directories: true, confines_reads: true, chat: true, resume: true, capture: FINAL_REMARK, native_image_gen: true },
    // In read and write, agy allows only codiscuss commands and headless agy ends the turn on a denied one; agy streams no
    // thinking text, so without a word at each turning point the page cannot show how far it got.
    // A denied command ends headless agy's turn at once (1.5.16, 2026-11-25), so it must not list or read through the shell.
    rules: [{ id: 'commands_only', when: 'read_only', text: cli => `无人值守下 run_command 只能运行 ${cli} 的 subcommands 子命令，其他命令会被自动拒绝，本轮任务随即中断；列目录、搜索或读取文件用你环境自带的文件工具，不要经 run_command。` },
      PROGRESS_RULE],
    task_rules(cli, options) { return rules_text(this.rules, cli, options); },
  },
  antigravity: {
    terminal: { command: 'run_command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: '#9272bc' },
    plan_options: GOOGLE_PLANS,
    platform: 'Antigravity', label: 'Antigravity App', kind: 'app', location: 'ipc_directory', fields: ['project_id', 'project_name'],
    efforts: null, models: false, access_levels: null,
    client: 'antigravity', adopt: 'session', host_existing: true,
    capabilities: { delivery: IN_APP, rewind: 'kept', project: true, chat: true, capture: false },
  },
  api: {
    platform: '', label: '模型 API', kind: 'api', location: '', fields: ['base_url', 'api_protocol', 'api_key_ref', 'image_input'],
    // Pi passes the level as each protocol's own reasoning parameter; it clamps xhigh / max to high without a per-model map,
    // so only the three levels every protocol takes are offered. A chat endpoint without a reasoning parameter ignores it.
    efforts: ['low', 'medium', 'high'], models: false, access_levels: ['read', 'write', 'full'], adopt: '', host_existing: false,
    access_hints: {
      read: t('主项目只读：可读取项目与技能、查网页、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，强制保护只读目录；命令行仅放行房间子命令'),
      full: t('全放开：放开全部读写与命令行（无沙箱；原生编辑工具仍拦截只读额外目录，命令行不受限）'),
    },
    unsupported_hints: { auto: t('Pi 没有命令安全分类器与系统沙箱，不支持自动审批档位') },
    // Runs as Pi itself (api_pi.mjs), like a CLI member (user 2026-11-25): Pi's own tools and skills, codiscuss in its
    // Git Bash with the credential in its environment, the last remark captured, a private chat a turn of its session.
    // Pi has no sandbox; directory limits are enforced by our extension's tool_call check. Whether a model reads images depends on the model, not
    // the protocol: the owner says so on the card (`image_input`).
    windows_command: 'codiscuss',
    capabilities: { delivery: PROCESS, rewind: 'cut', project: true, access_env: true, limits_directories: true, confines_reads: true,
      chat: true, resume: true, images: 'configured', capture: FINAL_REMARK, system_prompt: 'session' },
  },
};

/** Every configured `adapter` value this version supports. */
export const ADAPTER_IDS = Object.keys(ADAPTER_PROFILES);

/** The profile of one adapter with its defaults filled in, or null for a value this version does not support. */
export function adapter_profile(id) {
  const profile = ADAPTER_PROFILES[id];
  return profile ? { id, session_family: id, windows_command: 'codiscuss.cmd', ...profile } : null;
}

/** Whether two different adapters share one session store, so switching between them keeps the conversation. */
export function same_session_family(left, right) {
  const [a, b] = [adapter_profile(left), adapter_profile(right)];
  return Boolean(a && b && left !== right && a.session_family === b.session_family);
}

/** Rank a project access level, or return -1 when it is not a runner level. */
export function project_access_rank(level) {
  return ALL_ACCESS.indexOf(level);
}

/** Return the runner-managed project access level, or null for a member whose access is managed elsewhere. */
export function managed_project_access(profile, fallback = 'read') {
  const facts = adapter_profile(profile?.adapter);
  const level = profile?.project_access || fallback;
  return facts?.access_levels?.length && !(facts.own_project_when_bound && profile.session_id) && project_access_rank(level) >= 0 ? level : null;
}

/**
 * The project access a member takes over from another, as when it becomes the host in its place: the highest level its
 * own software offers that does not exceed the other's, and never below what it has now. Levels rank in ALL_ACCESS
 * order, so software with fewer levels lands on the nearest one beneath (自动 becomes 可写 where 自动 is not offered)
 * without a table of software pairs. Access the runner does not set (an App, a taken-over session's `own`) is neither
 * given nor taken.
 * @param {{adapter: string, project_access: string}} member - the member taking over, with its present access.
 * @param {{adapter: string, project_access: string}} source - the member whose access is taken over.
 * @returns {string} the member's access afterwards; its present one when nothing changes.
 */
export function inherited_access(member, source) {
  const rank = project_access_rank;
  const offered = ADAPTER_PROFILES[member.adapter]?.access_levels;
  const limit = rank(managed_project_access(source, null));
  if (!managed_project_access(member, null) || limit < 0) return member.project_access;
  const reachable = offered.filter(level => rank(level) <= limit && rank(level) > rank(member.project_access));
  return reachable.sort((left, right) => rank(right) - rank(left))[0] || member.project_access;
}

/**
 * Which account's usage limits a member draws on, so members and software options on one account show one reading:
 * its platform's sign-in (the CLI and App of one platform share it), or for a model API the key reference it uses
 * (`api:<api_key_ref>`, a name, never the key). '' when unknown.
 */
export function quota_account(profile) {
  const facts = ADAPTER_PROFILES[profile?.adapter];
  if (!facts) return '';
  if (facts.kind === 'api') return profile.api_key_ref ? `api:${profile.api_key_ref}` : '';
  return facts.platform;
}

/** The manually selectable tiers for this account, if the adapter offers them. */
export function account_plan_options(account) {
  return ADAPTER_PROFILES[platform_adapters(account)[0]]?.plan_options ?? [];
}

/** Display a vendor's plan identifier as a short label without guessing unknown tiers. */
export function format_plan_label(account, plan) {
  if (!plan) return '';
  const key = plan.toLowerCase().replace(/[ -]+/g, '_');
  const labels = ADAPTER_PROFILES[platform_adapters(account)[0]]?.plan_labels;
  if (labels && Object.hasOwn(labels, key)) return labels[key];
  return account_plan_options(account).find(option => option.value === key)?.short
    ?? (Object.hasOwn(COMMON_PLANS, key) ? COMMON_PLANS[key] : plan);
}

/** The adapters serving one platform, in table order; a model API serves every platform. */
export function platform_adapters(platform) {
  return ADAPTER_IDS.filter(id => ADAPTER_PROFILES[id].platform === platform || ADAPTER_PROFILES[id].platform === '');
}

/**
 * Whether a member's usual delivery takes images with its prompt: its software always does, or its model does by the
 * owner's own setting (`image_input: 'image'`), never guessed from a model name.
 */
export function takes_images(profile) {
  const images = ADAPTER_PROFILES[profile?.adapter]?.capabilities.images;
  return images === true || (images === 'configured' && profile.image_input === 'image');
}

/**
 * Whether the runner can deliver this task under the adapter's read-only tier: `{supported, reason}`.
 */
export function lockdown_support(id, config = {}) {
  const profile = ADAPTER_PROFILES[id];
  if (!profile) return { supported: false, reason: t('不支持的软件适配器') };
  if (!profile.access_levels?.includes('read')) return { supported: false, reason: t('权限由 App 决定，接入程序无法逐次收窄') };
  if (profile.sandbox_needs_desktop && (config.no_desktop || no_desktop())) return { supported: false, reason: t('当前运行环境未启用文件沙箱') };
  if (config.project_access === 'own' || (profile.own_project_when_bound && config.session_id)) {
    return { supported: false, reason: t('托管的已有会话沿用它自己的权限，无法收窄') };
  }
  const platform = config.platform || globalThis.process?.platform;
  if (config.dpapi_current_user && platform === 'win32' && profile.capabilities.windows_sandbox_separate_user) {
    return { supported: false, reason: t('Windows 沙箱使用独立系统账号，无法读取当前账号加密保存的外部房间密钥') };
  }
  return { supported: true, reason: '' };
}

/** What an adapter can do; an unknown adapter can do nothing. */
export function adapter_capabilities(id) {
  const profile = ADAPTER_PROFILES[id];
  const group_defaults = { confines_reads: false };
  if (!profile) return { delivery: IN_APP, rewind: 'kept', project: false, capture: false, ...group_defaults };
  const capabilities = { ...group_defaults, ...profile.capabilities };
  return profile.sandbox_needs_desktop && no_desktop()
    ? { ...capabilities, no_sandbox: true, enforces_read_only: false, limits_directories: false, sandbox_commands: false, ...group_defaults } : capabilities;
}

/** Identify the model publisher independently of the software delivering the request. */
export function model_vendor(model) {
  const id = String(model || '').toLowerCase().split('/').pop();
  if (/^(claude([-.]|$)|opus$|sonnet$|haiku$|fable$)/.test(id)) return 'Anthropic';
  if (/^(gpt[-.]|o[134](-|$)|codex-)/.test(id)) return 'OpenAI';
  if (/^(gemini|gemma)(-|$)/.test(id)) return 'Google';
  if (/^deepseek(-|$)/.test(id)) return 'DeepSeek';
  return '';
}
