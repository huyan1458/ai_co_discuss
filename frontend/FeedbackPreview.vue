<script setup>
import { computed, inject, ref } from "vue";
import { t } from "./i18n.js";
/**
 * The line under a correction form that says what "保存并发给开发者" sends, and can unfold the exact report.
 * `load` reads the room part once (the decision as saved); `report` turns it into the report with the form's current
 * fields, so the preview follows what is typed.
 */
const props = defineProps({
  load: { type: Function, required: true },
  report: { type: Function, required: true },
});
const { bridge } = inject("discussion");
const open = ref(false);
const loading = ref(false);
const base = ref(null);
const shown = computed(() => base.value ? JSON.stringify(props.report(base.value), null, 2) : "");

/** Unfold the report; the first unfolding reads the decision, a failure is told and leaves it folded. */
async function toggle() {
  if (loading.value) return;
  if (open.value || base.value) { open.value = !open.value; return; }
  loading.value = true;
  try { base.value = await props.load(); open.value = true; }
  catch (failure) { bridge.notify("error", t("读取将发送的内容失败：{value1}", { value1: failure.message })); }
  finally { loading.value = false; }
}
</script>

<template>
  <p class="feedback-preview-hint">
    <span>{{ t("“发给开发者”会发送这次决策当时看到的消息内容") }}</span>
    <UButton :label="open ? t('收起') : t('查看将发送的内容')" :trailing-icon="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" :loading="loading"
      variant="link" color="neutral" size="xs" :aria-expanded="open" @click="toggle" />
  </p>
  <pre v-if="open" class="feedback-preview-body" tabindex="0" :aria-label="t('将发送给开发者的内容')">{{ shown }}</pre>
</template>

<style scoped>
.feedback-preview-hint { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; flex-basis: 100%; margin: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.feedback-preview-body { flex-basis: 100%; max-height: 240px; margin: 0; padding: 8px 10px; overflow: auto; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); color: var(--ui-text-muted); font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; }
</style>
