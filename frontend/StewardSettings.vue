<script setup>
import { inject, ref, watch } from "vue";
import MossSoftwareCard from "./MossSoftwareCard.vue";
import { begin_moss_change, load_moss_steward, moss_scope_state, moss_steward, patch_moss_window, use_moss_scope } from "./moss.js";
import { locale, t } from "./i18n.js";

/**
 * MOSS's first page: choose the software it runs on (a single-choice row and the chosen one's model and strength, #15658),
 * then 开始对话 saves it and opens MOSS. Everything else MOSS has is set on each window's 房间 tab (#16957), which shares
 * the rooms' own page (`RoomOverview.vue`). `window="private"` sets up 私聊 the same way: its software is saved to
 * `steward.private` (access stays read-only) and 开始对话 opens its window (#17292).
 */
const props = defineProps({ window: { type: String, default: "" } });
const { bridge, view } = inject("discussion");
const scope = use_moss_scope(view);
const window_params = () => props.window ? { window: props.window } : {};
const saved = ref(null);
const draft = ref({});
const saving = ref(false);

const touched = new Set();
function update_draft(patch) {
  for (const key of Object.keys(patch)) touched.add(key);
  draft.value = { ...draft.value, ...patch };
}
function apply_settings(settings) {
  if (!settings) return;
  const choice = props.window === "private" ? settings.private || {} : settings;
  saved.value = choice;
  draft.value = Object.fromEntries(["adapter", "preset", "model", "effort", "service_tier"].map((key) =>
    [key, touched.has(key) ? draft.value[key] : choice[key] || ""]));
}
watch(() => [scope.value, props.window], async () => {
  const connection = moss_scope_state.generation, window = props.window;
  touched.clear();
  saved.value = null;
  draft.value = {};
  apply_settings(moss_steward.settings);
  try { await load_moss_steward(bridge); }
  catch (error) { if (!saved.value && moss_scope_state.generation === connection && props.window === window) bridge.notify("error", error.message); }
}, { immediate: true });
watch(() => moss_steward.settings, apply_settings);

async function submit() {
  if (!draft.value.adapter || saving.value) return;
  saving.value = true;
  const connection = moss_scope_state.generation, params = window_params(), patch = { ...draft.value };
  const window = params.window || "";
  const settle = begin_moss_change(`software:${window}`, (settings) => patch_moss_window(settings, window, patch));
  try {
    let status;
    try { status = await bridge.local_request("steward-settings", { ...params, ...patch }); }
    catch (error) { settle(false); throw error; }
    if (!settle(true)) return;
    if (status?.busy) bridge.notify("warning", t("MOSS 正在工作，换软件会在它空闲后生效"));
    if (!params.window) await bridge.open_steward();
    else {
      const { room_id } = await bridge.local_request("steward", { ...params, open: true, lang: locale });
      if (moss_scope_state.generation === connection) await bridge.show_steward_room(room_id);
    }
  } catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", error.message); }
  finally {
    if (moss_scope_state.generation === connection) load_moss_steward(bridge).catch(() => {});
    saving.value = false;
  }
}
</script>

<template>
  <section class="steward-settings">
    <div class="steward-settings-body is-choosing">
      <form v-if="saved" class="steward-settings-form" @submit.prevent="submit">
        <section class="steward-group">
          <MossSoftwareCard :value="draft" choosing @update="update_draft" />
        </section>
        <div class="steward-settings-actions">
          <UButton type="submit" :label="t('开始对话')" :loading="saving" :disabled="!draft.adapter" />
        </div>
      </form>
      <div v-else class="steward-settings-form" role="status" :aria-label="t('读取中…')">
        <section class="steward-group" aria-hidden="true">
          <USkeleton class="h-[30px] w-full rounded-full" />
          <USkeleton class="h-5 w-24 justify-self-center" />
        </section>
        <USkeleton class="h-8 w-24 justify-self-center" />
      </div>
    </div>
  </section>
</template>

<style scoped>
/* The first choice shows whole: no box of its own to scroll, the page scrolls if the window is short (#15841). */
.steward-settings-body.is-choosing { block-size: auto; overflow: visible; scrollbar-gutter: auto; }
.is-choosing .steward-settings-form { gap: 14px; }
.is-choosing :deep(.steward-software-card) { min-block-size: 168px; }
.steward-settings-form { display: grid; gap: 18px; padding-top: 4px; }
.steward-group { display: grid; gap: 8px; min-width: 0; }
.steward-settings-actions { display: flex; gap: 8px; }
</style>
