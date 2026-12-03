<script setup>
/**
 * Choose a workflow by category (#24788 A): one row of category tabs (only those with candidates), then the chosen
 * category's workflows as cards: name, one line of description, how many members it brings, and where it lives when
 * another candidate shares its name. The blank room shows it in the middle; the new-room panel shows it in a popover.
 * Switching tabs keeps the tabs and the card area where they are: the area is as tall as the largest category needs at
 * the current width, up to `maxHeight`, and scrolls inside. `loading` lays out the same structure as placeholders.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { category_of, group_by_category } from "./workflow-categories.js";
import { workflow_key } from "./workflow-library.js";
import { t } from "./i18n.js";

const props = defineProps({
  items: { type: Array, default: () => [] },
  selected: { type: String, default: "" },
  loading: Boolean,
  maxHeight: { type: String, default: "min(40vh, 340px)" },
});
const emit = defineEmits(["pick"]);
const CARD_HEIGHT = 74, GAP = 8, CARD_MIN_WIDTH = 200, PLACEHOLDER_CARDS = 6;

const groups = computed(() => group_by_category(props.items));
const selected_item = computed(() => props.items.find((item) => workflow_key(item) === props.selected));
const selected_category = computed(() => selected_item.value ? category_of(selected_item.value) : "");
const active = ref("");
watch(groups, (list) => {
  if (!list.some((group) => group.id === active.value)) active.value = list.find((group) => group.id === selected_category.value)?.id || list[0]?.id || "";
}, { immediate: true });
const shown = computed(() => groups.value.find((group) => group.id === active.value)?.items || []);

// Columns follow the area's width; the height is taken from the largest category, so a switch never changes it.
const grid = ref(null), columns = ref(1);
let observer = null;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => { columns.value = Math.max(1, Math.floor((entry.contentRect.width + GAP) / (CARD_MIN_WIDTH + GAP))); });
  if (grid.value) observer.observe(grid.value);
});
onBeforeUnmount(() => observer?.disconnect());
const largest = computed(() => props.loading ? PLACEHOLDER_CARDS : Math.max(1, ...groups.value.map((group) => group.items.length)));
const area_height = computed(() => {
  const rows = Math.ceil(largest.value / columns.value);
  return `min(${rows * CARD_HEIGHT + (rows - 1) * GAP}px, ${props.maxHeight})`;
});

/** Show another category from the top; focus stays on its tab. */
function choose_category(id) {
  active.value = id;
  if (grid.value) grid.value.scrollTop = 0;
}

/** How many members a workflow brings with its main flow. */
const member_text = (item) => t("{count} 位成员", { count: item.cards ?? 0 });
</script>

<template>
  <div class="workflow-picker" :aria-busy="loading || undefined">
    <div class="workflow-picker-tabs" role="group" :aria-label="t('工作流分类')">
      <template v-if="loading"><USkeleton v-for="index in 3" :key="index" class="workflow-picker-tab-placeholder" /></template>
      <button v-for="group in loading ? [] : groups" :key="group.id" type="button" class="workflow-picker-tab" :aria-pressed="active === group.id" @click="choose_category(group.id)">
        {{ group.label }}<small>{{ group.items.length }}</small>
      </button>
    </div>
    <ul ref="grid" class="workflow-picker-grid" :style="{ height: area_height, '--workflow-picker-columns': columns }">
      <template v-if="loading"><li v-for="index in PLACEHOLDER_CARDS" :key="index"><div class="workflow-picker-card is-placeholder"><USkeleton class="h-4 w-28" /><USkeleton class="h-3 w-full" /><USkeleton class="h-3 w-16" /></div></li></template>
      <li v-for="item in loading ? [] : shown" :key="workflow_key(item)">
        <button type="button" class="workflow-picker-card" :aria-pressed="selected === workflow_key(item)" :title="item.description || item.label" @click="emit('pick', item)">
          <strong>{{ item.label }}</strong>
          <span class="workflow-picker-desc">{{ item.description || t("还没有说明") }}</span>
          <span class="workflow-picker-meta"><span>{{ member_text(item) }}</span><span v-if="item.source" class="workflow-picker-source">{{ item.source }}</span>
            <UIcon v-if="selected === workflow_key(item)" name="i-lucide-check" class="workflow-picker-check" /></span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.workflow-picker { display: grid; gap: 10px; min-width: 0; }
/* One row; on a narrow screen it scrolls sideways instead of wrapping, so the cards below never move down. */
.workflow-picker-tabs { display: flex; gap: 6px; min-width: 0; height: 30px; overflow-x: auto; scrollbar-width: none; }
.workflow-picker-tabs::-webkit-scrollbar { display: none; }
.workflow-picker-tab { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 1px solid var(--ui-border-muted); border-radius: 999px; color: var(--ui-text-toned); font-size: 13px; white-space: nowrap; }
.workflow-picker-tab > small { color: var(--ui-text-dimmed); font-size: 11px; }
@media (hover: hover) { .workflow-picker-tab:hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); } }
.workflow-picker-tab[aria-pressed="true"] { border-color: transparent; background: var(--channel-ghost-active, color-mix(in srgb, var(--ui-text) 12%, transparent)); color: var(--ui-text-highlighted); font-weight: 600; }
.workflow-picker-tab-placeholder { flex-shrink: 0; width: 72px; height: 30px; border-radius: 999px; }
.workflow-picker-grid { display: grid; grid-template-columns: repeat(var(--workflow-picker-columns, 1), minmax(0, 1fr)); grid-auto-rows: 74px; align-content: start; gap: 8px; min-width: 0; margin: 0; padding: 0; overflow-y: auto; list-style: none; overscroll-behavior: contain; }
.workflow-picker-grid > li { min-width: 0; }
.workflow-picker-card { display: grid; grid-template-rows: auto auto auto; align-content: center; gap: 3px; width: 100%; height: 74px; padding: 8px 12px; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); text-align: left; transition: border-color .12s, background .12s; }
@media (hover: hover) { .workflow-picker-card:not(.is-placeholder):hover { border-color: var(--ui-border-accented); background: color-mix(in srgb, var(--ui-text) 6%, transparent); } }
.workflow-picker-card[aria-pressed="true"] { border-color: var(--channel-accent, var(--ui-primary)); background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 8%, transparent); }
.workflow-picker-card > strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.workflow-picker-desc { overflow: hidden; color: var(--ui-text-muted); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.workflow-picker-meta { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--ui-text-dimmed); font-size: 11px; white-space: nowrap; }
.workflow-picker-source { min-width: 0; overflow: hidden; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); text-overflow: ellipsis; }
.workflow-picker-check { flex-shrink: 0; width: 13px; height: 13px; margin-left: auto; color: var(--channel-accent, var(--ui-primary)); }
</style>
