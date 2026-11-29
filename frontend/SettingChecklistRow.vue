<script setup>
/**
 * A setting that is a list of choices: something above it (the `head` slot, or a `description` line), then 「已选 n / m」
 * opening the check list. Every such row draws through this component (主持人权限, MOSS's skills and groups), so their
 * look is kept in one place.
 * Props: `items` (`[{value, label, description, disabled}]`), v-model `selected` (values, in the items' order), `title`
 * (the summary text, default 「已选 n / m」), `description`, `disabled`, `indent` (the list under a checkbox's label),
 * `open` (the list's open state, when the parent keeps it; emits `toggle` with the new state). Slot `item` adds under an
 * item (`{ item, checked }`).
 */
import { computed } from "vue";
import { t } from "./i18n.js";

const props = defineProps({ items: { type: Array, default: () => [] }, title: { type: String, default: "" }, description: { type: String, default: "" }, disabled: Boolean,
  indent: Boolean, open: { type: Boolean, default: undefined } });
const emit = defineEmits(["toggle"]);
const selected = defineModel("selected", { type: Array, default: () => [] });
const chosen = computed(() => new Set(selected.value));
const summary = computed(() => props.title || t("已选 {count} / {total}", { count: props.items.filter((item) => chosen.value.has(item.value)).length, total: props.items.length }));
function toggle(value, on) {
  const next = new Set(chosen.value);
  if (on) next.add(value); else next.delete(value);
  selected.value = props.items.map((item) => item.value).filter((item) => next.has(item));
}
</script>

<template>
  <div class="setting-checklist">
    <slot name="head"><span v-if="description" class="setting-checklist-description">{{ description }}</span></slot>
    <details class="setting-checklist-items" :class="{ 'is-indented': indent }" :open="open" @toggle="emit('toggle', $event.target.open)">
      <summary>{{ summary }}<UIcon name="i-lucide-chevron-down" /></summary>
      <div v-for="item in items" :key="item.value" class="setting-checklist-item">
        <UCheckbox :model-value="chosen.has(item.value)" :disabled="disabled || item.disabled" :label="item.label" :description="item.description" @update:model-value="toggle(item.value, $event === true)" />
        <slot name="item" :item="item" :checked="chosen.has(item.value)" />
      </div>
    </details>
  </div>
</template>

<style scoped>
.setting-checklist { display: grid; gap: 6px; position: relative; }
.setting-checklist-description { color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.setting-checklist-items.is-indented { margin-left: 26px; }
.setting-checklist-items > summary { display: inline-flex; align-items: center; gap: 4px; color: var(--channel-accent); font-size: 12px; cursor: pointer; list-style: none; user-select: none; }
.setting-checklist-items > summary::-webkit-details-marker { display: none; }
.setting-checklist-items > summary > span { width: 13px; height: 13px; transition: transform .15s; }
.setting-checklist-items[open] > summary > span { transform: rotate(180deg); }
.setting-checklist-item { margin-top: 8px; }
</style>
