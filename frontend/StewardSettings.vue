<script setup>
import { inject, onMounted, ref } from "vue";
import MossSoftwareCard from "./MossSoftwareCard.vue";
import { locale, t } from "./i18n.js";

/**
 * MOSS's first page: choose the software it runs on (a single-choice row and the chosen one's model and strength, #15658),
 * then 开始对话 saves it and opens MOSS. Everything else MOSS has is set on each window's 房间 tab (#16957), which shares
 * the rooms' own page (`RoomOverview.vue`). `window="private"` sets up 私聊 the same way: its software is saved to
 * `steward.private` (access stays read-only) and 开始对话 opens its window (#17292).
 */
const props = defineProps({ window: { type: String, default: "" } });
const { bridge } = inject("discussion");
const scope = props.window ? { window: props.window } : {};
const saved = ref(null);
const draft = ref({});
const saving = ref(false);

onMounted(async () => {
  try {
    const status = await bridge.local_request("steward", scope);
    saved.value = { ...status.settings, ...(status.configured === false ? { adapter: "" } : {}) };
    draft.value = { adapter: saved.value.adapter || "", model: saved.value.model || "", effort: saved.value.effort || "" };
  } catch (error) { bridge.notify("error", error.message); }
});

async function submit() {
  if (!draft.value.adapter || saving.value) return;
  saving.value = true;
  try {
    const status = await bridge.local_request("steward-settings", { ...scope, ...draft.value });
    if (status?.busy) bridge.notify("warning", t("MOSS 正在工作，换软件会在它空闲后生效"));
    if (!props.window) await bridge.open_steward();
    else await bridge.show_steward_room((await bridge.local_request("steward", { ...scope, open: true, lang: locale })).room_id);
  } catch (error) { bridge.notify("error", error.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <section class="steward-settings">
    <div class="steward-settings-body is-choosing">
      <form v-if="saved" class="steward-settings-form" @submit.prevent="submit">
        <section class="steward-group">
          <MossSoftwareCard :value="draft" choosing @update="draft = { ...draft, ...$event }" />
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
