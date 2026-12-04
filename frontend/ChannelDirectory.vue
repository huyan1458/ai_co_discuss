<script>
import { ref as module_ref } from "vue";
// The folders open in this page load, kept outside the component: a phone's sidebar is a drawer mounted anew each time
// it opens, and keeping them inside it forgot them on every close (user 2026-11-16). A reload starts afresh with only
// the shown room's folder open (user 2026-11-15).
const open_folders = module_ref(new Set());
const open_parents = module_ref(new Set());
const folded_parents = new Set();
let known_children = null;
const rooms_open = module_ref(true);
// The room whose folder was last opened for it, so mounting the drawer again is not taken for opening that room.
let revealed_for = "";
// Sorted by recent activity, each folder and expanded parent first lists this many rooms, and each "show more" reveals
// this many again. How far the user has opened each list survives the phone drawer being mounted anew, as open_folders does.
const ROOM_BATCH_COUNT = 5;
const listed_counts = module_ref(new Map());
const child_listed_counts = module_ref(new Map());
</script>

<script setup>
import { format_datetime, format_clock_time, display_timezone } from "./timezone.js";
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { PINYIN_QUERY, pinyin_match } from "../runner/pinyin.mjs";
import ImportDialog from "./ImportDialog.vue";
import { reference_name } from "./attachment-tokens.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import SitesPanel from "./SitesPanel.vue";
import LoadingOrb from "./loading/LoadingOrb.vue";
import MemoBlock from "./memo-block.js";
import { use_workflow_library } from "./workflow-library.js";
import { use_invited_rooms } from "./external-members.js";
import { use_analytics_page } from "./analytics-state.js";
import { failure_dismissed, is_unread, mark_read, mark_unread, wait_ended } from "./room-seen.js";
import { busy } from "./member-actions.js";
import { t } from "./i18n.js";
import { expired_label } from "./sites.js";
import moss_mark from "./moss-idle.png";
import { room_attention } from "./moss.js";

const emit = defineEmits(["select", "manage", "create", "create-folder", "manage-folder", "delete-folder", "archive-folder", "archives", "destructions"]);
const { view, bridge, act, is_running } = inject("discussion");
const directory_hovered = ref(false);
const directory_focused = ref(false);
let pointer_focus = false;
const held_directory = ref(null);
const props = defineProps({ stewardSetup: Boolean });
// While the workflow page, analytics page or an invited room fills the middle, no room row is shown as the open one.
const { page_open: workflow_library_open } = use_workflow_library();
const { page_open: invited_open } = use_invited_rooms();
const { page_open: analytics_open } = use_analytics_page();
const middle_page = computed(() => workflow_library_open.value || invited_open.value || analytics_open.value || props.stewardSetup);
const project_rooms = computed(() => view.value.rooms.filter((room) => !room.system_kind));
const rooms_by_id = computed(() => new Map(project_rooms.value.map(room => [room.id, room])));
const current_room = (room) => rooms_by_id.value.get(room.id) || room;
// Rooms MOSS opened are children of its own room, which the directory never lists: they stand at the top level
// (their parent is not among the rows) and carry MOSS's small picture instead (#15330).
const moss_rooms = computed(() => new Set(view.value.rooms.filter((room) =>
  ["steward", "steward_private", "steward_group"].includes(room.system_kind)).map((room) => room.id)));
const by_moss = (room) => !room.detached && moss_rooms.value.has(room.parent_room_id);
const convert_target = ref(null);
const convert_open = computed({
  get: () => Boolean(convert_target.value),
  set: open => { if (!open) convert_target.value = null; },
});

/** Confirm a task binding removal, but convert an ordinary MOSS project without an extra step. */
function convert_room(room) {
  if (room.preset === "task") convert_target.value = room;
  else act("manage_channel", { id: room.id, action: "convert" });
}

function confirm_convert_room() {
  const room = convert_target.value;
  convert_target.value = null;
  if (room) act("manage_channel", { id: room.id, action: "convert" });
}
const rooms = computed(() => project_rooms.value.filter((room) => !room.archived));
const search_open = ref(false);
const search_text = ref("");
const search_input = ref(null);
const search_query = computed(() => search_text.value.trim().toLowerCase());
const search_matches = (room) => room.title.toLowerCase().includes(search_query.value)
  || (PINYIN_QUERY.test(search_query.value) && pinyin_match(room.title, search_query.value));

/** Show or hide the filter field under the heading; hiding it clears the filter. */
function toggle_search(open = !search_open.value) {
  search_open.value = open;
  if (!open) search_text.value = "";
  else nextTick(() => search_input.value?.inputRef?.focus());
}

/** Enter opens the first room left in the filtered list, Esc closes the filter. */
function search_keydown(event) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Escape") {
    event.preventDefault();
    toggle_search(false);
  } else if (event.key === "Enter") {
    const first = folders.value.flatMap(folder => directory_rows(folder)).find(entry => entry.room && search_matches(entry.room));
    if (!first) return;
    event.preventDefault();
    emit("select", first.room.id);
  }
}
const is_waiting = (room) => room.waiting_user_since > 0 && !wait_ended(room);
const waiting_count = computed(() => rooms.value.filter(is_waiting).length);
const archived_count = computed(() => project_rooms.value.filter((room) => room.archived).length);
const children = computed(() => {
  const by_id = new Map(rooms.value.map(room => [room.id, room]));
  const groups = new Map();
  for (const room of rooms.value) {
    const parent = room.detached ? null : by_id.get(room.parent_room_id);
    if (!parent || parent.id === room.id || (parent.folder_id || "") !== (room.folder_id || "")) continue;
    if (!groups.has(parent.id)) groups.set(parent.id, []);
    groups.get(parent.id).push(room);
  }
  return groups;
});
const mounted = computed(() => new Set([...children.value.values()].flat().map(room => room.id)));
const LIVE_EXECUTION = ["dispatched", "started"];
const open_room_working = computed(() => (view.value.room?.free?.members || []).filter(busy));
const open_room_error = computed(() => open_room_working.value.some((member) =>
  member.pending && member.adopt_error && !LIVE_EXECUTION.includes(member.execution?.status)));
// A lapsed lease in its grace period lights nothing, as the directory entry of a closed room does, so switching rooms
// cannot flip the lamp; the header and right rail carry the renewal warning.
const open_room_running = computed(() => open_room_working.value.some((member) => !member.execution?.stale)
  && !open_room_error.value);
/** Live room state when this row is the open room and its full view carries attention fields; else the directory entry. */
function live_entry(room) {
  return room.id === view.value.room?.id && view.value.room?.free && Object.hasOwn(view.value.room, "attention")
    ? view.value.room : room;
}
// Read by `branches` during setup (its watcher is immediate), so defined before it.
const ATTENTION_RANK = { awaiting: 4, waiting_user: 3, failed: 2, new: 1.8, quota: 1.5, running: 1 };
/**
 * A row's state: live work errors show red, active execution shows green (matching the header and right rail),
 * and when idle shows waiting, undismissed failure, unread results, or pending quota reset.
 */
function row_attention(room) {
  const is_open = room.id === view.value.room?.id;
  const entry = live_entry(room);
  if (is_open && open_room_error.value) return { kind: "failed", label: t("执行失败"), running: false };
  const running = room_running(room) || (entry.attention === "running" && !is_open);
  if (running) return { kind: "running", label: t("进行中"), running: true };
  const own = room_attention(entry, false);
  const asks = own?.kind === "running" || (own?.kind === "failed" && failure_dismissed(entry))
    || (own?.kind === "awaiting" && wait_ended(entry)) ? null : own;
  if (asks) return { ...asks, running: false };
  // Blue means finished with results to read; while members still run the room stays green (user #16836).
  if (!is_open && is_unread(room)) return { kind: "new", label: t("有新结果"), running: false };
  // A failure that only waits for a usage limit to reset clears by itself: a hollow ring, not a red dot (#15998).
  if (entry.attention === "quota" && entry.quota_resets_at * 1000 > Date.now() && !failure_dismissed(entry)) {
    const time = format_clock_time(entry.quota_resets_at * 1000, { hour: "2-digit", minute: "2-digit" });
    return { kind: "quota", label: t("额度用完，{time} 恢复", { time }), running: false };
  }
  return null;
}
// Every state in the time column is a dot after the time, in a slot every row reserves (#15907, Fable #15923, #16181): red for
// failed, amber for waiting on the owner (the room name brightened), blue for new results, a hollow grey ring for a used-up
// limit, green when only running; any colour breathes while a member runs. Words stay in the tooltip and for readers.
const WAITING_KINDS = new Set(["awaiting", "waiting_user"]);
const attention_rank = (state) => ATTENTION_RANK[state?.kind] || 0;
/** A folded parent's lamp: its branch's most pressing state, green rather than blue while any room in it runs. */
function folded_rollup(branch) {
  if (!branch.attention) return null;
  if (branch.attention.kind === "new" && branch.running) return { kind: "running", label: t("进行中"), running: true };
  return { ...branch.attention, running: branch.running };
}
const branches = computed(() => {
  const result = new Map();
  function visit(room) {
    const group = children.value.get(room.id) || [];
    const descendants = group.map(visit);
    const own = row_attention(room);
    const branch = { running: room_running(room) || descendants.some(item => item.running),
      // A folded parent speaks for its children: the one most in need of the user (#15332 suggestion 1).
      attention: [own, ...descendants.map(item => item.attention)].reduce((best, item) => attention_rank(item) > attention_rank(best) ? item : best, null),
      selected: room.id === view.value.room?.id || descendants.some(item => item.selected),
      time: Math.max(Date.parse(room_speech_at(room) || room.created_at) || 0, ...descendants.map(item => item.time)) };
    result.set(room.id, branch);
    return branch;
  }
  rooms.value.filter(room => !mounted.value.has(room.id)).forEach(visit);
  return result;
});
watch([children, branches, held_directory], () => {
  if (!rooms.value.length && view.value.rooms_loading) return;
  const held = held_directory.value;
  for (const [parent, group] of children.value) {
    if (folded_parents.has(parent)) continue;
    if (held) {
      const previous = held.children.get(parent);
      if (group.some(room => !previous?.ids.has(room.id))) open_parents.value.add(parent);
      continue;
    }
    if (group.some(room => branches.value.get(room.id)?.running || branches.value.get(room.id)?.selected
      || (known_children && !known_children.has(room.id)))) open_parents.value.add(parent);
  }
  if (!held && (rooms.value.length || known_children)) known_children = mounted.value;
}, { immediate: true });
/** Fold expanded child lists back to the first batch for these parents and any nested parents under them. */
function reset_child_counts(ids) {
  if (!child_listed_counts.value.size) return;
  const next = new Map(child_listed_counts.value);
  let changed = false;
  const drop = (id) => {
    if (next.delete(id)) changed = true;
    for (const kid of children.value.get(id) || []) drop(kid.id);
  };
  ids.forEach(drop);
  if (changed) child_listed_counts.value = next;
}
function toggle_parent(id) {
  if (open_parents.value.delete(id)) {
    folded_parents.add(id);
    reset_child_counts([id]);
  } else {
    folded_parents.delete(id);
    open_parents.value.add(id);
  }
}
const folders = computed(() => (view.value.folder_groups || []).map((folder) => ({ ...folder,
  rooms: rooms.value.filter((room) => (room.folder_id || "") === folder.id) })));
// While filtering, a room stays listed when it or any of its descendants matches, so matches keep their place in the tree.
const search_kept = computed(() => {
  const kept = new Set();
  if (!search_query.value) return kept;
  const visit = (room) => {
    const kid_kept = (children.value.get(room.id) || []).map(visit).some(Boolean);
    if (kid_kept || search_matches(room)) kept.add(room.id);
    return kept.has(room.id);
  };
  rooms.value.filter(room => !mounted.value.has(room.id)).forEach(visit);
  return kept;
});
const shown_folders = computed(() => (search_query.value
  ? folders.value.filter(folder => folder.rooms.some(room => search_kept.value.has(room.id))) : folders.value));
const manual_order = computed(() => view.value.directory_sort !== "recent");
const source = computed(() => view.value.room_source || {});
// A website that keeps no rooms of its own lists the paired computer's, and says why while it cannot.
const directory_title = computed(() => {
  if (!source.value.computer) return t("协作房间");
  if (!source.value.signed_in) return t("协作房间（未配对）");
  if (!source.value.remote) return source.value.online === false ? t("协作房间（电脑离线）") : t("协作房间（电脑未连接）");
  return source.value.online === false ? t("协作房间（电脑离线）") : t("协作房间");
});
/* Touch and narrow screens fold "New folder" into the heading's "…" menu (top item); desktop keeps the hover icon (user #17230, #17232). */
const touch_query = window.matchMedia("(max-width: 700px), (hover: none), (pointer: coarse)");
const touch_layout = ref(touch_query.matches);
const sync_touch_layout = () => { touch_layout.value = touch_query.matches; };
touch_query.addEventListener("change", sync_touch_layout);
onBeforeUnmount(() => touch_query.removeEventListener("change", sync_touch_layout));
const directory_actions = computed(() => [
  ...(touch_layout.value ? [
    { label: t("新建文件夹"), icon: "i-lucide-folder-plus", disabled: view.value.directory_pending.includes("create-folder"), onSelect: () => emit("create-folder") },
    { type: "separator" },
  ] : []),
  { label: t("对话排列方式"), type: "label" },
  ...[{ value: "manual", label: t("手动排序") }, { value: "recent", label: t("最近发言") }].map((item) => ({
    label: item.label, type: "checkbox", checked: (view.value.directory_sort || "manual") === item.value,
    onSelect: () => act("sort_directory", item.value),
  })),
  { type: "separator" },
  { label: t("导入房间"), icon: "i-lucide-download", disabled: view.value.backup_pending, onSelect: () => choose_import_target(null) },
  { label: t("导出全部房间"), icon: "i-lucide-upload", disabled: view.value.backup_pending || !project_rooms.value.length,
    onSelect: () => act("backup_rooms", { ids: project_rooms.value.map((room) => room.id), name: t("全部房间") }) },
  { label: t("销毁记录"), icon: "i-lucide-flame", onSelect: () => emit("destructions") },
]);
const import_input = ref(null);
const import_open = ref(false);
let import_folder = null;

/** Open the backup picker for rooms that should land in one folder, or unfiled when null. */
function choose_import_target(folder_id) {
  import_folder = folder_id;
  import_input.value?.click();
}

/** Hand the chosen backup files to the controller, then clear the input so the same file can be chosen again. */
function choose_imports(event) {
  const files = [...event.target.files];
  event.target.value = "";
  if (!files.length) return;
  import_open.value = true;
  act("import_rooms", { files, folder_id: import_folder });
}
/** The latest message from the owner or a member; a computer not yet updated only reports the latest of any kind. */
function room_speech_at(room) {
  return room.latest_speech_at === undefined ? room.latest_at : room.latest_speech_at;
}

/** Short relative last-activity label ("3小时前"); falls back to creation time. */
function room_time(room) {
  const time = new Date(room_speech_at(room) || room.created_at || "").getTime();
  if (Number.isNaN(time)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  const days = Math.floor(minutes / 1440);
  if (minutes < 1) return t("刚刚");
  if (minutes < 60) return t("{count}分钟前", { count: minutes });
  if (minutes < 1440) return t("{count}小时前", { count: Math.floor(minutes / 60) });
  if (days < 7) return t("{count}天前", { count: days });
  if (days < 30) return t("{count}周前", { count: Math.floor(days / 7) });
  if (days < 365) return t("{count}个月前", { count: Math.floor(days / 30) });
  return t("{count}年前", { count: Math.floor(days / 365) });
}

/** Full timestamps for the row tooltip. */
function room_time_title(room) {
  const format = (value) => format_datetime(value, { hour12: false });
  return [room.title, room_speech_at(room) && t("最近发言 {time}", { time: format(room_speech_at(room)) }), room.created_at && t("创建于 {time}", { time: format(room.created_at) })]
    .filter(Boolean).join("\n");
}
// Share a stable key for the folder submenu across rows and across equivalent directory snapshots.
const folder_menu_key = computed((previous) => {
  const fields = (view.value.folders || []).flatMap(folder => [folder.id, folder.display_name || folder.name, folder.pending]);
  return previous?.length === fields.length && fields.every((value, index) => Object.is(value, previous[index])) ? previous : fields;
});
/**
 * Plain values for one room row. They are read here, in the row's own render, because the menu and tooltip slots are run
 * by those components, which would otherwise track the view and re-render every row on each publish.
 */
/**
 * A create or start request whose result never came back (say the computer was offline), kept in this browser: listed
 * as a room that did not get made, like a message that failed to send; its menu retries the same request (no second
 * room), opens the room when one is known, or drops the record (user 2026-11-18, replacing the banner over every room).
 */
function recovery_items(item) {
  const busy = is_running("resume_launch") || is_running("discard_launch");
  return [[
    { label: t("重试"), icon: "i-lucide-rotate-cw", disabled: busy, onSelect: () => act("resume_launch", item.id) },
    ...(item.room_id ? [{ label: t("查看房间"), icon: "i-lucide-arrow-right", onSelect: () => emit("select", item.room_id) }] : []),
    { label: t("删除记录"), icon: "i-lucide-trash-2", disabled: busy, onSelect: () => act("discard_launch", item.id) },
  ]];
}

// The request still in flight is saved as a record too, but it shows as the room being created until its result is known.
const unconfirmed_launches = computed(() => view.value.launch.recoveries.filter((item) => item.id !== view.value.creating_room?.submission_id));

// The open room is read up to its latest message as it arrives (the list's latest_id follows new messages).
watch(() => {
  const room = (view.value.rooms || []).find((item) => item.id === view.value.room?.id);
  return room && !middle_page.value ? `${room.id}:${room.latest_id}` : "";
}, () => {
  const room = (view.value.rooms || []).find((item) => item.id === view.value.room?.id);
  if (room && !middle_page.value && is_unread(room)) mark_read(bridge, room);
}, { immediate: true });

const ARCHIVE_HOUR_MS = 3_600_000;
/** When a room set to archive itself will do so, or '' when it is kept (user 2026-11-29, #16823). */
/** Whole hours left before a room archives itself, at least 1. */
const archive_hours = (room) => Math.max(1, Math.ceil((Date.parse(room.archive_from || room.created_at) + room.archive_after_days * 24 * ARCHIVE_HOUR_MS - Date.now()) / ARCHIVE_HOUR_MS));
function archive_hint(room) {
  if (!room.archive_after_days || room.archived || room.pinned) return "";
  const hours = archive_hours(room);
  return t("约 {count} 小时后自动存档（有新消息会重新计时）；重命名或在菜单点“保留房间”即不再存档", { count: hours });
}

const active_room_row = (room) => !middle_page.value && room.id === view.value.room?.id;
/** Only visible row and menu inputs invalidate the slot; action payloads resolve the current room when invoked. */
function room_memo_fields(room) {
  const attention = row_attention(room);
  const link = share_link(room);
  return [room.title, room.message_count, room_speech_at(room), room.created_at, Boolean(room.latest_id), room.preset, room.pinned,
    room.archived, room.folder_id, room.parent_room_id, room.detached, room.archive_after_days, active_room_row(room),
    attention?.kind, attention?.label, attention?.running, is_unread(room), by_moss(room), moss_rooms.value.has(room.parent_room_id),
    Boolean(unread_descendants(room).length), Boolean(link), link?.expired, room_time(room), archive_hint(room), view.value.backup_pending,
    view.value.archive_pending.includes(room.id), view.value.destroying.includes(room.id), can_rename(room),
    view.value.directory_pending.includes(`pin:${room.id}`), renaming_id.value === room.id, folder_menu_key.value];
}

function room_row(room) {
  return { items: actions(room), active: active_room_row(room),
    archiving: view.value.archive_pending.includes(room.id), time: room_time(room), title: room_time_title(room),
    attention: row_attention(room), destroying: view.value.destroying.includes(room.id), archive_hint: archive_hint(room) };
}

/** Whether a room is at work; the open room's own live state is the fresher one once loaded. */
function room_running(room) {
  return room.id === view.value.room?.id && view.value.room?.free ? open_room_running.value : Boolean(room.running);
}
/** How many of a folder's or parent's latest rooms are listed now. */
function listed_count(id, store = listed_counts) {
  return store.value.get(id) || ROOM_BATCH_COUNT;
}
/**
 * Whether a room stays listed past the folder's or parent's count: it is at work or open. A room waiting for the user
 * is not pinned; it takes its place by time like any other (#16131).
 */
function pinned_room(room) {
  const branch = branches.value.get(room.id);
  return branch.running || branch.selected;
}
/** Newly visible rooms do not consume the previous list's quota while it is held. */
function added_item_count(held, list) {
  if (!held_directory.value) return 0;
  return held ? list.filter(room => !held.ids.has(room.id)).length : list.length;
}
/** List recent rooms in one folder or under one parent, keeping branches that are at work or open visible. */
function visible_items(list, id, held, store = listed_counts) {
  if (manual_order.value) return list;
  const limit = listed_count(id, store) + added_item_count(held, list);
  return list.filter((room, index) => index < limit
    || (held_directory.value ? held?.pinned.has(room.id) : pinned_room(room)));
}
/** List recent rooms and keep branches that are at work or open visible. */
function visible_rooms(folder) {
  return visible_items(top_rooms(folder), folder.id, held_directory.value?.folders.get(folder.id), listed_counts);
}
function top_rooms(folder) {
  const roots = folder.rooms.filter(room => !mounted.value.has(room.id));
  const held = held_directory.value?.folders.get(folder.id);
  if (manual_order.value) return roots;
  roots.sort((a, b) => branches.value.get(b.id).time - branches.value.get(a.id).time);
  return held ? ordered_snapshot(held.order, roots) : roots;
}
/** Direct child rooms of a parent, ordered by branch activity in recent mode and held while hovering. */
function child_rooms(parent_id) {
  const kids = [...(children.value.get(parent_id) || [])];
  const held = held_directory.value?.children.get(parent_id);
  if (manual_order.value) return kids;
  kids.sort((a, b) => branches.value.get(b.id).time - branches.value.get(a.id).time);
  return held ? ordered_snapshot(held.order, kids) : kids;
}
/** Visible child rooms of an expanded parent under the same batch and pin rules as a folder. */
function visible_children(parent_id, kids = child_rooms(parent_id)) {
  return visible_items(kids, parent_id, held_directory.value?.children.get(parent_id), child_listed_counts);
}

/** Put newcomers first and keep the previous order of rooms already in the group. */
function ordered_snapshot(ids, live_rooms) {
  const by_id = new Map(live_rooms.map(room => [room.id, room]));
  const existing = ids.flatMap(id => {
    const room = by_id.get(id);
    by_id.delete(id);
    return room ? [room] : [];
  });
  return [...by_id.values(), ...existing];
}

/** Defer automatic reordering and expansion while a pointer or focus is in the directory. */
watch([directory_hovered, directory_focused, manual_order], ([hovered, focused, manual]) => {
  if (manual || (!hovered && !focused)) {
    held_directory.value = null;
  } else if (!held_directory.value) {
    held_directory.value = {
      folders: new Map(folders.value.map(folder => {
        const roots = top_rooms(folder);
        const order = roots.map(room => room.id);
        // Every pinned room, wherever it stands: folding the folder shrinks the count while held, and a pinned room
        // inside the old count must not drop out with it (#16121).
        const pinned = new Set(roots.filter(pinned_room).map(room => room.id));
        return [folder.id, { order, ids: new Set(order), pinned }];
      })),
      children: new Map([...children.value].map(([id]) => {
        const kids = child_rooms(id);
        const order = kids.map(room => room.id);
        const pinned = new Set(kids.filter(pinned_room).map(room => room.id));
        return [id, { order, ids: new Set(order), pinned }];
      })),
    };
  }
}, { flush: "sync" });

/** Mouse focus can linger after pointerleave, so only keyboard focus keeps the hold. */
function directory_focus_out(event) {
  if (event.currentTarget.contains(event.relatedTarget)) return;
  pointer_focus = false;
  directory_focused.value = false;
}

function directory_rows(folder) {
  const rows = [];
  function append(group, depth) {
    group.forEach((room, index) => {
      const kids = search_query.value ? child_rooms(room.id).filter(kid => search_kept.value.has(kid.id)) : child_rooms(room.id);
      const expanded = search_query.value ? kids.length > 0 : open_parents.value.has(room.id);
      const label = kids.length && (expanded ? t("收起子房间") : t("展开 {count} 个子房间", { count: kids.length }));
      const folded = kids.length && !expanded;
      rows.push({ key: room.id, room, index, count: group.length, depth, expanded, label,
        highlight: folded && !middle_page.value && branches.value.get(room.id).selected,
        rollup: folded ? folded_rollup(branches.value.get(room.id)) : null });
      if (expanded) {
        const shown = search_query.value ? kids : visible_children(room.id, kids);
        append(shown, depth + 1);
        if (search_query.value) return;
        const more = toggle_label_for(kids, shown, listed_count(room.id, child_listed_counts));
        if (more) {
          rows.push({ key: `more:${room.id}`, toggle: true, parent_id: room.id, depth: depth + 1,
            label: more, waiting: hidden_waiting_in(kids, shown), lamp: hidden_lamp_in(kids, shown) });
        }
      }
    });
  }
  append(search_query.value ? top_rooms(folder).filter(room => search_kept.value.has(room.id)) : visible_rooms(folder), 0);
  return rows;
}
/** Count rooms waiting for the user in one room and its descendants. */
function waiting_in_branch(room) {
  return (is_waiting(room) ? 1 : 0) + (children.value.get(room.id) || []).reduce((sum, kid) => sum + waiting_in_branch(kid), 0);
}
/**
 * Rooms waiting for the user that "show more" hides, children included. A waiting room is marked on whatever hides it:
 * its own row when listed, this control when folded behind it, the folder heading when the folder is closed, and the
 * directory heading when the whole list is closed (#16140, Fable #16142).
 */
function hidden_waiting_in(all_rooms, visible_list) {
  const visible = new Set(visible_list);
  return all_rooms.filter((room) => !visible.has(room)).reduce((sum, room) => sum + waiting_in_branch(room), 0);
}
function hidden_waiting(folder) {
  return hidden_waiting_in(top_rooms(folder), visible_rooms(folder));
}
/**
 * The lamp for rooms a closed folder or "show more" hides, children included: the most pressing state among them, as on a
 * folded parent, breathing while any of them runs. Blue is left out: a room never opened on this device would keep the
 * lamp lit (user #17028).
 */
function hidden_lamp(list) {
  let best = null;
  let running = false;
  const visit = (room) => {
    const state = row_attention(room);
    running ||= room_running(room);
    if (state && state.kind !== "new" && attention_rank(state) > attention_rank(best)) best = state;
    (children.value.get(room.id) || []).forEach(visit);
  };
  list.forEach(visit);
  if (!best) return running ? { kind: "running", label: t("进行中"), running } : null;
  return { ...best, running };
}
/** The lamp on a show-more control, null when nothing is folded behind it. */
function hidden_lamp_in(all_rooms, visible_list) {
  const visible = new Set(visible_list);
  return hidden_lamp(all_rooms.filter((room) => !visible.has(room)));
}
function hidden_list_lamp(folder) {
  return hidden_lamp_in(top_rooms(folder), visible_rooms(folder));
}
/** The label of a folder's or parent's show-more control, empty when the list has nothing to fold. */
function toggle_label_for(all_rooms, visible_list, count) {
  if (manual_order.value || all_rooms.length <= ROOM_BATCH_COUNT) return "";
  if (all_rooms.length > visible_list.length) return t("显示更多");
  return count > ROOM_BATCH_COUNT ? t("收起") : "";
}
function list_toggle_label(folder) {
  if (search_query.value) return "";
  return toggle_label_for(top_rooms(folder), visible_rooms(folder), listed_count(folder.id));
}
/** Reveal the next batch of hidden rooms, or fold back to the first batch once none are hidden. */
function toggle_list(store, id, list, visible_list, held) {
  const next = new Map(store.value);
  const visible = new Set(visible_list);
  const hidden = list.flatMap((room, index) => (visible.has(room) ? [] : [index]));
  if (hidden.length) next.set(id, hidden[Math.min(ROOM_BATCH_COUNT, hidden.length) - 1] + 1 - added_item_count(held, list));
  else next.delete(id);
  store.value = next;
}
function toggle_room_list(folder) {
  const roots = top_rooms(folder);
  toggle_list(listed_counts, folder.id, roots, visible_rooms(folder), held_directory.value?.folders.get(folder.id));
}
function toggle_child_list(parent_id) {
  const kids = child_rooms(parent_id);
  toggle_list(child_listed_counts, parent_id, kids, visible_children(parent_id, kids), held_directory.value?.children.get(parent_id));
}
/** Plain values for one folder's heading row, and the key it re-renders on; read here for the same reason as room_row. */
function folder_head(folder, index) {
  const items = folder.id ? folder_actions(folder, index) : [];
  const collapsed = !folder_open(folder.id);
  const head = { items, collapsed, active: view.value.room?.folder_id === folder.id,
    creating: view.value.directory_pending.includes("create-room"), lamp: collapsed ? hidden_lamp(top_rooms(folder)) : null,
    waiting: collapsed ? folder.rooms.filter(is_waiting).length : 0 };
  head.key = [folder.id, folder.order_id, folder.display_name || folder.name, folder.pending, collapsed, head.active,
    head.creating, folder.rooms.length, head.lamp?.kind, head.lamp?.label, head.lamp?.running, head.waiting,
    ...items.flatMap(group => group.flatMap(item => [item.label, item.disabled]))];
  return head;
}
// Folders stay as the user left them. Opening a room whose folder is closed opens that folder once; nothing is ever
// closed for the user. The key is a string, so the many view updates that leave the room as it was change nothing:
// a list compared each time looked new on every poll and reopened a folder the user had just closed.
const expanded = open_folders;
watch(() => `${view.value.room?.id || ""}
${view.value.room?.folder_id || ""}`, (key) => {
  const folder = view.value.room?.folder_id;
  if (!folder || key === revealed_for) return;
  revealed_for = key;
  if (expanded.value.has(folder)) return;
  expanded.value = new Set([...expanded.value, folder]);
}, { immediate: true });
// A room being created in a closed folder is shown the same way.
watch(() => view.value.creating_room?.folder_id, (folder) => {
  if (folder && !expanded.value.has(folder)) expanded.value = new Set([...expanded.value, folder]);
});
/** Whether one folder's rooms are shown; the unfiled group is always shown, and every folder left by a filter. */
function folder_open(id) { return !id || Boolean(search_query.value) || expanded.value.has(id); }
const current_folder = (folder) => folders.value.find(item => item.order_id === folder.order_id) || folder;

/** Keep folder editing and keyboard-equivalent movement on the folder's own menu. */
function folder_actions(folder, index) {
  const ordering = view.value.directory_pending.includes("folder-order") || view.value.directory_pending.includes("create-folder");
  return [...(folder.id ? [[{ label: t("编辑"), icon: "i-lucide-pencil", disabled: folder.pending || view.value.directory_pending.includes(`folder-name:${folder.id}`), onSelect: () => emit("manage-folder", current_folder(folder)) }]] : []), [
    { label: t("上移"), icon: "i-lucide-arrow-up", disabled: ordering || index === 0, onSelect: () => act("move_folder", { id: folder.order_id, direction: -1 }) },
    { label: t("下移"), icon: "i-lucide-arrow-down", disabled: ordering || index === folders.value.length - 1, onSelect: () => act("move_folder", { id: folder.order_id, direction: 1 }) },
  ], [{ label: t("导入房间"), icon: "i-lucide-download", disabled: folder.pending || view.value.backup_pending, onSelect: () => choose_import_target(folder.id || null) },
    folder_export(folder)], ...(folder.id ? [[{ label: t("存档文件夹"), icon: "i-lucide-archive",
    disabled: folder.pending || !folder.rooms.length || folder.rooms.some(room => view.value.archive_pending.includes(room.id)),
    onSelect: () => emit("archive-folder", current_folder(folder)) }, { label: t("移除文件夹"), icon: "i-lucide-folder-minus",
    disabled: folder.pending || ordering || view.value.directory_pending.includes(`folder-name:${folder.id}`)
      || view.value.creating_room?.folder_id === folder.id
      || view.value.rooms.some(room => room.folder_id === folder.id && view.value.folder_pending.includes(room.id)),
    onSelect: () => emit("delete-folder", current_folder(folder)) }]] : [])];
}

/** Export every channel filed in a folder, archived ones included. */
function folder_export(folder) {
  const belongs = (room) => (room.folder_id || "") === folder.id;
  return { label: t("导出文件夹"), icon: "i-lucide-upload", disabled: view.value.backup_pending || !project_rooms.value.some(belongs),
    onSelect: () => act("backup_rooms", { ids: project_rooms.value.filter(belongs).map(room => room.id),
      name: folder.display_name || folder.name || t("未分组") }) };
}

/** Open or close one folder for this page load; closing it also folds its lists back to the first batch. */
function toggle_folder(id) {
  const next = new Set(expanded.value);
  if (folder_open(id)) {
    next.delete(id);
    const counts = new Map(listed_counts.value);
    counts.delete(id);
    listed_counts.value = counts;
    reset_child_counts(rooms.value.filter(room => (room.folder_id || "") === id).map(room => room.id));
  } else next.add(id);
  expanded.value = next;
}

// Every room with a live share link, for the "shared" list: newest expiry last.
const shares_open = ref(false);
const shared_rooms = computed(() => project_rooms.value.filter((room) => view.value.share_links?.[room.id])
  .map((room) => ({ ...room, share_link: view.value.share_links[room.id] }))
  .sort((a, b) => Date.parse(a.share_link.expires_at) - Date.parse(b.share_link.expires_at)));
const jobs = computed(() => (view.value.managed_share_jobs || []).filter(job => job.phase !== "published"));
const active_job = computed(() => jobs.value.find(job => ["preparing","publishing"].includes(job.phase)));
function phase_label(job) {
  switch (job.phase) {
    case "preparing": return t("整理中");
    case "publishing": return t("上传 {done}/{total}", job.progress);
    case "ready": return t("待确认");
    case "failed": return t("失败");
    case "cancelled": return t("已取消");
    case "published": return t("已发布");
  }
}
const share_badge = computed(() => {
  if (active_job.value) return phase_label(active_job.value);
  const pending = jobs.value.filter(job => job.phase === "ready").length;
  const failed = jobs.value.filter(job => job.phase === "failed").length;
  return [pending && t("{count} 待确认", { count: pending }), failed && t("{count} 失败", { count: failed })].filter(Boolean).join(" · ") || shared_rooms.value.length || jobs.value.length;
});
function job_action(op, job) {
  if (op === "open") { shares_open.value = false; emit("manage", { action: "share_job_action", job }); }
  else act("share_job_action", { op, job });
}
watch(shares_open, open => { if (open) act("share_job_refresh"); });
watch(() => shared_rooms.value.length + jobs.value.length, count => { if (!count) shares_open.value = false; });
// Under a day left is marked so the owner sees which links are about to go.
const SOON_MS = 24 * 3600 * 1000;
const expires_soon = (link) => Date.parse(link.expires_at) - Date.now() < SOON_MS;
/** "Expires in 2 days 3 hours", or "in 5 hours" under a day. */
function expiry_label(link) {
  if (link.expired) return expired_label();
  const hours = Math.max(0, Math.round((Date.parse(link.expires_at) - Date.now()) / 3600000));
  return hours >= 24 ? t("{days} 天 {hours} 小时后过期", { days: Math.floor(hours / 24), hours: hours % 24 }) : t("{hours} 小时后过期", { hours });
}
// The longest a link lives, for the bar that shows how much of it is left.
const SHARE_MAX_DAYS = 7;
/** How much of the longest lifetime a link has left, in percent. */
const life_left = (link) => Math.max(2, Math.min(100, (Date.parse(link.expires_at) - Date.now()) / (SHARE_MAX_DAYS * 24 * 3600 * 1000) * 100));
/** Renewal choices: the link lives this many days from now. */
const renew_items = (room) => [(view.value.share_days || [1, 3, 7]).map((days) => ({ label: t("从现在起 {count} 天（到 {time}）", { count: days, time: format_datetime(Date.now() + days * 24 * 3600 * 1000, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) }), onSelect: () => act("share_renew", { room_id: room.id, days }) }))];
// The room whose published link waits for the owner to confirm revoking it.
const revoking = ref(null);
/** A room's published link, if this browser published one: { url, expires_at }. */
const share_link = (room) => view.value.share_links?.[room.id] || null;

// The room whose name is being edited in place, and the typed name. The menu's 重命名 and a desktop double-click both start it.
const renaming_id = ref(""), rename_text = ref(""), rename_input = ref(null);
// Room names stay within 80 characters, the same limit as the topic form's name field.
const ROOM_TITLE_MAX = 80;
const set_rename_input = (element) => { rename_input.value = element; };
const can_rename = (room) => !view.value.directory_pending.includes(`rename:${room.id}`);

/** Turn the room's name into a field holding it, all selected. */
async function start_rename(room) {
  if (!can_rename(room)) return;
  rename_text.value = room.title;
  renaming_id.value = room.id;
  await nextTick();
  rename_input.value?.focus();
  rename_input.value?.select();
}

/** Save a changed, non-empty name (shown at once, put back with a notice if the site refuses); otherwise keep the old one. */
function commit_rename(room) {
  if (renaming_id.value !== room.id) return;
  renaming_id.value = "";
  const title = rename_text.value.trim();
  if (title && title !== room.title) act("manage_channel", { id: room.id, action: "rename", title });
}

/** Enter saves, except the Enter that confirms an input-method candidate. */
function rename_enter(event, room) {
  if (event.isComposing) return;
  event.preventDefault();
  commit_rename(room);
}

/** A menu that started the rename gives focus back to its trigger on closing; the name field keeps it instead. */
function keep_rename_focus(event) {
  if (renaming_id.value) event.preventDefault();
}

/** A second desktop mouse click renames the room in place; touch keeps a plain tap. */
function select_room(event, room) {
  if (event.detail === 2 && window.matchMedia("(hover: hover) and (pointer: fine)").matches &&
      (!event.pointerType || event.pointerType === "mouse") && !event.sourceCapabilities?.firesTouchEvents) {
    start_rename(room);
    return;
  }
  emit("select", room.id);
}

/** The room and every room under it in the directory, nested sub-rooms included. */
function with_descendants(room) {
  return [room, ...(children.value.get(room.id) || []).flatMap(with_descendants)];
}

const review_pinned = room => (view.value.launch?.host_experience?.review?.pinned_rooms || []).includes(room.id);
/** Pin a room for MOSS's next review (or unpin it); it leaves the skipped rooms in the same write. Reads the latest list first. */
async function pin_for_review(room, on) {
  try {
    await bridge.manage_experience();
    const review = view.value.launch?.host_experience?.review || {};
    const pinned = (review.pinned_rooms || []).filter(id => id !== room.id), excluded = review.exclude_rooms || [];
    await bridge.manage_experience({ action: "review", mode: "set", pinned_rooms: on ? [...pinned, room.id] : pinned,
      ...(on && excluded.includes(room.id) ? { exclude_rooms: excluded.filter(id => id !== room.id) } : {}) });
    bridge.notify("info", on ? t("「{title}」会在下次复盘时一定看。", { title: room.title || room.id }) : t("已把「{title}」移出下次复盘。", { title: room.title || room.id }));
  } catch (error) { bridge.notify("error", error.message); }
}

/** Keep actions targeted to the clicked channel without changing the open draft. */
function actions(room) {
  const state = row_attention(room)?.kind;
  const unread = is_unread(room);
  const waiting = WAITING_KINDS.has(state);
  const unread_tree = unread_descendants(room);
  return [[
    ...(unread_tree.length ? [{ label: t("标为已读（含子房间）"), icon: "i-lucide-check-check", onSelect: () => unread_descendants(room).forEach(item => mark_read(bridge, item, true)) }] : []),
    ...(unread || ["new", "failed", "quota"].includes(state) || waiting ? [{ label: t("标为已读"), icon: "i-lucide-check-check", onSelect: () => mark_read(bridge, current_room(room), true, waiting) }] : []),
    ...(!unread && state !== "new" && !waiting && room.latest_id ? [{ label: t("标为未读"), icon: "i-lucide-mail", onSelect: () => mark_unread(bridge, current_room(room)) }] : []),
    { label: t("重命名"), icon: "i-lucide-pencil", disabled: !can_rename(room), onSelect: () => start_rename(room) },
    { label: t("复制房间信息"), icon: "i-lucide-copy", onSelect: () => copy_reference(room) },
    ...(view.value.launch?.host_experience?.review?.configured === false ? [] : [review_pinned(room)
      ? { label: t("移出下次复盘"), icon: "i-lucide-sparkles", onSelect: () => pin_for_review(room, false) }
      : { label: t("加入下次复盘"), icon: "i-lucide-sparkles", onSelect: () => pin_for_review(room, true) }]),
    { label: t("分享"), icon: "i-lucide-share-2", children: [
      { label: t("分享房间"), icon: "i-lucide-share-2", onSelect: () => emit("manage", { room, action: "share_prepare" }) },
      { label: t("AI 制作分享卡"), icon: "i-lucide-sparkles", onSelect: () => bridge.request_steward("share-card", t("房间：{title}（ID {id}）", { title: room.title, id: room.id })) },
      ...(share_link(room) ? [...(share_link(room).expired ? [] : [{ label: t("复制分享链接"), icon: "i-lucide-link-2", onSelect: () => act("share_copy", room.id) }]),
        { label: t("撤销分享链接"), icon: "i-lucide-link-2-off", onSelect: () => { revoking.value = current_room(room); } }] : []),
      { label: t("导出对话"), icon: "i-lucide-upload", disabled: view.value.backup_pending, onSelect: () => act("backup", room.id) },
    ] },
  ], [
    { label: t("移至文件夹"), icon: "i-lucide-folder-input", disabled: (!room.folder_id && !view.value.folders?.length), children: [
      { label: t("移出文件夹"), icon: "i-lucide-folder-minus", disabled: !room.folder_id, onSelect: () => act("manage_channel", { id: room.id, action: "folder", folder_id: null }) },
      ...(view.value.folders || []).map((folder) => ({ label: folder.display_name || folder.name, icon: "i-lucide-folder", disabled: folder.pending || room.folder_id === folder.id, onSelect: () => act("manage_channel", { id: room.id, action: "folder", folder_id: folder.id }) })),
    ] },
    ...(room.preset === "task" || by_moss(room) ? [{ label: t("转为普通房间"), icon: "i-lucide-corner-up-left", onSelect: () => convert_room(current_room(room)) }] : []),
    ...(room.parent_room_id && !moss_rooms.value.has(room.parent_room_id) && room.preset !== "task" ? [room.detached
      ? { label: t("放回父房间"), icon: "i-lucide-corner-down-right", onSelect: () => act("manage_channel", { id: room.id, action: "detach", detached: false }) }
      : { label: t("设为独立房间"), icon: "i-lucide-corner-up-left", onSelect: () => act("manage_channel", { id: room.id, action: "detach", detached: true }) }] : []),
    ...(room.archive_after_days && !room.archived ? [{ label: room.pinned ? t("保留房间") : t("保留房间（{count} 小时后存档）", { count: archive_hours(room) }), icon: "i-lucide-hourglass", onSelect: () => act("manage_channel", { id: room.id, action: "auto-archive", days: 0 }) }] : []),
    { label: room.pinned ? t("取消固定") : t("固定房间"), icon: room.pinned ? "i-lucide-pin-off" : "i-lucide-pin", disabled: view.value.directory_pending.includes(`pin:${room.id}`), onSelect: () => act("manage_channel", { id: room.id, action: "pin", pinned: !room.pinned }) },
  ], [
    { label: room.archived ? t("恢复房间") : t("存档房间"), icon: room.archived ? "i-lucide-archive-restore" : "i-lucide-archive", disabled: view.value.archive_pending.includes(room.id) || (!room.archived && room.pinned), onSelect: () => emit("manage", { room: current_room(room), action: room.archived ? "restore" : "archive" }) },
    { label: t("销毁房间"), icon: "i-lucide-flame", color: "error", disabled: view.value.directory_pending.includes(`rename:${room.id}`) || room.pinned, onSelect: () => emit("manage", { room: current_room(room), action: "delete" }) },
  ]];
}

/** Copy the same `[房间 标题 #编号]` token a sidebar drag drops, for touch screens where the list is folded away. */
function copy_reference(room) {
  bridge.copy_text(t("[房间 {title} #{id}]", { title: reference_name(room.title), id: room.id }))
    .catch(() => bridge.notify("error", t("复制失败，请手动选中复制")));
}

function unread_descendants(room) {
  if (!children.value.has(room.id)) return [];
  return with_descendants(current_room(room)).filter(item => ["new", "failed", "quota"].includes(row_attention(item)?.kind));
}

</script>

<template>
  <div class="channel-directory-manager" @pointerenter="directory_hovered = $event.pointerType === 'mouse' || $event.pointerType === 'pen'" @pointerleave="directory_hovered = false"
    @pointerdown.capture="pointer_focus = true; directory_focused = false"
    @keydown.capture="pointer_focus = false; directory_focused = true"
    @focusin="directory_focused = !pointer_focus && $event.target.matches(':focus-visible')" @focusout="directory_focus_out">
    <div class="channel-directory-heading" :class="{ 'is-searching': search_open }">
      <button type="button" class="channel-section-toggle" :aria-expanded="rooms_open" @click="rooms_open = !rooms_open">
        <UIcon :name="rooms_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ directory_title }}
        <small v-if="!rooms_open && waiting_count" class="channel-waiting-count" :title="t('{count} 个房间在等你', { count: waiting_count })">
          <span class="sr-only">{{ t("{count} 个房间在等你", { count: waiting_count }) }}</span>
          <span aria-hidden="true">{{ waiting_count }}</span>
        </small>
      </button>
      <div class="channel-directory-actions">
        <UButton icon="i-lucide-search" color="neutral" :variant="search_open ? 'soft' : 'ghost'" size="xs" :aria-label="t('搜索房间')" :title="t('搜索房间')" :aria-expanded="search_open" @click="toggle_search()" />
        <UTooltip v-if="!touch_layout" :text="t('新建文件夹')"><UButton icon="i-lucide-folder-plus" color="neutral" variant="ghost" size="xs" :aria-label="t('新建文件夹')" :disabled="view.directory_pending.includes('create-folder')" @click="emit('create-folder')" /></UTooltip>
        <UTooltip :text="t('新建房间')"><UButton icon="i-lucide-plus" color="neutral" variant="ghost" size="xs" :aria-label="t('新建房间')" :disabled="view.directory_pending.includes('create-room')" @click="emit('create', null)" /></UTooltip>
        <UDropdownMenu :items="directory_actions" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu channel-directory-menu' }"><UButton icon="i-lucide-ellipsis" :aria-label="t('房间目录选项')" :title="t('排列、导入与导出')" size="xs" color="neutral" variant="ghost" /></UDropdownMenu>
        <input ref="import_input" type="file" accept=".zip,.json" multiple hidden :aria-label="t('选择房间备份')" @change="choose_imports">
      </div>
    </div>
    <div v-if="search_open && rooms_open" class="channel-room-search" role="search">
      <UInput ref="search_input" v-model="search_text" variant="none" size="sm" autocomplete="off" class="channel-search-input channel-room-search-input"
        :aria-label="t('输入房间名或拼音')" :placeholder="t('输入房间名或拼音')" @keydown="search_keydown">
        <template #leading><UIcon name="i-lucide-search" class="size-4 text-dimmed" aria-hidden="true" /></template>
        <template #trailing><UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" :aria-label="t('关闭')" :title="t('关闭（Esc）')" @click="toggle_search(false)" /></template>
      </UInput>
    </div>
    <nav v-show="rooms_open" :aria-label="t('协作房间列表')" class="channel-room-list" :class="{ 'is-recent': !manual_order }" data-room-directory>
      <div v-for="item in unconfirmed_launches" :key="`launch-${item.id}`" class="channel-room-row channel-room-unconfirmed">
        <UIcon name="i-lucide-circle-alert" class="channel-room-alert" />
        <UDropdownMenu :items="recovery_items(item)" :content="{ align: 'start', side: 'bottom', sideOffset: 6 }" :ui="{ content: 'channel-menu channel-topic-menu' }">
          <button type="button" class="channel-room-select" :title="item.error || t('结果未确认，点击重试或删除记录')"><span>{{ item.title }}</span><small class="channel-room-time">{{ t("未确认") }}</small></button>
        </UDropdownMenu>
      </div>
      <section v-for="(folder, folder_index) in shown_folders" :key="folder.order_id" class="channel-folder-section" :data-room-folder="folder.id" :data-drag-folder="folder.order_id">
       <template v-for="head in [folder_head(folder, folder_index)]" :key="folder.order_id">
       <MemoBlock v-if="folder.id" :deps="head.key">
       <UContextMenu :items="head.items" :ui="{ content: 'channel-menu channel-topic-menu' }">
       <div class="channel-folder-row" :class="{ active: head.collapsed && head.active }">
       <button class="channel-folder-heading" data-drop-folder data-drag-handle type="button" :disabled="folder.pending" :aria-label="folder.display_name || folder.name" :aria-expanded="!head.collapsed" :title="t('拖动文件夹排序；上下方向键移动')" @pointerdown="bridge.start_drag($event)" @keydown.up.prevent="act('move_folder', { id: folder.order_id, direction: -1 })" @keydown.down.prevent="act('move_folder', { id: folder.order_id, direction: 1 })" @click="toggle_folder(folder.id)"><UIcon :name="head.collapsed ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" /><UIcon name="i-lucide-folder" /><span class="channel-folder-name">{{ folder.display_name || folder.name }}</span><small class="channel-room-count channel-folder-room-count" :title="t('{count} 个房间', { count: folder.rooms.length })">{{ folder.rooms.length }}</small><small v-if="head.waiting" class="channel-waiting-count" :title="t('{count} 个房间在等你', { count: head.waiting })"><span class="sr-only">{{ t("{count} 个房间在等你", { count: head.waiting }) }}</span><span aria-hidden="true">{{ head.waiting }}</span></small><small v-if="head.lamp && !folder.pending" class="channel-directory-count channel-room-attention" :data-attention="head.lamp.kind" :data-running="head.lamp.running || undefined" :title="head.lamp.label"><span class="sr-only">{{ head.lamp.label }}</span><span class="channel-room-dot" aria-hidden="true" /></small><small v-else-if="folder.pending" class="channel-directory-count" aria-hidden="true">{{ t('保存中') }}</small></button>
        <div class="channel-folder-actions">
          <UTooltip :text="t('在{name}中新建房间', { name: folder.display_name || folder.name })"><UButton icon="i-lucide-plus" :aria-label="t('在{name}中新建房间', { name: folder.display_name || folder.name })" :disabled="folder.pending || head.creating" size="xs" color="neutral" variant="ghost" @click="emit('create', current_folder(folder))" /></UTooltip>
          <UDropdownMenu :items="head.items" :content="{ align: 'start', side: 'bottom', sideOffset: 6 }" :ui="{ content: 'channel-menu channel-topic-menu' }"><UButton icon="i-lucide-ellipsis" :aria-label="t('管理文件夹 {name}', { name: folder.display_name || folder.name })" :title="t('文件夹选项')" size="xs" color="neutral" variant="ghost" /></UDropdownMenu>
        </div>
       </div>
       </UContextMenu>
       </MemoBlock>
       </template>
       <div v-if="folder_open(folder.id)" :class="folder.id ? 'channel-folder-rooms' : 'channel-root-rooms'" :data-drop-folder="folder.id ? undefined : ''">
      <template v-for="entry in directory_rows(folder)" :key="entry.key">
      <button v-if="entry.toggle" type="button" class="channel-room-more" :style="{ marginInlineStart: `calc(${entry.depth} * var(--channel-nav-text, 13px))` }" @click="toggle_child_list(entry.parent_id)">{{ entry.label }}<small v-if="entry.waiting" class="channel-waiting-count" :title="t('{count} 个房间在等你', { count: entry.waiting })"><span class="sr-only">{{ t("{count} 个房间在等你", { count: entry.waiting }) }}</span><span aria-hidden="true">{{ entry.waiting }}</span></small><small v-if="entry.lamp" class="channel-room-time channel-room-attention" :data-attention="entry.lamp.kind" :data-running="entry.lamp.running || undefined" :title="entry.lamp.label"><span class="sr-only">{{ entry.lamp.label }}</span><span class="channel-room-dot" aria-hidden="true" /></small></button>
      <template v-else>
      <MemoBlock v-for="{ room, depth, expanded, label, highlight, rollup } in [entry]" :key="room.id" :deps="[display_timezone(), ...room_memo_fields(room), depth, expanded, label, highlight, rollup?.kind, rollup?.running, rollup?.label]">
      <template v-for="row in [room_row(room)]" :key="room.id">
      <UContextMenu :items="row.items" :content="{ onCloseAutoFocus: keep_rename_focus }" :ui="{ content: 'channel-menu channel-topic-menu' }">
        <div class="channel-room-row" :class="{ active: row.active || highlight, 'is-destroying': row.destroying}" :style="{ marginInlineStart: depth ? `calc(${depth} * var(--channel-nav-text, 13px))` : undefined }" :data-drag-room="room.id" :inert="row.destroying || undefined">
          <button class="channel-room-grip" data-drag-handle :aria-label="t('拖动 {name}', { name: room.title })" :title="t('拖动排序；上下方向键移动')"  @pointerdown="bridge.start_drag($event)" @keydown.up.prevent="act('move_channel', { id: room.id, direction: -1, folder_id: room.folder_id || null })" @keydown.down.prevent="act('move_channel', { id: room.id, direction: 1, folder_id: room.folder_id || null })"><UIcon name="i-lucide-grip-vertical" /></button>
          <div class="channel-room-content"><UTooltip v-if="label" :text="label" :ui="{ content: 'channel-topic-tooltip' }"><button class="channel-child-toggle" type="button" :aria-expanded="expanded" :aria-label="label" @click.stop="toggle_parent(room.id)"><UIcon :name="expanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" /></button></UTooltip><span v-if="renaming_id === room.id" class="channel-room-rename"><input :ref="set_rename_input" v-model="rename_text" :maxlength="ROOM_TITLE_MAX" :aria-label="t('{name} 的新名称', { name: room.title })" autocomplete="off"
            @keydown.enter="rename_enter($event, room)" @keydown.esc.prevent.stop="renaming_id = ''" @blur="commit_rename(room)" @click.stop @dblclick.stop @contextmenu.stop /></span><button v-else class="channel-room-select" data-drag-title :title="row.title" :aria-label="row.attention ? undefined : room.title" :aria-current="row.active ? 'page' : undefined" @pointerdown="bridge.start_drag($event)" @click="select_room($event, room)"><span class="channel-room-name"><span>{{ room.title }}</span><small class="channel-room-count">{{ room.message_count ?? 0 }}</small><UIcon v-if="room.preset === 'task'" name="i-lucide-clipboard-check" class="channel-room-mark channel-room-task" :title="t('任务房间：一位成员独立完成一件事，做完由程序回报')" :aria-label="t('任务房间')" /><img v-else-if="by_moss(room)" class="channel-room-mark channel-room-moss" :src="moss_mark" :title="t('由 MOSS 新建')" :alt="t('由 MOSS 新建')" /><UIcon v-if="room.pinned" name="i-lucide-pin" class="channel-room-pin" :aria-label="t('已固定')" /><UIcon v-else-if="row.archive_hint" name="i-lucide-hourglass" class="channel-room-expiring" :title="row.archive_hint" :aria-label="row.archive_hint" /></span><small v-if="rollup || row.attention" class="channel-room-time channel-room-attention" :data-attention="(rollup || row.attention).kind" :data-running="(rollup || row.attention).running || undefined" :title="(rollup || row.attention).label"><span class="sr-only">{{ (rollup || row.attention).label }}</span><span aria-hidden="true">{{ row.time }}</span><span class="channel-room-dot" aria-hidden="true" /></small><small v-else class="channel-room-time channel-room-attention" aria-hidden="true"><span>{{ row.time }}</span><span class="channel-room-dot" /></small></button></div>
          <div class="channel-room-actions">
            <UTooltip :text="room.archived ? t('恢复房间') : room.pinned ? t('已固定的房间不能存档') : t('存档房间')" :ui="{ content: 'channel-topic-tooltip' }">
              <UButton :icon="room.archived ? 'i-lucide-archive-restore' : 'i-lucide-archive'" :aria-label="room.archived ? t('恢复 {name}', { name: room.title }) : t('存档 {name}', { name: room.title })" class="channel-room-archive" :class="{ 'is-restore': room.archived }" size="xs" color="neutral" variant="ghost" :disabled="row.archiving || (!room.archived && room.pinned)" @click="emit('manage', { room: current_room(room), action: room.archived ? 'restore' : 'archive' })" />
            </UTooltip>
            <UDropdownMenu :items="row.items" :content="{ align: 'start', side: 'bottom', sideOffset: 6, onCloseAutoFocus: keep_rename_focus }" :ui="{ content: 'channel-menu channel-topic-menu' }"><UButton icon="i-lucide-ellipsis" :aria-label="t('管理 {name}', { name: room.title })" :title="t('更多操作')" size="xs" color="neutral" variant="ghost" /></UDropdownMenu>
          </div>
        </div>
      </UContextMenu>
      </template>
      </MemoBlock>
      </template>
      </template>
      <button v-if="list_toggle_label(folder)" type="button" class="channel-room-more" @click="toggle_room_list(folder)">{{ list_toggle_label(folder) }}<small v-for="count in [hidden_waiting(folder)]" v-show="count" :key="count" class="channel-waiting-count" :title="t('{count} 个房间在等你', { count })"><span class="sr-only">{{ t("{count} 个房间在等你", { count }) }}</span><span aria-hidden="true">{{ count }}</span></small><small v-for="lamp in [hidden_list_lamp(folder)]" v-show="lamp" :key="lamp?.kind" class="channel-room-time channel-room-attention" :data-attention="lamp?.kind" :data-running="lamp?.running || undefined" :title="lamp?.label"><span class="sr-only">{{ lamp?.label }}</span><span class="channel-room-dot" aria-hidden="true" /></small></button>
      <div v-if="view.creating_room && (view.creating_room.folder_id || '') === folder.id" class="channel-room-row channel-room-creating" :class="{ active: view.creating_room.opened && !view.room?.id }" role="status" :aria-label="t('正在创建：{name}', { name: view.creating_room.title })">
        <span aria-hidden="true"></span>
        <div class="channel-room-select">
          <span>{{ view.creating_room.title }}</span>
          <LoadingOrb state="working" :size="20" inline class="channel-room-orb" aria-hidden="true" />
        </div>
      </div>
       </div>
      </section>
      <p v-if="search_query && !shown_folders.length" role="status" class="channel-directory-empty">{{ t("没有匹配的房间") }}</p>
      <div v-if="!rooms.length && view.rooms_loading" :aria-label="t('正在读取房间…')" aria-busy="true">
        <div class="channel-room-row pointer-events-none" aria-hidden="true">
          <span></span>
          <div class="channel-room-select"><USkeleton class="h-[17px] w-1/2" /><USkeleton class="ml-auto h-3 w-10 shrink-0" /></div>
        </div>
      </div>
      <p v-else-if="!rooms.length" class="channel-directory-empty">{{ t("暂无协作房间") }}</p>
    </nav>
    <UButton v-show="rooms_open" icon="i-lucide-archive" color="neutral" variant="ghost" class="channel-archive-toggle" aria-haspopup="dialog" @click="emit('archives')"><span class="channel-archive-label">{{ t("已存档") }}</span><small v-if="archived_count" class="channel-archive-count">{{ archived_count }}</small></UButton>
    <UButton v-show="rooms_open && (shared_rooms.length || jobs.length)" :icon="active_job ? 'i-lucide-loader-circle' : 'i-lucide-share-2'" :ui="{ leadingIcon: active_job ? 'animate-spin' : '' }" color="neutral" variant="ghost" class="channel-archive-toggle" aria-haspopup="dialog" @click="shares_open = true"><span class="channel-archive-label">{{ t("已分享") }}</span><small class="channel-archive-count">{{ share_badge }}</small></UButton>
    <SitesPanel :visible="rooms_open" />
    <UModal v-model:open="convert_open" :title="t('转为普通房间')"
      :description="t('将移除任务和 MOSS 图标，解除任务绑定。若房间来自群委托，进行中的委托会取消，群窗口不再续传或接收自动回报。消息和历史关联保留，此操作不可撤销。')"
      :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal' }">
      <template #footer>
        <UButton color="neutral" variant="ghost" :label="t('取消')" @click="convert_open = false" />
        <UButton color="primary" :label="t('转为普通房间')" @click="confirm_convert_room" />
      </template>
    </UModal>
    <UModal v-model:open="shares_open" :title="t('已分享的房间')" :description="t('过期后仍可续期恢复原链接。续期只延长时间，内容不变；要换成最新内容，在房间菜单里重新分享。')"
      :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal share-dialog', body: 'dialog-body' }">
      <template #body>
        <section v-if="jobs.length" class="share-jobs">
          <h3>{{ t("分享任务") }}</h3>
          <article v-for="job in jobs" :key="job.id" class="share-job">
            <div class="share-job-title"><strong>{{ job.room_title }}</strong><span>{{ phase_label(job) }}</span></div>
            <template v-if="job.phase === 'publishing'">
              <progress :value="job.progress.bytes_done" :max="job.progress.bytes_total || 1" :aria-label="t('上传进度')" />
              <small>{{ bridge.attachment_size(job.progress.bytes_done) }} / {{ bridge.attachment_size(job.progress.bytes_total) }}</small>
            </template>
            <p v-if="job.error" class="text-error">{{ job.error }}</p>
            <div class="share-job-actions">
              <UButton v-if="job.phase === 'ready'" size="xs" :label="t('打开确认')" @click="job_action('open', job)" />
              <UButton v-if="['ready','preparing','publishing'].includes(job.phase)" size="xs" color="neutral" variant="soft" :label="t('取消')" @click="job_action('cancel', job)" />
              <UButton v-if="['failed','cancelled'].includes(job.phase)" size="xs" :label="t('重试')" @click="job_action('retry', job)" />
              <UButton v-if="job.phase === 'failed' && job.adjustable" size="xs" color="neutral" variant="soft" :label="t('调整附件')" @click="job_action('open', job)" />
              <UButton v-if="['failed','cancelled','published'].includes(job.phase)" size="xs" color="neutral" variant="ghost" :label="t('清除')" @click="job_action('dismiss', job)" />
            </div>
          </article>
        </section>
        <ul class="shared-rooms">
          <li v-for="room in shared_rooms" :key="room.id" class="shared-room" :class="{ 'is-soon': expires_soon(room.share_link) }">
            <div class="shared-room-main">
              <strong :title="room.title">{{ room.title }}</strong>
              <a class="shared-room-url" :href="room.share_link.url" target="_blank" rel="noopener noreferrer" :title="room.share_link.url">{{ room.share_link.url.replace(/^https?:\/\//, "") }}</a>
            </div>
            <div class="shared-room-side">
              <span class="shared-room-expiry"><UIcon name="i-lucide-clock" />{{ expiry_label(room.share_link) }}</span>
              <div class="shared-room-actions">
                <UButton v-if="!room.share_link.expired" size="xs" color="neutral" variant="soft" :label="t('查看分享卡')" @click="shares_open = false; act('open_share_card', room.id)" />
                <UButton v-if="!jobs.some(job => job.room_id === room.id) && view.share_tasks?.[room.id]?.phase === 'publishing'" color="primary" size="xs" variant="soft"
                  :label="view.share_tasks[room.id].upload ? t('正在上传附件 {done}/{total}', view.share_tasks[room.id].upload) : t('正在上传…')"
                  @click="shares_open = false; emit('manage', { room, action: 'share_open' })" />
                <template v-if="!room.share_link.expired"><UTooltip :text="t('复制链接')"><UButton icon="i-lucide-copy" size="xs" color="neutral" variant="ghost" :aria-label="t('复制「{name}」的分享链接', { name: room.title })" @click="act('share_copy', room.id)" /></UTooltip>
                <UTooltip :text="t('打开分享页')"><UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="ghost" :aria-label="t('打开「{name}」的分享页', { name: room.title })" :to="room.share_link.url" target="_blank" rel="noopener noreferrer" /></UTooltip></template>
                <UDropdownMenu :items="renew_items(room)" :content="{ align: 'start', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton icon="i-lucide-timer-reset" :label="t('续期')" size="xs" color="neutral" variant="soft" :aria-label="t('续期「{name}」的分享链接', { name: room.title })" /></UDropdownMenu>
                <UTooltip :text="t('撤销链接')"><UButton icon="i-lucide-link-2-off" size="xs" color="neutral" variant="ghost" class="shared-room-revoke" :aria-label="t('撤销「{name}」的分享链接', { name: room.title })" @click="revoking = room" /></UTooltip>
              </div>
            </div>
            <span class="shared-room-life" aria-hidden="true"><i :style="{ width: `${life_left(room.share_link)}%` }"></i></span>
          </li>
        </ul>
      </template>
    </UModal>
    <ImportDialog v-model:open="import_open" />
    <ConfirmDialog :open="Boolean(revoking)" :title="t('撤销「{name}」的分享链接', { name: revoking?.title || '' })" :description="t('分享站上的这份记录会立即删除，打开链接的人会看到“分享不存在”。')"
      :items="[t('已经下载的离线网页文件不受影响。')]" :confirm-label="t('撤销链接')" danger @update:open="(value) => { if (!value) revoking = null; }" @confirm="act('share_revoke', revoking.id)" />
  </div>
</template>

<style scoped>
.channel-room-orb { flex: none; width: 20px; height: 1lh; overflow: visible; }
.channel-waiting-count { flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; margin-left: 6px; padding: 0 5px; border-radius: 8px; background: color-mix(in srgb, var(--ui-warning) 12%, transparent); color: var(--ui-warning); font-size: 11px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; }
.share-jobs { display: grid; gap: .65rem; margin-bottom: 1rem; }
.share-jobs h3 { font-weight: 600; }
.share-job { display: grid; gap: .35rem; border-bottom: 1px solid var(--ui-border); padding: .45rem 0 .7rem; }
.share-job-title, .share-job-actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
.share-job-title { justify-content: space-between; }
.share-job-title strong, .share-job p { overflow-wrap: anywhere; }
.share-job-title span, .share-job small { color: var(--ui-text-muted); }
.share-job progress { appearance: none; width: 100%; height: 6px; border: 0; border-radius: 999px; overflow: hidden; background: var(--ui-bg-accented); accent-color: var(--channel-accent, var(--ui-primary)); }
.share-job progress::-webkit-progress-bar { border-radius: 999px; background: var(--ui-bg-accented); }
.share-job progress::-webkit-progress-value { border-radius: 999px; background: var(--channel-accent, var(--ui-primary)); }
.share-job progress::-moz-progress-bar { border-radius: 999px; background: var(--channel-accent, var(--ui-primary)); }
.channel-room-alert { justify-self: center; width: 14px; height: 14px; color: var(--ui-error); }
</style>
