<script setup>
/**
 * 软件与模型 for one MOSS window (#17383, #17387): pick software, model and strength, then either 切换 (keep the
 * conversation going: same software keeps its session, other software starts one that carries on) or 新开对话 (a
 * fresh session on the choice). Opened from MOSS's rail and from its card on the 房间 tab; both use this one dialog.
 * v-model `open`; emits `saved` once a choice is sent, so the opener can read the window's settings again.
 */
import { computed, inject, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import MossSoftwareCard from "./MossSoftwareCard.vue";
import { moss_window_key } from "./moss.js";
import { t } from "./i18n.js";

const open = defineModel("open", { type: Boolean, default: false });
const emit = defineEmits(["saved"]);
const { view, bridge } = inject("discussion");

const kind = computed(() => view.value.room?.system_kind);
const window_key = computed(() => kind.value === "steward_private" ? "private" : kind.value === "steward_group" ? moss_window_key(view.value.room) : "");
const group = computed(() => kind.value === "steward_group");

// The window's saved choice; a group without its own software follows 主理人's (`fallback`).
const original = ref(null);
const fallback = ref("");
const draft = ref({});
async function load() {
  original.value = null;
  try {
    const settings = (await bridge.local_request("steward", {})).settings || {};
    const own = kind.value === "steward_private" ? settings.private || {} : group.value ? settings.windows?.[window_key.value] || {} : settings;
    fallback.value = group.value ? settings.adapter || "" : "";
    original.value = { adapter: own.adapter || "", model: own.model || "", effort: own.effort || "" };
    draft.value = { ...original.value };
  } catch (error) { bridge.notify("error", error.message); open.value = false; }
}
watch(open, (value) => { if (value) load(); });

const adapter_of = (choice) => choice.adapter || fallback.value;
// Only what the user changed is sent, so a group keeps following 主理人 where it did.
const changes = computed(() => {
  if (!original.value) return {};
  const differs = (key) => key === "adapter" ? adapter_of(draft.value) !== adapter_of(original.value) : (draft.value[key] || "") !== (original.value[key] || "");
  return Object.fromEntries(["adapter", "model", "effort"].filter(differs).map((key) => [key, draft.value[key] || ""]));
});
const changed = computed(() => Object.keys(changes.value).length > 0);
const software_changed = computed(() => original.value && adapter_of(draft.value) !== adapter_of(original.value));
const software_name = computed(() => { const facts = adapter_profile(adapter_of(draft.value)); return facts ? t(facts.label) : adapter_of(draft.value); });
// One line on what the two buttons do for the choice at hand; always one line, so the buttons do not move.
const note = computed(() => software_changed.value
  ? t("换软件总会开始新的会话：“切换”会让 {name} 接着这个窗口最近的对话往下聊，原会话里没写进对话的过程带不过去；“新开对话”从头开始。", { name: software_name.value })
  : changed.value ? t("“切换”保留当前会话，从下一轮起用新的模型与强度；“新开对话”清掉当前会话的上下文。")
    : t("“新开对话”清掉当前会话的上下文；对话记录、职责、配置和记忆都保留。"));

const sending = ref(false);
/** Save the choice for this window and keep the conversation going. */
async function switch_choice() {
  const patch = changes.value;
  if (!changed.value || sending.value) return;
  sending.value = true;
  open.value = false;
  try {
    let status;
    if (group.value) {
      const [channel, chat_id] = window_key.value.split(":");
      status = await bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch });
    } else status = await bridge.local_request("steward-settings", window_key.value ? { private: patch } : patch);
    bridge.notify(status?.busy ? "warning" : "info", status?.busy ? t("MOSS 正在工作，切换会在它这一轮做完后生效")
      : software_changed.value ? t("已改用 {name}，下一次对话起生效", { name: software_name.value }) : t("已切换，下一次对话起生效，保留当前会话"));
    emit("saved");
    await bridge.reload_room_models?.();
  } catch (error) { bridge.notify("error", error.message); }
  finally { sending.value = false; }
}
/** Start a fresh session on the chosen software and model; while MOSS works it waits for the turn to end. */
async function renew() {
  if (sending.value) return;
  sending.value = true;
  const patch = changes.value;
  open.value = false;
  try {
    const status = await bridge.local_request("steward-renew", { ...(window_key.value ? { window: window_key.value } : {}), ...patch });
    bridge.notify(status?.busy ? "warning" : "info", status?.busy ? t("已排队，MOSS 这一轮做完后开始新对话") : t("MOSS 已开始新对话"));
    emit("saved");
    if (changed.value) await bridge.reload_room_models?.();
  } catch (error) { bridge.notify("error", error.message); }
  finally { sending.value = false; }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('软件与模型')" :content="{ onInteractOutside: (event) => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }">
    <template #body>
      <div class="moss-software-dialog">
        <MossSoftwareCard v-if="original" :value="draft" :fallback="fallback" :lockdown="group" changing @update="draft = { ...draft, ...$event }" />
        <USkeleton v-else class="h-40 w-full" :aria-label="t('正在读取…')" />
        <p class="moss-software-note">{{ note }}</p>
        <div class="moss-software-actions">
          <UButton :label="t('取消')" color="neutral" variant="ghost" @click="open = false" />
          <UButton :label="t('切换')" color="neutral" variant="outline" :disabled="!changed || sending" :title="changed ? undefined : t('没有改动软件、模型或强度')" @click="switch_choice" />
          <UButton :label="t('新开对话')" class="channel-primary-button" :disabled="!original || sending" @click="renew" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.moss-software-dialog { display: grid; gap: 12px; min-width: 0; }
.moss-software-dialog :deep(.steward-software-card) { width: 100%; }
.moss-software-note { margin: 0; min-height: calc(1.6em * 3); color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.moss-software-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
</style>
