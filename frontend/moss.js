import moss_idle_src from "./moss-idle.png";
import moss_running_src from "./moss-running.png";
import moss_waiting_src from "./moss-waiting.png";
import { reactive } from "vue";
import { locale, t } from "./i18n.js";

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
export const WINDOW_DEFAULTS = { habit: "", about: "", work_policy: "small", daily_limit: 30, daily_tasks: 5, adapter: "", model: "", effort: "", read_directories: [], skills: [] };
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

/**
 * What this computer knows about MOSS's chat channels, kept for the page's life and shared by the window list and 加入群
 * (#17304, #17306): `channels` (whether one is bound, MOSS's account) and `groups`, every group MOSS's account is in with
 * its counts, waiting question and whether it is on (`channel`, `channel_label` added). Both stay `null` until the first
 * read; a later read replaces them in place, and a failed one keeps what was there and sets `error`.
 */
export const moss_local = reactive({ channels: null, groups: null, error: "", loading: false });
let moss_local_reading = null;
/** Reads the channels and their groups again; a read already under way is shared. */
export function load_moss_local(bridge) {
  moss_local_reading ||= (async () => {
    moss_local.loading = true;
    try {
      const channels = (await bridge.local_request("notify", {})).channels || [];
      const lists = await Promise.all(channels.filter((item) => item.capabilities?.groups && item.ready).map(async (channel) =>
        ((await bridge.local_request("notify", { channel: channel.id, action: "groups" })).groups || [])
          .map((group) => ({ ...group, channel: channel.id, channel_label: channel.label }))));
      Object.assign(moss_local, { channels, groups: lists.flat(), error: "" });
    } catch (error) {
      Object.assign(moss_local, { channels: moss_local.channels || [], groups: moss_local.groups || [], error: error.message });
    } finally { moss_local.loading = false; moss_local_reading = null; }
  })();
  return moss_local_reading;
}
