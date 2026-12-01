<script setup>
import { computed, ref } from "vue";
import { locale, t } from "./i18n.js";
import { set_timezone, system_timezone, timezone_offset, timezone_preference } from "./timezone.js";
import { valid_timezone } from "./timezone-runtime.js";
// Exemplar cities from Unicode CLDR 48. Copyright © Unicode, Inc. Unicode-3.0 (https://www.unicode.org/license.txt).
import cities from "./timezone-cities.json";

const COMMON_ZONES = ["Asia/Shanghai", "Asia/Hong_Kong", "Asia/Tokyo", "Asia/Singapore", "Asia/Kolkata",
  "Europe/London", "Europe/Paris", "America/New_York", "America/Chicago", "America/Los_Angeles", "Australia/Sydney", "UTC"];
// Combobox items cannot use the empty string reserved by the persisted follow-system preference.
const FOLLOW_SYSTEM = "follow-system";
const open = ref(false);
const filters = ["label", "zone", "english", "chinese"];
const picker_value = computed(() => timezone_preference.value || FOLLOW_SYSTEM);
const search_input = { placeholder: t("搜索城市、时区或偏移"), autofocus: !window.matchMedia("(pointer: coarse)").matches };

function select_timezone(value) {
  set_timezone(value === FOLLOW_SYSTEM ? "" : value);
}

function zone_row(value, zone, now) {
  const english = cities.en[zone] || zone.split("/").at(-1).replaceAll("_", " ");
  const chinese = cities.zh[zone] || english;
  const offset = timezone_offset(now, zone);
  const place = locale === "zh-CN" ? chinese : english;
  const label = value === FOLLOW_SYSTEM ? t("跟随系统 · {offset} · {city}", { offset, city: place }) : `${offset} · ${place}`;
  return { value, zone, label, english, chinese };
}

const items = computed(() => {
  const now = Date.now();
  const saved = timezone_preference.value;
  const main = [...new Set([...COMMON_ZONES, ...(saved ? [saved] : [])])];
  const groups = [[zone_row(FOLLOW_SYSTEM, system_timezone(), now)], main.map((value) => zone_row(value, value, now))];
  if (open.value) {
    const all = Intl.supportedValuesOf?.("timeZone") ?? Object.keys(cities.zh).filter(valid_timezone);
    groups.push(all.filter((value) => !main.includes(value)).map((value) => zone_row(value, value, now)));
  }
  return groups;
});
</script>

<template>
  <USelectMenu v-model:open="open" :model-value="picker_value" value-key="value" :items="items" :filter-fields="filters"
    :search-input="search_input" :aria-label="t('显示时区')" icon="i-lucide-clock-3"
    size="sm" class="timezone-picker" :ui="{ content: 'timezone-picker-menu' }"
    @update:model-value="select_timezone">
    <template #item-description="{ item }">{{ item.zone }}</template>
  </USelectMenu>
</template>

<style>
.timezone-picker { width: 15rem; min-width: 0; max-width: 100%; }
.timezone-picker-menu { max-width: calc(100vw - 1rem); }
</style>
