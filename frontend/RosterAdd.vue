<script setup>
import { t } from "./i18n.js";
/** The "添加" row of brand chips shared by members and the decision model; each chip emits its value. */
import { computed, ref } from "vue";

const props = defineProps({
  label: { type: String, required: true },
  // Each item: { value, name, icon, lucide, initials, style, title, aria_label, disabled, unconfigured, selected, separated, removable, row, tag }; unconfigured greys the chip, puts it last in its row and makes a click emit configure instead of add; separated starts a second row (the presets); row puts the item on its own row under that label, after the others; selected marks the chip filling a single slot; removable lets that row's 管理 mode show a delete button that emits remove.
  items: { type: Array, required: true },
  // The first row's label; the member library calls its platforms 官方 (user 2026-11-29, #16674).
  primaryLabel: { type: String, default: "" },
});
// sortable items (the official platforms) can be dragged within their row while it is in 管理 mode; reorder emits the row's values in the new order.
const emit = defineEmits(["add", "remove", "configure", "reorder"]);
const row = ref(null);
// Delete buttons show only on the row currently in 管理 mode, so a stray click cannot delete a preset.
const managing_row = ref("");
function toggle_manage(label) {
  managing_row.value = managing_row.value === label ? "" : label;
}
/** Platforms and presets each get a labelled row, so wrapped chips line up under the first chip instead of the label. */
const groups = computed(() => {
  const listed = props.items.filter((item) => !item.row);
  const split = listed.findIndex((item) => item.separated);
  const first = props.primaryLabel || t("添加");
  const rows = split < 0 ? [{ label: first, items: listed }] : [{ label: first, items: listed.slice(0, split) }, { label: t("预设"), items: listed.slice(split) }];
  for (const item of props.items.filter((entry) => entry.row)) {
    const group = rows.find((existing) => existing.label === item.row);
    if (group) group.items.push(item); else rows.push({ label: item.row, items: [item] });
  }
  return rows.filter((group) => group.items.length)
    .map((group) => {
      const items = drag.value?.label === group.label ? drag.value.order.map((value) => group.items.find((item) => item.value === value)).filter(Boolean) : group.items;
      return { ...group, items: [...items.filter((item) => !item.unconfigured), ...items.filter((item) => item.unconfigured)] };
    });
});
// The order shown while a chip is held, so the row rearranges under the finger and is saved once on release.
const drag = ref(null);
const sorting = (group, item) => managing_row.value === group.label && item.sortable;
/** Lift a chip of the row being managed. */
function press(group, item, event) {
  if (!sorting(group, item) || event.button > 0) return;
  event.currentTarget.setPointerCapture(event.pointerId);
  drag.value = { label: group.label, value: item.value, order: group.items.filter((entry) => entry.sortable).map((entry) => entry.value), start: group.items.map((entry) => entry.value).join() };
}
/** Put the held chip before or after the chip under the pointer. */
function move(event) {
  if (!drag.value) return;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-sort-value]");
  const over = target?.dataset.sortValue;
  if (!over || target.dataset.sortRow !== drag.value.label || over === drag.value.value) return;
  const rect = target.getBoundingClientRect();
  const order = drag.value.order.filter((value) => value !== drag.value.value);
  order.splice(order.indexOf(over) + (event.clientX > rect.left + rect.width / 2 ? 1 : 0), 0, drag.value.value);
  drag.value = { ...drag.value, order };
}
/** Drop the held chip and report the new order when it changed. */
function release() {
  if (!drag.value) return;
  const { order, start } = drag.value;
  drag.value = null;
  if (order.join() !== start) emit("reorder", order);
}
/** Arrow keys move the focused chip one place, for keyboards. */
function shift(group, item, step) {
  if (!sorting(group, item)) return;
  const order = group.items.filter((entry) => entry.sortable).map((entry) => entry.value);
  const index = order.indexOf(item.value);
  if (index + step < 0 || index + step >= order.length) return;
  order.splice(index, 1);
  order.splice(index + step, 0, item.value);
  emit("reorder", order);
}
/** Return keyboard focus to the first chip that can still be added. */
function focus_first() {
  row.value?.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
}
defineExpose({ focus_first });
</script>

<template>
  <div ref="row" class="roster-add" role="group" :aria-label="label">
    <template v-for="group in groups" :key="group.label">
      <span class="roster-add-label">{{ group.label }}</span>
      <div class="roster-add-chips">
        <span v-for="item in group.items" :key="item.value" class="roster-add-chip" :data-sort-row="group.label" :data-sort-value="item.value" :class="{ 'is-selected': item.selected, 'is-disabled': (item.disabled || item.unconfigured) && !sorting(group, item), 'is-removable': managing_row === group.label && item.removable, 'is-sortable': sorting(group, item), 'is-lifted': drag?.value === item.value }"
          @pointerdown="press(group, item, $event)" @pointermove="move" @pointerup="release" @pointercancel="release">
          <!-- While sorting, a chip only moves: a press must not also add the member. -->
          <button type="button" class="roster-add-main" :disabled="item.disabled && !sorting(group, item)" :title="sorting(group, item) ? t('拖动调整顺序；快速创建时选排在最前且可唤醒的作为主持人') : item.title" :aria-label="item.aria_label" :aria-pressed="item.selected === undefined ? undefined : item.selected"
            @click="!sorting(group, item) && emit(item.unconfigured ? 'configure' : 'add', item.value)" @keydown.left.prevent="shift(group, item, -1)" @keydown.right.prevent="shift(group, item, 1)">
            <UAvatar :src="item.icon" :icon="item.lucide" :text="item.initials" :alt="item.name" size="3xs" class="channel-avatar" :class="item.style" /><span class="roster-add-name">{{ item.name }}</span><small v-if="item.tag" class="roster-add-tag">{{ item.tag }}</small><UIcon :name="sorting(group, item) ? 'i-lucide-grip-vertical' : item.selected ? 'i-lucide-check' : item.unconfigured ? 'i-lucide-settings-2' : 'i-lucide-plus'" class="roster-add-mark" />
          </button>
          <button v-if="managing_row === group.label && item.removable" type="button" class="roster-add-remove" :title="t('删除预设「{value1}」', { value1: item.name })" :aria-label="t('删除预设 {value1}', { value1: item.name })" @click="emit('remove', item.value)"><UIcon name="i-lucide-x" /></button>
        </span>
        <button v-if="group.items.some((item) => item.removable || item.sortable)" type="button" class="roster-add-manage" :aria-pressed="managing_row === group.label" @click="toggle_manage(group.label)">{{ managing_row === group.label ? t('完成') : t('管理') }}</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* Labels share one narrow column; each row's chips wrap inside the second column. */
.roster-add { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 8px 10px; }
.roster-add-label { color: var(--ui-text-toned); font-size: 12px; line-height: 30px; white-space: nowrap; }
.roster-add-chips { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.roster-add-chip { position: relative; display: inline-flex; align-items: center; min-width: 0; max-width: 100%; height: 30px; border: 1px solid var(--ui-border-muted); border-radius: 999px; color: var(--ui-text-toned); }
.roster-add-chip:hover:not(.is-disabled) { border-color: var(--ui-border-accented); background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.roster-add-chip.is-disabled { opacity: .45; }
.roster-add-chip.is-selected { border-color: var(--channel-accent); color: var(--ui-text-highlighted); }
.roster-add-main { display: inline-flex; align-items: center; gap: 6px; min-width: 0; height: 100%; padding: 0 9px 0 4px; border-radius: inherit; font-size: 12px; }
.roster-add-chip.is-removable .roster-add-mark { visibility: hidden; }
/* A chip being sorted takes the pointer away from page scrolling, so a finger drag moves it. */
.roster-add-chip.is-sortable { cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.roster-add-chip.is-sortable .roster-add-main { cursor: inherit; }
.roster-add-chip.is-lifted { cursor: grabbing; border-color: var(--channel-accent); background: var(--ui-bg-elevated); }
.roster-add-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.roster-add-tag { flex-shrink: 0; padding: 0 5px; border-radius: 4px; background: var(--ui-bg-accented); color: var(--ui-text-dimmed); font-size: 10px; line-height: 16px; }
.roster-add .channel-avatar { flex-shrink: 0; width: 22px; height: 22px; font-size: 9px; }
/* A platform without a logo shows its initials on the same round plate as the logos. */
.roster-add .channel-avatar:not(:has(img)) { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.roster-add-mark { flex-shrink: 0; width: 12px; height: 12px; color: var(--ui-text-muted); }
.roster-add-chip.is-selected .roster-add-mark { color: var(--channel-accent); }
/* Overlay the existing mark slot so managing never changes chip widths or wrapping. */
.roster-add-remove { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); display: grid; place-items: center; width: 22px; height: 22px; border-left: 1px solid var(--ui-border-muted); border-radius: 0 999px 999px 0; color: var(--ui-text-dimmed); }
.roster-add-remove:hover { color: var(--ui-error, #e5484d); }
.roster-add-remove > span { width: 12px; height: 12px; }
.roster-add-manage { flex-shrink: 0; width: 40px; height: 30px; padding: 0 8px; color: var(--ui-text-muted); font-size: 12px; }
.roster-add-manage:hover, .roster-add-manage[aria-pressed="true"] { color: var(--ui-text-highlighted); }
/* Touch screens: chips, delete buttons and 管理 get finger-sized targets. */
@media (pointer: coarse) {
  .roster-add-label { line-height: 36px; }
  .roster-add-chip, .roster-add-manage { height: 36px; }
  .roster-add-remove { height: 32px; }
}
</style>
