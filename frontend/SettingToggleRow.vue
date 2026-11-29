<script setup>
/**
 * A setting with a switch: 开启, a summary line under it, and 设置 while it is on, opening the editor under the row (the
 * default slot, when given). Every such row on the room page draws through this component (生图, MOSS's switch rows), so
 * their look is kept in one place.
 * Props: v-model `enabled` and `editing`, `summary`, `tone` ("ready" / "warn" / ""), `disabled` (no switch, no 设置),
 * `label` (the switch, for screen readers), `title` (why the switch is off, on hover), `settingsLabel` (what 设置 opens).
 */
import { t } from "./i18n.js";

defineProps({ summary: { type: String, default: "" }, tone: { type: String, default: "" }, disabled: Boolean, label: { type: String, default: "" },
  title: { type: String, default: undefined }, settingsLabel: { type: String, default: "" } });
const enabled = defineModel("enabled", { type: Boolean, default: false });
const editing = defineModel("editing", { type: Boolean, default: false });
</script>

<template>
  <div class="setting-toggle">
    <div class="setting-toggle-row">
      <UCheckbox :model-value="enabled" :disabled="disabled" :label="t('开启')" :aria-label="label || t('开启')" :title="title" @update:model-value="enabled = $event === true" />
      <span class="setting-toggle-summary" :class="enabled && tone && `is-${tone}`" :title="summary"><i v-if="enabled" aria-hidden="true" />{{ summary }}</span>
      <UButton v-if="enabled && !disabled" :icon="editing ? 'i-lucide-chevron-up' : 'i-lucide-settings-2'" :label="editing ? t('收起') : t('设置')" size="xs" color="neutral" variant="ghost"
        :aria-expanded="editing" :aria-label="settingsLabel || undefined" @click="editing = !editing" />
    </div>
    <div v-if="enabled && editing && !disabled && $slots.default" class="setting-toggle-editor"><slot /></div>
  </div>
</template>

<style scoped>
.setting-toggle { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
/* Switch and 设置 on top, the summary below as the row's help line, like the other room settings. */
.setting-toggle-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; row-gap: 4px; min-width: 0; min-height: 28px; }
.setting-toggle-summary { order: 1; flex: 1 0 100%; min-width: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.setting-toggle-summary > i { display: inline-block; width: 6px; height: 6px; margin: 0 6px 1px 0; vertical-align: middle; border-radius: 50%; background: var(--ui-text-dimmed); }
.setting-toggle-summary.is-ready { color: var(--ui-text-toned); }
.setting-toggle-summary.is-ready > i { background: var(--ui-success, #3fb27f); }
.setting-toggle-summary.is-warn > i { background: var(--ui-warning, #e0a33a); }
.setting-toggle-editor { display: flex; flex-direction: column; gap: 8px; max-width: 420px; }
</style>
