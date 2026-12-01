<script setup>
import { computed, ref } from "vue";
import { locale, t } from "./i18n.js";
import { set_timezone, system_timezone, timezone_preference } from "./timezone.js";
import { FOLLOW_SYSTEM, TIMEZONE_FILTER_FIELDS, timezone_options } from "./timezone-options.js";

const now = ref(Date.now());
const picker_value = computed(() => timezone_preference.value || FOLLOW_SYSTEM);
const search_input = { placeholder: t("搜索城市、时区或偏移"), autofocus: !window.matchMedia("(pointer: coarse)").matches };

function select_timezone(value) {
  set_timezone(value === FOLLOW_SYSTEM ? "" : value);
}

function refresh_offset(open) {
  if (open) now.value = Date.now();
}

const items = computed(() => {
  const [system, options] = timezone_options(system_timezone(), timezone_preference.value, now.value, locale);
  return [[{ ...system, label: t("跟随系统 · {offset} · {city}", system) }], options];
});
</script>

<template>
  <USelectMenu :model-value="picker_value" value-key="value" :items="items" :filter-fields="TIMEZONE_FILTER_FIELDS"
    :search-input="search_input" :aria-label="t('显示时区')"
    size="sm" class="timezone-picker" :ui="{ content: 'timezone-picker-menu' }"
    @update:model-value="select_timezone" @update:open="refresh_offset" />
</template>

<style>
.timezone-picker { width: 19rem; min-width: 0; max-width: 100%; }
@media (min-width: 521px) {
  .channel-setting-row:has(> .timezone-picker) { grid-template-columns: minmax(0, 1fr) minmax(0, 19rem); }
}
.timezone-picker-menu { max-width: calc(100vw - 1rem); }
</style>
