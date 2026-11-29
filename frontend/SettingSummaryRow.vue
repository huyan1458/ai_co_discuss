<script setup>
/**
 * One setting as one line: a summary (a coloured dot when `tone` is set), and 设置 to open its editor under it (the
 * default slot). Every such row on the room page and in the new-room panel draws through this component (联网搜索,
 * MOSS's text rows), so their look is kept in one place.
 * Props: `summary`, `tone` ("ready" / "warn" / ""), `disabled`, `label` (what 设置 opens, for screen readers), `loose`
 * (10px between the line and its editor, the new-room panel's spacing; 6px otherwise); v-model `editing`.
 */
import { t } from "./i18n.js";

defineProps({ summary: { type: String, default: "" }, tone: { type: String, default: "" }, disabled: Boolean, label: { type: String, default: "" }, loose: Boolean });
const editing = defineModel("editing", { type: Boolean, default: false });
</script>

<template>
  <div class="setting-summary" :class="{ 'is-loose': loose }">
    <div class="setting-summary-row">
      <span class="setting-summary-text" :class="tone && `is-${tone}`" :title="summary"><i v-if="tone" aria-hidden="true" />{{ summary }}</span>
      <UButton v-if="!disabled" :icon="editing ? 'i-lucide-chevron-up' : 'i-lucide-settings-2'" :label="editing ? t('收起') : t('设置')" size="xs" color="neutral" variant="ghost"
        :aria-expanded="editing" :aria-label="label || t('设置')" @click="editing = !editing" />
    </div>
    <div v-if="editing && !disabled" class="setting-summary-editor"><slot /></div>
  </div>
</template>

<style scoped>
.setting-summary { display: flex; flex-direction: column; gap: 6px; }
.setting-summary.is-loose { gap: 10px; }
.setting-summary-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; min-height: 28px; }
.setting-summary-text { min-width: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.setting-summary-text > i { display: inline-block; width: 6px; height: 6px; margin: 0 6px 1px 0; vertical-align: middle; border-radius: 50%; }
.setting-summary-text.is-ready { color: var(--ui-text-toned); }
.setting-summary-text.is-ready > i { background: var(--ui-success, #3fb27f); }
.setting-summary-text.is-warn > i { background: var(--ui-warning, #e0a33a); }
.setting-summary-editor { display: flex; flex-direction: column; gap: 8px; max-width: 420px; }
</style>
