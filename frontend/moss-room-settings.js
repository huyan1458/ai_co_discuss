import { computed, inject, reactive, ref, watch } from "vue";
import { MOSS_KINDS, WINDOW_DEFAULTS, begin_moss_change, load_moss_local, load_moss_steward, moss_local, moss_scope_state, moss_steward, moss_window_key, patch_moss_window, read_directories_of, use_moss_scope } from "./moss.js";
import { locale, t } from "./i18n.js";
import { create_latest_guard } from "./latest-guard.js";

/** The room whose memory editor should open after switching tabs. */
export const memory_editor_room = ref("");

export function can_clear_window(view) {
  return MOSS_KINDS.includes(view.room?.system_kind) && !view.room.archived && view.access?.can_manage && view.launch?.available;
}

/** Archive this specific window and open its replacement through the existing local operation. */
export async function clear_window(bridge, room) {
  const window = room.system_kind === "steward_group" ? moss_window_key(room) : room.system_kind === "steward_private" ? "private" : "main";
  const result = await bridge.local_request("steward-window-clear", { window, room_id: room.id });
  await bridge.show_steward_room(result.room_id);
  bridge.notify("info", t("已开始新对话，原来的对话在“旧对话”里"));
}

/**
 * MOSS's own settings for one of its windows, as rows of the 房间 page's 协作设置 (#16948): what is saved for this
 * window (`steward` / `steward.private` / `steward.windows[<group>]`), its memory, past conversations and, for 主理人, the
 * groups it is in. Every row saves on its own as soon as it changes: the page shows the new value at once and puts back
 * only that row, with the reason, when the computer refuses.
 *
 * @param {object} bridge The page bridge (`local_request`, `notify`, `write_create_preferences`, `show_steward_room`).
 * @param {() => object} room_of The open room.
 */
export function use_moss_room_settings(bridge, room_of) {
  const { view } = inject("discussion");
  const scope = use_moss_scope(view);
  const guard = create_latest_guard();
  const windows = reactive(new Map());
  const group_edits = reactive(new Map());
  const group_writes = create_latest_guard();
  const kind = computed(() => room_of()?.system_kind || "");
  const group_key = computed(() => kind.value === "steward_group" ? moss_window_key(room_of()) : "");
  const window = computed(() => kind.value === "steward_private" ? "private" : group_key.value);
  const key = computed(() => JSON.stringify([scope.value, window.value, room_of()?.id]));
  const details = computed(() => windows.get(key.value));
  const group_id = (entry) => JSON.stringify([entry.channel, entry.id,
    moss_local.channels?.find((item) => item.id === entry.channel)?.account_id]);
  const state = {
    get settings() { return moss_steward.settings; },
    get skills() { return moss_steward.status?.skills || []; },
    get group_skills() { return moss_steward.status?.group_skills || []; },
    get duty_runs() { return moss_steward.status?.duty_runs || {}; },
    get group() {
      const entry = group_key.value && moss_local.groups?.find((item) => `${item.channel}:${item.id}` === group_key.value);
      if (!entry) return null;
      const enabled = group_edits.get(group_id(entry));
      return enabled === undefined ? entry : { ...entry, enabled };
    },
    get memory() { return details.value?.memory ?? null; },
    get history() {
      const entry = details.value;
      return entry?.history?.filter((item) => !entry.deleting.has(item.room_id)) ?? null;
    },
  };

  function window_params() { return window.value ? { window: window.value } : {}; }

  async function load_detail(name, entry, params, target) {
    if (name === "memory" ? entry.saving_memory : entry.deleting.size) return;
    const read_key = `${name}:${target}`, token = guard.next(read_key);
    try {
      const result = await bridge.local_request(`steward-${name}`, params);
      if (!guard.is_current(token, read_key)) return;
      entry[name] = name === "memory" ? { text: result.text || "", limit: result.limit || 20 * 1024, error: "" } : result.rooms || [];
      if (name === "memory") entry.saved_memory = entry.memory;
    } catch (error) {
      if (!guard.is_current(token, read_key) || entry[name] !== null) return;
      entry[name] = name === "memory" ? { text: "", limit: 20 * 1024, error: error.message } : [];
    }
  }

  watch(scope, () => {
    guard.invalidate_all();
    group_writes.invalidate_all();
    windows.clear();
    group_edits.clear();
  }, { flush: "sync" });
  watch(key, (target) => {
    if (!MOSS_KINDS.includes(kind.value)) return;
    if (!windows.has(target)) windows.set(target, { memory: null, history: null, saving_memory: false, deleting: new Set() });
    const entry = windows.get(target), params = window_params(), connection = moss_scope_state.generation;
    load_moss_steward(bridge).catch((error) => {
      if (moss_scope_state.generation === connection && key.value === target && !state.settings) bridge.notify("error", error.message);
    });
    load_moss_local(bridge);
    load_detail("memory", entry, { action: "view", ...params }, target);
    load_detail("history", entry, params, target);
  }, { immediate: true });

  async function save(field, apply, request) {
    const settle = begin_moss_change(field, apply), connection = moss_scope_state.generation;
    try {
      await request();
      if (!settle(true)) return false;
      bridge.notify("info", t("已保存"));
      return true;
    } catch (error) {
      if (settle(false)) bridge.notify("error", error.message);
      return false;
    } finally {
      if (moss_scope_state.generation === connection) load_moss_steward(bridge).catch(() => {});
    }
  }

  /** Save the top-level or private settings without overwriting other in-flight fields. */
  function save_steward(field, patch) {
    const private_patch = patch.private;
    const apply = (settings) => private_patch ? patch_moss_window(settings, "private", private_patch)
      : patch.habits ? { ...settings, habits: { ...settings.habits, ...patch.habits } }
        : patch.proactive ? { ...settings, proactive: { ...settings.proactive, ...patch.proactive } }
          : { ...settings, ...patch };
    return save(`${private_patch ? "private" : "main"}:${field}`, apply, () => bridge.local_request("steward-settings", { ...patch, lang: locale }));
  }

  /** Save and optimistically update only the channels included in this edit. */
  function save_platform_formats(patch) {
    const apply = (settings) => ({ ...settings, platform_format_items:
      (settings.platform_format_items || []).map((item) => Object.hasOwn(patch, item.id) ? { ...item, value: patch[item.id] } : item) });
    return save("platform-formats", apply,
      () => bridge.local_request("steward-settings", { platform_formats: patch, lang: locale }));
  }

  function save_group(field, patch) {
    const group = group_key.value, [channel, chat_id] = group.split(":");
    return save(`${group}:${field}`, (settings) => patch_moss_window(settings, group, patch),
      () => bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch }));
  }
  const group_value = computed(() => ({ ...WINDOW_DEFAULTS, ...(state.settings?.windows?.[group_key.value] || {}), read_directories: read_directories_of(state.settings?.windows?.[group_key.value]) }));

  async function save_memory(text) {
    const entry = details.value;
    if (!entry) return false;
    const target = key.value, read_key = `memory:${target}`, token = guard.next(read_key);
    const params = window_params(), before = entry.memory, connection = moss_scope_state.generation;
    entry.saving_memory = true;
    entry.memory = { ...before, text };
    try {
      await bridge.local_request("steward-memory", { action: "replace", text, ...params });
      if (!guard.is_current(token, read_key)) return false;
      entry.saved_memory = entry.memory;
      bridge.notify("info", t("已保存"));
      return true;
    } catch (error) {
      if (guard.is_current(token, read_key)) { entry.memory = entry.saved_memory ?? before; bridge.notify("error", error.message); }
      return false;
    } finally {
      if (guard.is_current(token, read_key)) entry.saving_memory = false;
      if (moss_scope_state.generation === connection) load_detail("memory", entry, { action: "view", ...params }, target);
    }
  }

  async function set_group_enabled(group, on) {
    const id = group_id(group), token = group_writes.next(id);
    const current = () => group_writes.is_current(token, id) && group_id(group) === id;
    group_edits.set(id, on);
    try {
      await bridge.local_request("notify", { channel: group.channel, action: on ? "group-enable" : "group-disable", chat_id: group.id });
      if (current()) {
        const entry = moss_local.groups?.find((item) => item.channel === group.channel && item.id === group.id);
        if (entry) entry.enabled = on;
        load_moss_local(bridge, { fresh: true });
        bridge.notify("info", t("已保存"));
      }
    } catch (error) { if (current()) bridge.notify("error", error.message); }
    finally { if (group_writes.is_current(token, id)) group_edits.delete(id); }
  }

  function remove_listed(list, action, id) {
    const apply = (settings) => ({ ...settings, proactive: { ...settings.proactive,
      [list]: (settings.proactive?.[list] || []).filter((item) => item.id !== id) } });
    return save(`${list}:${id}`, apply, () => bridge.local_request(action, { action: "remove", id }));
  }

  async function save_roster(roster) {
    const ok = await save_steward("roster", { create_preferences: roster });
    if (ok) bridge.write_create_preferences(roster, { persisted: true });
    return ok;
  }

  async function delete_history(room_id) {
    const entry = details.value;
    if (!entry || entry.deleting.has(room_id)) return;
    const read_key = `history:${key.value}`, params = window_params(), connection = moss_scope_state.generation;
    guard.invalidate(read_key);
    entry.deleting.add(room_id);
    try {
      await bridge.local_request("steward-delete", { room_id, ...params });
      entry.history = (entry.history || []).filter((item) => item.room_id !== room_id);
    } catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", error.message); }
    finally { entry.deleting.delete(room_id); }
  }

  return { state, kind, group_key, group_value, save_steward, save_platform_formats, save_group, save_memory, set_group_enabled, remove_listed, save_roster, delete_history };
}
