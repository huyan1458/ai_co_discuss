import { computed, reactive, watch } from "vue";
import { MOSS_KINDS, WINDOW_DEFAULTS, moss_window_key, read_directories_of } from "./moss.js";
import { t } from "./i18n.js";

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
  const state = reactive({ loaded: false, settings: null, skills: [], group_skills: [], duty_runs: {}, group: null, channels: [], groups: [], memory: null, history: null, saving: new Set() });
  const kind = computed(() => room_of()?.system_kind || "");
  const group_key = computed(() => kind.value === "steward_group" ? moss_window_key(room_of()) : "");
  const window_param = computed(() => kind.value === "steward_private" ? { window: "private" } : group_key.value ? { window: group_key.value } : {});

  async function load_groups() {
    try { state.channels = ((await bridge.local_request("notify", {})).channels || []).filter((item) => item.capabilities?.groups && item.ready); }
    catch { state.channels = []; return; }
    const lists = await Promise.all(state.channels.map(async (channel) => {
      try { return ((await bridge.local_request("notify", { channel: channel.id, action: "groups" })).groups || []).map((group) => ({ ...group, channel: channel.id })); }
      catch { return []; }
    }));
    state.groups = lists.flat();
    if (group_key.value) state.group = state.groups.find((group) => `${group.channel}:${group.id}` === group_key.value) || null;
  }
  async function load_memory() {
    try {
      const result = await bridge.local_request("steward-memory", { action: "view", ...window_param.value });
      state.memory = { text: result.text || "", limit: result.limit || 20 * 1024, error: "" };
    } catch (error) { state.memory = { text: "", limit: 20 * 1024, error: error.message }; }
  }
  async function load_history() {
    try { state.history = (await bridge.local_request("steward-history", window_param.value)).rooms || []; }
    catch { state.history = []; }
  }
  async function load() {
    if (!MOSS_KINDS.includes(kind.value)) return;
    try {
      const status = await bridge.local_request("steward", {});
      state.settings = status.settings || {};
      state.skills = status.skills || [];
      state.group_skills = status.group_skills || [];
      state.duty_runs = status.duty_runs || {};
    } catch (error) { bridge.notify("error", error.message); }
    state.loaded = true;
    load_groups(); load_memory(); load_history();
  }
  watch(() => room_of()?.id, load, { immediate: true });

  /** Show `local` at once, send `request`, keep the computer's answer; on a refusal put back `undo` and say why. */
  async function save(field, local, request, undo) {
    state.saving.add(field);
    local();
    try {
      const result = await request();
      if (result?.settings) state.settings = result.settings;
      bridge.notify("info", t("已保存"));
      return true;
    } catch (error) { undo(); bridge.notify("error", error.message); return false; }
    finally { state.saving.delete(field); }
  }
  const snapshot = () => JSON.parse(JSON.stringify(state.settings || {}));
  /** 主理人's own fields, or the private chat's (`{private: …}`), through `steward-settings`. */
  function save_steward(field, patch) {
    const before = snapshot();
    const merged = { ...before, ...patch, ...(patch.private ? { private: { ...(before.private || {}), ...patch.private } } : {}) };
    return save(field, () => { state.settings = merged; }, () => bridge.local_request("steward-settings", patch), () => { state.settings = before; });
  }
  /** One field of this group's settings through `group-settings`. */
  function save_group(field, patch) {
    const before = snapshot();
    const [channel, chat_id] = group_key.value.split(":");
    const windows = { ...(before.windows || {}), [group_key.value]: { ...(before.windows?.[group_key.value] || {}), ...patch } };
    return save(field, () => { state.settings = { ...before, windows }; }, () => bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch }), () => { state.settings = before; });
  }
  const group_value = computed(() => ({ ...WINDOW_DEFAULTS, ...(state.settings?.windows?.[group_key.value] || {}), read_directories: read_directories_of(state.settings?.windows?.[group_key.value]) }));

  async function save_memory(text) {
    const before = state.memory?.text ?? "";
    return save("memory", () => { state.memory = { ...state.memory, text }; },
      () => bridge.local_request("steward-memory", { action: "replace", text, ...window_param.value }), () => { state.memory = { ...state.memory, text: before }; });
  }
  /** 主理人's 聊天窗口: turn a group on or off at once (`group-enable` / `group-disable`). */
  async function set_group_enabled(group, on) {
    const before = group.enabled;
    return save(`group:${group.channel}:${group.id}`, () => { group.enabled = on; },
      () => bridge.local_request("notify", { channel: group.channel, action: on ? "group-enable" : "group-disable", chat_id: group.id }), () => { group.enabled = before; });
  }
  /** A recorded duty or a muted reminder, removed on the computer (`steward-duty` / `steward-mute`). */
  async function remove_listed(list, action, id) {
    const before = snapshot();
    const proactive = { ...(before.proactive || {}), [list]: (before.proactive?.[list] || []).filter((item) => item.id !== id) };
    return save(`${list}:${id}`, () => { state.settings = { ...before, proactive }; }, () => bridge.local_request(action, { action: "remove", id }), () => { state.settings = before; });
  }
  /** Who joins the rooms MOSS creates, kept in this computer's new-room preferences. */
  async function save_roster(roster) {
    const ok = await save_steward("roster", { create_preferences: roster });
    if (ok) bridge.write_create_preferences(roster, { persisted: true });
    return ok;
  }
  /** 清空对话: this window's conversation goes to 旧对话 and a new one opens; settings, folders and memory stay. */
  async function clear_window() {
    try {
      const result = await bridge.local_request("steward-window-clear", window_param.value);
      if (result?.room_id) await bridge.show_steward_room(result.room_id);
      bridge.notify("info", t("已开始新对话，原来的对话在“旧对话”里"));
    } catch (error) { bridge.notify("error", error.message); }
  }
  async function delete_history(room_id) {
    const before = state.history;
    state.history = (state.history || []).filter((item) => item.room_id !== room_id);
    try { await bridge.local_request("steward-delete", { room_id, ...window_param.value }); }
    catch (error) { state.history = before; bridge.notify("error", error.message); }
  }

  return { state, kind, group_key, group_value, save_steward, save_group, save_memory, set_group_enabled, remove_listed, save_roster, clear_window, delete_history };
}
