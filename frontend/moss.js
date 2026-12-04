import moss_idle_src from "./moss-idle.png";
import moss_running_src from "./moss-running.png";
import moss_waiting_src from "./moss-waiting.png";
import { computed, effectScope, reactive, watch } from "vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import { locale, t } from "./i18n.js";
import { failure_dismissed, is_unread, wait_ended } from "./room-seen.js";

/**
 * MOSS's three kinds of window (`.dev/plans/MOSS对外窗口/` §12.1): the owner's own (主理人), the private chat every channel
 * comes into (私聊), and one per chat group. Each is a room of its kind; all show as MOSS pages.
 */
export const MOSS_KINDS = ["steward", "steward_private", "steward_group"];
export const is_moss_room = (room) => MOSS_KINDS.includes(room?.system_kind);
/** The key a group window's settings are kept under (`steward.windows`), from its room's `window`. */
export const moss_window_key = (room) => room?.window ? `${room.window.channel}:${room.window.chat_id}` : "";
/** A MOSS window's name (主理人, 私信, a group by its title), or "" for any other room: where a relay came from or went. */
export function moss_window_name(room) {
  if (room?.system_kind === "steward") return t("MOSS · 主理人");
  if (room?.system_kind === "steward_private") return t("MOSS · 私信");
  if (room?.system_kind === "steward_group") return t("MOSS · {name}", { name: room.title || room.window?.chat_id || "" });
  return "";
}
/**
 * When a scheduled duty runs (`schedule: {at, weekdays?}`, weekdays 0–6 from Sunday, none for every day), in the page's
 * language; "" for a duty that answers to state instead of the clock.
 */
export function duty_schedule_label(schedule) {
  if (!schedule?.at) return "";
  const days = (schedule.weekdays || []).slice().sort();
  if (!days.length || days.length === 7) return t("每天 {at}", { at: schedule.at });
  // 2023-01-01 was a Sunday: day n of the week is that date plus n.
  const names = days.map((day) => new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(2023, 0, 1 + day)));
  return t("{days} {at}", { days: names.join(t("、")), at: schedule.at });
}
/** A group window's settings when the owner has not set them (the computer's own defaults, `group-settings`). */
// `adapter` empty: the group runs on 主理人's software. `read_directories`: the folders it may read (#16489; an older
// computer keeps one in `read_directory`, see `read_directories_of`).
export const GROUP_NOTE_LIMIT = 1000;
export const WINDOW_DEFAULTS = { note: "", work_policy: "small", daily_limit: 30, daily_tasks: 5, adapter: "", model: "", effort: "", service_tier: "", read_directories: [], skills: [] };
/** A group's readable folders, from the list or an older single `read_directory`. */
export const read_directories_of = (value = {}) => Array.isArray(value.read_directories) ? value.read_directories : value.read_directory ? [value.read_directory] : [];
/** The fields of one group's draft that differ from what is saved, defaults filled in: what `group-settings` is sent. */
export function window_changes(draft = {}, saved = {}) {
  const value = (source, field) => field === "read_directories" ? read_directories_of(source) : source[field] ?? WINDOW_DEFAULTS[field];
  return Object.fromEntries(Object.keys(WINDOW_DEFAULTS).filter((field) => JSON.stringify(value(draft, field)) !== JSON.stringify(value(saved, field)))
    .map((field) => [field, value(draft, field)]));
}

/**
 * MOSS's picture for its room's state: waiting on the user, at work, or idle. No text label; the title says it on hover.
 * @param {object|undefined} room The MOSS room from the room list (`attention`, `running`).
 * @param {boolean} [running] The open room's own live state, fresher than the list's.
 * @returns {{ src: string, title: string, state: string }}
 */
export function moss_avatar(room, running = false) {
  if (room?.attention === "waiting_user") return { src: moss_waiting_src, title: t("MOSS 在等你回答"), state: "waiting" };
  if (running || room?.running || room?.attention === "running") return { src: moss_running_src, title: t("MOSS 正在工作"), state: "running" };
  return { src: moss_idle_src, title: t("MOSS 待机"), state: "idle" };
}

/**
 * A room's one-line state at the end of its sidebar row (MOSS's entry uses the same, #15888); the wait timestamp
 * takes precedence over legacy attention.
 * @returns {{ kind: string, label: string } | null}
 */
export function room_attention(room, running) {
  if (room.waiting_user_since > 0) return { kind: "awaiting", label: t("在等你") };
  const { attention } = room;
  if (attention === "waiting_user") return { kind: attention, label: t("等你回答") };
  if (attention === "failed") return { kind: attention, label: t("执行失败") };
  if (attention === "running" || running) return { kind: "running", label: t("进行中") };
  return null;
}

/** Whether the open room has a run going, from its live member states (fresher than the room list). */
export function moss_running(room) {
  return (room?.free?.members || []).some((member) => ["dispatched", "started"].includes(member.execution?.status));
}

/**
 * One MOSS window's state as its room row would draw it, shared by the sidebar entry and the window tabs (#23958, #24197):
 * live for the open window, else its directory entry, so a window not on screen still shows it is at work.
 * @param {object} room The window's room from the room list.
 * @param {object} [open_room] The room on screen, with its live member states.
 * @returns {{ kind: string, label: string, running?: boolean } | null}
 */
export function moss_window_state(room, open_room) {
  const is_open = Boolean(open_room?.free) && room.id === open_room.id;
  const entry = is_open && Object.hasOwn(open_room, "attention") ? open_room : room;
  if (is_open ? moss_running(open_room) : room.running) return { kind: "running", label: t("进行中"), running: true };
  const own = room_attention(entry, false);
  const asks = own?.kind === "running" || (own?.kind === "failed" && failure_dismissed(entry))
    || (own?.kind === "awaiting" && wait_ended(entry)) ? null : own;
  if (asks) return asks;
  if (!is_open && is_unread(room)) return { kind: "new", label: t("有新结果") };
  return null;
}

/** The tone each report state is drawn in: amber only when the user is the one waited on. */
const REPORT_TONES = { completed: "completed", waiting_user: "waiting_user", waiting: "waiting", failed: "failed", unreported: "unreported", cancelled: "cancelled", running: "running" };

/**
 * The words for where a delegated piece of work stands, shared by the send card and MOSS's rail.
 * @param {string} state `relay_report_state`, or `running` for work under way without a report yet.
 * @param {boolean} [moss] Whether MOSS sent it; another host's relay reads "等主持人决定".
 * @returns {string} The label, or "" when the state has none.
 */
export function report_state_label(state, moss = true) {
  if (state === "completed") return t("已完成");
  if (state === "waiting_user") return t("等你决定");
  if (state === "waiting") return moss ? t("等 MOSS 决定") : t("等主持人决定");
  if (state === "failed") return t("失败");
  if (state === "cancelled") return t("已取消");
  if (state === "unreported") return t("未回报");
  if (state === "running") return t("进行中");
  return "";
}
export const report_tone = (state) => REPORT_TONES[state] || "";

/** A MOSS send card's state: its report once the program has one, else the work is under way. */
export const delegation_state = (message) => message.relay_report_state || "running";

const local_empty = () => ({ channels: null, groups: null, error: "", loading: false });
const steward_empty = () => ({ status: null, settings: null, error: "", loading: false });
export const moss_local = reactive(local_empty());
export const moss_steward = reactive(steward_empty());
export const moss_scope_state = reactive({ key: "", generation: 0 });
export const moss_work = reactive(new Map());
const reads = create_latest_guard();
const writes = create_latest_guard();
const pending = new Map();
let confirmed = null;
let local_reading, steward_reading;
let channel_identity = null;
let observed_view, scope_effect;

/** Keep only the current connection's snapshots and invalidate its predecessor's operations. */
export function use_moss_scope(view) {
  const scope = computed(() => cache_scope(view.value));
  // The shared state can still be read after the drawer or tab that registered it unmounts.
  if (observed_view !== view) {
    scope_effect?.stop();
    observed_view = view;
    scope_effect = effectScope(true);
    scope_effect.run(() => watch(scope, reset_moss_scope, { immediate: true, flush: "sync" }));
  }
  return scope;
}

function reset_moss_scope(key) {
  if (key === moss_scope_state.key) return;
  reads.invalidate_all();
  writes.invalidate_all();
  pending.clear();
  confirmed = local_reading = steward_reading = channel_identity = null;
  moss_work.clear();
  Object.assign(moss_local, local_empty());
  Object.assign(moss_steward, steward_empty());
  moss_scope_state.key = key;
  moss_scope_state.generation += 1;
}

/** Refresh the shared channel and group list without displaying groups from a replaced account. */
export function load_moss_local(bridge, { fresh = false } = {}) {
  if (local_reading && !fresh) return local_reading;
  const key = "channels", token = reads.next(key);
  moss_local.loading = true;
  local_reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const channels = (await bridge.local_request("notify", {})).channels || [];
      if (!reads.is_current(token, key)) return;
      const identity = JSON.stringify(channels.filter((item) => item.capabilities?.groups)
        .map((item) => [item.id, item.account_id || "", Boolean(item.ready)]).sort());
      if (channel_identity !== null && identity !== channel_identity) {
        moss_local.groups = null;
        moss_local.error = "";
      }
      channel_identity = identity;
      moss_local.channels = channels;
      const lists = await Promise.all(channels.filter((item) => item.capabilities?.groups && item.ready).map(async (channel) =>
        ((await bridge.local_request("notify", { channel: channel.id, action: "groups" })).groups || [])
          .map((group) => ({ ...group, channel: channel.id, channel_label: channel.label }))));
      if (reads.is_current(token, key)) Object.assign(moss_local, { groups: lists.flat(), error: "" });
    } catch (error) {
      if (reads.is_current(token, key)) moss_local.error = error.message;
    } finally {
      if (reads.is_current(token, key)) { moss_local.loading = false; local_reading = null; }
    }
  });
  return local_reading;
}

function publish_settings() {
  moss_steward.settings = [...pending.values()].reduce((settings, apply) => apply(settings || {}), confirmed);
  if (moss_steward.status) moss_steward.status = { ...moss_steward.status, settings: moss_steward.settings };
}

function invalidate_steward_read() {
  reads.invalidate("steward");
  steward_reading = null;
  moss_steward.loading = false;
}

/** Apply one window's fields without replacing other windows or rows. */
export function patch_moss_window(settings, window, patch) {
  if (window === "private") return { ...settings, private: { ...settings.private, ...patch } };
  if (window) return { ...settings, windows: { ...settings.windows, [window]: { ...settings.windows?.[window], ...patch } } };
  return { ...settings, ...patch };
}

/** Overlay a local change and settle only that operation, never a whole response snapshot. */
export function begin_moss_change(key, apply) {
  const token = writes.next(key);
  invalidate_steward_read();
  pending.delete(key);
  pending.set(key, apply);
  publish_settings();
  return (ok) => {
    if (!writes.is_current(token, key)) return false;
    invalidate_steward_read();
    if (ok) confirmed = apply(confirmed || {});
    pending.delete(key);
    publish_settings();
    return true;
  };
}

/** Read current status; discard responses that crossed a write or a connection switch. */
export function load_moss_steward(bridge) {
  if (steward_reading) return steward_reading;
  const key = "steward", token = reads.next(key);
  moss_steward.loading = true;
  steward_reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const status = await bridge.local_request("steward", { lang: locale });
      if (!reads.is_current(token, key)) return;
      confirmed = status.settings || {};
      moss_steward.status = status;
      moss_steward.error = "";
      publish_settings();
    } catch (error) {
      if (reads.is_current(token, key)) { moss_steward.error = error.message; throw error; }
    } finally {
      if (reads.is_current(token, key)) { moss_steward.loading = false; steward_reading = null; }
    }
  });
  return steward_reading;
}

/** Refresh a room's delegated work, retaining its last snapshot on transient failure. */
export function load_moss_work(bridge, room_id) {
  const key = JSON.stringify([moss_scope_state.key, room_id]);
  if (!moss_work.has(key)) moss_work.set(key, { items: null, unsupported: false, reading: null, again: false });
  const entry = moss_work.get(key);
  if (entry.unsupported) return null;
  if (entry.reading) { entry.again = true; return entry.reading; }
  const token = reads.next(key);
  entry.reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const { items } = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/steward-work`);
      if (reads.is_current(token, key) && Array.isArray(items)) entry.items = items;
    } catch (error) {
      if (reads.is_current(token, key) && [404, 405].includes(error.status)) entry.unsupported = true;
    } finally {
      if (reads.is_current(token, key)) {
        entry.reading = null;
        if (entry.again && !entry.unsupported) { entry.again = false; load_moss_work(bridge, room_id); }
      }
    }
  });
  return entry.reading;
}
