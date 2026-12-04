<script setup>
import { format_datetime, calendar_day } from "./timezone.js";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import LoadingOrb from "./loading/LoadingOrb.vue";
import ChannelDiscussion from "./ChannelDiscussion.vue";
import WorkflowSaveControls from "./WorkflowSaveControls.vue";
import TopicPanel from "./TopicPanel.vue";
import WorkspaceDialogs from "./WorkspaceDialogs.vue";
import { active_transfers, resume_transfers } from "./transfers.js";
import ShareDialog from "./ShareDialog.vue";
import SiteDeployDialog from "./SiteDeployDialog.vue";
import ChannelSidebar from "./ChannelSidebar.vue";
import FreeBoard from "./FreeBoard.vue";
import TopicCard from "./TopicCard.vue";
import WorkflowQuickStart from "./WorkflowQuickStart.vue";
import ComposerModeSwitch from "./ComposerModeSwitch.vue";
import DiscussionHistory from "./DiscussionHistory.vue";
import RoomOverview from "./RoomOverview.vue";
import StewardSettings from "./StewardSettings.vue";
import MossRail from "./MossRail.vue";
import MossWindowList, { preload_moss_windows } from "./MossWindowList.vue";
import WorkflowOverview from "./WorkflowOverview.vue";
import { is_moss_room, moss_avatar, moss_running, room_attention, use_moss_scope } from "./moss.js";
import { failure_dismissed, wait_ended } from "./room-seen.js";
import ExecutionTimeline from "./ExecutionTimeline.vue";
import EventLog from "./EventLog.vue";
import ProjectFiles from "./ProjectFiles.vue";
import WorkflowLibrary from "./WorkflowLibrary.vue";
import ExperiencePage from "./ExperiencePage.vue";
import AnalyticsPage from "./AnalyticsPage.vue";
import { use_analytics_page } from "./analytics-state.js";
import RoomFindBar from "./RoomFindBar.vue";
import InvitedRoomPage from "./InvitedRoomPage.vue";
import InvitedRoomRail from "./InvitedRoomRail.vue";
import JoinInvitedDialog from "./JoinInvitedDialog.vue";
import { room_operations, INVITE_AFTER_CREATION_MS, invite_after_creation, seat_options, take_join_fragment, use_invited_rooms } from "./external-members.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import { use_workflow_library } from "./workflow-library.js";
import PrivateChat from "./PrivateChat.vue";
import SchedulerLog from "./SchedulerLog.vue";
import FilePreview from "./FilePreview.vue";
import { file_preview } from "./file-preview.js";
import RoomWelcome from "./RoomWelcome.vue";
import { busy } from "./member-actions.js";
import { t } from "./i18n.js";

const { view, bridge, field, act, is_running } = inject("discussion");
const room = computed(() => view.value.room);
// A share page: one room, read only, with its messages and executions and nothing that would change it.
const share = computed(() => view.value.share);
// On a share page these tabs stay in place, greyed out over sample rows, saying what they hold in a room of one's own.
const SHARE_LOCKED = {
  private: { icon: "i-lucide-message-square", title: t("私聊"), text: t("在自己的房间里，可以单独和某个 AI 私聊，看它这次执行的每一步，不打扰其他成员。分享页不包含私聊。") },
  scheduler: { icon: "i-lucide-zap", title: t("智能调度记录"), text: t("在自己的房间里，这里按时间列出智能调度对每条消息的判断：选了什么、各选项的概率、模型看到的输入。分享页不包含这些记录。") },
  overview: { icon: "i-lucide-sliders-horizontal", title: t("房间设置"), text: t("在自己的房间里，这里管理成员、模型、强度、项目权限和主持人权限。分享页只能阅读。") },
  files: { icon: "i-lucide-files", title: t("项目文件"), text: t("在自己的房间里，这里浏览项目目录、预览成员改动过的文件。分享页不包含项目文件。") },
};
const SHARE_SAMPLE_ROWS = [92, 76, 84, 60, 88, 70, 80, 54];
// The external experts the new-room panel asked for: the room it created adds their seats by itself.
watch(() => [room.value?.id, view.value.launch.room_models], async ([id, models]) => {
  const waiting = invite_after_creation.value;
  if (!id || !waiting) return;
  if (Date.now() - waiting.at > INVITE_AFTER_CREATION_MS) { invite_after_creation.value = null; return; }
  if (waiting.known.includes(id)) return;
  if (waiting.drafts.some((draft) => draft.level === "read") && (models?.room_id !== id || models.loading || !models.project_directory)) return;
  invite_after_creation.value = null;
  const paths = [models?.project_directory, ...(models?.extra_directories || [])];
  try {
    for (const draft of waiting.drafts) await room_operations(bridge).create_invite(id, seat_options(draft, paths));
    await act("refresh");
  } catch (error) { bridge.notify("error", error.message); }
});
const created_label = computed(() => {
  const date = new Date(room.value?.created_at || "");
  if (Number.isNaN(date.getTime())) return "";
  const options = calendar_day(date).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? { month: "long", day: "numeric" } : { year: "numeric", month: "long", day: "numeric" };
  return t("创建于 {date}", { date: format_datetime(date, { ...options, hour: "2-digit", minute: "2-digit", hour12: false }) });
});
// Minutes the room was busy (union of member executions; idle and waiting excluded), from the room view.
const busy_label = computed(() => {
  const seconds = room.value?.busy_seconds;
  if (typeof seconds !== "number") return "";
  const minutes = Math.ceil(seconds / 60);
  return minutes >= 60 ? t("已执行 {hours} 小时 {minutes} 分", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }) : t("已执行 {minutes} 分", { minutes });
});
// The 执行 channel shows the execution waterfall or the room event log.
const TIMELINE_VIEWS = [{ value: "waterfall", label: t("瀑布") }, { value: "events", label: t("事件") }];
const timeline_view = ref("waterfall");
const modal = ref("");
const steward_setup = ref(false);
// Which MOSS window the first page sets up: "" for 主理人, "private" for 私聊 (#17292).
const steward_setup_window = ref("");
// MOSS's three windows (§12.1) are all MOSS pages: 主理人, the private chat every channel comes into, and one per group.
const steward_room = computed(() => is_moss_room(room.value) && !room.value.archived);
// Register MOSS's connection scope before preloading so opening MOSS does not wipe its own preloaded snapshots.
use_moss_scope(view);
// The window list's cards are read before MOSS is first opened, so it does not open on placeholders (#17304).
const moss_rooms = computed(() => share.value ? [] : view.value.rooms.filter((item) => is_moss_room(item) && !item.archived));
watch(() => moss_rooms.value.map((item) => `${item.id}:${item.latest_id}`).join(","), (key) => { if (key) preload_moss_windows(bridge, moss_rooms.value); }, { immediate: true });
const moss_page_title = computed(() => {
  const kind = room.value?.system_kind;
  if (kind === "steward_group") return t("MOSS · {name}", { name: room.value.title || room.value.window?.chat_id || "" });
  return kind === "steward_private" ? t("MOSS · 私信") : t("MOSS · 主理人");
});
// The window list (§12.2) is a column left of the conversation where it fits, else a drawer opened from the header; the
// conversation and right rail keep their place and width whichever window is open.
const MOSS_LIST_MIN_VIEWPORT = 1200;
// 私聊's first page is one of MOSS's windows, so the list stays beside it (#17302); 主理人's first page has no windows yet.
const private_setup = computed(() => steward_setup.value && steward_setup_window.value === "private");
const moss_list_docked = computed(() => (private_setup.value || steward_room.value && !middle_page.value && !steward_setup.value) && viewport_width.value >= MOSS_LIST_MIN_VIEWPORT);
const moss_windows_open = ref(false);
// Where the list does not fit, the top bar's first row is the windows as tabs (#16829): no title, only search beside them,
// and filter, the side panel and 全部窗口 in ⋯. The second row and the messages keep their place and height.
const moss_tabs = computed(() => steward_room.value && !moss_list_docked.value && !middle_page.value);
// The docked list folds to a rail of pictures to give the conversation the width (user #17004); kept per browser.
const MOSS_RAIL_KEY = "discuss-moss-windows-rail";
const moss_list_rail = ref((() => { try { return localStorage.getItem(MOSS_RAIL_KEY) === "1"; } catch { return false; } })());
function toggle_moss_rail() {
  moss_list_rail.value = !moss_list_rail.value;
  try { localStorage.setItem(MOSS_RAIL_KEY, moss_list_rail.value ? "1" : "0"); } catch { /* The choice lasts for this visit only. */ }
}
// Before MOSS has a room there is no state to show: its picture at rest.
const moss_setup = computed(() => moss_avatar(null));
const moss_title = computed(() => moss_avatar(view.value.rooms.find((item) => item.id === room.value?.id) || room.value, moss_running(room.value)));
const discussion_view = ref(null);
const managed_room = ref(null);
const target_folder = ref(null);
const nav_open = ref(false);
const info_open = ref(false);
const summary = field("state-input");
const brief = field("brief-input");
const LAYOUT_KEY = "ai-codiscuss-channel-layout";
const EFFECT_OPTIONS = [{ value: "full", label: t("完整") }, { value: "reduced", label: t("精简") }];
const ROOM_ARCHIVE_OPTIONS = [{ value: "menu", label: t("只在菜单里") }, { value: "hover", label: t("悬停显示") }];
// How readily long answers fold; ChannelDiscussion.vue MESSAGE_FOLD_LEVELS gives each level's heights.
// Text size inside message cards; channel.css maps each value to --card-text-scale.
const CARD_TEXT_OPTIONS = [{ value: "small", label: t("小") }, { value: "medium", label: t("中") }, { value: "large", label: t("大") }];
const FOLD_OPTIONS = [
  { value: "compact", label: t("{count} 屏", { count: 0.5 }) },
  { value: "standard", label: t("{count} 屏", { count: 0.7 }) },
  { value: "loose", label: t("{count} 屏", { count: 1.2 }) },
];
// How much a folded answer keeps; ChannelDiscussion.vue MESSAGE_FOLD_KEEP_SHARES gives each level's share of the screen.
const FOLD_KEEP_OPTIONS = [
  { value: "short", label: t("少") },
  { value: "medium", label: t("中") },
  { value: "long", label: t("多") },
];
const READING_WIDTHS = { narrow: { label: t("窄"), width: 720 }, default: { label: t("默认"), width: 960 }, wide: { label: t("宽"), width: 1240 } };
const RAIL_MIN = 220;
const RAIL_MAX = 440;
const RAIL_DEFAULT = 280;
const RAIL_STEP = 16;
const NAV_MIN = 180;
const NAV_MAX = 400;
const NAV_DEFAULT = 248;
const NAV_STEP = 16;
const CONTENT_MIN = 480;
const RAIL_BREAKPOINT = 1200;
// Resize handles overlap the panel seams (see channel.css), so their grid tracks take no width.
const DIVIDER_WIDTH = 0;
const saved_layout = read_layout();
const reading_width = ref(saved_layout.reading);
const effects = ref(saved_layout.effects);
const fold_level = ref(saved_layout.fold);
const card_text = ref(saved_layout.card_text);
const room_archive = ref(saved_layout.room_archive);
const fold_keep = ref(saved_layout.fold_keep);
provide("fold_level", fold_level);
provide("fold_keep", fold_keep);
provide("card_text", card_text);
const rail_width = ref(saved_layout.rail);
const nav_width = ref(saved_layout.nav);
const viewport_width = ref(typeof window === "undefined" ? NAV_DEFAULT + CONTENT_MIN + DIVIDER_WIDTH : window.innerWidth);
const nav_collapsed = ref(saved_layout.collapsed);
// The expanded brief floats over the messages, so it always starts collapsed instead of covering them.
const brief_collapsed = ref(true);
const rail_collapsed = ref(saved_layout.rail_collapsed);
// A hosted account's instance starts with the right rail folded, until its owner opens or closes it.
const hosted = computed(() => view.value.launch.projects_restricted === true);
watch(hosted, (value) => { if (value && !saved_layout.rail_chosen) rail_collapsed.value = true; }, { immediate: true });
const rail_inline = computed(() => viewport_width.value >= RAIL_BREAKPOINT);
// Below the rail breakpoint the room sidebar opens as a drawer too, instead of squeezing the transcript.
const nav_docked = computed(() => rail_inline.value && !nav_collapsed.value);
// The rail and channel tools stay in place without a room so the layout never jumps; room-only controls are disabled.
// A file preview docked beside the messages takes the rail's place until it closes; the rail's own setting is kept.
const show_rail = computed(() => (invited_page.value || !workflow_page.value && !analytics_page.value && !experience_page.value && !steward_setup.value && view.value.tab === "discussion") && !rail_collapsed.value && !file_preview.dock_width);
const message_tools = computed(() => Boolean(room.value) && view.value.tab === "discussion");
const rail_toggles = computed(() => rail_inline.value && !file_preview.dock_width);
const info_label = computed(() => rail_toggles.value && (invited_page.value || view.value.tab === "discussion") ? (rail_collapsed.value ? t("展开房间概览") : t("收起房间概览")) : steward_room.value ? t("派出的工作") : t("讨论进度"));
const LIVE_EXECUTION = ["dispatched", "started"];
const STATUS_AVATARS = 4;
/** Who is working right now, or why the idle room wants the user; lamp colour always matches the label. */
const work_status = computed(() => {
  // A room shown from its directory entry until its full view arrives: the entry says only whether anyone is working.
  if (room.value && !room.value.free && room.value.running) return { tone: "primary", text: t("执行中"), members: [], title: t("执行中") };
  const working = (room.value?.free?.members || []).filter(busy);
  const state = (member) => member.execution?.stale ? t("等待接入程序续租")
    : member.pending && member.adopt_error && !LIVE_EXECUTION.includes(member.execution?.status) ? t("无法投递")
    : LIVE_EXECUTION.includes(member.execution?.status) ? t("执行中") : t("待投递");
  if (!working.length) {
    const entry = room.value?.free && Object.hasOwn(room.value, "attention")
      ? room.value : (view.value.rooms || []).find((item) => item.id === room.value?.id) || room.value;
    const own = entry && room_attention(entry, false);
    if (room.value?.rounds_waiting_since && room.value.free?.halted_chains?.some((chain) => chain.reason === "budget")
      && !wait_ended(entry)) {
      return { tone: "warning", text: t("在等你"), members: [], title: t("在等你") };
    }
    if ((own?.kind === "awaiting" && !wait_ended(entry)) || own?.kind === "waiting_user") {
      return { tone: "warning", text: own.label, members: [], title: own.label };
    }
    if (own?.kind === "failed" && !failure_dismissed(entry)) {
      return { tone: "error", text: t("执行失败"), members: [], title: t("执行失败") };
    }
    return { tone: "neutral", text: t("空闲"), members: [], title: t("空闲") };
  }
  const waiting_renewal = working.some((member) => member.execution?.stale);
  const has_error = working.some((member) =>
    member.pending && member.adopt_error && !LIVE_EXECUTION.includes(member.execution?.status));
  // Grace-period renewal is amber, matching the card and right rail; red is kept for real delivery errors.
  const tone = has_error ? "error" : waiting_renewal ? "warning" : "primary";
  const text = working.length === 1 ? `${bridge.display_name(working[0].name)} ${state(working[0])}`
    : waiting_renewal ? t("等待接入程序续租") : t("{count} 位执行中", { count: working.length });
  return { tone, text, members: working.slice(0, STATUS_AVATARS), title: working.map((member) => `${bridge.display_name(member.name)} ${state(member)}`).join("\n") };
});
/** Card kinds the transcript filter offers; ChannelDiscussion recognises each value. */
const CARD_FILTERS = [
  { value: "working", label: t("运行中"), icon: "i-lucide-loader" },
  { value: "failed", label: t("失败与报错"), icon: "i-lucide-circle-alert" },
  { value: "stopped", label: t("已停止与撤回"), icon: "i-lucide-circle-stop" },
  { value: "scheduler", label: t("智能调度"), icon: "i-lucide-zap" },
  { value: "arrangement", label: t("主持人安排"), icon: "i-lucide-list-ordered" },
  { value: "changes", label: t("文件变化"), icon: "i-lucide-file-diff" },
];
/** Transcript source filter: any checked source shows (the user, host view, each member); the menu stays open while ticking. */
const source_filter_items = computed(() => {
  const keep_open = (event) => event.preventDefault();
  const toggle_author = (name, checked) => act("filter", { authors: checked ? [...view.value.authors, name] : view.value.authors.filter((item) => item !== name) });
  // Every member is listed, the current host too: "主持人" picks whoever hosted at each point, a name picks that member.
  const members = (room.value?.members || []).map((member) => ({
    type: "checkbox", label: bridge.display_name(member.name), checked: view.value.authors.includes(member.name),
    onUpdateChecked: (checked) => toggle_author(member.name, checked), onSelect: keep_open,
  }));
  const groups = [[
    { type: "checkbox", label: t("用户"), icon: "i-lucide-user", checked: view.value.authors.includes("用户"), onUpdateChecked: (checked) => toggle_author("用户", checked), onSelect: keep_open },
    { type: "checkbox", label: t("主持人"), icon: "i-lucide-crown", checked: view.value.host_only, onUpdateChecked: (checked) => act("filter", { host: checked }), onSelect: keep_open },
  ]];
  // Phones have no search button in the title row (#17101): the find bar opens from here, above the filters.
  if (narrow.value) groups.unshift([{ label: t("搜索消息"), icon: "i-lucide-search", onSelect: () => find_bar.value?.open_bar() }]);
  if (members.length) groups.push([{ type: "label", label: t("成员") }, ...members]);
  groups.push([{ type: "label", label: t("卡片") }, ...CARD_FILTERS.map((kind) => ({
    type: "checkbox", label: kind.label, icon: kind.icon, checked: view.value.card_kinds.includes(kind.value), onSelect: keep_open,
    onUpdateChecked: (checked) => act("filter", { kinds: checked ? [...view.value.card_kinds, kind.value] : view.value.card_kinds.filter((item) => item !== kind.value) }),
  }))]);
  if (!moss_tabs.value) return groups;
  // A narrow MOSS page has no other place for its full window list (#17140); a long press on a window tab opens it too.
  // So its menu opens on every tab (#17150): off the messages tab only search and the filters grey out.
  const filters = message_tools.value ? groups : [[{ type: "label", label: t("请在消息标签使用搜索和筛选") }],
    ...groups.map((group) => group.map((item) => item.type === "label" ? item : { ...item, disabled: true }))];
  return [...filters, [{ label: t("全部窗口"), icon: "i-lucide-layout-list", onSelect: () => { moss_windows_open.value = true; } }]];
});
const find_bar = ref(null);
// On phones the filter menu hugs the screen's right edge: an oversized offset is clamped back by the collision padding.
const narrow_query = window.matchMedia("(max-width: 700px)");
const narrow = ref(narrow_query.matches);
const track_narrow = (event) => { narrow.value = event.matches; };
narrow_query.addEventListener("change", track_narrow);
onBeforeUnmount(() => narrow_query.removeEventListener("change", track_narrow));
const source_filter_content = computed(() => (narrow.value
  ? { align: "end", sideOffset: 4, alignOffset: -1000, collisionPadding: 8 }
  : { align: "end", sideOffset: 4 }));
const show_work_status = computed(() => !middle_page.value && Boolean(room.value) && !room.value.archived);
const brief_preview = computed(() => {
  const template = document.createElement("template");
  template.innerHTML = room.value?.rendered_brief || "";
  return template.content.textContent.replace(/\s+/g, " ").trim();
});
const topbar = ref(null);
// The floating brief does not change the height of the header.
const topbar_height = ref(0);
let topbar_observer = null;
const rail_drag = ref(null);
const nav_drag = ref(null);
const nav_max = computed(() => Math.min(NAV_MAX, Math.max(NAV_MIN, viewport_width.value - CONTENT_MIN - DIVIDER_WIDTH)));
const effective_nav_width = computed(() => Math.min(nav_width.value, nav_max.value));
const layout_style = computed(() => ({
  "--channel-reading-width": `${READING_WIDTHS[reading_width.value].width}px`,
  "--channel-rail-width": `${rail_width.value}px`,
  "--channel-topbar-height": `${topbar_height.value}px`,
  "--channel-main-columns": !nav_docked.value ? "minmax(0, 1fr)" : `${effective_nav_width.value}px ${DIVIDER_WIDTH}px minmax(0, 1fr)`,
  paddingRight: file_preview.dock_width ? `${file_preview.dock_width}px` : "",
}));
const width_options = Object.entries(READING_WIDTHS).map(([value, option]) => ({ value, label: option.label }));
// The message source dialog is portalled too, and matches the cards' width (user 2026-11-20, #5988).
watch(reading_width, (value) => { document.documentElement.style.setProperty("--channel-reading-width", `${READING_WIDTHS[value].width}px`); save_layout(); }, { immediate: true });
// Portalled menus and dialogs sit outside the shell, so the preference marks the document root.
watch(effects, (value) => { document.documentElement.dataset.effects = value; save_layout(); }, { immediate: true });
watch(card_text, (value) => { document.documentElement.dataset.cardText = value; save_layout(); }, { immediate: true });
watch(room_archive, (value) => { document.documentElement.dataset.roomArchive = value; save_layout(); }, { immediate: true });
watch([fold_level, fold_keep], save_layout);
watch(nav_collapsed, save_layout);
watch(rail_collapsed, save_layout);
onMounted(() => window.addEventListener("resize", update_viewport_width));
// Background transfers remembered from before a reload are followed again; ones the page made show as interrupted.
onMounted(() => resume_transfers(bridge));
onBeforeUnmount(() => window.removeEventListener("resize", update_viewport_width));
onMounted(() => document.addEventListener("pointerdown", collapse_brief_outside));
onMounted(() => { for (const type of ["pointerup", "pointercancel"]) document.addEventListener(type, close_drawer_on_touch); });
onBeforeUnmount(() => { for (const type of ["pointerup", "pointercancel"]) document.removeEventListener(type, close_drawer_on_touch); });
onMounted(() => {
  topbar_observer = new ResizeObserver(([entry]) => { topbar_height.value = Math.round(entry.target.offsetHeight); });
  topbar_observer.observe(topbar.value);
});
onBeforeUnmount(() => topbar_observer?.disconnect());
onBeforeUnmount(() => document.removeEventListener("pointerdown", collapse_brief_outside));
// While the room is being created only its message view exists, so the tabs show it and lock the rest.
const selected_tab = computed({ get: () => room.value ? view.value.tab : "discussion", set: (value) => act("tab", value) });
const project_directory = computed(() => view.value.launch.room_models?.room_id === room.value?.id
  ? view.value.launch.room_models?.project_directory || "" : "");
// The main project directory first, then the room's other ones.
// Every publish rebuilds the list; keeping the previous array while its entries match spares ProjectFiles an update.
const project_directories = computed((previous) => {
  const next = project_directory.value ? [project_directory.value, ...(view.value.launch.room_models?.extra_directories || [])] : [];
  return previous?.length === next.length && next.every((directory, index) => Object.is(directory, previous[index])) ? previous : next;
});
/** Room tools keep their positions; files shows a hint until a project directory is saved. */
// MOSS windows leave out 执行, other rooms 调度. On a share page only 消息 and 执行 hold the room; the other tabs open sample pages and are shown dimmed (user 2026-11-22).
const tabs = computed(() => [
  { value: "discussion", label: t("消息"), icon: "i-lucide-messages-square" },
  { value: "private", label: t("私聊"), icon: "i-lucide-message-square", ui: { linkLeadingIcon: "is-private-icon" } },
  { value: "scheduler", label: t("调度"), icon: "i-lucide-zap" },
  { value: "timeline", label: t("执行"), icon: "i-lucide-chart-gantt" },
  { value: "overview", label: t("房间"), icon: "i-lucide-sliders-horizontal" },
  // The file page's transfers still going show as a count on its tab, so they are seen from the other tabs too.
  { value: "files", label: t("文件"), icon: "i-lucide-files", title: project_directory.value || "", ...(active_transfers() ? { badge: active_transfers() } : {}) },
].filter((item) => item.value !== (steward_room.value ? "timeline" : "scheduler"))
  .map((item) => share.value && SHARE_LOCKED[item.value] ? { ...item, ui: { ...item.ui, trigger: "is-share-locked" } } : item));
const creating_tabs = computed(() => tabs.value.map((item) => ({ ...item, disabled: item.value !== "discussion" })));
/** The workflow library belongs to this computer, not a room, so it is not a room tab: the sidebar's 工作流 row opens its
 * page in the middle in place of the room (with no room selected too), first the list, then a chosen workflow's canvas. */
const workflow_library = use_workflow_library();
const { page_open: workflow_page, overview: workflow_overview, draft: workflow_draft, loading: workflow_loading, saved_id: workflow_saved, deleting: workflow_deleting, leaving: workflow_leaving, stacked: workflow_stacked, scope_label: workflow_scope_label, active_scope: workflow_scope, active_project_name: workflow_project_name, writable_roots: workflow_writable_roots } = workflow_library;
// Opening the mobile sidebar drawer should reflect workflows saved via CLI without a full page reload.
watch(nav_open, (open) => { if (open) workflow_library.refresh_list(); });
// An invited room (a room on another computer this computer's AI joined) also fills the middle in place of the room.
const invited_rooms = use_invited_rooms();
const { page_open: invited_page, selected: invited_record } = invited_rooms;
const experience_page = ref(false), experience_target = ref(""), experience_correcting = ref(false);
const experience_restore = ref(null);
let experience_jump = 0;
function open_experience(event) {
  if (share.value || !(view.value.admin?.local || view.value.admin?.logged_in)) return;
  experience_jump += 1;
  workflow_library.close_page(() => {
    nav_open.value = false;
    modal.value = "";
    steward_setup.value = false;
    invited_rooms.close();
    analytics.close();
    experience_page.value = true;
    experience_restore.value = event?.detail?.tab ? { tab: event.detail.tab, scroll: 0 } : null;
    experience_target.value = event?.detail?.id || "";
    experience_correcting.value = Boolean(event?.detail?.edit);
  });
}
onMounted(() => document.addEventListener("discuss:experience", open_experience));
onMounted(() => {
  if (!bridge.experience_notification_link) return;
  watch(() => Boolean(view.value.admin?.local || view.value.admin?.logged_in), ready => {
    if (ready) open_experience();
  }, { immediate: true });
});
onBeforeUnmount(() => document.removeEventListener("discuss:experience", open_experience));
let experience_timer, admission_timer;
function refresh_experience() {
  if (!document.hidden && !share.value && (view.value.admin?.local || view.value.admin?.logged_in))
    bridge.manage_experience().catch(() => {});
}
onMounted(() => {
  experience_timer = setInterval(refresh_experience, 60000);
  admission_timer = setInterval(() => {
    if (view.value.launch.host_experience?.admissions?.some(row => row.status === "checking")) refresh_experience();
  }, 4000);
});
onBeforeUnmount(() => { clearInterval(experience_timer); clearInterval(admission_timer); });
const analytics = use_analytics_page();
const { page_open: analytics_page } = analytics;
const middle_page = computed(() => workflow_page.value || invited_page.value || analytics_page.value || experience_page.value || steward_setup.value);
watch(() => !share.value && Boolean(view.value.admin?.local || view.value.admin?.logged_in), (allowed) => {
  if (!allowed && view.value.admin?.loaded) {
    experience_page.value = false;
    if (analytics_page.value) analytics.close();
  }
});
// The online explanation page hands its link over as #join=…: open the join dialog with it, once.
onMounted(() => { const text = take_join_fragment(); if (text) invited_rooms.start_join(text); });
const workflow_zip = ref(null), workflow_folder = ref(null);
onMounted(() => { workflow_library.inputs.zip = workflow_zip.value; workflow_library.inputs.folder = workflow_folder.value; });
// Retired pages: consensus and discussion history open from the host brief, access moved into the room page.
const MERGED_TABS = { context: "discussion", history: "discussion", access: "overview", workflows: "discussion" };
const free_room = computed(() => !["active", "paused"].includes(room.value?.session?.status));
watch(() => MERGED_TABS[view.value.tab], (merged) => { if (merged) act("tab", merged); }, { immediate: true });
// MOSS windows have no 执行 tab and other rooms no 调度 tab (user #25354, #25356); a hidden tab still open falls back to 消息.
watch(() => room.value && view.value.tab === (steward_room.value ? "timeline" : "scheduler"), (hidden) => { if (hidden) act("tab", "discussion"); }, { immediate: true });
// A room shows the brief bar only while a discussion is running or paused; afterwards the rail opens the consensus dialog.
const show_brief = computed(() => !!room.value && (!free_room.value || ["active", "paused"].includes(room.value.session?.status)));
watch([show_brief, () => room.value?.id, () => view.value.tab], () => { brief_collapsed.value = true; });
const consensus_open = ref(false);
const editing_context = ref(false);
const rendered_state = computed(() => room.value?.state_text ? bridge.render_room_markdown(room.value.state_text) : "");
watch(() => room.value?.id, () => { consensus_open.value = false; editing_context.value = false; });

/** Open consensus and discussion history from the brief, optionally straight into editing. */
function open_consensus(edit = false) { brief_collapsed.value = true; editing_context.value = edit; consensus_open.value = true; }

/** Leave the consensus dialog for another workspace dialog. */
function open_from_consensus(name) { consensus_open.value = false; modal.value = name; }

/** Show an original message above the consensus dialog's evidence links. */
function detail_from_consensus(id) { consensus_open.value = false; open_detail(id); }

/** Save the edited consensus and go back to reading it. */
async function save_consensus() {
  if (await act("save_context")) editing_context.value = false;
}

/** Open management for the exact sidebar item while leaving its draft untouched; archiving needs no dialog, it offers undo. */
function manage_room({ room, action, job }) {
  if (action === "archive") return act("manage_channel", { id: room.id, action, undo: true });
  nav_open.value = false;
  if (action === "share_job_action") return act(action, { op: "open", job });
  if (action === "share_prepare" || action === "share_open") return act(action, room.id);
  managed_room.value = room;
  modal.value = action;
}

/** Open archive management without selecting a channel or changing its draft. */
function open_archives() { nav_open.value = false; modal.value = "archives"; }

/** Switch the room view (leaving the workflow page) and close the mobile navigation. */

/** The sidebar opened the workflow page: close the mobile navigation. */
function open_workflows() { experience_page.value = false; nav_open.value = false; steward_setup.value = false; invited_rooms.close(); analytics.close(); }

/** The sidebar chose an invited room: show it in the middle (leaving the workflow page) and close the mobile navigation. */
function open_invited(id) { nav_open.value = false; workflow_library.close_page(() => { experience_page.value = false; steward_setup.value = false; analytics.close(); invited_rooms.open(id); }); }

/** The sidebar opened the owner analytics page: fill the middle and close the mobile navigation. */
function open_analytics() { nav_open.value = false; workflow_library.close_page(() => { steward_setup.value = false; experience_page.value = false; invited_rooms.close(); analytics.open(); }); }

/** A find result in another room: open that room, then show the result there; a later step replaces an earlier one. */
let find_room_serial = 0;
async function open_find_room({ room_id, anchor_message_id }) {
  const mine = ++find_room_serial;
  if (room.value?.id !== room_id) choose_room(room_id);
  for (let tries = 0; tries < 80 && (room.value?.id !== room_id || view.value.messages_loading); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (mine !== find_room_serial) return;
  }
  if (room.value?.id !== room_id || view.value.tab !== "discussion") return;
  await nextTick();
  if (mine === find_room_serial && room.value?.id === room_id && !middle_page.value && view.value.tab === "discussion" && anchor_message_id != null) show_find_match(anchor_message_id);
}

/** The find bar's current match: show its row in the transcript. */
function show_find_match(id) { discussion_view.value?.show_match(Number(id)); }

/** Select a shared room (leaving the workflow/analytics page) and close the mobile navigation. */
function choose_room(id, from_experience = false) {
  if (!from_experience) experience_jump += 1;
  nav_open.value = false;
  workflow_library.close_page(() => { steward_setup.value = false; experience_page.value = false; invited_rooms.close(); analytics.close(); act("room", id); });
}

const open_room = (event) => { modal.value = ""; info_open.value = false; choose_room(event.detail); };
const open_steward = (event) => { modal.value = ""; choose_room(event.detail); };
function open_settings() {
  nav_open.value = false;
  modal.value = "settings";
}
function open_steward_setup(event) {
  nav_open.value = false;
  steward_setup_window.value = event?.detail === "private" ? "private" : "";
  workflow_library.close_page(() => {
    invited_rooms.close();
    analytics.close();
    modal.value = "";
    info_open.value = false;
    experience_page.value = false;
    steward_setup.value = true;
  });
}
/** 管理 in a room's workflow section: the workflow page on that room's project (the event's detail is the filter). */
function manage_workflows(event) {
  info_open.value = false;
  open_workflows();
  workflow_library.open_overview(event.detail);
}
onMounted(() => {
  document.addEventListener("discuss:open-room", open_room);
  document.addEventListener("discuss:open-steward", open_steward);
  document.addEventListener("discuss:steward-setup", open_steward_setup);
  document.addEventListener("discuss:open-workflows", manage_workflows);
});
onBeforeUnmount(() => {
  document.removeEventListener("discuss:open-room", open_room);
  document.removeEventListener("discuss:open-steward", open_steward);
  document.removeEventListener("discuss:steward-setup", open_steward_setup);
  document.removeEventListener("discuss:open-workflows", manage_workflows);
});

/** From the analytics page: open a room and show the message that asked for one run, once that room is on screen. */
async function open_room_message({ room_id, message_id }) {
  choose_room(room_id);
  // Switching rooms is asynchronous; wait (bounded) until this room is the one shown before locating the message.
  for (let tries = 0; tries < 50 && room.value?.id !== room_id; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (room.value?.id !== room_id) return;
  await nextTick();
  if (!middle_page.value && room.value?.id === room_id && view.value.tab === "discussion") open_detail(message_id);
}

/** A `#123` from another room was opened in its own room: where reading was, so the transcript's pill leads back. */
const room_return = ref(null);
// Up to 15 s for the other room's first messages on a slow phone network.
const ROOM_SHOWN_TRIES = 150;
watch(() => room.value?.id, (id) => { if (room_return.value && id && id !== room_return.value.target) room_return.value = null; });
/** Wait (bounded) until the switched-to room is shown with its first messages read: locating an older one needs that history. */
async function room_shown(room_id) {
  const ready = () => room.value?.id === room_id && !view.value.messages_loading && !view.value.opening;
  for (let tries = 0; tries < ROOM_SHOWN_TRIES && !ready(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!ready()) return false;
  await nextTick();
  return true;
}
async function open_experience_source({ room_id, message_id }, restore) {
  const jump = ++experience_jump;
  try {
    const source = await bridge.request(`/api/rooms/${room_id}/messages/${message_id}`);
    if (jump !== experience_jump || !experience_page.value) return;
    if (source.withdrawn) {
      bridge.notify("warning", t('无法定位 #{value1}：消息已撤回', { value1: message_id }));
      return;
    }
  } catch (error) {
    if (jump === experience_jump && experience_page.value) bridge.notify("warning", t('无法定位 #{value1}：{value2}', { value1: message_id, value2: error.message }));
    return;
  }
  room_return.value = { title: t("经验"), target: room_id, experience: restore };
  choose_room(room_id, true);
  const shown = await room_shown(room_id);
  if (jump !== experience_jump || !room_return.value || middle_page.value || room.value?.id !== room_id || view.value.tab !== "discussion") return;
  if (shown) {
    discussion_view.value?.peek_message(Number(message_id), null, { way_back: false });
  } else {
    bridge.notify("warning", t('房间还没加载完，未能定位 #{id}', { id: message_id }));
  }
}
function restore_experience(restore) {
  experience_target.value = "";
  experience_correcting.value = false;
  experience_restore.value = restore;
  experience_page.value = true;
}
/** Follow a `#123` into the room that holds it; a chain of such jumps keeps the first room as the way back. */
async function open_quoted_message({ room_id, message_id, from }) {
  const origin = room_return.value && room_return.value.target === from.room_id ? room_return.value : from;
  // Back into the room the chain started from: there is no other room to return to.
  room_return.value = origin.room_id === room_id ? null : { ...origin, target: room_id };
  if (view.value.tab !== "discussion") act("tab", "discussion");
  choose_room(room_id);
  const shown = await room_shown(room_id);
  if (middle_page.value || room.value?.id !== room_id || view.value.tab !== "discussion") return;
  if (shown) discussion_view.value?.peek_message(Number(message_id), null, { way_back: false });
  else bridge.notify("warning", t('房间还没加载完，未能定位 #{id}', { id: message_id }));
}
/** Back to the room, its filter, reading place and tab before the jump. */
async function return_to_room() {
  const origin = room_return.value;
  room_return.value = null;
  if (!origin) return;
  if (origin.experience) { restore_experience(origin.experience); return; }
  choose_room(origin.room_id);
  if (!await room_shown(origin.room_id)) {
    if (room.value?.id === origin.room_id) bridge.notify("warning", t('房间还没加载完，未能回到原位置'));
    return;
  }
  const filter = origin.filter;
  if (filter && (filter.query || filter.mention || filter.host || filter.authors.length || filter.kinds.length)) {
    await act("filter", filter);
    await nextTick();
  }
  // The anchor belongs to that room's (filtered) view: show it there without clearing the filter.
  if (!origin.tail && typeof origin.anchor === "number") discussion_view.value?.show_match(origin.anchor);
  origin.back_to_tab?.();
}
/** Show a message in place in the transcript for a moment; the transcript offers a way back to where reading (and the tab) was. */
function open_detail(id) {
  info_open.value = false;
  discussion_view.value?.peek_message(Number(id), view.value.tab);
}
/** Jump the transcript to one member's latest message or ongoing work card. */
async function locate_member(name, { close_drawer = false } = {}) {
  if (close_drawer) info_open.value = false;
  if (view.value.tab !== "discussion") {
    await act("tab", "discussion");
    await nextTick();
  }
  discussion_view.value?.locate_member(name);
}
/** A `#123` written in the brief or consensus opens message 123's original text through `open`. */
function open_message_ref(event, open) {
  const reference = event.target.closest("[data-message-ref]");
  if (reference) open(Number(reference.dataset.messageRef));
}

// The title of the room being created from the panel, shown in the header until the room opens.
const creating_title = computed(() => view.value.creating_room?.opened ? view.value.creating_room.title : "");
/** The room being created, shaped like a room from what the new-room panel already knows. */
const creating_preview = computed(() => {
  const creating = view.value.creating_room;
  if (!creating?.opened) return null;
  const members = Object.entries(creating.experts || {}).map(([name, mode]) => ({ name, access: mode === "manual" ? "manual" : "runner", adapter: view.value.launch.profiles?.[name]?.adapter }));
  const host = members.find((member) => member.name === creating.host);
  const host_name = host ? bridge.display_name(host.name) : "";
  // These lines read as they will in the finished room, so opening it changes the state and nothing around it.
  const recipient = members.length === 1 ? t('发给 {value1}', { value1: bridge.display_name(members[0].name) })
    : host ? t('发给主持人 {value1}；@ 其他成员让它们发言', { value1: host_name }) : t('未 @ 任何成员：只作留言，不会唤醒 AI');
  const detail = host ? t('消息默认交给 {value1}；@ 其他成员让它们发言', { value1: host_name }) : t('没有主持人：消息只作留言');
  return { ...creating, members, host_name, recipient, detail, can_start: host?.access === "runner" && view.value.launch.available };
});
// The workflows the finished room will offer: the form's project workflows, then the global ones.
const creating_workflows = computed(() => [...(view.value.launch.project_workflows || []).map((item) => ({ scope: "project", ...item })),
  ...(view.value.launch.workflows || []).map((item) => ({ scope: "global", ...item }))]);
// The composer's broadcast switch is there once speech is set up; the placeholder keeps the same row of buttons.
const stored_flag = (key) => { try { return localStorage.getItem(key) === "1"; } catch { return false; } };
const creating_speech_ready = stored_flag("ai-codiscuss-speech-ready");
const creating_voice_input_ready = stored_flag("ai-codiscuss-voice-input-ready");

/** Open the shared creation form from either navigation surface. */
function create_channel(folder = null) {
  if (workflow_page.value) { workflow_library.close_page(() => create_channel(folder)); return; }
  nav_open.value = false;
  bridge.reset_create_form(folder); target_folder.value = folder; modal.value = "create";
}
// 新建房间并启用 on the 工作流 page: leave the page (asking about unsaved changes), then open the panel with the workflow chosen.
watch(workflow_library.start_request, (target) => {
  if (!target) return;
  workflow_library.start_request.value = null;
  workflow_library.close_page(() => { create_channel(null); workflow_library.create_start.value = target; });
});
// Leave an invited room or analytics page only once a new room is actually submitted, not when opening the dialog and cancelling.
watch(() => view.value.creating_room?.opened, (opened) => { if (opened) { experience_page.value = false; steward_setup.value = false; invited_rooms.close(); analytics.close(); } });

/** Open folder creation after closing the mobile directory. */
function create_folder() { target_folder.value = null; nav_open.value = false; modal.value = "folder"; }

/** Open the folder name and project paths editor without changing the active conversation. */
function edit_folder(folder) { target_folder.value = folder; nav_open.value = false; modal.value = "rename-folder"; }

/** Confirm removal of a grouping without selecting or deleting a conversation. */
function remove_folder(folder) { target_folder.value = folder; nav_open.value = false; modal.value = "delete-folder"; }

/** Confirm archiving every active room filed in one folder. */
function archive_folder(folder) { target_folder.value = folder; nav_open.value = false; modal.value = "archive-folder"; }

/** Restore only supported conversation and sidebar dimensions. */
function read_layout() {
  try {
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {};
    return {
      reading: Object.hasOwn(READING_WIDTHS, saved.reading) ? saved.reading : "default",
      effects: saved.effects === "reduced" ? "reduced" : "full",
      fold: FOLD_OPTIONS.some((option) => option.value === saved.fold) ? saved.fold : "loose",
      fold_keep: FOLD_KEEP_OPTIONS.some((option) => option.value === saved.fold_keep) ? saved.fold_keep : "medium",
      card_text: CARD_TEXT_OPTIONS.some((option) => option.value === saved.card_text) ? saved.card_text : "medium",
      room_archive: saved.room_archive === "hover" ? "hover" : "menu",
      rail: Number.isFinite(saved.rail) ? Math.min(RAIL_MAX, Math.max(RAIL_MIN, saved.rail)) : RAIL_DEFAULT,
      nav: Number.isFinite(saved.nav) ? Math.min(NAV_MAX, Math.max(NAV_MIN, saved.nav)) : default_nav_width(),
      collapsed: saved.collapsed === true,
      brief_collapsed: saved.brief_collapsed === true,
      rail_collapsed: saved.rail_collapsed === true,
      rail_chosen: typeof saved.rail_collapsed === "boolean",
    };
  } catch { return { reading: "default", effects: "full", fold: "loose", fold_keep: "medium", card_text: "medium", room_archive: "menu", rail: RAIL_DEFAULT, nav: default_nav_width(), collapsed: false, brief_collapsed: false, rail_collapsed: false, rail_chosen: false }; }
}

/** Preserve the existing responsive navigation width on first use. */
function default_nav_width() {
  if (typeof window === "undefined") return NAV_DEFAULT;
  if (window.matchMedia?.("(pointer: coarse)").matches) return 320;
  return window.innerWidth >= 1900 ? 280 : window.innerWidth <= 980 ? 220 : NAV_DEFAULT;
}

/** Keep layout preferences local without blocking adjustments when storage is unavailable. */
function save_layout() {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ reading: reading_width.value, effects: effects.value, fold: fold_level.value, fold_keep: fold_keep.value, card_text: card_text.value, room_archive: room_archive.value, rail: rail_width.value, nav: nav_width.value, collapsed: nav_collapsed.value, brief_collapsed: brief_collapsed.value, rail_collapsed: rail_collapsed.value })); }
  catch { /* The current page can still use the selected layout. */ }
}


/** Toggle the inline overview rail on wide discussion views; otherwise open channel details. */
function toggle_info() {
  if (rail_toggles.value && (invited_page.value || view.value.tab === "discussion")) rail_collapsed.value = !rail_collapsed.value;
  else info_open.value = true;
}

/** Keep the resizable layout within the current viewport. */
function update_viewport_width() { viewport_width.value = window.innerWidth; }

/** Toggle the floating host brief; the bar keeps its height so the messages never move. */
function toggle_brief() { brief_collapsed.value = !brief_collapsed.value; }

/** Close the floating brief when the pointer lands anywhere outside it. */
function collapse_brief_outside(event) {
  if (!brief_collapsed.value && !event.target.closest?.(".channel-host-brief")) brief_collapsed.value = true;
}

/** A touch on a drawer's overlay closes it, even when a slight slide stops the browser from firing the click the drawer waits for. */
function close_drawer_on_touch(event) {
  if (event.pointerType !== "touch" || !event.target.closest?.(".channel-drawer-overlay")) return;
  nav_open.value = false;
  info_open.value = false;
}

/** The floating file button stays usable over the progress drawer, so pressing it does not close the drawer. */
function keep_drawer_for_file_float(event) {
  if (event.detail.originalEvent.target?.closest?.(".file-float")) event.preventDefault();
}
// Marks the open drawer for channel.css, which lets the floating file button take pointer events through it. A
// `body:has(.progress-drawer)` rule did this before, but it restyled the whole page on every DOM change (~170ms per change
// in a 600-card room).
watch(info_open, (open) => document.body.classList.toggle("progress-drawer-open", open), { immediate: true });
onBeforeUnmount(() => document.body.classList.remove("progress-drawer-open"));

/** Capture the divider so dragging continues outside its narrow hit area. */
function start_rail_resize(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.focus();
  rail_drag.value = { pointer: event.pointerId, x: event.clientX, width: rail_width.value };
  event.currentTarget.setPointerCapture(event.pointerId);
}

/** Grow the right sidebar as its left divider moves left. */
function resize_rail(event) {
  if (rail_drag.value?.pointer !== event.pointerId) return;
  rail_width.value = Math.round(Math.min(RAIL_MAX, Math.max(RAIL_MIN, rail_drag.value.width + rail_drag.value.x - event.clientX)));
}

/** Persist the final size and release the active pointer. */
function finish_rail_resize(event) {
  if (rail_drag.value?.pointer !== event.pointerId) return;
  rail_drag.value = null;
  if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  save_layout();
}

/** Offer the same sidebar adjustment with arrow, Home and End keys. */
function resize_rail_by_key(event) {
  const widths = { ArrowLeft: rail_width.value + RAIL_STEP, ArrowRight: rail_width.value - RAIL_STEP, Home: RAIL_MIN, End: RAIL_MAX };
  if (!Object.hasOwn(widths, event.key)) return;
  event.preventDefault();
  rail_width.value = Math.min(RAIL_MAX, Math.max(RAIL_MIN, widths[event.key]));
  save_layout();
}

/** Capture the left divider so the channel navigation width can be dragged. */
function start_nav_resize(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.focus();
  nav_drag.value = { pointer: event.pointerId, x: event.clientX, width: effective_nav_width.value };
  event.currentTarget.setPointerCapture(event.pointerId);
}

/** Grow the navigation as its right divider moves right. */
function resize_nav(event) {
  if (nav_drag.value?.pointer !== event.pointerId) return;
  nav_width.value = Math.round(Math.min(nav_max.value, Math.max(NAV_MIN, nav_drag.value.width + event.clientX - nav_drag.value.x)));
}

/** Save the chosen navigation width and release the active pointer. */
function finish_nav_resize(event) {
  if (nav_drag.value?.pointer !== event.pointerId) return;
  nav_drag.value = null;
  if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  save_layout();
}

/** Adjust the navigation with arrow, Home and End keys. */
function resize_nav_by_key(event) {
  const widths = { ArrowLeft: effective_nav_width.value - NAV_STEP, ArrowRight: effective_nav_width.value + NAV_STEP, Home: NAV_MIN, End: nav_max.value };
  if (!Object.hasOwn(widths, event.key)) return;
  event.preventDefault();
  nav_width.value = Math.min(nav_max.value, Math.max(NAV_MIN, widths[event.key]));
  save_layout();
}
</script>

<template>
  <div class="channel-shell" :class="{ 'channel-share': share, 'channel-resizing': rail_drag || nav_drag, 'channel-nav-collapsed': !nav_docked, 'channel-has-rail': show_rail }" :style="layout_style">
    <ChannelSidebar v-if="nav_docked"  :steward-setup="steward_setup" :inert="share ? true : undefined" @select="choose_room" @manage="manage_room" @create="create_channel" @create-folder="create_folder" @manage-folder="edit_folder" @delete-folder="remove_folder" @archive-folder="archive_folder" @archives="open_archives" @destructions="nav_open = false; modal = 'destructions'" @workflows="open_workflows" @invited="open_invited" :experience-open="experience_page" @experience="open_experience" @analytics="open_analytics" @settings="open_settings" />
    <div v-if="nav_docked" class="channel-nav-resizer" role="separator" tabindex="0" :aria-label="t('调整房间栏宽度')" aria-orientation="vertical" aria-controls="channel-sidebar" :aria-valuemin="NAV_MIN" :aria-valuemax="nav_max" :aria-valuenow="effective_nav_width" :aria-valuetext="t('{count} 像素', { count: effective_nav_width })" :title="t('拖动调整房间栏宽度，也可使用方向键')" @pointerdown="start_nav_resize" @pointermove="resize_nav" @pointerup="finish_nav_resize" @pointercancel="finish_nav_resize" @lostpointercapture="finish_nav_resize" @keydown="resize_nav_by_key"></div>

    <main class="channel-main" :class="{ 'has-moss-windows': moss_list_docked, 'is-moss-rail': moss_list_docked && moss_list_rail }">
      <aside v-if="moss_list_docked" class="channel-moss-windows"><MossWindowList :rail="moss_list_rail" :setup="steward_setup ? steward_setup_window || 'main' : ''" @toggle="toggle_moss_rail" @open-room="choose_room" @notify-settings="open_settings()" /></aside>
      <div ref="topbar" class="channel-topbar" :class="{ 'is-overlay': !middle_page && (room || creating_preview) && view.tab === 'discussion' }">
        <header class="channel-header">
          <UTooltip v-if="rail_inline" :text="nav_collapsed ? t('展开房间栏') : t('收起房间栏')"><UButton icon="i-lucide-panel-left" color="neutral" variant="ghost" size="sm" class="channel-desktop-nav channel-icon-button channel-panel-toggle" :aria-label="nav_collapsed ? t('展开房间栏') : t('收起房间栏')" :aria-expanded="!nav_collapsed" aria-controls="channel-sidebar" @click="nav_collapsed = !nav_collapsed" /></UTooltip>
          <UButton v-else icon="i-lucide-panel-left" color="neutral" variant="ghost" size="sm" class="channel-mobile-nav channel-icon-button channel-panel-toggle" :aria-label="t('打开房间导航')" :aria-expanded="nav_open" @click="nav_open = true" />
          <template v-if="workflow_page && workflow_overview">
            <span class="channel-title-icon"><UIcon name="i-lucide-network" /></span>
            <div class="channel-title"><div class="channel-title-copy"><h1>{{ t("工作流") }}</h1></div></div>
          </template>
          <template v-else-if="workflow_page">
            <!-- From a canvas back to the list of workflows, where the page opens (#15672). -->
            <UButton icon="i-lucide-arrow-left" :label="workflow_stacked ? undefined : t('返回工作流')" :aria-label="t('返回工作流')" :title="t('返回工作流')" size="sm" color="neutral" variant="ghost" class="channel-workflow-back" @click="workflow_library.back_to_overview()" />
            <div class="channel-title"><div class="channel-title-copy"><h1 v-if="!workflow_draft">{{ t("工作流") }}</h1><h1 v-else>
              <input v-model="workflow_draft.label" class="channel-title-input" :maxlength="32" :placeholder="t('未命名工作流')" :aria-label="t('工作流名称')" :title="t('点击改名')"
                :style="{ width: `calc(${Math.max(5, Math.min(16, (workflow_draft.label || '').length + 1))}em + 14px)` }" @keydown.enter="$event.target.blur()" /></h1></div></div>
            <span v-if="workflow_draft" class="channel-header-context">{{ t("工作流") }}<span>·</span>{{ workflow_saved ? t('{count} 位成员', { count: workflow_draft.agents?.length || 0 }) : t('未保存') }}<template v-if="workflow_stacked && (workflow_saved || !workflow_writable_roots.length)"><span>·</span><bdi class="channel-header-scope" :title="workflow_scope === 'project' ? t('项目工作流：{name}', { name: workflow_project_name || t('当前项目') }) : t('全局工作流：本账号所有房间可用')">{{ workflow_scope_label }}</bdi></template></span>
          </template>
          <template v-else-if="invited_page">
            <span class="channel-title-icon"><UIcon name="i-lucide-monitor-smartphone" /></span>
            <div class="channel-title"><div class="channel-title-copy"><h1 :title="invited_record?.room_title">{{ invited_record?.room_title || invited_rooms.pending_join.value?.room_title || t('外部房间') }}</h1></div></div>
            <span class="channel-header-context">{{ t("外部房间") }}<template v-if="invited_record?.machine_name"><span>·</span>{{ invited_record.machine_name }}</template></span>
          </template>
          <template v-else-if="experience_page"><span class="channel-title-icon"><UIcon name="i-lucide-book-open" /></span><div class="channel-title"><h1>{{ t("经验") }}</h1></div></template>
          <template v-else-if="analytics_page">
            <span class="channel-title-icon"><UIcon name="i-lucide-bar-chart-3" /></span>
            <div class="channel-title"><div class="channel-title-copy"><h1>{{ t("统计") }}</h1></div></div>
            <span class="channel-header-context">{{ t("全房间行为分析") }}</span>
          </template>
          <template v-else-if="steward_setup">
            <span class="channel-title-icon"><img class="channel-moss-title" :src="moss_setup.src" alt="" /></span>
            <div class="channel-title"><div class="channel-title-copy"><h1>{{ private_setup ? t("MOSS · 私信") : t("MOSS") }}</h1></div></div>
          </template>
          <div v-else-if="moss_tabs" class="channel-moss-tabs"><MossWindowList tabs @open-room="choose_room" @notify-settings="open_settings()" @all="moss_windows_open = true" /></div>
          <template v-else>
            <div class="channel-title-icon">
              <img v-if="room?.system_kind?.startsWith('steward')" class="channel-moss-title moss-avatar" :class="`is-${moss_title.state}`" :src="moss_title.src" :title="moss_title.title" :alt="moss_title.title" />
              <LoadingOrb v-else-if="creating_preview || (view.messages_loading && !view.messages?.length)" state="working" :size="20" inline class="channel-title-orb" aria-hidden="true" />
              <UIcon v-else name="i-lucide-hash" />
            </div>
            <div class="channel-title"><div class="channel-title-copy"><h1 :title="room?.system_kind?.startsWith('steward') ? moss_page_title : room?.title || creating_title">{{ room?.system_kind?.startsWith('steward') ? moss_page_title : room?.title || creating_title || t('共议') }}</h1></div><UBadge v-if="room?.archived" color="neutral" variant="subtle" size="sm">{{ t("已存档") }}</UBadge></div>
          </template>
          <span v-if="room && !middle_page && !steward_room" class="channel-header-context">{{ tabs.find((item) => item.value === view.tab)?.label }}<span>·</span>{{ t("{count} 条记录", { count: room.message_count }) }}<template v-if="created_label"><span>·</span><time :datetime="room.created_at" :title="format_datetime(room.created_at, { hour12: false })">{{ created_label }}</time></template><template v-if="busy_label"><span>·</span><span :title="t('房间忙碌的累计时间：成员执行时段合并计算，不含空闲与等待')">{{ busy_label }}</span></template></span>
          <span v-else-if="creating_preview && !middle_page" class="channel-header-context">{{ t("消息") }}<span>·</span>{{ t("正在创建") }}</span>
          <div class="channel-header-actions">
            <span v-if="show_work_status && !moss_tabs" class="channel-work-status" :class="`is-${work_status.tone}`" :title="work_status.title">
              <span v-if="work_status.members.length" class="channel-work-avatars"><UAvatar v-for="member in work_status.members" :key="member.id" :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="2xs" class="channel-avatar" :class="bridge.identities[member.name]?.style" /></span>
              <span class="pb-dot"></span><span class="channel-work-text" role="status">{{ work_status.text }}</span>
            </span>
            <RoomFindBar v-if="!share && !middle_page" ref="find_bar" :room-id="room?.id || ''" :disabled="!message_tools" @locate="show_find_match" @open-room="open_find_room" />
            <!-- Not modal: a modal menu blocks taps outside it, so on phones the filter icon could not close it again (user 2026-11-25, #10412). -->
            <!-- A narrow MOSS page uses these same buttons, its side panel (派出的工作) behind the rail toggle (#17140). -->
            <span v-if="!share && !middle_page" class="inline-flex" :title="message_tools || moss_tabs ? t('筛选消息与卡片') : t('请在消息标签使用搜索和筛选')"><UDropdownMenu :modal="false" :items="source_filter_items" :disabled="!message_tools && !moss_tabs" :content="source_filter_content" :ui="{ content: 'channel-menu channel-source-menu' }"><UButton icon="i-lucide-list-filter" :variant="view.source_filter || narrow && find_bar?.active ? 'soft' : 'ghost'" color="neutral" size="sm" class="channel-icon-button channel-source-filter" :aria-pressed="view.source_filter" :aria-label="t('筛选消息与卡片')" :disabled="!message_tools && !moss_tabs" /></UDropdownMenu></span>
            <!-- 保存归属 and 保存 act on the whole workflow, so on a desktop they sit here, before the SKILL.md toggle (#16186). -->
            <WorkflowSaveControls v-if="workflow_page && !workflow_overview && !workflow_stacked && (workflow_draft || workflow_loading)" />
          </div>
          <UTooltip v-if="!workflow_page && !analytics_page && !experience_page && !steward_setup" :text="info_label"><UButton icon="i-lucide-panel-right" color="neutral" variant="ghost" size="sm" class="channel-icon-button channel-panel-toggle channel-info-button" :aria-label="info_label" :disabled="!room && !invited_page && !(rail_inline && view.tab === 'discussion')" :aria-expanded="rail_toggles && (invited_page || view.tab === 'discussion') ? show_rail : info_open" @click="toggle_info" /></UTooltip>
        </header>
        <div v-if="(room || creating_preview) && !middle_page" class="channel-tabbar">
          <UTabs v-model="selected_tab" :items="room ? tabs : creating_tabs" :content="false" variant="pill" color="neutral" size="sm" class="channel-tabs" :aria-label="t('房间视图')" />
        </div>
        <!-- Only while there is a brief (a discussion runs or paused): an always-on empty row was a placeholder with nothing
             in it (#16043). Starting or ending a discussion is the user's own change of mode, so the row may come and go. -->
        <section v-if="room && !middle_page && !steward_room && show_brief" class="channel-host-brief" :aria-label="t('主持简报')">
          <div class="channel-brief-inner">
            <div class="channel-brief-heading">
              <button type="button" class="channel-brief-toggle" :disabled="!show_brief" :title="show_brief ? undefined : t('暂无主持简报')" :aria-label="brief_collapsed ? t('展开主持简报') : t('收起主持简报')" :aria-expanded="!brief_collapsed" aria-controls="channel-brief-content" @click="toggle_brief"><UIcon :name="brief_collapsed ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" /><strong>{{ t("主持简报") }}</strong><span class="channel-brief-preview">{{ show_brief ? brief_preview : t("暂无主持简报") }}</span></button>
            </div>
            <div v-show="show_brief && !brief_collapsed" id="channel-brief-content" class="channel-brief-content">
              <div class="channel-brief-text markdown-body" @click="open_message_ref($event, open_detail)" v-html="room.rendered_brief"></div>
              <div class="channel-brief-footer"><span v-if="!free_room" class="channel-brief-status">{{ bridge.progress_speaker(room) }}</span><small>{{ bridge.brief_meta(room, format_datetime) }}</small></div>
              <div class="channel-brief-actions"><UButton :label="t('详细共识与讨论记录')" color="neutral" variant="link" size="xs" @click="open_consensus()" /><UButton v-if="!share" :label="t('编辑')" color="neutral" variant="link" size="xs" @click="open_consensus(true)" /></div>
            </div>
          </div>
        </section>
      </div>
      <div v-if="workflow_page && workflow_overview" class="channel-body"><div class="channel-content"><WorkflowOverview /></div></div>
      <div v-else-if="workflow_page" class="channel-body channel-workflow-body"><WorkflowLibrary /></div>
      <div v-else-if="invited_page" class="channel-body"><div class="channel-content"><InvitedRoomPage /></div></div>
      <div v-else-if="experience_page" class="channel-body"><div class="channel-content"><ExperiencePage @source="open_experience_source" :key="view.file_cache_scope" :target="experience_target" :correcting="experience_correcting" :restore="experience_restore" /></div></div>
      <div v-else-if="analytics_page" class="channel-body"><div class="channel-content"><AnalyticsPage @open-room="choose_room" @open-message="open_room_message" /></div></div>
      <!-- MOSS's first page, in the look of its conversation: its picture and one line in the middle, then the choice (#15610). -->
      <div v-if="steward_setup" class="channel-body"><div class="channel-content"><div class="steward-setup-page">
        <img class="steward-setup-avatar" :src="moss_setup.src" alt="" />
        <template v-if="steward_setup_window === 'private'">
          <h2>{{ t("先给私信选一个软件") }}</h2>
          <p>{{ t("微信、QQ 里发给 MOSS 的私信都在这里，由你选的软件回复。") }}</p>
        </template>
        <template v-else>
        <h2>{{ t("先给 MOSS 选一个软件") }}</h2>
        <p>{{ t("MOSS 用你选的 AI 软件工作。选好后点“开始对话”。") }}</p>
        <!-- What MOSS does, under the heading it explains; this page has no right column (#15685). -->
        <ul class="steward-setup-can">
          <li><UIcon name="i-lucide-layout-list" />{{ t("告诉你各房间现在怎么样、哪里在等你。") }}</li>
          <li><UIcon name="i-lucide-wrench" />{{ t("直接办平台的事：安装、部署、配置、排障。") }}</li>
          <li><UIcon name="i-lucide-send" />{{ t("项目上的事，开房间交给其他 AI，做完回来向你汇报。") }}</li>
        </ul>
        </template>
        <StewardSettings choosing :key="steward_setup_window" :window="steward_setup_window" />
      </div></div></div>
      <div v-else-if="room" v-show="!middle_page" class="channel-body" :class="{ 'channel-body-discussion': view.tab === 'discussion', 'is-moss': steward_room }">
        <div class="channel-content">
        <ChannelDiscussion ref="discussion_view" v-show="view.tab === 'discussion'" :room-return="room_return && room?.id === room_return.target ? room_return : null" @detail="open_detail" @edit="modal = 'edit'" @open-room-message="open_quoted_message" @return-room="return_to_room" @dismiss-room-return="room_return = null" />
        <div v-if="share && SHARE_LOCKED[view.tab]" class="content-page channel-share-locked" role="tabpanel" :aria-label="SHARE_LOCKED[view.tab].title">
          <div class="channel-share-locked-sample" aria-hidden="true"><div v-for="row in SHARE_SAMPLE_ROWS" :key="row" class="channel-share-locked-row" :style="{ width: `${row}%` }"></div></div>
          <div class="channel-share-locked-note"><UIcon :name="SHARE_LOCKED[view.tab].icon" /><h2>{{ SHARE_LOCKED[view.tab].title }}</h2><p>{{ SHARE_LOCKED[view.tab].text }}</p>
            <UButton :to="share.home" target="_blank" rel="noopener noreferrer" icon="i-lucide-sparkles" :label="t('用自己的 AI 开一个房间')" color="primary" /></div>
        </div>
        <div v-else-if="view.tab === 'overview'" v-keep-reading class="content-page merged-page" role="tabpanel" :aria-label="t('房间')">
          <RoomOverview />
          <TopicPanel v-if="!free_room" section="access" @open="modal = $event" @detail="open_detail" />
        </div>
        <div v-if="view.tab === 'timeline'" v-keep-reading class="content-page merged-page" role="tabpanel" :aria-label="t('执行')">
          <div v-if="!share" class="timeline-switch" role="group" :aria-label="t('执行视图')">
            <UButton v-for="option in TIMELINE_VIEWS" :key="option.value" :label="option.label" size="xs" color="neutral"
              :variant="timeline_view === option.value ? 'soft' : 'ghost'" :aria-pressed="timeline_view === option.value" @click="timeline_view = option.value" />
          </div>
          <ExecutionTimeline v-if="timeline_view === 'waterfall'" @detail="open_detail" />
          <EventLog v-else @detail="open_detail" />
        </div>
        <div v-if="view.tab === 'files' && !share" v-keep-reading class="content-page" role="tabpanel" :aria-label="t('文件')">
          <ProjectFiles v-if="project_directory" :key="room.id" :directories="project_directories" />
          <div v-else-if="view.launch.room_models?.loading || (!view.launch.room_models && view.launch.available)" class="grid gap-4 py-4" role="status" :aria-label="t('正在读取项目目录')"><USkeleton class="h-6 w-40" /><USkeleton v-for="row in 6" :key="row" class="h-5 w-full" /></div>
          <p v-else-if="view.launch.room_models?.error" class="channel-files-unset" role="status">{{ view.launch.room_models.error }}<UButton :label="t('重试')" color="neutral" variant="link" size="xs" @click="bridge.reload_room_models()" /></p>
          <p v-else class="channel-files-unset" role="status">{{ t("当前未设置项目目录") }}</p>
        </div>
        <div v-if="view.tab === 'scheduler' && !share" v-keep-reading class="content-page merged-page">
          <SchedulerLog :key="room.id" @detail="open_detail" />
        </div>
        <div v-if="view.tab === 'private' && !share" v-keep-reading class="content-page private-page">
          <PrivateChat :key="room.id" @click="open_message_ref($event, open_detail)" />
        </div>
        </div>
      </div>
      <div v-else-if="creating_preview && !middle_page" class="channel-body channel-body-discussion"><div class="channel-content"><section class="channel-conversation"><div class="channel-transcript" role="status" :aria-label="t('正在创建：{name}', { name: creating_preview.title })"><div class="channel-message-group channel-topic-group"><TopicCard :preview="creating_preview" /></div>
        <div class="channel-empty">
          <LoadingOrb state="working" :size="64" class="channel-empty-orb" aria-hidden="true" />
          <h2>{{ creating_preview.title }}</h2>
          <WorkflowQuickStart v-if="creating_preview.quick_start" :items="creating_workflows" disabled />
        </div></div>
        <div class="channel-composer-dock"><div class="channel-composer-column has-composer-rail">
          <!-- The rail hangs off the box itself, as in the room (ChannelDiscussion.vue), not off the column with the note below (#25274). -->
          <div class="composer-card-anchor">
          <ComposerModeSwitch variant="rail" class="composer-media-rail" model-value="text" disabled />
          <UChatPrompt model-value="" disabled :autofocus="false" :rows="1" :placeholder="t('发消息到 # {value1}', { value1: creating_preview.title })" :aria-label="t('留言正文')" variant="outline" color="neutral" class="channel-composer" :ui="{ header: 'channel-composer-header', base: 'channel-editor', footer: 'channel-composer-footer' }">
            <template #footer>
              <UButton type="button" icon="i-lucide-paperclip" class="channel-attach-button" :aria-label="t('添加附件')" color="neutral" variant="ghost" size="sm" disabled />
              <UButton v-if="creating_speech_ready" type="button" icon="i-lucide-radio" color="neutral" variant="ghost" size="sm" class="channel-voice-button channel-broadcast-button" :aria-label="t('开启语音播报')" disabled />
              <UButton v-if="creating_voice_input_ready" type="button" icon="i-lucide-mic" color="neutral" variant="ghost" size="sm" class="channel-voice-button channel-voice-mic" :aria-label="t('语音输入')" disabled />
              <UButton type="button" icon="i-lucide-arrow-up" color="neutral" size="sm" class="channel-primary-button channel-round-button channel-send" :aria-label="t('发送')" disabled />
            </template>
          </UChatPrompt>
          </div>
          <div class="channel-composer-note"><span>{{ creating_preview.recipient }}</span></div>
        </div></div></section></div></div>
      <div v-else-if="view.rooms_loading && !middle_page" class="grid flex-1 place-content-center text-muted"><LoadingOrb state="working" :size="64" :label="t('正在读取房间…')" /></div>
      <RoomWelcome v-else-if="!middle_page" />
    </main>
    <input ref="workflow_zip" type="file" accept=".zip,application/zip" hidden @change="workflow_library.on_zip" />
    <input ref="workflow_folder" type="file" webkitdirectory hidden @change="workflow_library.on_folder" />
    <ConfirmDialog :open="Boolean(workflow_deleting)" :title="t('删除工作流「{name}」', { name: workflow_library.deleting_label.value })" :description="t('工作流文件夹会从本机删除，无法撤销。')"
      :items="[t('已启用它的房间会显示“工作流不可用”，成员改用房间里的设置。'), t('房间成员、消息记录和项目文件不受影响。')]" :confirm-label="t('删除')" danger
      @update:open="(value) => { if (!value) workflow_deleting = ''; }" @confirm="workflow_library.remove" />
    <ConfirmDialog :open="Boolean(workflow_leaving)" :title="t('放弃未保存的修改？')" :description="t('当前工作流的修改还没有保存。')" :items="[]" :confirm-label="t('放弃修改')" danger
      @update:open="(value) => { if (!value) workflow_leaving = null; }" @confirm="workflow_library.discard" />
    <UModal :content="{ onInteractOutside: (event) => event.preventDefault() }" v-if="room" v-model:open="consensus_open" :title="t('共识与讨论记录')" :ui="{ content: 'glass-panel studio-modal channel-consensus-modal', body: 'dialog-body' }">
      <template #body>
        <div class="merged-page channel-consensus-body">
          <TopicPanel v-if="!free_room" section="host" @open="open_from_consensus" @detail="detail_from_consensus" />
          <section class="merged-section channel-summary" :aria-label="t('当前共识')">
            <div class="page-heading"><h2>{{ t("当前共识") }}<small v-if="!editing_context && !room.host_brief?.text && !room.state_text">{{ t("暂无") }}</small></h2><UButton v-if="!editing_context && !share" icon="i-lucide-pencil" :label="t('编辑')" variant="ghost" color="neutral" size="xs" @click="editing_context = true" /></div>
            <form v-if="editing_context" class="summary-form" @submit.prevent="save_consensus">
              <UFormField :label="t('主持简报')" :description="t('简述结论、共识、歧义，以及接下来要追问或调整什么、为什么。')" class="channel-brief-editor"><UTextarea v-model="brief" :aria-label="t('主持简报正文')" :rows="4" class="w-full summary-brief-editor" :placeholder="t('让返回房间的人快速理解讨论进展和主持意图。')" /></UFormField>
              <UFormField :label="t('详细共识与进度')" :description="t('已达成的共识、尚未解决的问题与下一步，用 #消息编号 标注依据。')" class="channel-state-field"><UTextarea v-model="summary" :aria-label="t('共识与分歧正文')" :rows="12" :maxlength="4000" class="summary-editor" :placeholder="t('已达成的共识、尚未解决的问题与下一步…')" /></UFormField>
              <div class="form-footer"><span>{{ t("依据消息截止 #{id}", { id: view.snapshot_id }) }}</span><div class="button-row"><UButton :label="t('取消')" color="neutral" variant="ghost" @click="editing_context = false" /><UButton type="submit" color="neutral" icon="i-lucide-check" :label="t('保存共识')" class="channel-primary-button" :loading="is_running('save_context')" /></div></div>
            </form>
            <template v-else-if="room.host_brief?.text || room.state_text">
              <div class="consensus-card is-brief"><h3>{{ t("主持简报") }}<button v-if="room.state_until" type="button" class="subtle-link" @click="detail_from_consensus(room.state_until)">{{ t("整理至 #{id}", { id: room.state_until }) }}</button></h3><div class="markdown-body" @click="open_message_ref($event, detail_from_consensus)" v-html="room.rendered_brief"></div></div>
              <details v-if="rendered_state" class="consensus-card"><summary><h3>{{ t("详细共识与进度") }}</h3><span>{{ t("依据、已处理内容、未决问题与下一步") }}</span><UIcon name="i-lucide-chevron-down" class="disclosure-icon" /></summary><div class="markdown-body consensus-state" @click="open_message_ref($event, detail_from_consensus)" v-html="rendered_state"></div></details>
            </template>
          </section>
          <DiscussionHistory @detail="detail_from_consensus" />
        </div>
      </template>
    </UModal>
    <div v-if="show_rail" class="channel-rail-resizer" role="separator" tabindex="0" :aria-label="t('调整右侧栏宽度')" aria-orientation="vertical" aria-controls="channel-member-rail" :aria-valuemin="RAIL_MIN" :aria-valuemax="RAIL_MAX" :aria-valuenow="rail_width" :aria-valuetext="t('{count} 像素', { count: rail_width })" :title="t('拖动调整右侧栏宽度，也可使用左右方向键')" @pointerdown="start_rail_resize" @pointermove="resize_rail" @pointerup="finish_rail_resize" @pointercancel="finish_rail_resize" @lostpointercapture="finish_rail_resize" @keydown="resize_rail_by_key"></div>
    <aside v-if="show_rail" id="channel-member-rail" v-keep-reading class="channel-member-rail" :inert="share ? true : undefined" :aria-label="t('当前焦点与讨论进度')">
      <section class="channel-rail-board"><InvitedRoomRail v-if="invited_page" /><MossRail v-else-if="steward_room" :key="room.id" @open-room="choose_room" /><FreeBoard v-else-if="room" @history="open_consensus()" @locate="locate_member" />
        <div v-else-if="creating_preview" class="progress-board is-docked"><header class="pb-header"><strong>{{ t("房间") }}</strong><span class="pb-mode">{{ creating_preview.host_name ? t('{value1} 主持', { value1: creating_preview.host_name }) : t('无主持人') }}</span></header>
          <section class="pb-status is-primary" :aria-label="t('房间状态')"><div class="pb-status-line"><span class="pb-dot"></span><strong role="status">{{ t("正在创建") }}</strong></div><p class="pb-status-detail">{{ creating_preview.detail }}</p></section>
          <section class="pb-section" :aria-label="t('发言顺序')"><h4>{{ t('发言顺序') }}</h4><ul class="pb-members">
            <li v-for="member in creating_preview.members" :key="member.name" class="pb-member pb-member-creating"><span></span><UAvatar :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="xs" class="channel-avatar" :class="bridge.identities[member.name]?.style" />
              <div class="pb-member-body"><div class="pb-member-name">{{ bridge.display_name(member.name) }}<UIcon v-if="member.name === creating_preview.host" name="i-lucide-crown" :title="t('主持人')" /></div><USkeleton v-if="member.access === 'runner'" class="pb-member-setup-skeleton" /><div class="pb-member-status"><span class="pb-dot"></span><span class="pb-member-status-text">{{ t("正在启动") }}</span></div></div></li>
          </ul><UButton icon="i-lucide-plus" :label="t('邀请 AI 加入')" size="sm" color="neutral" variant="outline" class="pb-action pb-action-block pb-action-add" disabled /></section>
          <section class="pb-actions pb-start-actions" :aria-label="t('操作')"><div class="pb-start-pair"><UButton icon="i-lucide-messages-square" :label="t('开启讨论')" size="sm" color="neutral" variant="outline" class="pb-action pb-restart" disabled /><UButton icon="i-lucide-target" :label="t('开启 Goal')" size="sm" color="neutral" variant="outline" class="pb-action pb-restart" disabled /></div>
            <p v-if="!creating_preview.can_start" class="pb-free-note">{{ t('开启讨论或 Goal 需要一位由本机唤醒的 AI 主持人。') }}</p></section></div>
        <div v-else class="progress-board is-docked"><header class="pb-header"><strong>{{ t("讨论进度") }}</strong></header><p class="channel-rail-empty">{{ t("暂无房间，新建讨论后在这里查看进度与参与者。") }}</p></div></section>
    </aside>

    <ShareDialog />
    <SiteDeployDialog />
    <USlideover v-model:open="nav_open" side="left" :title="t('房间导航')" :ui="{ overlay: 'channel-drawer-overlay', content: 'channel-navigation-drawer' }">
      <template #content><ChannelSidebar  :steward-setup="steward_setup" :inert="share ? true : undefined" @select="choose_room" @manage="manage_room" @create="create_channel" @create-folder="create_folder" @manage-folder="edit_folder" @delete-folder="remove_folder" @archive-folder="archive_folder" @archives="open_archives" @destructions="nav_open = false; modal = 'destructions'" @workflows="open_workflows" @invited="open_invited" :experience-open="experience_page" @experience="open_experience" @analytics="open_analytics" @settings="open_settings" /></template>
    </USlideover>
    <USlideover v-if="room || invited_page" v-model:open="info_open" side="right" :content="{ onInteractOutside: keep_drawer_for_file_float }" :title="invited_page ? t('外部房间') : steward_room ? moss_page_title : room.title" :description="invited_page ? [invited_record?.room_title, invited_record?.machine_name].filter(Boolean).join(' · ') : room.host && !steward_room ? t('{value1} 主持', { value1: bridge.display_name(room.host) }) : ''" :ui="{ overlay: 'channel-drawer-overlay', content: 'progress-drawer', body: 'progress-drawer-body' }">
      <template #body><InvitedRoomRail v-if="invited_page" drawer /><MossRail v-else-if="steward_room" :key="room.id" @open-room="info_open = false; choose_room($event)" /><div v-else-if="share" inert class="channel-share-inert"><FreeBoard /></div><FreeBoard v-else @history="info_open = false; open_consensus()" @locate="(name) => locate_member(name, { close_drawer: true })" /></template>
    </USlideover>
    <USlideover v-model:open="moss_windows_open" side="bottom" :title="t('MOSS 的窗口')" :ui="{ overlay: 'channel-drawer-overlay', content: 'channel-moss-windows-drawer' }">
      <template #body><MossWindowList drawer @open-room="moss_windows_open = false; choose_room($event)" @notify-settings="moss_windows_open = false; open_settings()" /></template>
    </USlideover>
    <FilePreview />
    <JoinInvitedDialog />
    <WorkspaceDialogs v-model="modal" v-model:reading-width="reading_width" v-model:effects="effects" v-model:fold-level="fold_level" v-model:fold-keep="fold_keep" v-model:card-text="card_text" v-model:room-archive="room_archive" :room-archive-options="ROOM_ARCHIVE_OPTIONS" :fold-options="FOLD_OPTIONS" :fold-keep-options="FOLD_KEEP_OPTIONS" :card-text-options="CARD_TEXT_OPTIONS" :reading-options="width_options" :effect-options="EFFECT_OPTIONS" :target-room="managed_room" :target-folder="target_folder" />
  </div>
</template>

<style scoped>
.composer-card-anchor { position: relative; z-index: 1; min-width: 0; }
.steward-setup-page { display: grid; justify-items: center; gap: 10px; width: min(100%, 720px); margin-inline: auto; padding: clamp(20px, 6vh, 64px) 18px 24px; text-align: center; }
.steward-setup-page > h2 { margin: 0; color: var(--ui-text-highlighted); font-size: 22px; font-weight: 650; }
.steward-setup-page > p { max-width: 30em; margin: 0 0 6px; color: var(--ui-text-muted); font-size: 14px; line-height: 1.6; }
.steward-setup-page > :deep(.steward-settings) { width: 100%; text-align: left; }
.steward-setup-page :deep(.steward-settings-actions) { justify-content: center; }
.steward-setup-page :deep(.steward-software-choices) { justify-content: center; }
.steward-setup-page :deep(:is(.steward-software-card, .steward-software-hint)) { justify-self: center; }
.steward-setup-avatar { width: 64px; height: 64px; object-fit: contain; }
.steward-setup-can { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; width: 100%; margin: 0 0 8px; padding: 0; list-style: none; text-align: left; }
.steward-setup-can > li { display: grid; gap: 6px; padding: 12px; border: 1px solid var(--ui-border-muted); border-radius: 10px; color: var(--ui-text-toned); font-size: 13px; line-height: 1.5; }
.steward-setup-can > li > :deep(svg) { width: 16px; height: 16px; color: var(--channel-accent, var(--ui-primary)); }
@media (max-width: 640px) { .steward-setup-can { grid-template-columns: minmax(0, 1fr); } .steward-setup-can > li { grid-template-columns: auto minmax(0, 1fr); align-items: start; } }
.channel-moss-title { width: 24px; height: 24px; object-fit: contain; }
</style>
