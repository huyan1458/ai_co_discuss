// System prompts kept in this computer's launch-settings.json (`system_prompts`): the text for every member
// (`program`), each platform's members (`platforms`) and the owner's overrides of the host model rules
// (`host_model_rules`). The experience page's 成员, 内置 and 主持人 tabs share this one copy, so a change made in one tab
// shows in the others and in the preview at once. Reads keep what is shown when a refresh fails; writes show the new
// value first and put back only that field if the computer refuses it.
import { ref } from "vue";
import { t } from "./i18n.js";

export const prompts = ref(null);
export const prompts_error = ref("");
let write_version = 0;

/** Refresh in the background; the last copy stays on screen while it runs and if it fails. */
export async function load_prompts(bridge) {
  const version = write_version;
  try {
    const saved = await bridge.read_system_prompts();
    if (version === write_version) prompts.value = saved;
    prompts_error.value = "";
  } catch (error) {
    if (!prompts.value) prompts_error.value = error.message;
  }
}

/**
 * Save the text for all members (`program`) or for one platform; an empty text clears it.
 * Returns whether the computer accepted it.
 */
export async function save_member_prompt(bridge, key, text) {
  write_version++;
  const layer = key === "program";
  const current = prompts.value || {};
  const before = layer ? current.program : current.platforms?.[key];
  const update = value => {
    const base = prompts.value || {};
    prompts.value = layer ? { ...base, program: value } : { ...base, platforms: { ...base.platforms, [key]: value } };
  };
  update(text);
  try {
    const saved = await bridge.save_system_prompts(layer ? { program: text } : { platforms: { [key]: text } });
    update(layer ? saved.program : saved.platforms?.[key]);
    return true;
  } catch (error) {
    update(before);
    bridge.notify("error", error.message);
    return false;
  }
}

/**
 * Change one host model rule: `{ text }`, `{ enabled }`, `{ create: true, text }` for a new one, or `null` to reset a
 * built-in rule or delete one the owner wrote. Returns whether the computer accepted it.
 */
export async function save_host_rule(bridge, id, change) {
  write_version++;
  const current = prompts.value || {};
  const before = current.host_model_rules?.[id];
  const { create, ...fields } = change || {};
  const update = value => {
    const rules = { ...(prompts.value?.host_model_rules || {}) };
    if (value) rules[id] = value;
    else delete rules[id];
    prompts.value = { ...(prompts.value || {}), host_model_rules: rules };
  };
  update(change === null ? null : { ...before, ...fields });
  try {
    const saved = await bridge.save_system_prompts({ host_model_rules: { [id]: change } });
    update(saved.host_model_rules?.[id]);
    return true;
  } catch (error) {
    update(before);
    bridge.notify("error", error.message || t("主持模型规则没有保存。"));
    return false;
  }
}
