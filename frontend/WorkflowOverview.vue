<script setup>
/**
 * The 工作流 page's list (#15672, laid out as #15749): a row of filters (全部, 全局, then each project that has
 * workflows) with 新建 and 导入 at the top right, and every workflow as a large card: its canvas as a thumbnail, then its
 * name, description, line-up and state. A card opens its canvas; its own menu renames, stops, deletes, exports, moves or
 * copies it (`workflow-library.js`), not a second copy of those actions.
 */
import { computed, inject, nextTick, ref, watch } from "vue";
import { use_workflow_library, workflow_key, workflow_problem } from "./workflow-library.js";
import { category_of, workflow_categories } from "./workflow-categories.js";
import HelpTip from "./HelpTip.vue";
import WorkflowThumb from "./WorkflowThumb.vue";
import { t } from "./i18n.js";

const library = use_workflow_library();
const { view, bridge } = inject("discussion");
// 卡片 (the canvas as a thumbnail) or 列表 (one row per workflow), remembered in this browser.
const LAYOUT_KEY = "codiscuss.workflow_overview_layout";
const layout = ref(remembered_layout());
watch(layout, (value) => { try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* storage blocked: it lasts this visit */ } });
const { available, global_workflows, project_workflows, project_roots, writable_roots, all_list, all_global, all_project, all_roots, overview_filter, renaming, rename_text, pending_items } = library;

// 全局 first, then one group per saved project that has workflows; empty groups are not shown (#15723: 新建 and 复制到项目
// pick the project from their own menus). Until the computer's full list is read (or on an older computer without it),
// the open room's projects stand in.
const groups = computed(() => {
  if (all_list.value) {
    return [{ key: "global", label: t("全局"), items: all_global.value },
      ...all_roots.value.map((root) => ({ key: `project:${root.id}`, label: root.name || t("未命名项目"),
        items: all_project.value.filter((item) => item.project_id === root.id) }))].filter((group) => group.items.length);
  }
  const projects = new Map();
  for (const item of project_workflows.value) {
    const key = item.project_id || item.project_name || "";
    if (!projects.has(key)) projects.set(key, { key: `project:${key}`, label: item.project_name || t("未命名项目"), items: [] });
    projects.get(key).items.push(item);
  }
  return [{ key: "global", label: t("全局"), items: global_workflows.value }, ...projects.values()].filter((group) => group.items.length);
});
// The filters: 全部, then each group. A project asked for by name (管理 in its room) keeps its filter while it has no
// workflow yet, so 新建 there goes to it; any other filter whose group is gone falls back to 全部.
const filters = computed(() => {
  const list = groups.value.map((group) => ({ key: group.key, label: group.label, count: group.items.length }));
  const wanted = overview_filter.value;
  if (wanted.startsWith("project:") && !list.some((item) => item.key === wanted)) {
    const root = [...all_roots.value, ...project_roots.value].find((item) => `project:${item.id}` === wanted);
    if (root) list.push({ key: wanted, label: root.name || t("未命名项目"), count: 0 });
  }
  return [{ key: "all", label: t("全部"), count: groups.value.reduce((sum, group) => sum + group.items.length, 0) }, ...list];
});
const filter = computed(() => filters.value.some((item) => item.key === overview_filter.value) ? overview_filter.value : "all");
// Under 全部 a card says where it lives (全局 or its project); under one filter that is already known.
const cards = computed(() => groups.value.filter((group) => filter.value === "all" || group.key === filter.value)
  .flatMap((group) => group.items.map((item) => ({ item, home: filter.value === "all" ? group.label : "" }))));
// The categories in the order saved with 分组顺序 (#25158); it applies to every workflow picker, on every device.
const category_order = computed(() => workflow_categories(view.value.launch?.create_preferences?.workflow_category_order));
/** Move one category from one place to another and save the whole order to this computer. */
function move_category(from, to) {
  if (from === to || to < 0 || to >= category_order.value.length) return;
  const ids = category_order.value.map((category) => category.id);
  ids.splice(to, 0, ...ids.splice(from, 1));
  bridge.write_create_preferences({ workflow_category_order: ids });
}
// Dragging a row (#25821), as the speaking order does: rows stay put and a line marks where it will land; Escape cancels.
const order_list = ref(null), order_drag = ref(null);
function start_order_drag(event, index) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  order_drag.value = { pointer: event.pointerId, from: index, gap: index };
}
/** The drop gap is before the first row whose middle lies below the pointer (after the last one if none). */
function move_order_drag(event) {
  if (order_drag.value?.pointer !== event.pointerId) return;
  const rows = [...order_list.value.children];
  const below = rows.findIndex((row) => { const box = row.getBoundingClientRect(); return event.clientY < box.top + box.height / 2; });
  order_drag.value = { ...order_drag.value, gap: below < 0 ? rows.length : below };
}
function finish_order_drag(event, cancelled = false) {
  if (order_drag.value?.pointer !== event.pointerId) return;
  const { from, gap } = order_drag.value;
  order_drag.value = null;
  if (!cancelled) move_category(from, gap > from ? gap - 1 : gap);
}
function cancel_order_drag(event) {
  if (!order_drag.value || event.key !== "Escape") return;
  event.preventDefault();
  order_drag.value = null;
}
/** The line showing where the dragged row lands: before a row, or after the last one. */
function order_drop_class(index) {
  const drag = order_drag.value;
  if (!drag) return "";
  const source = index === drag.from ? "is-source" : "";
  if (drag.gap === drag.from || drag.gap === drag.from + 1) return source;
  return [source, index === drag.gap ? "drop-before" : "", drag.gap === category_order.value.length && index === drag.gap - 1 ? "drop-after" : ""].join(" ");
}
/** Arrow keys move the focused category one place, keeping focus on it. */
async function step_category(event, index, step) {
  event.preventDefault();
  const id = category_order.value[index]?.id;
  move_category(index, index + step);
  await nextTick();
  order_list.value?.querySelector(`[data-category="${id}"]`)?.focus();
}
// The shown cards by category (#24780), in the saved order; a category with nothing shown is left out.
const sections = computed(() => category_order.value.map((category) => ({ ...category, cards: cards.value.filter(({ item }) => category_of(item) === category.id) }))
  .filter((section) => section.cards.length));
// With one place chosen, 新建 creates there at once; a read-only project, or 全部, keeps the menu of places.
const create_target = computed(() => {
  if (filter.value === "global") return { scope: "global" };
  const project_id = filter.value.startsWith("project:") ? filter.value.slice("project:".length) : "";
  return project_id && writable_roots.value.some((root) => root.id === project_id) ? { scope: "project", project_id } : null;
});

// 新建 and 导入 from the library's own menu: its import entries open files, the rest start a blank workflow.
const IMPORT_ICONS = new Set(["i-lucide-file-archive", "i-lucide-folder-input"]);
const create_items = computed(() => library.add_items.value.map((group) => group.filter((item) => !IMPORT_ICONS.has(item.icon))).filter((group) => group.length));
const import_items = computed(() => library.add_items.value.map((group) => group.filter((item) => IMPORT_ICONS.has(item.icon))).filter((group) => group.length));
const single_create = computed(() => create_items.value.flat().length === 1 ? create_items.value[0][0] : null);

/** The remembered layout, or 卡片 (storage may be blocked). */
function remembered_layout() {
  try { return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "grid"; } catch { return "grid"; }
}

/** The card's state in a word; empty when it is ready to use. */
function state_label(item) {
  if (item.error) return t("无法读取");
  if (item.disabled) return t("已停用");
  if (item.unavailable?.length) return t("{count} 张卡片不可用", { count: item.unavailable.length });
  if (item.readonly) return t("只读");
  return "";
}
const state_tone = (item) => item.error || item.unavailable?.length ? "warn" : "";
// Experts across the main flow and its sub-workflows (`total_cards`); an older list only counts the main flow (`cards`).
const expert_count = (item) => item.total_cards ?? item.cards ?? 0;
const sub_count = (item) => item.sub_workflow_count || 0;
// The workflow's line-up as its software's faces, one per platform in card order, the rest as "+n" (#15685). It needs the
// list to name each card's platform (`card_platforms`); until then the card counts its experts in words.
const LINEUP_SHOWN = 4;
function lineup(item) {
  if (!Array.isArray(item.card_platforms) || !item.card_platforms.length) return null;
  const platforms = [...new Set(item.card_platforms)];
  return { faces: platforms.slice(0, LINEUP_SHOWN).map((name) => ({ name, ...bridge.identities[name] })), more: Math.max(0, platforms.length - LINEUP_SHOWN) };
}
</script>

<template>
  <section class="workflow-overview" :aria-label="t('工作流')">
    <header class="workflow-overview-head">
      <div class="workflow-overview-filters" role="group" :aria-label="t('筛选工作流')">
        <button v-for="item in filters" :key="item.key" type="button" class="workflow-overview-filter" :aria-pressed="filter === item.key" @click="overview_filter = item.key">{{ item.label }}<small>{{ item.count }}</small></button>
        <HelpTip :text="t('在房间里用输入框的“/”或右栏启用；卡片菜单里的“新建房间并启用”直接用它建房。')" />
      </div>
      <div v-if="available" class="workflow-overview-actions">
        <UPopover :content="{ align: 'end', sideOffset: 4 }">
          <UButton icon="i-lucide-arrow-up-down" size="sm" color="neutral" variant="ghost" :aria-label="t('分组顺序')" :title="t('分组顺序')" />
          <template #content>
            <div class="workflow-category-order">
              <p>{{ t("分组顺序") }}</p>
              <ol ref="order_list" :class="{ 'is-dragging': order_drag }" @keydown.capture="cancel_order_drag">
                <li v-for="(category, index) in category_order" :key="category.id" :class="order_drop_class(index)">
                  <button type="button" :data-category="category.id" :aria-label="t('{value1}，第 {value2} 位；拖动或用上下方向键调整顺序', { value1: category.label, value2: index + 1 })"
                    @pointerdown="start_order_drag($event, index)" @pointermove="move_order_drag" @pointerup="finish_order_drag" @pointercancel="finish_order_drag($event, true)"
                    @keydown.up="step_category($event, index, -1)" @keydown.down="step_category($event, index, 1)">
                    <UIcon name="i-lucide-grip-vertical" /><span>{{ category.label }}</span>
                  </button>
                </li>
              </ol>
            </div>
          </template>
        </UPopover>
        <UButton :icon="layout === 'grid' ? 'i-lucide-list' : 'i-lucide-layout-grid'" size="sm" color="neutral" variant="ghost"
          :aria-label="layout === 'grid' ? t('列表视图') : t('卡片视图')" :title="layout === 'grid' ? t('列表视图') : t('卡片视图')" @click="layout = layout === 'grid' ? 'list' : 'grid'" />
        <UButton v-if="create_target || single_create" icon="i-lucide-plus" :label="t('新建')" size="sm" class="channel-primary-button" @click="create_target ? library.create_blank(create_target) : single_create.onSelect()" />
        <UDropdownMenu v-else :items="create_items" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
          <UButton icon="i-lucide-plus" trailing-icon="i-lucide-chevron-down" :label="t('新建')" size="sm" class="channel-primary-button" />
        </UDropdownMenu>
        <UDropdownMenu :items="import_items" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
          <UButton icon="i-lucide-download" trailing-icon="i-lucide-chevron-down" :label="t('导入')" size="sm" color="neutral" variant="soft" />
        </UDropdownMenu>
      </div>
    </header>
    <p v-if="!available" class="workflow-overview-empty">{{ t("连接本机服务后管理工作流") }}</p>
    <p v-else-if="!groups.length && filter === 'all'" class="workflow-overview-empty">{{ t("还没有工作流。点右上角“新建”，或导入别人分享的工作流。") }}</p>
    <p v-else-if="!cards.length" class="workflow-overview-empty">{{ t("这里还没有工作流，点右上角“新建”。") }}</p>
    <template v-else><section v-for="section in sections" :key="section.id" class="workflow-overview-section" :aria-label="section.label">
    <h3 class="workflow-overview-category">{{ section.label }}<small>{{ section.cards.length }}</small></h3>
    <ul class="workflow-overview-grid" :class="{ 'is-list': layout === 'list' }">
      <li v-for="{ item, home } in section.cards" :key="workflow_key(item)" class="workflow-overview-card" :class="{ 'is-disabled': item.disabled, 'is-pending': pending_items.has(workflow_key(item)) }">
        <!-- The picture and the name both open the canvas; the words between them are read, not clicked. -->
        <button v-if="layout === 'grid'" type="button" class="workflow-overview-thumb" tabindex="-1" aria-hidden="true" @click="library.select(item)"><WorkflowThumb :flow="library.flow_of(item)" /></button>
        <div class="workflow-overview-body">
          <span v-if="renaming === workflow_key(item)" class="workflow-overview-rename">
            <input v-model="rename_text" data-workflow-rename :maxlength="32" :aria-label="t('新名称')" @keydown.enter.prevent="library.commit_rename" @keydown.esc.prevent="renaming = ''" @blur="library.commit_rename" />
          </span>
          <button v-else type="button" class="workflow-overview-open" :title="workflow_problem(item) || item.label" @click="library.select(item)">
            <UIcon v-if="pending_items.has(workflow_key(item))" name="i-lucide-loader-circle" class="animate-spin" /><strong>{{ item.label }}</strong>
          </button>
          <p class="workflow-overview-desc" :title="item.description || undefined">{{ item.description || t("还没有说明") }}</p>
          <p class="workflow-overview-meta">
            <span v-if="lineup(item)" class="workflow-overview-lineup" :title="t('{count} 位专家', { count: expert_count(item) })">
              <UAvatar v-for="face in lineup(item).faces" :key="face.name" :src="face.icon" :text="face.initials" :alt="face.name" size="2xs" class="channel-avatar" :class="face.style" />
              <small v-if="lineup(item).more">+{{ lineup(item).more }}</small>
            </span>
            <span v-else>{{ t("{count} 位专家", { count: expert_count(item) }) }}</span>
            <span v-if="sub_count(item)">{{ t("{count} 个子工作流", { count: sub_count(item) }) }}</span>
            <span v-if="state_label(item)" class="workflow-overview-state" :data-tone="state_tone(item)">{{ state_label(item) }}</span>
            <span v-if="home" class="workflow-overview-home">{{ home }}</span>
          </p>
          <UDropdownMenu v-if="renaming !== workflow_key(item)" :disabled="pending_items.has(workflow_key(item))" :items="library.item_menu(item)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu channel-topic-menu' }">
            <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" class="workflow-overview-menu" :aria-label="t('「{name}」的更多操作', { name: item.label })" :title="t('更多操作')" />
          </UDropdownMenu>
        </div>
      </li>
    </ul>
    </section></template>
  </section>
</template>

<style scoped>
/* Large cards, three to a row on a wide screen (#15749): the canvas as a picture on top, the words below. */
/* The page scrolls itself: its parent is a flex column that clips (#17240). The side padding keeps the content within 1320px. */
.workflow-overview { flex: 1; display: grid; gap: 20px; align-content: start; min-height: 0; overflow-y: auto; padding: 24px max(28px, calc((100% - 1320px) / 2 + 28px)) 40px; }
.workflow-overview-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; }
.workflow-overview-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.workflow-overview-filter { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; max-width: 220px; height: 30px; padding: 0 12px; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 999px; color: var(--ui-text-toned); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; transition: background .12s, border-color .12s, color .12s; }
.workflow-overview-filter > small { color: var(--ui-text-dimmed); font-size: 11px; }
@media (hover: hover) { .workflow-overview-filter:hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); } }
.workflow-overview-filter[aria-pressed="true"] { border-color: transparent; background: var(--channel-ghost-active, color-mix(in srgb, var(--ui-text) 12%, transparent)); color: var(--ui-text-highlighted); font-weight: 600; }
.workflow-overview-actions { display: flex; gap: 8px; }
.workflow-category-order { display: grid; gap: 6px; min-width: 180px; padding: 10px; }
.workflow-category-order > p { margin: 0 4px; color: var(--ui-text-muted); font-size: 12px; }
.workflow-category-order > ol { display: grid; margin: 0; padding: 0; list-style: none; }
.workflow-category-order li { position: relative; }
.workflow-category-order li > button { display: flex; align-items: center; gap: 6px; width: 100%; height: 28px; padding: 0 6px; border-radius: 6px; color: var(--ui-text-toned); font-size: 13px; text-align: left; cursor: grab; touch-action: none; user-select: none; }
.workflow-category-order li > button > :first-child { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
@media (hover: hover) { .workflow-category-order ol:not(.is-dragging) li > button:hover { background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-highlighted); } }
.workflow-category-order li > button:focus-visible { outline: 2px solid var(--channel-accent, var(--ui-primary)); outline-offset: -2px; }
.workflow-category-order ol.is-dragging, .workflow-category-order ol.is-dragging button { cursor: grabbing; }
.workflow-category-order li.is-source > button { opacity: .5; }
.workflow-category-order li.drop-before::before, .workflow-category-order li.drop-after::after { content: ""; position: absolute; left: 4px; right: 4px; height: 2px; border-radius: 1px; background: var(--channel-accent, var(--ui-primary)); pointer-events: none; }
.workflow-category-order li.drop-before::before { top: -1px; }
.workflow-category-order li.drop-after::after { bottom: -1px; }
.workflow-overview-section { display: grid; gap: 10px; min-width: 0; }
.workflow-overview-category { display: flex; align-items: baseline; gap: 6px; margin: 0; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.workflow-overview-category > small { color: var(--ui-text-dimmed); font-size: 12px; font-weight: 400; }
.workflow-overview-empty { margin: 0; padding: 48px 0; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
.workflow-overview-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 16px; margin: 0; padding: 0; list-style: none; }
.workflow-overview-card { display: flex; flex-direction: column; min-width: 0; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 14px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); transition: border-color .12s, background .12s; }
@media (hover: hover) { .workflow-overview-card:hover { border-color: var(--ui-border-accented); background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.workflow-overview-card.is-disabled { opacity: .55; }
/* min-height: 0 stops a tall picture (a flow of one or two stacked nodes) stretching the frame past 16:8 and its row. */
.workflow-overview-thumb { display: block; width: 100%; aspect-ratio: 16 / 8; min-height: 0; overflow: hidden; padding: 14px 18px; border-bottom: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.workflow-overview-body { position: relative; display: grid; gap: 6px; min-width: 0; padding: 12px 16px 14px; }
.workflow-overview-open { display: flex; align-items: center; gap: 8px; min-width: 0; margin-right: 28px; text-align: left; }
.workflow-overview-open > strong { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; text-overflow: ellipsis; white-space: nowrap; }
.workflow-overview-open > :deep(svg) { flex-shrink: 0; width: 15px; height: 15px; color: var(--ui-text-dimmed); }
@media (hover: hover) { .workflow-overview-open:hover > strong { text-decoration: underline; text-underline-offset: 3px; } }
.workflow-overview-desc { display: -webkit-box; min-height: 2.9em; margin: 0; overflow: hidden; color: var(--ui-text-toned); font-size: 13px; line-height: 1.45; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
/* One line in every card, so cards in a row keep one height: the place (a project name can be long) shrinks to an ellipsis. */
.workflow-overview-meta { display: flex; flex-wrap: nowrap; align-items: center; gap: 4px 10px; min-height: 22px; margin: 2px 0 0; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.workflow-overview-meta > * { flex-shrink: 0; }
.workflow-overview-meta > .workflow-overview-home { flex-shrink: 1; min-width: 0; }
.workflow-overview-home { max-width: 100%; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workflow-overview-lineup { display: inline-flex; align-items: center; }
.workflow-overview-lineup > :deep(.channel-avatar) { width: 20px; height: 20px; box-shadow: 0 0 0 2px var(--ui-bg); }
.workflow-overview-lineup > :deep(.channel-avatar + .channel-avatar) { margin-left: -6px; }
.workflow-overview-lineup > small { margin-left: 4px; color: var(--ui-text-muted); font-size: 11px; }
.workflow-overview-state { padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-muted); }
.workflow-overview-state[data-tone="warn"] { background: color-mix(in srgb, var(--ui-warning) 16%, transparent); color: var(--ui-warning); }
.workflow-overview-state.is-action { border: 0; font: inherit; cursor: pointer; }
@media (hover: hover) { .workflow-overview-state.is-action:hover { background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 28%, transparent); } }
.workflow-overview-menu { position: absolute; top: 8px; right: 10px; }
.workflow-overview-rename { display: flex; }
.workflow-overview-rename input { flex: 1; min-width: 0; height: 26px; padding: 0 8px; border: 1px solid var(--channel-accent, var(--ui-primary)); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text-highlighted); font-size: 14px; outline: none; }
/* 列表: one row each, name | description | line-up and state | menu. */
.workflow-overview-grid.is-list { grid-template-columns: minmax(0, 1fr); gap: 0; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; }
.is-list > .workflow-overview-card { border: 0; border-radius: 0; background: none; }
.is-list > .workflow-overview-card + .workflow-overview-card { border-top: 1px solid var(--ui-border-muted); }
@media (hover: hover) { .is-list > .workflow-overview-card:hover { background: color-mix(in srgb, var(--ui-text) 4%, transparent); } }
.is-list .workflow-overview-body { grid-template-columns: minmax(120px, 220px) minmax(0, 1fr) auto; align-items: center; gap: 4px 16px; padding: 10px 48px 10px 16px; }
.is-list .workflow-overview-open { margin-right: 0; }
.is-list .workflow-overview-desc { display: block; min-height: 0; text-overflow: ellipsis; white-space: nowrap; }
.is-list .workflow-overview-meta { flex-wrap: nowrap; margin: 0; }
.is-list .workflow-overview-home { margin-left: 0; }
.is-list .workflow-overview-menu { top: 50%; transform: translateY(-50%); }
@media (max-width: 560px) {
  .workflow-overview { padding: 16px 14px 32px; } .workflow-overview-grid { grid-template-columns: minmax(0, 1fr); }
  .is-list .workflow-overview-body { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .is-list .workflow-overview-meta { flex-wrap: wrap; }
  .is-list .workflow-overview-menu { top: 8px; transform: none; }
}
</style>
