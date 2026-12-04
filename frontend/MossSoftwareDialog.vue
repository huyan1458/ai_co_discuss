<script setup>
/**
 * 软件与模型 for one MOSS window (#17383, #17387): pick software, model and strength, then either 切换 (keep the
 * conversation going: same software keeps its session, other software starts one that carries on) or 新开对话 (a
 * fresh session on the choice). Opened from MOSS's rail and from its card on the 房间 tab; both use this one dialog.
 * v-model `open`; emits `saved` once a choice is sent, so the opener can read the window's settings again.
 */
import { computed, inject, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import MossClearDialog from "./MossClearDialog.vue";
import { can_clear_window } from "./moss-room-settings.js";
import MossSoftwareCard from "./MossSoftwareCard.vue";
import { MOSS_KINDS, begin_moss_change, load_moss_steward, moss_scope_state, moss_steward, moss_window_key, patch_moss_window, use_moss_scope } from "./moss.js";
import { t } from "./i18n.js";

const open = defineModel("open", { type: Boolean, default: false });
const emit = defineEmits(["saved"]);
const { view, bridge } = inject("discussion");

const scope = use_moss_scope(view);
const kind = computed(() => view.value.room?.system_kind);
const window_key = computed(() => kind.value === "steward_private" ? "private" : kind.value === "steward_group" ? moss_window_key(view.value.room) : "");
const group = computed(() => kind.value === "steward_group");

// The window's saved choice; a group without its own software follows 主理人's (`fallback`).
const original = ref(null);
const fallback = ref("");
const fallback_preset = ref("");
const draft = ref({});
const touched = new Set();
let load_seq = 0;

function apply_settings(settings) {
  const own = kind.value === "steward_private" ? settings.private || {} : group.value ? settings.windows?.[window_key.value] || {} : settings;
  const next_software = own.window_software;
  fallback.value = group.value ? next_software?.adapter ?? settings.adapter ?? "" : "";
  fallback_preset.value = group.value ? next_software?.preset ?? settings.preset ?? "" : "";
  original.value = { adapter: own.adapter || "", preset: own.preset || "", model: own.model || "", effort: own.effort || "", service_tier: own.service_tier || "" };
  draft.value = Object.fromEntries(Object.entries(original.value).map(([key, value]) =>
    [key, touched.has(key) ? draft.value[key] : value]));
}

function update_draft(patch) {
  for (const key of Object.keys(patch)) touched.add(key);
  draft.value = { ...draft.value, ...patch };
}

async function load() {
  const seq = ++load_seq;
  touched.clear();
  original.value = null;
  fallback.value = "";
  fallback_preset.value = "";
  draft.value = {};
  if (moss_steward.settings) apply_settings(moss_steward.settings);
  try { await load_moss_steward(bridge); }
  catch (error) {
    if (open.value && seq === load_seq && !original.value) { bridge.notify("error", error.message); open.value = false; }
  }
}
watch([open, scope, () => view.value.room?.id], ([value]) => {
  if (value) load();
  else load_seq += 1;
}, { immediate: true });
watch(() => moss_steward.settings, (settings) => { if (open.value && settings) apply_settings(settings); });

const adapter_of = (choice) => choice.adapter || fallback.value;
// The preset actually used: the named one if it still runs this software, else the software's first preset (as the runner does).
const preset_of = (choice) => {
  const adapter = adapter_of(choice), named = choice.adapter ? choice.preset : fallback_preset.value;
  const saved = Object.entries(view.value.launch.saved_profiles || {});
  return (saved.find(([name, profile]) => name === named && profile.adapter === adapter) || saved.find(([, profile]) => profile.adapter === adapter) || [""])[0];
};
const changes = computed(() => {
  if (!original.value) return {};
  const differs = (key) => key === "adapter" ? adapter_of(draft.value) !== adapter_of(original.value)
    : key === "preset" ? preset_of(draft.value) !== preset_of(original.value) : (draft.value[key] || "") !== (original.value[key] || "");
  const keys = Object.keys(original.value).filter((key) => differs(key) && touched.has(key));
  // A software change always names its preset, so a stale one saved earlier never points the new software elsewhere.
  if (keys.includes("adapter") && !keys.includes("preset")) keys.push("preset");
  return Object.fromEntries(keys.map((key) => [key, draft.value[key] || ""]));
});
const changed = computed(() => Object.keys(changes.value).length > 0);
const software_changed = computed(() => original.value && (adapter_of(draft.value) !== adapter_of(original.value) || preset_of(draft.value) !== preset_of(original.value)));
const software_name = computed(() => {
  const preset = preset_of(draft.value), facts = adapter_profile(adapter_of(draft.value));
  return facts?.platform ? t(facts.label) : preset || (facts ? t(facts.label) : adapter_of(draft.value));
});
// One line on what the two buttons do for the choice at hand; always one line, so the buttons do not move.
const note = computed(() => software_changed.value
  ? t("换软件总会开始新的会话：“切换”会让 {name} 接着这个窗口最近的对话往下聊，原会话里没写进对话的过程带不过去；“新开对话”从头开始。", { name: software_name.value })
  : changed.value ? t("“切换”保留当前会话，新的设置从下一轮起生效；“新开对话”清掉当前会话的上下文。")
    : t("“新开对话”清掉当前会话的上下文；对话记录、职责、配置和记忆都保留。"));

const sending = ref(false);
const clearing = ref(false);
/** Save software choices for the captured window, optionally starting a new session. */
async function save_choice(renew) {
  if (sending.value || (!renew && !changed.value)) return;
  const patch = changes.value, has_changes = Object.keys(patch).length > 0;
  const window = window_key.value, is_group = group.value, original_scope = moss_scope_state.generation;
  const changed_software = software_changed.value, target_name = software_name.value;
  const settle = has_changes ? begin_moss_change(`software:${window}`, (settings) => patch_moss_window(settings, window, patch)) : null;
  sending.value = true;
  open.value = false;
  const [channel, chat_id] = window.split(":");
  try {
    const status = renew
      ? await bridge.local_request("steward-renew", { ...(window ? { window } : {}), ...patch })
      : is_group
        ? await bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch })
        : await bridge.local_request("steward-settings", window ? { private: patch } : patch);
    if (moss_scope_state.generation !== original_scope || (settle && !settle(true))) return;
    bridge.notify(status?.busy ? "warning" : "info", renew
      ? status?.busy ? t("已排队，MOSS 这一轮做完后开始新对话") : t("MOSS 已开始新对话")
      : status?.busy ? t("MOSS 正在工作，切换会在它这一轮做完后生效")
        : changed_software ? t("已改用 {name}，下一次对话起生效", { name: target_name }) : t("已切换，下一次对话起生效，保留当前会话"));
    emit("saved");
    if (has_changes) bridge.reload_room_models?.()?.catch(() => {});
  } catch (error) {
    if (moss_scope_state.generation === original_scope && (!settle || settle(false))) bridge.notify("error", error.message);
  } finally {
    if (has_changes && moss_scope_state.generation === original_scope) load_moss_steward(bridge).catch(() => {});
    sending.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('软件与模型')" :content="{ onInteractOutside: (event) => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }">
    <template #body>
      <div class="moss-software-dialog">
        <MossSoftwareCard v-if="original" :value="draft" :fallback="fallback" :fallback-preset="fallback_preset" :lockdown="group" changing @update="update_draft" />
        <USkeleton v-else class="h-40 w-full" :aria-label="t('正在读取…')" />
        <p class="moss-software-note">{{ note }}</p>
        <div class="moss-software-actions">
          <UButton :label="t('取消')" color="neutral" variant="ghost" @click="open = false" />
          <UButton :label="t('切换')" color="neutral" variant="outline" :disabled="!changed || sending" :title="changed ? undefined : t('没有改动软件、模型、强度或速度')" @click="save_choice(false)" />
          <UButton :label="t('新开对话')" class="channel-primary-button" :disabled="!original || sending" @click="save_choice(true)" />
        </div>
        <div v-if="MOSS_KINDS.includes(kind)" class="clear-action">
          <p>{{ t("新开对话保留消息；清空对话会把本窗口的消息移入“旧对话”。") }}</p>
          <UButton :label="t('清空对话')" icon="i-lucide-eraser" variant="outline" color="error" :disabled="!can_clear_window(view) || sending" @click="open = false; clearing = true" />
        </div>
      </div>
    </template>
  </UModal>
  <MossClearDialog v-model:open="clearing" />
</template>

<style scoped>
.moss-software-dialog { display: grid; gap: 12px; min-width: 0; }
.moss-software-dialog :deep(.steward-software-card) { width: 100%; }
.moss-software-note { margin: 0; min-height: calc(1.6em * 3); color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
@media (max-width: 520px) { .moss-software-note { min-height: calc(1.6em * 5); } }
.moss-software-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.clear-action { display: flex; align-items: center; justify-content: space-between; gap: 12px; border-top: 1px solid var(--ui-border); padding-top: 12px; }
.clear-action p { margin: 0; font-size: 12px; color: var(--ui-text-muted); }
.clear-action button { flex-shrink: 0; }
.clear-action:lang(en) { flex-wrap: wrap; }
.clear-action:lang(en) p { flex: 1 1 12em; }
.clear-action:lang(en) button { margin-inline-start: auto; white-space: nowrap; }
</style>
