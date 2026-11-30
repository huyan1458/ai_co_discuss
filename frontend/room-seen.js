// The owner's read position per room, kept by the room backend so every device agrees (#15998, #16003, Fable #16010):
// a room with messages after it shows "有新结果"; "标为已读" moves it to the latest message (and may hide the current
// failure), "标为未读" moves it back one message. The room list carries `owner_read_until` and `failure_dismissed_at`;
// a change shows at once from a local override and is sent in the background, rolled back with a notice if it fails.
import { shallowRef } from "vue";
import { create_latest_guard } from "./latest-guard.js";
import { t } from "./i18n.js";

// { [room_id]: { read, dismissed, wait_ended } } — local intent not yet reflected in the room list; `wait_ended` is the
// `waiting_user_since` the owner told not to wait for, so a later wait shows again.
const overrides = shallowRef({});
const writes = create_latest_guard();

function replace_override(id, entry) {
  const rest = { ...overrides.value };
  if (entry) rest[id] = entry; else delete rest[id];
  overrides.value = rest;
}

function confirmed(room, entry) {
  if (!entry?.saved) return false;
  if (Number.isFinite(entry.saved_after_seq) && Number.isFinite(room._read_seq) && room._read_seq > entry.saved_after_seq) return true;
  return room.owner_read_until === entry.read
    && (room.failure_dismissed_at || 0) === entry.dismissed
    && (!entry.wait_ended || room.waiting_user_since !== entry.wait_ended);
}

function current(room) {
  const entry = overrides.value[room.id];
  let local = entry;
  while (local?.failed) local = local.before;
  if (confirmed(room, local)) {
    // current() also runs in Vue computations, so defer shared state changes.
    queueMicrotask(() => {
      if (overrides.value[room.id] === entry) replace_override(room.id, null);
    });
    local = null;
  }
  return {
    read: local ? local.read : room.owner_read_until ?? room.latest_id ?? 0,
    dismissed: local ? local.dismissed : room.failure_dismissed_at ?? 0,
    wait_ended: local?.wait_ended || 0,
  };
}

/** Whether the room has messages after the owner's read position. */
export const is_unread = (room) => (room.latest_id || 0) > current(room).read;

/** Whether the room's failure was dismissed and nothing has happened since. */
export const failure_dismissed = (room) => {
  const { dismissed } = current(room);
  return dismissed > 0 && (room.latest_id || 0) <= dismissed;
};

async function send(bridge, room, payload, next) {
  const id = room.id, version = writes.next(id);
  const entry = { ...next, before: overrides.value[id] };
  replace_override(id, entry);
  // Preserve click order at the server too, without delaying the optimistic change.
  entry.write = Promise.resolve(entry.before?.write).catch(() => {}).then(() =>
    bridge.request(`/api/rooms/${encodeURIComponent(id)}/owner-read`, payload));
  try {
    const saved = await entry.write;
    const saved_after_seq = typeof bridge.rooms_read_seq === "function" ? bridge.rooms_read_seq() : undefined;
    Object.assign(entry, { saved: true, saved_after_seq, read: saved.owner_read_until, dismissed: saved.failure_dismissed_at, before: null });
    if (overrides.value[id] === entry) replace_override(id, entry);
    void bridge.execute?.("refresh", { room: Boolean(payload.end_wait || payload.dismiss_failure) });
  } catch (problem) {
    entry.failed = true;
    if (!writes.is_current(version, id)) return;
    let previous = entry.before;
    while (previous?.failed) previous = previous.before;
    replace_override(id, previous);
    bridge.notify?.("error", t("已读状态没有保存：{reason}", { reason: problem?.message || "" }));
  }
}

/** Whether the owner just ended the room's current wait ("不用等我") and the room list has not caught up yet. */
export const wait_ended = (room) => room.waiting_user_since > 0 && current(room).wait_ended === room.waiting_user_since;

/** Mark the room read up to its latest message; `dismiss` hides failures/quota and `clear_wait` ends open waits. */
export function mark_read(bridge, room, dismiss = false, clear_wait = false) {
  const latest = room.latest_id || 0;
  const now = current(room);
  const needs_wait = clear_wait && room.waiting_user_since > 0 && now.wait_ended !== room.waiting_user_since;
  if (now.read >= latest && (!dismiss || now.dismissed >= latest) && !needs_wait) return;
  send(bridge, room, { message_id: latest, ...(dismiss ? { dismiss_failure: true } : {}), ...(needs_wait ? { end_wait: true } : {}) },
    { read: Math.max(now.read, latest), dismissed: dismiss ? latest : now.dismissed, wait_ended: needs_wait ? room.waiting_user_since : now.wait_ended });
}

/** Mark the room unread: its latest message counts as not yet seen. */
export function mark_unread(bridge, room) {
  const latest = room.latest_id || 0;
  if (!latest) return;
  send(bridge, room, { message_id: latest, unread: true }, { read: latest - 1, dismissed: current(room).dismissed, wait_ended: current(room).wait_ended });
}

/** "不用等我": end the room's open waits for the owner without writing in it (a host can mark a finished hand-over as waiting). */
export function end_wait(bridge, room) {
  const now = current(room);
  send(bridge, room, { message_id: Math.min(now.read, room.latest_id || 0), end_wait: true },
    { ...now, wait_ended: room.waiting_user_since });
}
