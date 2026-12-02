<script setup>
import { format_datetime } from "./timezone.js";
import { LEVELS, LEVEL_SHORT, awaiting_member, copy_seat_link, external_ai, external_of, remaining_label, revoke_member } from "./external-members.js";
/**
 * Everything about who is in the room and how it is set up, laid out in full: the rail's member menu is only the quick
 * entry to the same actions, so nothing here hides behind a menu.
 */
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import { find_room_storage, format_storage_bytes, normalize_storage_snapshot, storage_ratio, storage_tone } from "./storage-format.js";
import ApiRequestsField from "./ApiRequestsField.vue";
import AttachmentCleaner from "./AttachmentCleaner.vue";
import AutoDestroyField from "./AutoDestroyField.vue";
import ImageService from "./ImageService.vue";
import VideoService from "./VideoService.vue";
import { room_image_mode } from "./use-discussion.js";
import SchedulerSettings from "./SchedulerSettings.vue";
import WebSearchSettings from "./WebSearchSettings.vue";
import ChainRoundsField from "./ChainRoundsField.vue";
import EffortSlider from "./EffortSlider.vue";
import ModelRefresh from "./ModelRefresh.vue";
import { SpeedTierSwitch } from "./ModelEffortPicker.vue";
import SpeedBadge from "./SpeedBadge.vue";
import ExtraDirectoriesField from "./ExtraDirectoriesField.vue";
import ProjectDirectoryField from "./ProjectDirectoryField.vue";
import HostWorkflowSwitch from "./HostWorkflowSwitch.vue";
import HostStrategySettings from "./HostStrategySettings.vue";
import InviteDialog from "./InviteDialog.vue";
import WorkflowControl from "./WorkflowControl.vue";
import { active_workflow } from "./workflow-state.js";
import MemberDescriptionDialog from "./MemberDescriptionDialog.vue";
import MemberTextDialog from "./MemberTextDialog.vue";
import MemberNameEdit from "./MemberNameEdit.vue";
import ExternalMemberDialog from "./ExternalMemberDialog.vue";
import MemoBlock from "./memo-block.js";
import { member_actions, project_files } from "./member-actions.js";
import { member_quota, member_usage, quota_state } from "./quota.js";
import ContextMeter from "./ContextMeter.vue";
import { access_label, access_options, MAX_EXPERT_PROMPT } from "../runner/expert_prompts.mjs";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import ConfirmDialog from "./ConfirmDialog.vue";
import RoomTemplateDialog from "./RoomTemplateDialog.vue";
import MossSoftwareDialog from "./MossSoftwareDialog.vue";
import RosterAdd from "./RosterAdd.vue";
import SettingChecklistRow from "./SettingChecklistRow.vue";
import SettingSummaryRow from "./SettingSummaryRow.vue";
import SettingToggleRow from "./SettingToggleRow.vue";
import { MOSS_KINDS, duty_schedule_label, moss_window_key } from "./moss.js";
import MossClearDialog from "./MossClearDialog.vue";
import { can_clear_window, memory_editor_room, use_moss_room_settings } from "./moss-room-settings.js";
import { is_platform_skill, skill_label } from "./moss-skills.js";
import { t } from "./i18n.js";
import { member_protection, use_guest_state } from "./external-guests.js";

const { view, bridge, act } = inject("discussion");
const ACCESS_LABELS = { manual: t("手动接入") };
const STATUS_LABELS = { active: t("在场"), away: t("暂离") };
const unregistered = awaiting_member;
/** Desktop shows every status badge (including 在场); phones hide the default present badge to save header space. */
function status_badge(member) {
  if (unregistered(member)) return { label: member.access === "external" ? t("待签到") : t("待注册"), color: "warning", present: false };
  if (member.status === "active" && protection_of(member)?.paused) {
    return { label: t("暂停接单"), color: "warning", title: t("外部用户在场，保守保护下暂停接单：{reason}", { reason: protection_of(member).reason }), present: false };
  }
  if (member.status === "active") return { label: STATUS_LABELS.active, color: "success", present: true };
  return { label: STATUS_LABELS[member.status] || member.status, color: "neutral", present: false };
}
const CODEX_OPTIONS = [{ value: "codex_cli", label: "CLI" }, { value: "codex", label: "App" }];
const ADAPTER_LABELS = { api: "API", codex: "App", antigravity: "App" };
const room = computed(() => view.value.room);
// A save on its way shows at once; the room's own value comes back once the website confirms it.
const room_host_strategy = computed(() => view.value.host_strategy_pending?.[room.value?.id] ?? room.value?.host_strategy ?? "");
const free = computed(() => !["active", "paused"].includes(room.value.session?.status));
const saved = computed(() => view.value.launch.room_models?.room_id === room.value.id ? view.value.launch.room_models : null);
const media_changes = ref({});
const room_media_scope = computed(() => JSON.stringify([view.value.file_cache_scope, room.value?.id]));
const room_media = computed(() => ({ ...saved.value, ...Object.fromEntries(
  Object.entries(media_changes.value[room_media_scope.value] || {}).map(([field, change]) => [field, change.value])) }));
const media_writes = new Map();
let media_revision = 0;

/** Reflect the edited field immediately and serialize writes to this room's configuration. */
function set_room_media(patch) {
  const room_id = room.value.id;
  const scope = room_media_scope.value, computer = view.value.file_cache_scope;
  const [field, value] = Object.entries(patch)[0];
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  media_changes.value[scope] ??= {};
  const pending = media_changes.value[scope];
  const revision = ++media_revision;
  pending[field] = { value, revision };
  const write = (media_writes.get(scope) || Promise.resolve()).then(async () => {
    try {
      if (bridge.snapshot().file_cache_scope !== computer) return;
      await bridge.local_request("room-settings", { room_id, token, ...patch });
      if (room_media_scope.value === scope) await bridge.reload_room_models();
    } catch (error) {
      bridge.notify("error", error.message);
    } finally {
      if (pending[field]?.revision === revision) delete pending[field];
      if (media_writes.get(scope) === write) media_writes.delete(scope);
    }
  });
  media_writes.set(scope, write);
}
// MOSS's three windows use this page too (#16882): the member card, project folders and storage as in any room, and
// MOSS's own settings below; inviting, hosting, ordering and the room's collaboration settings do not apply to it.
const moss = computed(() => MOSS_KINDS.includes(room.value?.system_kind));
const moss_window = computed(() => room.value.system_kind === "steward_private" ? "private" : room.value.system_kind === "steward_group" ? moss_window_key(room.value) : "");
// The project access a window allows (the computer refuses the rest too): a group only reads, the private chat reads or runs.
const MOSS_ACCESS = { steward_private: ["read", "auto"], steward_group: ["read"] };
function access_choices(member) {
  const adapter = saved.value?.participants?.[member.name]?.adapter;
  const options = access_options(adapter, bridge.full_only_hint?.(adapter));
  const allowed = MOSS_ACCESS[room.value.system_kind];
  if (!allowed) return options;
  const hint = room.value.system_kind === "steward_group" ? t("群窗口固定只读") : t("私信窗口只能只读或自动");
  return options.map((option) => allowed.includes(option.value) ? option : { ...option, disabled: true, hint });
}
/** Explain the active group software's read boundary, not just its read-only project tier. */
function group_access_hint(member) {
  if (room.value.system_kind !== "steward_group") return "";
  const adapter = saved.value?.participants?.[member.name]?.adapter;
  const profile = adapter_profile(adapter);
  if (!profile?.access_levels?.includes("read")) return "";
  return profile.capabilities?.confines_reads
    ? t("这个软件在群里固定只读，读不到本机其他文件。")
    : t("这个软件在群里固定只读，但仍能读到本机其他文件，程序拦不住；介意的话换一个软件。");
}
// 软件与模型 on MOSS's card opens the same dialog as its rail (#17383).
const software_dialog = ref(false);
// Saving this room's settings as a template does not change the room; MOSS windows have no template.
const template_saving = ref(false);
const can_save_template = computed(() => !moss.value && Boolean(saved.value?.registered) && Boolean(view.value.access?.can_manage));

// MOSS's own settings as rows of 协作设置 (#16948), each saved on its own as soon as it changes.
const moss_rows = use_moss_room_settings(bridge, () => room.value);
const moss_state = moss_rows.state;
const moss_settings = computed(() => moss_state.settings || {});
const moss_editable = computed(() => Boolean(view.value.access?.can_manage) && !room.value.archived && Boolean(moss_state.settings));
const clear_confirm = ref(false);
const editing_memory = ref(false);
const memory_section = ref(null);
watch(() => [memory_editor_room.value, room.value.id, moss_editable.value, moss_state.memory, memory_section.value], async () => {
  if (memory_editor_room.value !== room.value.id || !moss_editable.value || !moss_state.memory || !memory_section.value) return;
  memory_editor_room.value = "";
  editing_memory.value = true;
  await nextTick();
  memory_section.value?.scrollIntoView({ block: "center" });
  memory_section.value?.querySelector("textarea")?.focus({ preventScroll: true });
}, { flush: "post" });
const history_target = ref(null);
const MEMORY_LIMIT_FALLBACK = 20 * 1024;
const kilobytes = (bytes) => (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0);
const first_line = (text) => String(text || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
const memory_bytes = (text) => new TextEncoder().encode(text || "").length;
const memory_summary = computed(() => {
  const memory = moss_state.memory;
  if (!memory) return t("读取中…");
  if (memory.error) return t("读不到记忆：{error}", { error: memory.error });
  const size = t("{used} / {limit} KB", { used: kilobytes(memory_bytes(memory.text)), limit: kilobytes(memory.limit || MEMORY_LIMIT_FALLBACK) });
  return memory.text.trim() ? `${first_line(memory.text)} · ${size}` : t("还没有记忆 · {size}", { size });
});
/** A text row saved when its box loses focus: memory, how MOSS talks, a group's description. */
function save_text(field, value) {
  const text = String(value ?? "");
  if (field === "memory") {
    if (text === (moss_state.memory?.text ?? "")) return;
    if (memory_bytes(text) > (moss_state.memory?.limit || MEMORY_LIMIT_FALLBACK)) { bridge.notify("error", t("记忆超过上限 {limit} KB，删减后才能保存", { limit: kilobytes(moss_state.memory?.limit || MEMORY_LIMIT_FALLBACK) })); return; }
    moss_rows.save_memory(text);
  } else if (field === "private_habit") {
    if (text === (moss_settings.value.habits?.private || "")) return;
    moss_rows.save_steward(field, { habits: { ...(moss_settings.value.habits || {}), private: text } });
  } else if (field === "group_default_habit") {
    if (text === (moss_settings.value.habits?.group || "")) return;
    moss_rows.save_steward(field, { habits: { ...(moss_settings.value.habits || {}), group: text } });
  } else if (moss_rows.group_value.value[field] !== text) moss_rows.save_group(field, { [field]: text });
}
// Skills: 主理人 may use them all; the private chat and a group never get the platform ones (install, deploy, configure).
const skill_items = (list, platform_off) => list.map((skill) => ({ value: skill.id, label: skill_label(skill),
  disabled: skill.available === false || (platform_off && is_platform_skill(skill)), description: platform_off && is_platform_skill(skill) ? t("只在主理人里可用") : undefined }));
// Who joins the rooms MOSS creates (this computer's new-room preferences): the same choice as before, one row now.
const roster = computed(() => {
  const preferences = view.value.launch.create_preferences || {};
  const members = preferences.members || [];
  return { members, host: members.includes(preferences.host) ? preferences.host : members[0] || "" };
});
const roster_library = computed(() => Object.keys(bridge.identities).filter((name) => name !== "用户" && bridge.launch_clients[name] && bridge.platform_configured(name))
  .map((name) => ({ value: name, name: bridge.default_name(name), ...bridge.identities[name], aria_label: t("添加 {name} 实例", { name }) })));
const roster_summary = computed(() => roster.value.members.length
  ? t("建房时的成员：{names}", { names: roster.value.members.map((name) => name === roster.value.host ? t("{name}（主持）", { name: bridge.display_name(name) }) : bridge.display_name(name)).join("、") })
  : t("未指定成员，将使用 {name}", { name: roster_library.value[0]?.name || t("第一位本机已配置的 AI") }));
function add_roster_member(platform) {
  const { members, host } = roster.value;
  let name = platform;
  for (let index = 2; members.includes(name); index++) name = `${platform}-${index}`;
  moss_rows.save_roster({ members: [...members, name], host: host || name });
}
function remove_roster_member(name) {
  const members = roster.value.members.filter((item) => item !== name);
  moss_rows.save_roster({ members, host: roster.value.host === name ? members[0] || "" : roster.value.host });
}
const PROACTIVE_DEFAULTS = { start: "09:00", end: "22:00", digest_at: "21:00" };
const proactive = computed(() => {
  const value = moss_settings.value.proactive || {};
  return { enabled: value.enabled === true, start: value.active_hours?.start || PROACTIVE_DEFAULTS.start, end: value.active_hours?.end || PROACTIVE_DEFAULTS.end,
    digest_at: value.digest_at || PROACTIVE_DEFAULTS.digest_at, duties: value.duties || [], mutes: value.mutes || [] };
});
// A scheduled duty's line: when, where the result goes, and when it runs next or was last missed (`last_run`, `next_run`,
// `skipped_at` from the computer, on the duty or in `duty_runs` by its id).
const DELIVER_LABELS = { channel: t("发到消息渠道"), window: t("只留在主理人窗口") };
// Seconds or milliseconds since the epoch, or an ISO time.
const run_date = (value) => new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
const run_time = (value) => format_datetime(run_date(value), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const duties = computed(() => proactive.value.duties.map((item) => {
  if (!item.schedule) return { id: item.id, text: item.text, schedule: "" };
  const run = { ...item, ...(moss_state.duty_runs?.[item.id] || {}) };
  const missed = run.skipped_at && !(run.last_run && run_date(run.last_run) > run_date(run.skipped_at));
  const parts = [duty_schedule_label(item.schedule), DELIVER_LABELS[item.deliver] || "",
    missed ? t("上次错过 {time}", { time: run_time(run.skipped_at) }) : "", run.next_run ? t("下次 {time}", { time: run_time(run.next_run) }) : ""];
  return { id: item.id, text: item.text, schedule: parts.filter(Boolean).join(" · ") };
}));
function save_proactive(patch) {
  const current = proactive.value;
  const next = { enabled: current.enabled, active_hours: { start: current.start, end: current.end }, digest_at: current.digest_at, ...patch };
  moss_rows.save_steward("proactive", { proactive: next });
}
const WORK_POLICY_ITEMS = [{ value: "answer", label: t("只回答问题") }, { value: "small", label: t("小事直接做") }, { value: "all", label: t("都直接做") }];
const WORK_POLICY_NOTES = { answer: t("别人让它做事时，先在群里问你"), small: t("估计超过一两分钟或要多处查找的，先问你"), all: t("花的是你的额度") };
function save_count(field, value) {
  const number = Math.round(Number(value));
  if (value === "" || !Number.isFinite(number) || number < 0 || number === moss_rows.group_value.value[field]) return;
  moss_rows.save_group(field, { [field]: number });
}
const history_label = (item) => [adapter_profile(item.adapter) ? t(adapter_profile(item.adapter).label) : item.adapter,
  item.archived_at ? format_datetime(item.archived_at) : "", item.summary].filter(Boolean).join(" · ");
const software_label = (member) => { const facts = adapter_profile(saved.value?.participants?.[member.name]?.adapter); return facts ? t(facts.label) : ""; };
// While an external user is in under the conservative mode, a member reads as temporarily read-only or paused, here as in the rail.
const guest_state = use_guest_state(bridge, () => (view.value.access?.can_manage && !view.value.share ? room.value?.id : "")).state;
const protection_of = (member) => member_protection(guest_state.value, live(member), saved.value);
/**
 * One line, above the members, for why this computer's saved choices are not shown; cells then stay empty instead of
 * repeating it. agy's slower model read is not part of it: only that member waits, greyed out.
 */
const local_state = computed(() => {
  if (!view.value.launch.available) return { text: t("未连接本机服务，模型与权限暂不可见。") };
  // A re-read keeps showing the last answer, so only the first read says it is reading.
  if (!saved.value || (saved.value.loading && !saved.value.participants)) return { text: t("正在读取本机配置…") };
  if (saved.value.error) return { text: t("读取本机配置失败：{error}", { error: saved.value.error }), retry: true };
  return saved.value.registered === false ? { text: t("本机没有登记此房间，模型与权限不可见。") } : null;
});
/** An agy member waits for its default model to be read, so its switches stay greyed out until then. */
const waiting = (name) => Boolean(saved.value?.participants?.[name]?.defaults_pending);
// Members whose switch is being saved: the new choice already shows, and only that member's switches wait.
// The round limit the field shows: the saved one, or the value being saved until the room refreshes.
const saving_rounds = ref(false), rounds_shown = ref(0);
watch(() => room.value.free?.max_rounds, (value) => { rounds_shown.value = value || 0; }, { immediate: true });

/** Save a new round limit and say so; on failure the field goes back to the saved value and the error shows under the members. */
async function save_rounds(value) {
  rounds_shown.value = value;
  saving_rounds.value = true;
  try {
    await bridge.set_chain_rounds(value);
    bridge.notify("info", t("推进轮数已保存，进行中的任务链也按新值"));
  } catch { rounds_shown.value = room.value.free?.max_rounds || 0; }
  finally { saving_rounds.value = false; }
}
// The API request limit the field shows: the saved one, or the value being saved until the room models are read again.
const saving_requests = ref(false), requests_shown = ref(0);
watch(() => saved.value?.api_max_requests, (value) => { requests_shown.value = value ?? 0; }, { immediate: true });

// The project directories being edited: the main one only while the room has none (it is set once), and the extra
// ones, saved as a whole; blank rows are dropped when saving.
const saving_directories = ref(false), directories_draft = ref([]), main_draft = ref("");
const saved_extra_directories = computed(() => saved.value?.extra_directory_entries || saved.value?.extra_directories || []);
const scope = computed(() => cache_scope(view.value));
const directory_key = computed(() => JSON.stringify([scope.value, room.value.id]));
const main_dirty = ref(false), extras_dirty = ref(false), directory_known = ref(false);
let directory_epoch = 0;
watch(directory_key, () => {
  directory_epoch++;
  reset_directories();
  saving_directories.value = directory_known.value = false;
}, { flush: "sync" });
watch([directory_key, saved], ([, snapshot]) => {
  if (!snapshot) return;
  if (snapshot.participants || (!snapshot.loading && !snapshot.error)) directory_known.value = true;
  if (!extras_dirty.value && directory_known.value) directories_draft.value = [...saved_extra_directories.value];
}, { immediate: true });
const directories_changed = computed(() => main_dirty.value || extras_dirty.value);
function edit_main(value) {
  main_draft.value = value;
  main_dirty.value = value !== (saved.value?.project_directory || "");
}
function edit_extras(value) {
  directories_draft.value = value;
  extras_dirty.value = JSON.stringify(value) !== JSON.stringify(saved_extra_directories.value);
}
const directories_editable = computed(() => view.value.access?.can_manage && !room.value.archived && view.value.launch.available);

/** Save the room's main project directory (once) or its extra ones; members work with them from their next execution. */
async function save_directories() {
  const epoch = directory_epoch, main = main_dirty.value ? main_draft.value.trim() : "";
  const extras = extras_dirty.value ? JSON.parse(JSON.stringify(directories_draft.value)) : null;
  saving_directories.value = true;
  try {
    if (main) {
      await bridge.set_room_project_directory(main);
      if (epoch !== directory_epoch) return;
      main_dirty.value = false;
      main_draft.value = "";
    }
    if (extras) await bridge.set_room_extra_directories(extras);
    if (epoch !== directory_epoch) return;
    reset_directories();
    bridge.notify("info", t("项目目录已保存，从各成员下一次执行起生效"));
  } catch { /* The error is shown; the unsaved draft stays for another try. */ }
  finally { if (epoch === directory_epoch) saving_directories.value = false; }
}

/** Put the directories back as saved. */
function reset_directories() {
  main_dirty.value = extras_dirty.value = false;
  main_draft.value = "";
  directories_draft.value = [...saved_extra_directories.value];
}

/** Save a new API request limit for this room; it applies from each API member's next execution. */
async function save_requests(value) {
  requests_shown.value = value;
  saving_requests.value = true;
  try {
    await bridge.set_room_api_max_requests(value);
    bridge.notify("info", t("API 请求上限已保存，从下一次执行起生效"));
  } catch { requests_shown.value = saved.value?.api_max_requests ?? 0; }
  finally { saving_requests.value = false; }
}
// Cards follow the room's default speaking order (the host first until the owner reorders); away members come last.
const order = computed(() => room.value.speaking_order || { kind: "default", movable: [], default: [] });
const members = computed(() => {
  const rank = order.value.default || [];
  const place = (name) => rank.includes(name) ? rank.indexOf(name) : rank.length;
  return [...(room.value.members || [])].sort((left, right) => place(left.name) - place(right.name));
});
// Dragging a card sets the same default order as the rail; while members answer in turn or a discussion runs, the rail arranges them.
const drag = shallowRef(null);
const member_groups = computed(() => drag.value?.groups ?? [
  { away: false, members: members.value.filter(member => member.status !== "away") },
  { away: true, members: members.value.filter(member => member.status === "away") },
].filter(group => group.members.length));
const folded_away_rooms = ref(new Set());
const has_order_grip = computed(() => !moss.value && Boolean(view.value.access?.can_manage) && !room.value.archived
  && members.value.filter(member => member.status !== "away").length > 1);
const reorderable = computed(() => has_order_grip.value && order.value.kind === "default" && order.value.movable.length > 1);
const movable_names = computed(() => drag.value?.names ?? (reorderable.value ? order.value.movable : []));
function start_drag(member, event) {
  if (drag.value || !movable_names.value.includes(member.name) || event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  const grip = event.currentTarget;
  grip.setPointerCapture(event.pointerId);
  drag.value = { grip, pointer: event.pointerId, name: member.name, gap: null, groups: member_groups.value,
    names: movable_names.value, revision: order.value.revision, room_id: room.value.id };
  document.addEventListener("keydown", escape_drag, true);
}

function move_drag(event) {
  const active = drag.value;
  if (!active || active.pointer !== event.pointerId) return;
  const list = active.grip.closest("ul");
  const box = list.getBoundingClientRect();
  let gap = null;
  if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) {
    const cards = [...list.querySelectorAll("[data-movable]")];
    const before = cards.findIndex(card => { const rect = card.getBoundingClientRect(); return event.clientY < rect.top + rect.height / 2; });
    gap = before < 0 ? cards.length : before;
  }
  if (gap !== active.gap) drag.value = { ...active, gap };
}

function clear_drag() {
  const active = drag.value;
  drag.value = null;
  document.removeEventListener("keydown", escape_drag, true);
  if (active?.grip.hasPointerCapture(active.pointer)) active.grip.releasePointerCapture(active.pointer);
}
function escape_drag(event) {
  if (event.key === "Escape") { event.preventDefault(); clear_drag(); }
}
onBeforeUnmount(clear_drag);
watch(() => room.value.id, clear_drag);

function commit_move(name, to) {
  const names = [...order.value.movable], from = names.indexOf(name);
  if (!reorderable.value || from < 0 || to < 0 || to >= names.length || to === from) return;
  names.splice(to, 0, names.splice(from, 1)[0]);
  act("reorder_speakers", { revision: order.value.revision, order: names });
}
function finish_drag(event, cancelled = false) {
  if (!drag.value || event.pointerId !== drag.value.pointer) return;
  if (!cancelled) move_drag(event);
  const { name, names, revision, gap, room_id } = drag.value;
  clear_drag();
  if (cancelled || room_id !== room.value.id) return;
  if (revision !== order.value.revision) { bridge.notify("warning", t('发言顺序刚有变化，已更新为最新顺序，请重新调整')); return; }
  if (gap !== null) commit_move(name, gap > names.indexOf(name) ? gap - 1 : gap);
}
function drag_class(name) {
  const active = drag.value;
  if (!active) return "";
  if (name === active.name) return "is-dimmed";
  const from = active.names.indexOf(active.name), gap = active.gap;
  if (gap === null || gap === from || gap === from + 1) return "";
  if (active.names[gap] === name) return "drop-before";
  return gap === active.names.length && active.names.at(-1) === name ? "drop-after" : "";
}
// The room's workflow as this computer registered it; its members carry a mark while it is enabled.
const workflow = computed(() => active_workflow(saved.value?.workflow, room.value.free?.members));
const in_workflow = (name) => Boolean(workflow.value?.enabled && Object.values(workflow.value.members || {}).includes(name));


/**
 * Being woken here is the usual case, so a woken member only names its kind (CLI / API / App), read from this
 * computer's registration when known since a Codex member may have switched. An idle Codex member in free
 * collaboration can switch between its App and CLI here.
 */
function access(member) {
  if (member.access === "external") return { text: "" };
  if (ACCESS_LABELS[member.access]) return { text: ACCESS_LABELS[member.access] };
  const adapter = saved.value?.participants?.[member.name]?.adapter;
  if (!["codex", "codex_cli"].includes(adapter)) return { text: adapter ? ADAPTER_LABELS[adapter] || "CLI" : bridge.participant_access(member.name, room.value) };
  const idle = !(member.pending > 0 || ["dispatched", "started"].includes(member.execution?.status));
  return { value: adapter, editable: free.value && idle && view.value.access?.can_manage && view.value.launch.available,
    hint: !free.value ? t("讨论进行中不能切换") : idle ? t("切换后沿用原会话；切回 CLI 前须让 App 释放原聊天") : t("正在处理请求，完成后再切换") };
}

/** Whether this member continues a session taken over from this computer, which keeps its own context and permissions. */
function adopted(member) {
  return member.access === "runner" && saved.value?.participants?.[member.name]?.project_access === "own";
}

/** Free-room members carry their live execution and pending count; older rooms list members without them. */
function live(member) {
  return (room.value.free?.members || []).find((item) => item.name === member.name) || member;
}

/** Switch a Codex member between App and CLI; its conversation stays. */
async function switch_adapter(member, adapter) {
  if (access(live(member)).value === adapter) return;
  try {
    if (!await bridge.set_member_adapter({ name: member.name, adapter })) return;
    bridge.notify("info", t("{name} 已改为 {adapter} 接入，下次处理请求起生效。", { name: bridge.display_name(member.name), adapter: adapter === "codex" ? "App" : "CLI" }));
  } catch (error) { bridge.notify("error", error.message); }
}

/** Project file access, and whether it can be switched here; anything that cannot says why on hover. */
function files(member) {
  return project_files(member, saved.value, view.value, protection_of(member));
}

/** Switch one member's project files; the change applies from its next request and keeps its session. */
async function switch_access(member, project_access) {
  if (files(member).value === project_access) return;
  try {
    if (!await bridge.set_member_access({ name: member.name, project_access })) return;
    bridge.notify("info", t("{name} 已改为{access}，下次处理请求起生效。", { name: bridge.display_name(member.name), access: access_label(project_access) }));
  } catch (error) { bridge.notify("error", error.message); }
}

const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };

/** Whether this member's model and effort can be changed here: a CLI or API member starts each run with them, an App chooses its own. */
function model_editable(member) {
  const profile = saved.value?.participants?.[member.name];
  const kind = adapter_profile(profile?.adapter)?.kind;
  return member.access === "runner" && Boolean(kind) && kind !== "app"
    && !waiting(member.name) && view.value.access?.can_manage && view.value.launch.available;
}

/** Model metadata for a room member, sharing the catalog already loaded for its software. */
function member_catalog_profile(name) {
  const profile = saved.value?.participants?.[name];
  if (!profile) return null;
  const configured = view.value.launch.saved_profiles?.[bridge.platform_of(name)];
  return { ...profile, executable: profile.executable || (configured?.adapter === profile.adapter ? configured.executable : undefined) };
}

// The member whose model is being changed, with the draft the dialog edits.
const model_edit = ref(null);
const model_state = computed(() => model_edit.value && bridge.launch_model_state(model_edit.value.name, view.value.launch, model_edit.value.draft));
// A software that lists no models (a model API) takes a typed model ID and offers its declared effort levels.
const model_typed = computed(() => model_edit.value && !adapter_profile(model_edit.value.draft.adapter)?.models);
const model_efforts = computed(() => {
  const levels = model_state.value?.efforts || (model_typed.value ? adapter_profile(model_edit.value.draft.adapter)?.efforts : null);
  return levels?.length ? [{ label: t("默认强度"), value: "" }, ...levels.map((level) => ({ label: EFFORT_LABELS[level] || level, value: level }))] : null;
});

/** Open the dialog on the member's saved choices and read its software's model list. */
function edit_model(member) {
  const { adapter, executable, model, effort, service_tier } = member_catalog_profile(member.name);
  model_edit.value = { name: member.name, draft: { adapter, executable, model: model || "", effort: effort || "", service_tier } };
  if (!model_typed.value) bridge.load_launch_models(member.name, false, model_edit.value.draft);
}

/** Pick a model; an effort the new model does not offer goes back to the default. */
function pick_model(value) {
  const draft = model_edit.value.draft;
  draft.model = value === "__default__" ? "" : value;
  // agy reads its effort levels per model.
  if (draft.adapter === "antigravity_cli") bridge.load_launch_models(model_edit.value.name, false, draft);
  if (!model_state.value?.efforts?.includes(draft.effort)) draft.effort = "";
  if (draft.service_tier && model_state.value?.speed_known && !model_state.value.service_tiers.includes(draft.service_tier)) draft.service_tier = "";
}

/**
 * Save the model and effort; they apply from the member's next request and keep its session. The dialog closes and the
 * card shows the choice at once; a refused save puts the old one back and says why.
 */
async function save_model() {
  const { name, draft } = model_edit.value;
  model_edit.value = null;
  try {
    if (!await bridge.set_member_model({ name, model: draft.model, effort: draft.effort, service_tier: draft.service_tier })) return;
    // A member working in its own open window runs with that window's model until the window is closed.
    const in_window = saved.value?.participants?.[name]?.model_pending === "window";
    bridge.notify(in_window ? "warning" : "info", in_window
      ? t("{name} 的模型与强度已保存，但它正在自己打开的窗口里工作，任务会用那个窗口的模型；关闭该窗口后按此设置运行，或在窗口里自行切换。", { name: bridge.display_name(name) })
      : t("{name} 的模型与强度已更新，下次处理请求起生效，保留原会话。", { name: bridge.display_name(name) }));
  } catch (error) { bridge.notify("error", error.message); }
}

/** The smart scheduler lives in the local registration, so a page without the local service cannot tell. */
const scheduler = computed(() => {
  if (local_state.value) return "—";
  if (!saved.value.scheduler) return t("未开启");
  const provider = view.value.launch.scheduler_providers?.[saved.value.scheduler.provider]?.label || saved.value.scheduler.provider;
  return [provider, saved.value.scheduler.model].filter(Boolean).join(" · ");
});
const HOST_LABEL = t("设为主持人");
/**
 * Every action of a member as a button; 设为主持人 sits apart at the card's top right. A discussion arranges its members
 * from the progress board, so there only the taking-part actions (instructions, credentials, description) apply.
 */
function actions(member) {
  const [taking_part, place = [], removal = []] = member_actions(live(member), { view: view.value, act, describe: (name) => { describing.value = name; },
    external: open_external,
    revoke: (target) => revoke_member(bridge, act, target),
    copy_link: async (target) => { if (await copy_seat_link(bridge, view.value.room.id, target.id)) bridge.notify("info", t("已复制邀请链接")); } });
  if (!free.value) return { taking_part, host: null, place: [] };
  return { taking_part, host: place.find((item) => item.label === HOST_LABEL) || null, place: [...place.filter((item) => item.label !== HOST_LABEL), ...removal] };
}

const speed_tier = member => bridge.participant_speed_tier(member.name, room.value, saved.value);

/**
 * Everything one member card shows or offers, as one string, so a card re-renders only when it changes rather than on
 * every view publish (each of which rebuilds its action buttons and their handlers).
 */
function card_key(member) {
  const identity = bridge.identities[member.name];
  return JSON.stringify([member, live(member), saved.value?.participants?.[member.name], view.value.access, view.value.launch.available, free.value,
    has_order_grip.value, movable_names.value.indexOf(member.name), drag_class(member.name), in_workflow(member.name) && workflow.value.label, room.value.descriptions?.[member.name],
    identity?.icon, identity?.initials, identity?.style, bridge.display_name(member.name), bridge.participant_model(member.name, room.value, saved.value),
    bridge.participant_access(member.name, room.value), room.value.session?.status, quota_state(member_quota(view.value, member.name)), speed_tier(member)]);
}

// An external member's reading record and protections open in the same dialog as from the rail; an ended one opens on
// its invitation back.
const external_open = ref(false), external_member = ref(null), external_reinvite = ref(false);
function open_external(member, reinvite = false) { external_member.value = member; external_reinvite.value = reinvite; external_open.value = true; }
const ended_externals = computed(() => room.value.free?.ended_externals || []);
const END_REASONS = { revoked: t("已撤销"), expired: t("已到期"), left: t("对方已退出") };
/**
 * What an external member may see on this computer, as a switch: it can be narrowed to room messages here; opening the
 * project again takes a new invitation, as widening access stays with an invitation the owner issues.
 */
async function narrow_external(member, level) {
  const info = external_of(live(member));
  if (!info || level === info.level || level !== "discuss") return;
  try {
    if (!await act("change_member", { member_id: member.id, name: member.name, action: "narrow" })) return;
    bridge.notify("info", t("已降为只讨论，之后不能再读项目文件"));
  } catch (error) { bridge.notify("error", error.message); }
}

const inviting = ref(false);
const managing_attachments = ref(false);
function attachments_cleared(result) {
  bridge.notify("info", t("已释放 {size}", { size: format_storage_bytes(result.freed_bytes) }));
}
const invite_workflow_id = ref("");
const describing = ref(""), describing_saving = ref(false);
// The member whose own prompt (专属提示词) is open, set here with its model and access (user 2026-11-26, #13067): only a
// member this computer wakes has one; a workflow member's comes from its card and is shown read-only.
const prompting = ref(""), prompt_draft = ref(""), prompt_saving = ref(false);
const prompt_profile = (name) => saved.value?.participants?.[name] || null;
const prompt_saved = computed(() => prompt_profile(prompting.value)?.system_prompt || "");
const has_prompt = (member) => member.access === "runner" && !external_of(live(member)) && Boolean(prompt_profile(member.name))
  && prompt_profile(member.name).project_access !== "own";
const prompt_editable = computed(() => Boolean(view.value.access?.can_manage) && !room.value.archived);
function edit_prompt(member) {
  prompt_draft.value = prompt_profile(member.name)?.system_prompt || "";
  prompting.value = member.name;
}
/**
 * The member's prompt and, on the host's card, the owner's prompt for every room's host (设置 → 系统提示词 → 主持人),
 * as buttons beside 名称与描述 rather than a row of their own (user 2026-11-27, #14386).
 */
function prompt_tools(member) {
  if (!prompt_editable.value) return [];
  return [...(has_prompt(member) ? [{ label: t("专属提示词"), icon: "i-lucide-scroll-text", title: prompt_profile(member.name).system_prompt || t("未设置"), onSelect: () => edit_prompt(member) }] : []),
    ...(member.role === "host" && (view.value.launch.available || view.value.launch.remote)
      ? [{ label: t("主持人提示词"), icon: "i-lucide-crown", title: t("所有房间的主持人都会收到"), onSelect: edit_host_prompt }] : [])];
}
// The owner's prompt for whoever hosts a room, the same text as in the settings; read when its editor opens.
const host_prompt_open = ref(false), host_prompt_draft = ref(""), host_prompt_saved = ref(""), host_prompt_saving = ref(false);
const host_prompt_guard = create_latest_guard();
const host_prompt_known = ref(false), host_prompt_touched = ref(false);
watch(scope, () => {
  host_prompt_guard.invalidate();
  host_prompt_open.value = host_prompt_saving.value = host_prompt_known.value = false;
  host_prompt_saved.value = "";
}, { flush: "sync" });
async function edit_host_prompt() {
  if (host_prompt_saving.value) return;
  const token = host_prompt_guard.next();
  host_prompt_touched.value = false;
  host_prompt_draft.value = host_prompt_saved.value;
  host_prompt_open.value = true;
  try {
    const { host } = await bridge.read_system_prompts();
    if (!host_prompt_guard.is_current(token)) return;
    host_prompt_saved.value = host || "";
    host_prompt_known.value = true;
    if (host_prompt_open.value && !host_prompt_touched.value) host_prompt_draft.value = host_prompt_saved.value;
  } catch (error) {
    if (host_prompt_guard.is_current(token) && host_prompt_open.value && !host_prompt_known.value) bridge.notify("error", error.message);
  }
}
async function save_host_prompt() {
  const token = host_prompt_guard.next(), host = host_prompt_draft.value.trim();
  host_prompt_open.value = false;
  host_prompt_saving.value = true;
  try {
    const result = await bridge.save_system_prompts({ host });
    if (host_prompt_guard.is_current(token)) {
      host_prompt_saved.value = result.host || "";
      host_prompt_known.value = true;
    }
  } catch (error) { if (host_prompt_guard.is_current(token)) bridge.notify("error", error.message); }
  finally { if (host_prompt_guard.is_current(token)) host_prompt_saving.value = false; }
}
onBeforeUnmount(() => { directory_epoch++; host_prompt_guard.invalidate(); });
/** Closes at once; the bridge shows the new text until the local service confirms, and a refusal is told and undone. */
async function save_prompt() {
  const name = prompting.value, system_prompt = prompt_draft.value.trim();
  prompting.value = "";
  prompt_saving.value = true;
  try { await bridge.set_member_prompt({ name, system_prompt }); }
  catch (error) { bridge.notify("error", error.message); }
  finally { prompt_saving.value = false; }
}
watch(() => room.value.id, () => { inviting.value = false; describing.value = ""; });

/** Save one member's description in this room, and optionally as its platform's default for later rooms. */
async function save_description({ text, label, as_template }) {
  describing_saving.value = true;
  try {
    await bridge.describe_member(describing.value, text, label);
    if (as_template) bridge.save_description_template(describing.value, text);
    describing.value = "";
  } catch { /* The controller shows the error as a toast. */ }
  finally { describing_saving.value = false; }
}

const reading = computed(() => `${view.value.room_site}/r/${room.value.id}`);
// The room's directory entry carries its auto-destroy setting and when its count started (last activity or the setting).
const listed = computed(() => view.value.rooms.find((item) => item.id === room.value.id) || null);
const HOUR_MS = 3_600_000;
/** How long the room has left before it destroys itself, counted from its latest message; '' when it is kept. */
const destroy_left = computed(() => {
  const days = listed.value?.destroy_after_days;
  if (!days) return "";
  if (listed.value.destroy_blocked) return t("暂不计时：房间里还有未完成的工作、待你回答的提问或分享网页");
  const hours = Math.max(0, Math.ceil((Date.parse(listed.value.destroy_from || listed.value.created_at) + days * 24 * HOUR_MS - Date.now()) / HOUR_MS));
  return hours >= 24 ? t("还剩 {count} 天", { count: Math.ceil(hours / 24) }) : t("还剩 {count} 小时", { count: hours });
});
// Quick rooms archive themselves after a day without messages; the user sees when, and can keep the room (#16823).
const ARCHIVE_OPTIONS = [{ value: 0, label: t("不自动存档") }, { value: 1, label: t("1 天无消息") }];
const archive_left = computed(() => {
  if (!listed.value?.archive_after_days) return "";
  if (room.value.pinned) return t("已固定，不会自动存档");
  const hours = Math.max(1, Math.ceil((Date.parse(listed.value.archive_from || listed.value.created_at) + listed.value.archive_after_days * 24 * HOUR_MS - Date.now()) / HOUR_MS));
  return t("约 {count} 小时后存档，有新消息会重新计时；存档后可在“已存档”恢复", { count: hours });
});
const created = computed(() => room.value.created_at ? format_datetime(room.value.created_at, { hour12: false }) : "");
/** Current room draft usage and service-wide storage status from the local or paired computer. */
const storage_snapshot = computed(() => normalize_storage_snapshot(view.value.launch.storage));
const room_storage = computed(() => {
  const snap = storage_snapshot.value;
  if (!snap || !view.value.launch.available || room.value.archived) return null;
  const entry = find_room_storage(snap, room.value.id, view.value.launch.room_models?.draft_key || "");
  const used = entry ? entry.bytes : 0;
  const limit = snap.limits.room_draft_bytes;
  const room_tone = storage_tone(used, limit, snap.limits.warn_ratio);
  const global_tone = snap.truncated || snap.over_limit ? "error" : snap.warning ? "warning" : "normal";
  const tone = room_tone === "error" || global_tone === "error" ? "error" : room_tone === "warning" || global_tone === "warning" ? "warning" : "normal";
  return {
    entry,
    used,
    limit,
    ratio: storage_ratio(used, limit),
    room_tone,
    global_tone,
    tone,
    scratch_bytes: entry ? entry.scratch_bytes : 0,
    total_bytes: snap.total_bytes,
    local_bytes: snap.local_bytes,
    unreadable: entry ? entry.unreadable : 0,
    home_limit: snap.limits.home_limit_bytes,
    home_warning: snap.warning || snap.over_limit,
  };
});
const cleaning_storage = computed(() => {
  const list = view.value.launch.storage_cleaning || [];
  const entry = room_storage.value?.entry;
  return list.includes(room.value.id) || list.includes("__all__") || Boolean(entry?.key && list.includes(entry.key));
});
function clean_room_temp() {
  const entry = room_storage.value?.entry;
  if (entry?.key && room.value.id) bridge.clean_storage({ room_key: entry.key, room_id: room.value.id });
}
watch(() => room.value.id, () => { if (view.value.launch.available) bridge.load_storage?.(); }, { immediate: true });
</script>

<template>
  <section class="merged-section room-overview" :aria-label="t('成员与设置')">
    <!-- The room's project directories lead the page: every member works in them. One row each, the main one locked once set. -->
    <section v-if="saved?.registered || view.launch.available" class="overview-section overview-project" :aria-label="t('项目目录')">
      <header class="overview-project-head"><UIcon name="i-lucide-folder-tree" /><h3>{{ t("项目目录") }}</h3>
        <span v-if="saved?.registered" class="overview-muted" :class="{ 'overview-phone-hidden': saved.project_directory }">{{ saved.project_directory
          ? t('成员按自己的项目权限读写其他目录，在别处工作的成员只读。改动从各成员下一次执行起生效，会话保留。')
          : t('主目录只能设置一次，之后不能更改。已在房间的成员保留原会话，按自己的项目权限读写它；之后邀请的成员在其中工作。') }}</span></header>
      <div v-if="saved?.registered" class="overview-directories">
        <template v-if="saved.project_directory">
          <!-- MOSS 主理人's working folder can be moved (its MEMORY.md moves with it); every other room's main folder is set once. -->
          <ProjectDirectoryField v-if="(room.system_kind === 'steward' || main_dirty) && directories_editable" :model-value="main_dirty ? main_draft : saved.project_directory" compact :disabled="saving_directories"
            @update:model-value="edit_main" />
          <!-- Shaped like the extra directory rows below, but locked: the lock replaces the project picker, copy replaces removal. -->
          <div v-else class="overview-main-box" :title="t('主目录，设置后不能更改')"><span class="overview-main-prefix"><UIcon name="i-lucide-lock" /></span>
            <span class="overview-main-path">{{ bridge.display_path(saved.project_directory) }}</span><span class="overview-main-tag">{{ t("主目录") }}</span>
            <UButton v-if="!view.launch.projects_restricted" icon="i-lucide-copy" color="neutral" variant="ghost" size="xs" class="self-center" :aria-label="t('复制项目目录')" :title="t('复制路径')" @click="act('copy', saved.project_directory)" /></div>
          <ExtraDirectoriesField :model-value="directories_draft" :disabled="!directories_editable || saving_directories" @update:model-value="edit_extras" />
        </template>
        <ProjectDirectoryField v-else-if="directories_editable" :model-value="main_draft" compact :placeholder="t('为本房间设置项目目录的完整路径')" :disabled="saving_directories" @update:model-value="edit_main" />
        <span v-else class="overview-muted">{{ t("未指定") }}</span>
        <div v-if="directories_editable && directories_changed" class="overview-directories-actions">
          <UButton :label="t('取消')" color="neutral" variant="ghost" size="xs" :disabled="saving_directories" @click="reset_directories" />
          <UButton :label="t('保存')" size="xs" class="channel-primary-button" :loading="saving_directories" @click="save_directories" />
        </div>
      </div>
      <div v-else class="overview-directories">
        <USkeleton v-if="view.launch.available && !directory_known && (!saved || saved.loading)" class="h-9 w-full" aria-hidden="true" />
        <span v-else class="overview-muted">{{ t("未指定") }}</span>
      </div>
    </section>
    <div class="page-heading overview-heading"><div><h2>{{ t("成员与设置") }}</h2><p class="overview-phone-hidden">{{ moss ? t("MOSS 在这个窗口用的软件、模型与项目权限；下面是 MOSS 在这个窗口的其他设置。") : t("成员的接入、权限与全部操作，以及房间的协作设置；右栏成员菜单是同样操作的快捷入口。") }}</p></div><UButton v-if="!room.archived && !moss" icon="i-lucide-plus" :label="t('邀请 AI 加入')" variant="outline" color="neutral" class="channel-surface-button" :disabled="!view.access?.can_manage" @click="inviting = true" /></div>
    <section class="overview-section">
      <h3 class="overview-phone-hidden">{{ t("成员") }}</h3>
      <p v-if="local_state" class="overview-local" role="status">{{ local_state.text }}<button v-if="local_state.retry" type="button" class="subtle-link" @click="bridge.reload_room_models()">{{ t("重试") }}</button></p>
      <template v-for="group in member_groups" :key="group.away">
      <button v-if="group.away" type="button" class="away-divider" :aria-expanded="!folded_away_rooms.has(room.id)" @click="folded_away_rooms.has(room.id) ? folded_away_rooms.delete(room.id) : folded_away_rooms.add(room.id)">
        <UIcon :name="folded_away_rooms.has(room.id) ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" />{{ t('已离开 {value1}', { value1: group.members.length }) }}
      </button>
      <ul v-show="!group.away || !folded_away_rooms.has(room.id)" class="member-cards" :aria-label="group.away ? t('已离开 {value1}', { value1: group.members.length }) : t('成员')">
        <MemoBlock v-for="member in group.members" :key="member.name" :deps="[card_key(member)]">
        <li class="member-card" :class="[drag_class(member.name), { 'is-away': group.away }]" :data-movable="!group.away && movable_names.includes(member.name) ? '' : undefined">
          <header class="member-card-head">
            <button v-if="!group.away && has_order_grip" type="button" class="member-card-grip" :disabled="!movable_names.includes(member.name)"
              :aria-label="movable_names.includes(member.name) ? t('{value1}，第 {value2} 位；拖动或用上下方向键调整发言顺序', { value1: bridge.display_name(member.name), value2: movable_names.indexOf(member.name) + 1 }) : t('{value1}；讨论或依次回答进行中，请在右栏调整发言顺序', { value1: bridge.display_name(member.name) })"
              :title="movable_names.includes(member.name) ? t('拖动调整成员顺序，右栏发言顺序与 @全体依次 同步') : t('讨论或依次回答进行中，请在右栏调整发言顺序')" @pointerdown="start_drag(member, $event)" @pointermove="move_drag" @pointerup="finish_drag"
              @pointercancel="finish_drag($event, true)" @lostpointercapture="finish_drag($event, true)"
              @keydown.up.prevent="commit_move(member.name, movable_names.indexOf(member.name) - 1)" @keydown.down.prevent="commit_move(member.name, movable_names.indexOf(member.name) + 1)"><UIcon name="i-lucide-grip-vertical" /></button>
            <UAvatar :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="md" class="channel-avatar" :class="bridge.identities[member.name]?.style" />
            <div class="member-card-name"><strong v-if="moss">{{ t("MOSS") }}</strong><strong v-else><MemberNameEdit :name="member.name" :editable="Boolean(view.access?.can_manage)" /></strong><small v-if="moss">{{ software_label(member) }}</small><small v-else-if="room.descriptions?.[member.name]" :title="room.descriptions[member.name]">{{ room.descriptions[member.name] }}</small></div>
            <!-- The host's crown sits where the other cards offer 设为主持人, so every card shows it in one place. -->
            <span v-if="member.role === 'host' && !moss" class="member-card-host is-current" :title="t('主持人')"><UIcon name="i-lucide-crown" /><span data-slot="label">{{ t('主持人') }}</span></span>
            <UButton v-else-if="!moss && actions(member).host" class="member-card-host" :title="actions(member).host.label" :icon="actions(member).host.icon" :label="actions(member).host.label" size="xs" variant="ghost" color="neutral" :disabled="actions(member).host.disabled" @click="actions(member).host.onSelect()" />
            <span v-if="in_workflow(member.name)" class="member-card-workflow" :aria-label="t('来自工作流「{name}」，提示词按工作流卡片发送', { name: workflow.label })" :title="t('来自工作流「{name}」，提示词按工作流卡片发送', { name: workflow.label })"><UIcon name="i-lucide-network" /><span data-slot="label">{{ t("工作流") }}</span></span>
            <SpeedBadge v-if="speed_tier(member)" class="member-card-speed" :tier="speed_tier(member)" size="sm" />
            <UBadge v-if="status_badge(member)" class="member-card-status" :class="{ 'is-present': status_badge(member).present }" :color="status_badge(member).color" variant="subtle" size="sm" :title="status_badge(member).title">{{ status_badge(member).label }}</UBadge>
            <span v-if="quota_state(member_quota(view, member.name))" class="overview-muted member-card-quota">{{ quota_state(member_quota(view, member.name)) }}</span>
          </header>
          <dl class="member-card-facts">
            <template v-if="external_of(live(member))">
              <div class="overview-entry"><dt>{{ t("接入") }}</dt><dd>{{ [t("外部"), external_of(live(member)).computer].filter(Boolean).join(" · ") }}</dd></div>
              <div class="overview-model-field"><dt>{{ t("模型") }}</dt><dd class="overview-model"><span>{{ external_ai(live(member)) || t("对方未说明") }}</span></dd></div>
              <div class="overview-files"><dt>{{ t("对方能看到") }}</dt><dd>
                <div class="expert-card-modes overview-switch" :class="{ 'is-locked': !view.access?.can_manage || external_of(live(member)).level !== 'read' }" role="radiogroup"
                  :aria-label="t('{name} 能看到的内容', { name: member.name })" :title="external_of(live(member)).level === 'read' ? t('可改为只看消息；再开放项目须重新邀请') : t('再开放项目须重新邀请')">
                  <button v-for="option in LEVELS" :key="option.value" type="button" role="radio" :aria-checked="external_of(live(member)).level === option.value" :title="option.description"
                    :disabled="!view.access?.can_manage || external_of(live(member)).level !== 'read'" @click="narrow_external(member, option.value)">{{ option.label }}</button>
                </div>
              </dd></div>
              <div class="overview-span"><dt>{{ t("剩余时间") }}</dt><dd :title="t('借出多久由对方决定，你可随时撤销')">{{ external_of(live(member)).pending ? t("由对方加入时决定") : [remaining_label(external_of(live(member)).expires_at) || "—", t("对方设定")].join(" · ") }}</dd></div>
              <div v-if="external_of(live(member)).level === 'read' && external_of(live(member)).directories.length"><dt>{{ t("开放目录") }}</dt><dd>{{ external_of(live(member)).directories.join("、") }}</dd></div>
            </template>
            <template v-else>
            <div class="overview-entry" :class="{ 'is-switch': Boolean(access(live(member)).value) }"><dt>{{ t("接入") }}</dt><dd>
              <div v-if="access(live(member)).value" class="expert-card-modes overview-switch" :class="{ 'is-locked': !access(live(member)).editable }" role="radiogroup" :aria-label="t('{name} 的接入方式', { name: member.name })" :title="access(live(member)).hint">
                <button v-for="option in CODEX_OPTIONS" :key="option.value" type="button" role="radio" :aria-checked="access(live(member)).value === option.value"
                  :disabled="!access(live(member)).editable" @click="switch_adapter(member, option.value)">{{ option.label }}</button>
              </div>
              <span v-else>{{ access(member).text }}</span>
              <span v-if="adopted(member)" class="overview-muted" :title="t('从这台电脑上已有的会话接入，续接时沿用该会话的上下文与软件权限')"> · {{ t("接管已有会话") }}</span>
            </dd></div>
            <div class="overview-model-field"><dt>{{ t("模型") }}</dt><dd class="overview-model" :class="{ 'overview-muted': waiting(member.name) }" :title="bridge.participant_model(member.name, room, saved) || undefined"><span>{{ member.access === 'runner' ? bridge.participant_model(member.name, room, saved) || '—' : t('在它自己的会话里设置') }}</span>
              <UButton v-if="model_editable(member)" icon="i-lucide-pencil" size="xs" variant="ghost" color="neutral" :aria-label="t('更改 {name} 的模型与强度', { name: member.name })" :title="t('更改模型与思考强度')" @click="edit_model(member)" /></dd></div>
            <div class="overview-files"><dt>{{ t("项目文件") }}</dt><dd>
              <div v-if="files(member).value" class="expert-card-modes overview-switch" :class="{ 'is-locked': !files(member).editable }" role="radiogroup" :aria-label="t('{name} 的项目文件权限', { name: member.name })" :title="files(member).hint || undefined">
                <button v-for="option in access_choices(member)" :key="option.value" type="button" role="radio" :aria-checked="files(member).value === option.value" :title="option.hint ? t(option.hint) : undefined"
                  :disabled="option.disabled || !files(member).editable" @click="switch_access(member, option.value)">{{ t(option.label) }}</button>
              </div>
              <span v-else class="overview-muted" :title="files(member).hint">{{ files(member).text }}</span>
            </dd></div>
            <div v-if="group_access_hint(member)" class="overview-group-note overview-muted">{{ group_access_hint(member) }}</div>
            <!-- The context at the card's end, always; it moves up beside the name only once it runs low (#15303). -->
            <div v-if="member_usage(view, member.name)?.context_used" class="overview-context"><dt>{{ t("上下文") }}</dt><dd><ContextMeter :usage="member_usage(view, member.name)" mode="full" /></dd></div>
            </template>
            <div v-if="saved?.participants?.[member.name]?.outside_directory" class="overview-outside" :title="bridge.display_path(saved.participants[member.name].outside_directory)">
              <UIcon name="i-lucide-triangle-alert" /><span>{{ t('在 {path} 工作，房间目录{access}', { path: bridge.display_path(saved.participants[member.name].outside_directory), access: saved.participants[member.name].outside_enforced ? t('只读') : t('只读（仅任务要求，程序拦不住）') }) }}</span></div>
            <!-- A host that keeps failing stalls the room; the owner is told how to hand the role to someone else (应 18). -->
            <!-- One line with the reason only; the full reason and how to change host show on hover (user 2026-11-25, #10424). -->
            <div v-if="free && member.role === 'host' && live(member).execution?.status === 'failed'" class="overview-outside" role="status"
              :title="t('主持人最近一次执行失败：{reason}。若它长期不可用（如额度用尽），在另一位成员卡片右上角点“设为主持人”换人。', { reason: live(member).execution.result || t('原因未知') })">
              <UIcon name="i-lucide-triangle-alert" /><span>{{ t('主持人最近一次执行失败：{reason}', { reason: live(member).execution.result || t('原因未知') }) }}</span></div>
          </dl>
          <!-- MOSS's card: 软件与模型 where a card's tools sit, 清空对话 where 离开 / 移除 sit (#16948). -->
          <footer v-if="moss" class="member-card-actions" :aria-label="t('MOSS 的操作')">
            <div><UButton icon="i-lucide-arrow-left-right" :label="t('软件与模型')" size="xs" variant="ghost" color="neutral" :disabled="!view.access?.can_manage || room.archived || !view.launch.available" @click="software_dialog = true" /></div>
            <div><UButton icon="i-lucide-eraser" :label="t('清空对话')" size="xs" variant="ghost" color="neutral" :disabled="!can_clear_window(view)" @click="clear_confirm = true" /></div>
          </footer>
          <footer v-else class="member-card-actions" :aria-label="t('{name} 的操作', { name: member.name })">
            <div><UButton v-for="item in [...actions(member).taking_part, ...prompt_tools(member)]" :key="item.label" class="member-card-tool" :icon="item.icon" :label="item.label" size="xs" variant="ghost" color="neutral" :disabled="item.disabled" :title="item.title" @click="item.onSelect()" />
              <!-- A phone folds these into one menu, so a card's actions fit on a single line. -->
              <UDropdownMenu v-if="actions(member).taking_part.length || prompt_tools(member).length" :items="[[...actions(member).taking_part, ...prompt_tools(member)]]" :content="{ align: 'start' }" :ui="{ content: 'channel-menu' }"><UButton class="member-card-more" icon="i-lucide-ellipsis" size="xs" variant="ghost" color="neutral" :aria-label="t('更多操作')" /></UDropdownMenu></div>
            <div v-if="actions(member).place.length"><UButton v-for="item in actions(member).place" :key="item.label" :icon="item.icon" :label="item.label" size="xs" variant="ghost" :color="item.color || 'neutral'" :disabled="item.disabled" @click="item.onSelect()" /></div>
          </footer>
        </li>
        </MemoBlock>
      </ul>
      </template>
      <ul v-if="ended_externals.length" class="overview-ended" :aria-label="t('已离开的外部专家')">
        <li v-for="member in ended_externals" :key="member.id">
          <UAvatar :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="xs" class="channel-avatar" :class="bridge.identities[member.name]?.style" />
          <span class="overview-ended-name">{{ bridge.display_name(member.name) }}</span>
          <span class="overview-muted">{{ [t("外部"), END_REASONS[member.external?.end_reason] || t("已结束")].join(" · ") }}</span>
          <UButton v-if="!room.archived && view.access?.can_manage" :label="t('重新邀请')" icon="i-lucide-user-round-plus" size="xs" variant="ghost" color="neutral" @click="open_external(member, true)" />
        </li>
      </ul>
      <p v-if="!moss" class="overview-result">{{ t("复制说明或下载配置不代表 AI 已接入，以实际回答和运行记录为准。") }}</p>
    </section>
    <section class="overview-section">
      <header v-if="can_save_template" class="overview-settings-head"><h3>{{ t("协作设置") }}</h3>
        <UButton icon="i-lucide-bookmark-plus" :label="t('存为模板')" size="xs" color="neutral" variant="ghost" :title="t('把成员与协作设置存成模板，新建房间时一键套用；不改变这个房间')" @click="template_saving = true" /></header>
      <h3 v-else>{{ t("协作设置") }}</h3>
      <!-- MOSS's window (#16948, #16957; order unified by #17380): first the rows an ordinary room has too, under the same
           names (主持人权限, 联网搜索, API 请求上限), then the rows every MOSS window has in one order (说话方式, 可用的技能),
           then what only this kind of window needs, and last 记忆 and 旧对话. -->
      <dl v-if="moss" class="overview-settings">
          <div v-if="room.system_kind === 'steward'"><dt>{{ t("主持人权限") }}</dt><dd>
            <SettingToggleRow :enabled="moss_settings.create_rooms !== false" :summary="moss_settings.create_rooms !== false ? roster_summary : t('关闭后 MOSS 不能建房，也不能给其他房间传话')" tone="ready" :disabled="!moss_editable" :label="t('允许 MOSS 新建房间')"
              @update:enabled="moss_rows.save_steward('create_rooms', { create_rooms: $event })">
              <span class="overview-muted">{{ t("新房间用本机保存的默认模型与强度，项目权限最高为可写。") }}</span>
              <div v-for="name in roster.members" :key="name" class="flex items-center gap-1">
                <span class="grow">{{ bridge.display_name(name) }}</span>
                <UButton icon="i-lucide-crown" size="xs" color="neutral" :variant="roster.host === name ? 'soft' : 'ghost'" :aria-pressed="roster.host === name" :title="roster.host === name ? t('主持人') : t('设为主持人')"
                  :aria-label="t('设 {name} 为主持人', { name: bridge.display_name(name) })" @click="roster.host !== name && moss_rows.save_roster({ ...roster, host: name })" />
                <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('移出 {name}', { name: bridge.display_name(name) })" @click="remove_roster_member(name)" />
              </div>
              <RosterAdd :label="t('添加 AI')" :items="roster_library" @add="add_roster_member" />
            </SettingToggleRow></dd></div>
          <div v-else-if="room.system_kind === 'steward_private'"><dt>{{ t("主持人权限") }}</dt><dd>
            <span class="overview-muted">{{ t("可以新建房间、给房间传话，跟随主理人窗口的“允许 MOSS 新建房间”；不能更改平台设置。") }}</span></dd></div>
          <div v-else><dt>{{ t("主持人权限") }}</dt><dd>
            <SettingSummaryRow :summary="t('只能新建委托房间 · 每天最多 {tasks} 个（今天 {tasks_used}）', { tasks: moss_rows.group_value.value.daily_tasks, tasks_used: moss_state.group?.tasks_used_today ?? 0 })" :disabled="!moss_editable" :label="t('主持人权限')">
              <div class="flex items-center gap-2"><span class="overview-muted">{{ t("每天最多委托几个房间") }}</span><UInput type="number" size="xs" :min="0" :model-value="moss_rows.group_value.value.daily_tasks" :aria-label="t('每天最多委托几个房间')" @change="save_count('daily_tasks', $event.target.value)" /></div>
              <span class="overview-muted">{{ t("群里的 MOSS 自己不动手干活，要做的事新建房间委托出去；其他主持人操作一律不可用。") }}</span>
            </SettingSummaryRow></dd></div>
          <div v-if="saved?.registered"><dt>{{ t("联网搜索") }}</dt><dd>
            <WebSearchSettings compact :disabled="!view.access?.can_manage || room.archived || !(view.launch.available || view.launch.remote)" /></dd></div>
          <div v-if="saved?.registered"><dt>{{ t("API 请求上限") }}</dt><dd>
            <ApiRequestsField :model-value="requests_shown" :disabled="!view.access?.can_manage || room.archived || saving_requests" @update:model-value="save_requests" /></dd></div>
          <div v-if="room.system_kind === 'steward_private'"><dt>{{ t("说话方式") }}</dt><dd>
            <SettingSummaryRow :summary="moss_settings.habits?.private || t('沿用 MOSS 现在的说话方式')" :disabled="!moss_editable" :label="t('说话方式')">
              <UTextarea :model-value="moss_settings.habits?.private || ''" :maxlength="500" :rows="2" autoresize :maxrows="6" class="w-full" :placeholder="t('留空沿用 MOSS 现在的说话方式')" :aria-label="t('说话方式')" @change="save_text('private_habit', $event.target.value)" />
            </SettingSummaryRow></dd></div>
          <div v-else-if="room.system_kind === 'steward_group'"><dt>{{ t("说话方式") }}</dt><dd>
            <SettingSummaryRow :summary="moss_rows.group_value.value.habit || t('用群的默认说话方式')" :disabled="!moss_editable" :label="t('说话方式')">
              <UTextarea :model-value="moss_rows.group_value.value.habit" :maxlength="500" :rows="2" autoresize :maxrows="6" class="w-full" :placeholder="t('留空用群的默认说话方式')" :aria-label="t('说话方式')" @change="save_text('habit', $event.target.value)" />
            </SettingSummaryRow></dd></div>
          <div><dt>{{ t("可用的技能") }}</dt><dd>
            <SettingChecklistRow v-if="room.system_kind === 'steward'" :items="skill_items(moss_state.skills, false)" :selected="moss_settings.skills || []" :disabled="!moss_editable" @update:selected="moss_rows.save_steward('skills', { skills: $event })" />
            <SettingChecklistRow v-else-if="room.system_kind === 'steward_private'" :items="skill_items(moss_state.skills, true)" :selected="moss_settings.private?.skills || []" :disabled="!moss_editable" @update:selected="moss_rows.save_steward('skills', { private: { skills: $event } })" />
            <SettingChecklistRow v-else :items="skill_items(moss_state.group_skills, true)" :selected="moss_rows.group_value.value.skills" :disabled="!moss_editable" @update:selected="moss_rows.save_group('skills', { skills: $event })" /></dd></div>
        <template v-if="room.system_kind === 'steward'">
          <div><dt>{{ t("主动汇报") }}</dt><dd>
            <SettingToggleRow :enabled="proactive.enabled" :summary="t('活跃 {start}–{end} · 简报 {digest}', { start: proactive.start, end: proactive.end, digest: proactive.digest_at })"
              tone="ready" :disabled="!moss_editable" :label="t('让 MOSS 主动汇报')" @update:enabled="save_proactive({ enabled: $event })">
              <div class="flex items-center gap-2"><span class="overview-muted">{{ t("活跃时段") }}</span>
                <UInput type="time" size="xs" :model-value="proactive.start" :aria-label="t('活跃时段开始')" @change="$event.target.value && save_proactive({ active_hours: { start: $event.target.value, end: proactive.end } })" /><span>–</span>
                <UInput type="time" size="xs" :model-value="proactive.end" :aria-label="t('活跃时段结束')" @change="$event.target.value && save_proactive({ active_hours: { start: proactive.start, end: $event.target.value } })" /></div>
              <div class="flex items-center gap-2"><span class="overview-muted">{{ t("简报时间") }}</span>
                <UInput type="time" size="xs" :model-value="proactive.digest_at" :aria-label="t('简报时间')" @change="$event.target.value && save_proactive({ digest_at: $event.target.value })" /></div>
              <template v-if="proactive.mutes.length"><span class="overview-muted">{{ t("已屏蔽的提醒") }}</span>
                <div v-for="item in proactive.mutes" :key="item.id" class="flex items-center gap-1"><span class="grow">{{ item.text }}</span>
                  <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('恢复提醒：{text}', { text: item.text })" :title="t('恢复提醒')" @click="moss_rows.remove_listed('mutes', 'steward-mute', item.id)" /></div></template>
            </SettingToggleRow></dd></div>
          <!-- Duties stay listed whatever 主动汇报 is set to: a scheduled one runs with the switch off (Design_MOSS §3.6).
               The note and the list keep one frame for no duty, state duties, scheduled ones or both. -->
          <div><dt>{{ t("交代给 MOSS 的职责") }}</dt><dd class="overview-duties">
            <span class="overview-muted">{{ t("定时职责到点执行，不受“主动汇报”开关、活跃时段和屏蔽约束，删除即停止；其余职责在开启主动汇报时按房间状态提醒。") }}</span>
            <ul v-if="duties.length">
              <li v-for="item in duties" :key="item.id">
                <UIcon :name="item.schedule ? 'i-lucide-alarm-clock' : 'i-lucide-activity'" class="overview-duty-icon" :title="item.schedule ? t('定时职责') : t('按状态提醒')" />
                <div class="grow min-w-0"><span>{{ item.text }}</span>
                  <small v-if="item.schedule" class="overview-muted">{{ item.schedule }}</small></div>
                <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :disabled="!moss_editable" :aria-label="t('删除职责：{text}', { text: item.text })" @click="moss_rows.remove_listed('duties', 'steward-duty', item.id)" />
              </li>
            </ul>
            <span v-else class="overview-muted">{{ t("还没有职责。在对话里交代一句，MOSS 会记下；要按时执行就说明时间，如“每天 9 点汇报昨天的运行情况”。") }}</span>
          </dd></div>
          <!-- Which groups MOSS is in has one entry, 加入群 in the window list (#17380); only the groups' default stays. -->
          <div><dt>{{ t("群的默认说话方式") }}</dt><dd>
            <SettingSummaryRow :summary="moss_settings.habits?.group || t('简短、口语、不用 Markdown，只回答问题和查资料')" :disabled="!moss_editable" :label="t('群的默认说话方式')">
              <UTextarea :model-value="moss_settings.habits?.group || ''" :maxlength="500" :rows="2" autoresize :maxrows="6" class="w-full" :placeholder="t('简短、口语、不用 Markdown，只回答问题和查资料')" :aria-label="t('群的默认说话方式')" @change="save_text('group_default_habit', $event.target.value)" />
            </SettingSummaryRow></dd></div>
        </template>
        <template v-else-if="room.system_kind === 'steward_group'">
          <!-- Turning a group off lives on its own page now that 主理人 no longer lists the groups (#17380). -->
          <div><dt>{{ t("在这个群里") }}</dt><dd>
            <SettingToggleRow :enabled="moss_state.group?.enabled !== false" :summary="moss_state.group?.enabled !== false ? t('MOSS 在听这个群，按下面的规矩回应') : t('已停下：不听也不回应，记录和设置都保留')"
              tone="ready" :disabled="!moss_editable || !moss_state.group" :label="t('让 MOSS 在这个群里回应')" @update:enabled="moss_state.group && moss_rows.set_group_enabled(moss_state.group, $event)" /></dd></div>
          <div><dt>{{ t("群说明") }}</dt><dd>
            <SettingSummaryRow :summary="moss_rows.group_value.value.about || t('还没写这个群是什么群、MOSS 在这里的角色')" :disabled="!moss_editable" :label="t('群说明')">
              <UTextarea :model-value="moss_rows.group_value.value.about" :maxlength="500" :rows="2" autoresize :maxrows="6" class="w-full" :placeholder="t('这个群是什么群、里面是谁、MOSS 在这里的角色、可以答应什么。')" :aria-label="t('群说明')" @change="save_text('about', $event.target.value)" />
            </SettingSummaryRow></dd></div>
          <div><dt>{{ t("别人让它做事时") }}</dt><dd class="overview-destroy">
            <USelect :model-value="moss_rows.group_value.value.work_policy" :items="WORK_POLICY_ITEMS" size="sm" class="overview-archive-select" :aria-label="t('别人让它做事时')" :disabled="!moss_editable" @update:model-value="moss_rows.save_group('work_policy', { work_policy: $event })" />
            <span class="overview-muted">{{ WORK_POLICY_NOTES[moss_rows.group_value.value.work_policy] }}</span></dd></div>
          <div><dt>{{ t("每天最多叫它几次") }}</dt><dd>
            <SettingSummaryRow :summary="t('最多 {limit} 次（今天 {used}）', { limit: moss_rows.group_value.value.daily_limit, used: moss_state.group?.used_today ?? 0 })" :disabled="!moss_editable" :label="t('每天最多叫它几次')">
              <div class="flex items-center gap-2"><span class="overview-muted">{{ t("每天最多叫它几次") }}</span><UInput type="number" size="xs" :min="0" :model-value="moss_rows.group_value.value.daily_limit" :aria-label="t('每天最多叫它几次')" @change="save_count('daily_limit', $event.target.value)" /></div>
              <span class="overview-muted">{{ t("用完后当天不再回应其他人、改为先问你；你本人的请求不计入。") }}</span>
            </SettingSummaryRow></dd></div>
        </template>
        <div ref="memory_section"><dt>{{ t("记忆") }}</dt><dd>
          <SettingSummaryRow v-model:editing="editing_memory" :summary="memory_summary" :disabled="!moss_editable || !moss_state.memory || Boolean(moss_state.memory.error)" :label="t('记忆')">
            <UTextarea :model-value="moss_state.memory?.text || ''" :rows="4" autoresize :maxrows="14" class="w-full" :placeholder="t('还没有记忆。MOSS 会把需要长期记住的事写在这里，你也可以直接写。')" :aria-label="t('记忆')" @change="save_text('memory', $event.target.value)" />
            <span class="overview-muted">{{ room.system_kind === "steward_group" ? t("群里只有你本人的消息能让 MOSS 写入记忆。换脑、清空、换软件都不影响它。") : t("MOSS 需要时读取；换脑、清空、换软件都不影响它。") }}</span>
          </SettingSummaryRow></dd></div>
        <div><dt>{{ t("旧对话") }}</dt><dd>
          <SettingSummaryRow :summary="moss_state.history === null ? t('读取中…') : moss_state.history.length ? t('{count} 段，清空对话时留下的', { count: moss_state.history.length }) : t('没有存档的 MOSS 对话')" :disabled="!moss_state.history?.length" :label="t('旧对话')">
            <div v-for="item in moss_state.history" :key="item.room_id" class="flex items-center gap-2" :title="item.room_id">
              <span class="grow">{{ history_label(item) }}</span>
              <UButton :label="t('打开')" size="xs" color="neutral" variant="soft" @click="bridge.show_steward_room(item.room_id)" />
              <UButton :label="t('删除')" size="xs" color="error" variant="ghost" @click="history_target = item" />
            </div>
          </SettingSummaryRow></dd></div>
      </dl>
      <dl v-else class="overview-settings">
        <div><dt>{{ t("主持人") }}</dt><dd>{{ room.host ? bridge.display_name(room.host) : t('未指定') }}</dd></div>
        <div><dt>{{ t("主持策略") }}</dt><dd>
          <HostStrategySettings :model-value="room_host_strategy" :disabled="!view.access?.can_manage || room.archived" @update:model-value="bridge.set_room_host_strategy?.($event)" /></dd></div>
        <div><dt>{{ t("智能调度") }}</dt><dd>
          <SchedulerSettings v-if="saved?.registered" room compact :free="free" :disabled="!view.access?.can_manage || room.archived" />
          <template v-else>{{ scheduler }}</template></dd></div>
        <div v-if="saved?.registered"><dt>{{ t("生图") }}</dt><dd>
          <ImageService compact :enabled="Boolean(room_media.image_generation)" :mode="room_image_mode(room_media)"
            :disabled="!view.access?.can_manage || room.archived"
            @update:enabled="set_room_media({ image_generation: $event })"
            @update:mode="set_room_media({ image_mode: $event })" /></dd></div>
        <div v-if="saved?.registered"><dt>{{ t("视频生成") }}</dt><dd>
          <VideoService compact :enabled="Boolean(room_media.video_generation)" :disabled="!view.access?.can_manage || room.archived"
            @update:enabled="set_room_media({ video_generation: $event })" /></dd></div>
        <div><dt>{{ t("工作流") }}</dt><dd class="overview-workflow">
          <WorkflowControl v-if="workflow" :workflow="workflow" />
          <UBadge v-if="workflow?.scope === 'project'" color="neutral" variant="subtle" size="sm">{{ workflow.project_name ? t('项目 · {name}', { name: workflow.project_name }) : t('项目') }}</UBadge>
          <span v-else-if="!workflow" class="overview-muted">{{ t("没有进行中的工作流；在输入框打 / 或邀请成员时选择") }}</span>
        </dd></div>
        <div v-if="saved?.registered"><dt>{{ t("主持人权限") }}</dt><dd>
          <HostWorkflowSwitch :key="room.id" :room-id="room.id" :save="payload => bridge.execute('set_room_host_workflows', payload)" :model-value="Boolean(saved.host_workflows)" :permissions="saved.host_permissions" :disabled="!view.access?.can_manage || room.archived" />
        </dd></div>
        <div v-if="room.free?.max_rounds != null"><dt>{{ t("连续派活上限") }}</dt><dd>
          <template v-if="view.access?.can_manage"><ChainRoundsField :model-value="rounds_shown" :disabled="saving_rounds" @update:model-value="save_rounds" />
</template>
          <span v-else-if="room.free.max_rounds">{{ t("{count} 轮后停下等你", { count: room.free.max_rounds }) }}</span>
          <span v-else>{{ t("不限轮数") }}</span></dd></div>
        <div v-if="saved?.registered"><dt>{{ t("关联房间互传上限") }}</dt><dd class="overview-relay-limit">
          <ChainRoundsField no-help :name="t('关联房间互传条数')" :unlimited-label="t('关联房间互传条数不限')" :unit="t('条')" :disabled="!view.access?.can_manage || room.archived || !view.launch.available" :model-value="view.create_relay_rounds ?? 0" @update:model-value="bridge.write_create_relay_rounds($event)" />
          <small class="overview-field-help">{{ view.launch.available ? t("本机所有关联房间共用，修改立即生效；你在任一房间发言后重新计数。") : t("连接本机服务后可设置。") }}</small></dd></div>
        <div v-if="saved?.registered"><dt>{{ t("联网搜索") }}</dt><dd>
          <WebSearchSettings compact :disabled="!view.access?.can_manage || room.archived || !(view.launch.available || view.launch.remote)" /></dd></div>
        <div v-if="saved?.registered"><dt>{{ t("API 请求上限") }}</dt><dd>
          <ApiRequestsField :model-value="requests_shown" :disabled="!view.access?.can_manage || room.archived || saving_requests" @update:model-value="save_requests" /></dd></div>
        <div v-if="!free"><dt>{{ t("逐人追问") }}</dt><dd>{{ room.named_followup ? t('开启：主持人每轮给每位专家写针对性追问') : t('关闭：首轮后请专家回应上一轮观点') }}</dd></div>
        <div><dt>{{ t("自动存档") }}</dt><dd class="overview-destroy">
          <USelect :model-value="listed?.archive_after_days || 0" :items="ARCHIVE_OPTIONS" size="sm" class="overview-archive-select" :aria-label="t('自动存档')" :disabled="!view.access?.can_manage || room.archived || room.pinned" @update:model-value="act('manage_channel', { id: room.id, action: 'auto-archive', days: $event })" />
          <span class="overview-muted">{{ archive_left || t("快速创建的房间默认开启；重命名后不再自动存档") }}</span></dd></div>
        <div><dt>{{ t("自动销毁") }}</dt><dd class="overview-destroy">
          <AutoDestroyField :model-value="listed?.destroy_after_days || 0" :disabled="!view.access?.can_manage || room.archived" @update:model-value="act('manage_channel', { id: room.id, action: 'auto-destroy', days: $event })" />
          <span class="overview-muted">{{ destroy_left || t("可随时在左侧房间菜单中销毁") }}</span></dd></div>
        <div><dt>{{ t("阅读地址") }}</dt><dd class="overview-address"><code>{{ reading }}</code><UButton icon="i-lucide-copy" color="neutral" variant="ghost" size="xs" :aria-label="t('复制阅读地址')" @click="act('copy', reading)" /></dd></div>
        <div v-if="created"><dt>{{ t("创建时间") }}</dt><dd>{{ created }}</dd></div>
      </dl>
    </section>
    <details v-if="room_storage" :key="room.id" open class="pb-storage" :class="`is-${room_storage.tone}`" :aria-label="t('存储空间')">
      <summary>{{ t('存储空间') }}</summary>
      <div class="pb-meter" :title="t('本房间成员草稿与临时文件占用；按周期采样检查，并非写入层硬拦截，达到 80% 时提示，超过上限将停止派活')">
        <div class="pb-meter-label">
          <span class="pb-meter-name">{{ t('草稿') }}</span>
          <b>{{ format_storage_bytes(room_storage.used) }} / {{ format_storage_bytes(room_storage.limit) }}</b>
        </div>
        <div class="pb-bar"><i :style="{ width: `${Math.round(room_storage.ratio * 100)}%` }"></i></div>
      </div>
      <div v-if="room.attachment_bytes > 0" class="pb-meter pb-attachments" :title="t('消息附件原文件，存于房间记录，不计入草稿配额')">
        <div class="pb-meter-label">
          <span class="pb-meter-name">{{ t('附件') }}<small class="pb-meter-hint">{{ t('不计入草稿配额') }}</small></span>
          <b>{{ format_storage_bytes(room.attachment_bytes) }}</b>
        </div>
      </div>
      <p v-if="room_storage.room_tone === 'error'" class="pb-storage-note">
        {{ t('本房间草稿已超限，派活已暂停。可先点击下方“清理临时文件”；如需盘点历史草稿，请找 MOSS。') }}
      </p>
      <p v-else-if="room_storage.room_tone === 'warning'" class="pb-storage-note">
        {{ t('本房间草稿已达 80% 以上，接近上限时将停止派活。') }}
      </p>
      <p v-else-if="room_storage.home_warning" class="pb-storage-note">
        {{ view.launch.projects_restricted === true
          ? room_storage.local_bytes > 0
            ? t('账号存储已占 {used} / {limit}（含房间记录与附件 {local}），建议清理临时文件或销毁旧房间。', { used: format_storage_bytes(room_storage.total_bytes), limit: format_storage_bytes(room_storage.home_limit), local: format_storage_bytes(room_storage.local_bytes) })
            : t('账号存储已占 {used} / {limit}，建议清理临时文件。', { used: format_storage_bytes(room_storage.total_bytes), limit: format_storage_bytes(room_storage.home_limit) })
          : room_storage.local_bytes > 0
          ? t('本机数据已占 {used} / {limit}（含房间记录与附件 {local}），建议清理临时文件或销毁旧房间。', { used: format_storage_bytes(room_storage.total_bytes), limit: format_storage_bytes(room_storage.home_limit), local: format_storage_bytes(room_storage.local_bytes) })
          : t('本机数据已占 {used} / {limit}，建议清理临时文件。', { used: format_storage_bytes(room_storage.total_bytes), limit: format_storage_bytes(room_storage.home_limit) }) }}
      </p>
      <p v-if="room_storage.unreadable > 0" class="pb-storage-note pb-storage-unreadable">
        {{ t('另有 {count} 处因权限无法读取，未计入配额。', { count: room_storage.unreadable }) }}
      </p>
      <div v-if="view.access?.can_manage && (room_storage.scratch_bytes > 0 || room_storage.tone !== 'normal' || room.attachment_bytes > 0)" class="pb-storage-actions">
        <UButton v-if="room_storage.scratch_bytes > 0 || room_storage.tone !== 'normal'" icon="i-lucide-trash-2" :label="room_storage.scratch_bytes > 0 ? t('清理临时文件（{size}）', { size: format_storage_bytes(room_storage.scratch_bytes) }) : t('清理临时文件')" :title="t('仅删除已确认结束执行的 .scratch 临时目录，不删除房间记录、成品或旧草稿')" size="xs" color="neutral" variant="outline" class="pb-action"
          :loading="cleaning_storage" :disabled="cleaning_storage" @click="clean_room_temp" />
        <UButton v-if="room.attachment_bytes > 0" icon="i-lucide-paperclip" :label="t('管理附件')" :title="t('按类型、时间与大小挑选附件，清理原文件以释放空间')" size="xs" color="neutral" variant="outline" class="pb-action" @click="managing_attachments = true" />
      </div>
    </details>
    <UModal v-model:open="managing_attachments" :title="t('管理本房间附件')" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }">
      <template #body>
        <AttachmentCleaner :load="() => bridge.read_attachment_usage(room.id)" :clear="(ids) => bridge.clear_attachments(room.id, ids)"
          @cleared="attachments_cleared" @failed="(message) => bridge.notify('error', message)" />
      </template>
    </UModal>
    <InviteDialog v-model:open="inviting" :workflow-id="invite_workflow_id" @update:open="(value) => { if (!value) invite_workflow_id = ''; }" :description="free ? t('新成员加入后不打断其他成员；点卡片翻面可设置软件、模型、项目权限和要续接的已有会话。') : t('新专家由程序按本机软件配置启动，或由你手动启动，加入本轮发言队列。')" />
    <UModal :content="{ onInteractOutside: (event) => event.preventDefault() }" :open="Boolean(model_edit)" :title="model_edit ? t('{name} 的模型与强度', { name: bridge.display_name(model_edit.name) }) : ''" :description="t('下次处理请求起生效，保留原会话。')" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }" @update:open="(open) => { if (!open) model_edit = null; }">
      <template #body>
        <form v-if="model_edit" class="overview-model-form" @submit.prevent="save_model">
          <label v-if="model_typed"><span>{{ t("模型 ID") }}</span><UInput v-model.trim="model_edit.draft.model" :aria-label="t('{name} 使用的模型 ID', { name: model_edit.name })" class="w-full" /></label>
          <label v-else><span>{{ t("模型") }}</span><div class="model-picker"><USelectMenu value-key="value" :model-value="model_edit.draft.model || '__default__'" :items="model_state.items" :title="model_state.source" size="sm" :ui="{ base: 'model-select', content: 'model-select-menu' }" :aria-label="t('{name} 使用的模型', { name: model_edit.name })" class="w-full" @update:model-value="pick_model" /><ModelRefresh :loading="model_state.refreshing" :disabled="!view.launch.available" @refresh="bridge.load_launch_models(model_edit.name, true, model_edit.draft)" /></div></label>
          <p v-if="!model_typed && (model_state.loading || model_state.error)" class="overview-muted" role="status">{{ model_state.loading ? t('正在读取软件模型列表…') : model_state.error }}</p>
          <EffortSlider v-if="model_efforts" :caption="t('强度')" :items="model_efforts" :model-value="model_edit.draft.effort" :label="t('{name} 的思考强度', { name: model_edit.name })" @update:model-value="model_edit.draft.effort = $event" />
          <p v-else class="overview-muted">{{ model_state.effort_note }}</p>
          <div v-if="model_state.service_tier_items?.length" class="overview-model-speed"><span>{{ t('速度') }}</span><SpeedTierSwitch class="overview-switch" :value="model_edit.draft.service_tier" :items="model_state.service_tier_items" :label="t('速度')" @change="model_edit.draft.service_tier = $event" /></div>
          <div class="overview-model-actions">
            <UButton :label="t('取消')" color="neutral" variant="ghost" @click="model_edit = null" />
            <UButton type="submit" :label="t('保存')" class="channel-primary-button" />
          </div>
        </form>
      </template>
    </UModal>
    <MossClearDialog v-if="moss" v-model:open="clear_confirm" />
    <ConfirmDialog :open="Boolean(history_target)" :title="t('删除 MOSS 旧对话')" :description="t('这会永久删除该对话的历史记录，不能撤销。')" :confirm-label="t('删除')" danger
      @update:open="!$event && (history_target = null)" @confirm="moss_rows.delete_history(history_target.room_id); history_target = null" />
    <MossSoftwareDialog v-if="moss" v-model:open="software_dialog" />
    <RoomTemplateDialog v-if="can_save_template" v-model:open="template_saving" source="room" :directory="saved?.project_directory || ''" />
    <ExternalMemberDialog v-model:open="external_open" :member="external_member" :reinvite="external_reinvite" />
    <MemberTextDialog v-model:open="host_prompt_open" :draft="host_prompt_draft" @update:draft="host_prompt_draft = $event; host_prompt_touched = true" :title="t('主持人提示词')"
      :description="t('所有房间的主持人都会收到，和“设置 → 系统提示词 → 主持人”是同一份；写你派活、选人的偏好，比如哪家额度多、谁擅长什么。')"
      :label="t('主持人提示词')" :max="MAX_EXPERT_PROMPT" :rows="8" :note="host_prompt_draft.trim() ? t('Ctrl + Enter 保存') : t('留空表示不使用')"
      :changed="host_prompt_draft.trim() !== host_prompt_saved" :saving="host_prompt_saving" @save="save_host_prompt" />
    <MemberTextDialog :open="Boolean(prompting)" v-model:draft="prompt_draft" :title="t('{value1} 的专属提示词', { value1: bridge.display_name(prompting || ' ') })"
      :description="in_workflow(prompting) ? t('来自工作流「{value1}」，每次执行时按工作流里的这张卡片发送；请在“工作流”一行点“编辑”修改，修改会作用于所有启用它的房间。', { value1: workflow?.label || '' }) : t('只发给这位专家，补充它的做法与偏好；不改变权限和技能规则。')"
      :label="t('{value1} 的专属提示词', { value1: bridge.display_name(prompting || ' ') })" :placeholder="t('例如：回答先给结论，控制在三段以内。')" :max="MAX_EXPERT_PROMPT" :rows="8"
      :readonly="in_workflow(prompting)" :note="in_workflow(prompting) ? t('只读') : prompt_draft.trim() ? t('只发给这位专家，Ctrl + Enter 保存') : t('留空表示不使用')"
      :changed="prompt_draft.trim() !== prompt_saved" :saving="prompt_saving" @update:open="(open) => { if (!open) prompting = ''; }" @save="save_prompt" />
    <MemberDescriptionDialog :open="Boolean(describing)" :name="describing || ' '" :platform="describing ? bridge.default_name(bridge.platform_of(describing)) : ''" :default_label="describing ? bridge.default_name(describing) : ''"
      :text="room.descriptions?.[describing] || ''" :label="room.labels?.[describing] || ''" :template="describing ? bridge.description_template(describing) : ''" :saving="describing_saving"
      @update:open="(open) => { if (!open) describing = ''; }" @save="save_description" />
  </section>
</template>

<style scoped>
/* Nothing on this page may widen it past the screen: every grid and flex item can shrink (a long name, model or path
   is cut with an ellipsis inside its own box), and anything still too wide is clipped instead of scrolling sideways. */
.room-overview { min-width: 0; overflow-x: clip; }
.room-overview :is(.member-card, .member-card-facts > div, .member-card-facts dd, .overview-settings > div) { min-width: 0; }
.overview-section { margin-bottom: 22px; }
.overview-section h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--ui-text-highlighted); }
/* The title and its "save as template" button share one line, so the rows below do not move. */
.overview-settings-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.overview-settings-head h3 { margin: 0 !important; }
.overview-settings-head :deep(button) { margin: -4px 0; }
/* One card per member: who it is, three inline aligned facts, then its actions in a footer. */
.member-cards { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.member-card { position: relative; border: 1px solid var(--ui-border); border-radius: 10px; background: var(--ui-bg-elevated); }
.member-card-head { display: flex; align-items: center; gap: 10px; padding: 10px 14px 0; }
.member-card-head :deep(.channel-avatar) { width: 30px; height: 30px; }
.member-card { transition: opacity .18s; }
.away-divider { display: flex; align-items: center; gap: 6px; width: 100%; padding: 8px 0; color: var(--ui-text-toned); font-size: 13px; cursor: pointer; }
.away-divider::after { content: ""; flex: 1; border-top: 1px solid var(--ui-border); }
.member-card.is-away { border-style: dashed; background: color-mix(in srgb, var(--ui-bg-elevated) 30%, transparent); }
.member-card.is-away :is(.member-card-head, .member-card-facts) { opacity: .8; }
.member-card.is-away :deep(.channel-avatar) { filter: grayscale(1); }
.member-card.is-dimmed { opacity: .5; }
.member-card.drop-after { box-shadow: inset 0 -2px 0 var(--channel-accent, var(--ui-primary)); }
.member-card.drop-before { box-shadow: inset 0 2px 0 var(--channel-accent, var(--ui-primary)); }
/* The grip fills the card's left padding from top to bottom, so it is easy to grab. */
.member-card-grip { touch-action: none; position: absolute; top: 0; bottom: 0; left: 0; display: grid; place-items: center; width: 16px; border-radius: 9px 0 0 9px;
  color: var(--ui-text-dimmed); cursor: grab; opacity: 0; transition: opacity .12s, background-color .12s; }
.member-card-grip > * { width: 16px; height: 16px; }
.member-card:hover .member-card-grip, .member-card-grip:focus-visible { opacity: 1; }
.member-card-grip:disabled { cursor: default; }
.member-card:hover .member-card-grip:disabled, .member-card-grip:disabled:focus-visible { opacity: .35; }
.member-card-grip:not(:disabled):hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, currentColor 10%, transparent); }
@media (hover: none) {
  .member-card-grip { opacity: 1; }
  .member-card-grip:disabled { opacity: .35; }
}
.member-card-name { display: grid; flex: 1; min-width: 0; }
.member-card-name strong { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.member-card-host { flex-shrink: 0; }
.member-card-host.is-current { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; padding: 0 8px; color: var(--ui-warning, #e5b54a); font-size: 12px; }
.member-card-host.is-current > [class*="icon"] { width: 16px; height: 16px; }
.member-card-workflow { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; gap: 4px; height: 22px; padding: 0 7px; border: 1px solid var(--ui-border); border-radius: 6px; color: var(--ui-text-muted); font-size: 11px; line-height: 1; white-space: nowrap; }
.member-card-workflow > [class*="icon"] { flex-shrink: 0; width: 13px; height: 13px; }
.member-card-status, .member-card-speed { flex-shrink: 0; white-space: nowrap; }
.member-card-quota { flex-shrink: 0; font-size: 12px; white-space: nowrap; }
.member-card-name small { overflow: hidden; color: var(--ui-text-muted); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.member-card-facts { display: grid; grid-template-columns: minmax(120px, max-content) minmax(0, 1fr) minmax(244px, max-content); gap: 6px 14px; margin: 0; padding: 8px 14px 10px 54px; font-size: 13px; }
.member-card-facts > div { display: flex; align-items: center; gap: 6px; min-width: 0; }
.member-card-facts > .overview-context { grid-column: 1 / -1; }
.member-card-facts dt { flex: none; margin-bottom: 0; color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; }
.member-card-facts dd { display: flex; flex: 1; align-items: center; min-height: 24px; margin: 0; color: var(--ui-text); }
.member-card-facts > .overview-context dd { min-height: 20px; }
.overview-model { gap: 4px; min-width: 0; }
/* An external member's second row: how long it is lent takes the first two columns, its open directories the third. */
.member-card-facts > .overview-span { grid-column: 1 / span 2; }
/* External members that ended, under the cards: one quiet line each, with a way to invite them back. */
.overview-ended { display: flex; flex-direction: column; gap: 4px; margin: 8px 0 0; padding: 0; list-style: none; }
.overview-ended li { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 8px; border: 1px dashed var(--ui-border); border-radius: 8px; opacity: .8; font-size: 12px; }
.overview-ended-name { overflow: hidden; color: var(--ui-text-toned); white-space: nowrap; text-overflow: ellipsis; }
.overview-ended li > :last-child { margin-left: auto; }
.overview-workflow { display: flex; align-items: center; gap: 6px; }
.overview-archive-select { min-width: 96px; }
.overview-destroy { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.overview-model > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.overview-model > button { flex: none; padding: 2px; color: var(--ui-text-muted); }
.overview-model > button :deep(svg), .overview-model > button :deep(.iconify) { width: 12px; height: 12px; }
.overview-model-form { display: flex; flex-direction: column; gap: 12px; }
/* minmax(0, 1fr): a long saved model name is cut inside the select instead of widening the dialog past the screen. */
.overview-model-form label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; color: var(--ui-text-muted); font-size: 12px; }
.overview-model-form p { margin: 0; font-size: 12px; }
.overview-model-speed { display: grid; gap: 6px; color: var(--ui-text-muted); font-size: 12px; }
.overview-model-actions { display: flex; justify-content: flex-end; gap: 8px; }
.overview-muted { color: var(--ui-text-muted); }
.overview-switch { width: max-content; max-width: 100%; }
.overview-switch button { padding: 0 10px; white-space: nowrap; }
.overview-switch button:disabled { cursor: default; }
.overview-switch button:disabled:not([aria-checked="true"]) { opacity: 0.55; }
/* A switch that cannot change here (API, web members, a discussion in progress) stays visible but greyed out. */
.overview-switch.is-locked { opacity: 0.5; }
/* Taking-part actions on the left, the member's place in the room (ending with removal) on the right. */
.member-card-actions { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 16px; padding: 4px 10px; border-top: 1px solid var(--ui-border-muted); }
.member-card-actions > div { display: flex; flex-wrap: wrap; gap: 2px; }
.member-card-more { display: none; }
.overview-address { display: flex; align-items: center; gap: 4px; min-width: 0; }
/* Spans the whole facts row so a long directory path or group read-boundary note is not squeezed into the narrow 项目文件 column. */
.overview-group-note { grid-column: 1 / -1; font-size: 12px; line-height: 17px; }
.overview-outside { grid-column: 1 / -1; display: flex; align-items: center; gap: 4px; min-width: 0; color: var(--ui-warning, #d9a441); font-size: 12px; }
.overview-outside > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.overview-outside > [class*="icon"] { flex-shrink: 0; width: 12px; height: 12px; }
.overview-lock { flex-shrink: 0; width: 12px; height: 12px; color: var(--ui-text-dimmed); }
/* Project directories: a card at the top of the page, shaped like the member cards below. */
.overview-project { padding: 14px 16px 16px; border: 1px solid var(--ui-border); border-radius: 10px; background: var(--ui-bg-elevated); }
.overview-project-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; margin-bottom: 12px; }
.overview-project-head > [class*="icon"] { align-self: center; width: 15px; height: 15px; color: var(--channel-accent); }
.overview-project-head h3 { margin: 0; }
.overview-project-head > span { flex-basis: 100%; font-size: 12px; line-height: 1.5; }
.overview-directories { display: flex; flex-direction: column; gap: 8px; }
/* Matches ProjectDirectoryField's box so the locked main directory reads as the same kind of row, only dimmer. */
.overview-main-box { display: flex; flex: 1; align-items: stretch; min-width: 0; min-height: 32px; border: 1px solid var(--ui-border-muted);
  border-radius: 6px; background: color-mix(in srgb, var(--ui-bg) 55%, transparent); cursor: default; }
.overview-main-prefix { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; width: 49px; border-right: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); }
.overview-main-prefix > [class*="icon"] { width: 13px; height: 13px; }
.overview-main-path { flex: 1; min-width: 0; align-self: center; padding-inline: 10px; overflow: hidden; color: var(--ui-text); font-size: 14px; white-space: nowrap; text-overflow: ellipsis; }
.overview-main-tag { flex-shrink: 0; align-self: center; margin-right: 8px; padding: 1px 6px; border-radius: 4px; background: var(--ui-bg-accented, rgba(255,255,255,.06)); color: var(--ui-text-muted); font-size: 11px; }
.overview-directories-actions { display: flex; justify-content: flex-end; gap: 6px; }
.overview-address code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.overview-local { display: flex; gap: 10px; margin: 0 0 8px; color: var(--ui-text-muted); font-size: 12px; }
.overview-result { margin: 8px 0 0; color: var(--ui-text-muted); font-size: 12px; }
/* Same card as the members above, one setting per row. */
.overview-settings { margin: 0; border: 1px solid var(--ui-border); border-radius: 10px; background: var(--ui-bg-elevated); font-size: 13px; }
.overview-settings > div { display: flex; align-items: baseline; gap: 16px; padding: 12px 16px; }
.overview-settings > div + div { border-top: 1px solid var(--ui-border-muted); }
.overview-settings dt { flex: none; width: 112px; color: var(--ui-text-muted); font-size: 12px; }
.overview-settings dd { flex: 1; min-width: 0; margin: 0; color: var(--ui-text); overflow-wrap: anywhere; }
.overview-relay-limit { display: flex; flex-direction: column; gap: 4px; }
.overview-field-help { color: var(--ui-text-muted); font-size: 12px; line-height: 19px; }
/* Duties: the note, then one row each (kind icon, text with its schedule under it, delete). */
.overview-duties { display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.overview-duties ul { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; font-size: 13px; }
.overview-duties li { display: flex; align-items: center; gap: 8px; min-height: 28px; }
.overview-duties li small { display: block; font-size: 12px; }
.overview-duty-icon { flex: none; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
@media (max-width: 720px) {
  .away-divider { padding: 5px 0; }
  /* A phone shows as much as it can at once (user 2026-11-18, #4568): explanations that repeat the page give way, labels sit
     beside their values, and each card's actions share one line. */
  .overview-phone-hidden { display: none; }
  .overview-section { margin-bottom: 14px; }
  .overview-section h3 { margin-bottom: 6px; }
  .overview-heading { flex-wrap: nowrap; align-items: center; margin-bottom: 8px; }
  .overview-heading h2 { margin-bottom: 0; }
  .overview-heading > button { flex-shrink: 0; }
  .member-cards { gap: 8px; }
  /* The name needs the head row's width on a phone: keep only icons for host/workflow and drop default present/quota text. */
  .member-card-head { gap: 8px; padding: 8px 10px 0; }
  .member-card-head :deep(.channel-avatar) { width: 26px; height: 26px; }
  /* A phone has no hover and narrower left padding, so the grip takes its own place before the avatar. */
  .member-card-grip { position: static; flex-shrink: 0; width: 28px; height: 28px; margin: 0 -6px; border-radius: 4px; opacity: 1; }
  .member-card-grip:disabled, .member-card:hover .member-card-grip:disabled { opacity: .35; }
  .member-card-host :deep([data-slot="label"]), .member-card-workflow [data-slot="label"] { display: none; }
  .member-card-workflow { width: 22px; padding: 0; }
  .member-card-status.is-present, .member-card-quota { display: none; }
  /* 接入 keeps its width and the model takes the rest of the line; a long model name is cut with an ellipsis.
     A Codex card's CLI/App toggle would crowd the model name, so it takes its own row at the end instead. */
  .member-card-facts { grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; padding: 6px 10px; }
  .member-card-facts > div { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .member-card-facts > div:not(.overview-entry, .overview-model-field) { grid-column: 1 / -1; }
  .member-card-facts > .overview-entry.is-switch { grid-column: 1 / -1; order: 2; }
  .member-card-facts > .overview-entry.is-switch + .overview-model-field { grid-column: 1 / -1; }
  .member-card-facts > .overview-outside { order: 3; }
  .member-card-facts dt { flex: none; margin-bottom: 0; }
  .member-card-facts dd { flex: 1; }
  /* The permission switch drops under its label only when the two do not fit on one line (a very narrow phone in English). */
  .member-card-facts > .overview-files { flex-wrap: wrap; }
  .member-card-facts > .overview-files dd { flex: 1 1 auto; }
  .overview-switch button { padding: 0 8px; }
  .overview-group-note, .overview-outside { margin-top: 0; }
  .member-card-actions { flex-wrap: nowrap; align-items: center; gap: 4px; padding: 2px 6px; }
  .member-card-actions > div { flex-wrap: nowrap; }
  .member-card-tool { display: none; }
  .member-card-more { display: inline-flex; }
  .overview-project { padding: 10px; }
  .overview-project-head { margin-bottom: 8px; }
  .overview-directories { gap: 6px; }
  .overview-main-prefix { width: 30px; }
  .overview-main-path { padding-inline: 8px; font-size: 13px; }
  /* A phone gives each setting the full width: its name sits above the value instead of a 112px column beside it. */
  .overview-settings > div { flex-direction: column; align-items: stretch; gap: 2px; padding: 7px 10px; }
  .overview-settings dt { width: auto; }
}
/* A member with a nickname also shows its ID, which AI messages, @ and records use. */
.pb-storage { color: var(--ui-text-dimmed); font-size: 12px; }
.pb-storage summary { cursor: pointer; }
.pb-storage[open] summary { margin-bottom: 8px; }
.pb-storage.is-warning .pb-meter-label b, .pb-storage.is-warning .pb-storage-note { color: light-dark(#9a6700, #e5a50a); }
.pb-storage.is-warning .pb-bar > i { background: #e5a50a; }
.pb-storage.is-error .pb-meter-label b, .pb-storage.is-error .pb-storage-note { color: #f05252; }
.pb-storage.is-error .pb-bar > i { background: #f05252; }
.pb-storage-note { margin: 6px 0 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 17px; }
.pb-storage-unreadable { color: light-dark(#9a6700, #e5a50a); }
.pb-meter-name { min-width: 0; }
.pb-attachments { margin-top: 8px; }
.pb-meter-hint { margin-left: 6px; font-size: 11px; opacity: .8; }
.pb-storage-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
</style>
