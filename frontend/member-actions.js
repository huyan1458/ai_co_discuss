import { t } from './i18n.js';
import { external_of } from './external-members.js';
import { adapter_profile } from '../runner/adapters/profiles.mjs';
/**
 * What an owner can do with one free-room member. The rail's member menu is the quick entry and the room overview
 * lays the same actions out in full, so both read them from here instead of keeping two lists.
 */
const LIVE = ["dispatched", "started"];
/** Longest display name a member may be given. */
export const MAX_LABEL = 32;

/** A member is busy while it has queued requests or a live execution. */
export const busy = (member) => member.pending > 0 || LIVE.includes(member.execution?.status);

// CLIs and API members this tool grants project access per run; App members are left to their own settings.
const ACCESS_CLIENTS = ["codex_cli", "claude", "antigravity_cli", "api"];

/**
 * A member's project file access and whether the owner can switch it here; anything that cannot says why on hover.
 * The room overview's switch and the rail menu's submenu both read it.
 * @param {object} member A room member.
 * @param {object|null} saved This computer's saved choices for the room (`view.launch.room_models`), or null.
 * @param {object} view The current snapshot.
 * @param {object|null} [held] The conservative protection on this member while an external user is in
 *   (external-guests.js member_protection): it overrides the saved choice, so no switch is offered.
 * @returns {{ value?: string, text?: string, hint?: string, editable?: boolean }}
 */
export function project_files(member, saved, view, held = null) {
  if (held?.paused) return { text: t("暂停接单"), hint: t("外部用户在场，保守保护下暂停接单：{reason}", { reason: held.reason }) };
  if (held) return { text: t("临时只读"), hint: t("外部用户在场，保守保护下临时只读；对方离开后恢复原设置") };
  if (member.access === "manual") return { text: t("自行决定"), hint: t("手动成员的权限由它自己的会话决定") };
  const profile = saved?.participants?.[member.name];
  if (!profile) return { text: "—" };
  if (profile.project_access === "own") return { text: t("自行决定"), hint: t("手动接入的成员，由本机服务投递时仍沿用它自己会话的软件权限") };
  if (!ACCESS_CLIENTS.includes(profile.adapter)) return { text: t("App 内设置"), hint: t("App 成员的权限在 App 里设置") };
  if (profile.own_project) return { text: t("agy 内设置"), hint: t("续接它自己的 agy 对话，权限沿用该对话所在项目") };
  if (profile.defaults_pending) return { value: profile.project_access || "read", hint: t("正在读取 agy 的配置") };
  return { value: profile.project_access || "read", editable: view.access?.can_manage && view.launch.available };
}

/** Resolve the member's saved model settings and the shared editor's availability. */
export function member_model_settings(member, view, bridge) {
  const saved = view.launch.room_models;
  const profile = saved?.room_id === view.room.id ? saved.participants?.[member.name] : null;
  const adapter = adapter_profile(profile?.adapter);
  const configured = view.launch.saved_profiles?.[bridge.platform_of(member.name)];
  const draft = profile && { ...profile, model: profile.model || "", effort: profile.effort || "",
    executable: profile.executable || (configured?.adapter === profile.adapter ? configured.executable : undefined) };
  let reason = "";
  if (!view.access?.can_manage || view.share) reason = t("只有房主可以更改模型与强度。");
  else if (external_of(member)) reason = t("外部成员在自己的电脑上设置模型与强度。");
  else if (member.access !== "runner") reason = t("在它自己的会话里设置");
  else if (!view.launch.available) reason = t("连接本机服务后读取模型列表");
  else if (profile?.defaults_pending || !adapter) reason = t("尚未读取成员的模型设置。");
  else if (adapter.kind === "app") reason = t("模型与思考强度在 App 原聊天中选择，本页不覆盖 App 设置。");
  return { draft, typed: !adapter?.models, reason };
}

const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };

/** List the available effort levels for the currently selected model. */
export function member_efforts(draft, state) {
  const adapter = adapter_profile(draft?.adapter);
  const levels = state?.efforts || (!adapter?.models ? adapter?.efforts : null);
  return levels?.length ? [{ label: t("默认强度"), value: "" }, ...levels.map(level => ({
    label: EFFORT_LABELS[level] || level, value: level,
  }))] : [];
}

/** Preserve the effort and speed tier only if the newly selected model offers them. */
export function pick_member_model(name, draft, value, launch, bridge) {
  const next = { ...draft, model: value === "__default__" ? "" : value };
  if (adapter_profile(next.adapter)?.models) bridge.load_launch_models(name, false, next);
  const state = bridge.launch_model_state(name, launch, next);
  if (!member_efforts(next, state).some(option => option.value === next.effort)) next.effort = "";
  if (next.service_tier && state.speed_known && !state.service_tiers.includes(next.service_tier)) next.service_tier = "";
  return next;
}

/** Apply the model settings through the same optimistic write for either entry point. */
export async function save_member_model(bridge, name, { model, effort, service_tier }, view) {
  const room_id = view.value.room.id;
  try {
    if (!await bridge.set_member_model({ name, model, effort, service_tier })) return;
    const saved = view.value.launch.room_models;
    const in_window = saved?.room_id === room_id && saved.participants?.[name]?.model_pending === "window";
    bridge.notify(in_window ? "warning" : "info", in_window
      ? t("{name} 的模型与强度已保存，但它正在自己打开的窗口里工作，任务会用那个窗口的模型；关闭该窗口后按此设置运行，或在窗口里自行切换。", { name: bridge.display_name(name) })
      : t("{name} 的模型与强度已更新，下次处理请求起生效，保留原会话。", { name: bridge.display_name(name) }));
  } catch (error) { bridge.notify("error", error.message); }
}

/**
 * Action groups for one member: taking part (instructions, credentials, description), its place in the room, and removal.
 * The room overview lays these groups out as they are; each item's `rail` names the group the rail menu regroups it
 * into (`settings`, `join`, `place`, `removal`), see FreeBoard's member_menu.
 * @param {object} member A `room.free.members` entry.
 * @param {object} context `view` (the current snapshot), `act`, `describe` (opens the description editor) and
 *   `confirm_remove(member)`, which asks before 移除 (user 2026-12-03, #23072).
 * @returns {object[][]} Groups of `{ label, icon, rail, disabled?, color?, onSelect }`.
 */
export function member_actions(member, { view, act, describe, external, revoke, copy_link, confirm_remove }) {
  const access = view.access;
  // A member from another computer has no credentials or launch here: its own dialog holds the reading record and
  // the protections (extend, downgrade, revoke); it is never the host.
  if (external_of(member)) return external_actions(member, { view, act, describe, external, revoke, copy_link });
  const available = access?.members?.find((entry) => entry.name === member.name)?.available;
  const locked = !access?.can_manage;
  const session_running = ["active", "paused"].includes(view.room?.session?.status);
  const current_host = session_running && member.role === "host";
  const change = (label, icon, action, extra = {}) => ({ label, icon, rail: "place",
    disabled: locked, onSelect: () => act("change_member", { member_id: member.id, name: member.name, action, ...extra }) });
  return [[
    ...(member.access === "manual" ? [{ label: t('复制启动指令（含凭证）'), icon: "i-lucide-rocket", rail: "join", disabled: locked || !available, onSelect: () => act("copy_member_launch", member.name) }] : []),
    { label: t('名称与描述'), icon: "i-lucide-user-pen", rail: "settings", disabled: locked, onSelect: () => describe(member.name) },
    { label: t('复制参与说明'), icon: "i-lucide-copy", rail: "join", disabled: locked, onSelect: () => act("copy_member_join", member.name) },
    { label: t('下载私有配置'), icon: "i-lucide-download", rail: "join", disabled: locked || !available, onSelect: () => act("download_member_access", member.name) },
    ...(member.access === "manual" ? [{ label: t('复制凭证文本'), icon: "i-lucide-key-round", rail: "join", disabled: locked || !available, onSelect: () => act("copy_member_access_text", member.name) }] : []),
  ], [
    ...(busy(member) ? [{ ...change(t('停止'), "i-lucide-circle-stop", "interrupt"), color: "error" }] : []),
    ...(member.status === "active" && member.role !== "host" && !member.observer ? [change(t('设为主持人'), "i-lucide-crown", "role", { role: "host" })] : []),
    ...observer_actions(member, view, change),
    ...(current_host ? [] : [member.status === "active" ? change(t('离开'), "i-lucide-log-out", "away") : { ...change(t('请回'), "i-lucide-log-in", "rejoin"), disabled: locked || (member.access === "runner" && !view.launch.available) }]),
  ], ...(current_host ? [] : [[{ ...change(t('移除'), "i-lucide-trash-2", "remove"), rail: "removal", color: "error",
    ...(confirm_remove ? { onSelect: () => confirm_remove(member) } : {}) }]])];
}

/**
 * The room's one observer seat: only the owner seats or unseats a member. Whether a member may sit comes only from the
 * website's `observer_eligible`, which the local service reports once it has checked the member reads only; a member
 * that may not sit keeps the entry greyed, saying why.
 */
function observer_actions(member, view, change) {
  if (member.observer) return [change(t('撤下旁观席'), "i-lucide-eye-off", "observer", { seated: false })];
  if (member.status !== "active" || member.role === "host") return [];
  const reason = member.observer_eligible ? "" : t('只有本机核验过只读的成员可以坐旁观席：项目与附加目录都只读，且接入方式能强制只读');
  return [{ ...change(t('设为旁观席'), "i-lucide-eye", "observer", { seated: true }),
    ...(reason ? { disabled: true, title: reason, description: t('本机核验为只读后才能坐席') } : {}) }];
}

/**
 * Action groups for an external member; `external(member)` opens its dialog, `revoke(member)` ends it at once and
 * `copy_link(member)` copies a waiting seat's invitation link, as a manual member's menu copies its launch instruction.
 */
function external_actions(member, { view, act, describe, external, revoke, copy_link }) {
  const locked = !view.access?.can_manage;
  return [[
    ...(external_of(member).pending && copy_link ? [{ label: t('复制邀请链接'), icon: "i-lucide-link", rail: "join", disabled: locked, onSelect: () => copy_link(member) }] : []),
    { label: external_of(member).pending ? t('邀请详情') : t('读取记录与权限'), icon: "i-lucide-shield-check", rail: "join", disabled: locked, onSelect: () => external?.(member) },
    { label: t('名称与描述'), icon: "i-lucide-user-pen", rail: "settings", disabled: locked, onSelect: () => describe(member.name) },
  ], [
    ...(busy(member) ? [{ label: t('停止'), icon: "i-lucide-circle-stop", rail: "place", color: "error", disabled: locked,
      onSelect: () => act("change_member", { member_id: member.id, name: member.name, action: "interrupt" }) }] : []),
  ], [{ label: external_of(member).pending ? t('移除席位') : t('撤销授权'), icon: "i-lucide-ban", rail: "removal", color: "error", disabled: locked || external_of(member).ended, onSelect: () => revoke?.(member) }]].filter((group) => group.length);
}
