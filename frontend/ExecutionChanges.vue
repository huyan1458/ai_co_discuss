<script>
// Kept across card unmounts as the transcript scrolls.
const CHANGE_CACHE_LIMIT = 256;
const opened_sections = new Map();
const loaded_changes = new Map();
const loading_changes = new Map();
function remember_recent(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CHANGE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
}
function read_recent(cache, key) {
  const value = cache.get(key);
  if (value !== undefined) remember_recent(cache, key, value);
  return value;
}
</script>

<script setup>
/**
 * The files one execution changed, as "edited N files +a -b": a row per file with its added and removed lines. With a
 * mouse, pointing at a row previews its patch in a floating panel and a click keeps that panel open; on touch screens a
 * tap opens the patch inside the list (user 2026-11-17). Patches are read from the site on first use, owner only. The report lists only files attributed to this execution.
 */
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import ExcerptEditCard from "./ExcerptEditCard.vue";
import ProposalBar from "./ProposalBar.vue";
import { add_excerpt, diff_excerpt, excerpt_source, patch_lines } from "./file-preview.js";
import { t } from "./i18n.js";

// Small lists start open so their files can be read right away.
const FOLDED_ABOVE = 5;
// Mouse preview: how long the pointer rests before it opens and may wander before it closes; its narrowest and widest
// width, the room it wants beside the file list before it sits beside the row instead, and its distance from the list
// and the window edges.
const PREVIEW_OPEN_MS = 250;
const PREVIEW_CLOSE_MS = 200;
// With a preview open, a row must hold the pointer this long to take over, so crossing rows on the way to the panel
// keeps the file being read.
const PREVIEW_SWITCH_MS = 150;
const PREVIEW_MIN_WIDTH = 720;
const PREVIEW_MAX_WIDTH = 1000;
const PREVIEW_MIN_HEIGHT = 240;
const PREVIEW_GAP = 4;
const PREVIEW_MARGIN = 16;

const props = defineProps({
  /** The execution report: `id`, `change_summary`, or inline file details on older snapshots. */
  report: { type: Object, required: true },
  roomId: { type: String, required: true },
});
const { bridge, view } = inject("discussion");
const emit = defineEmits(["reissue"]);
const proposal = computed(() => props.report.proposal);
const execution_path = computed(() => `/api/rooms/${encodeURIComponent(props.roomId)}/executions/${props.report.id}`);
// A share page carries no patches: its rows only list the files.
const previews = computed(() => !view.value.share);

const section_key = computed(() => JSON.stringify([props.roomId, props.report.id, Boolean(proposal.value)]));
const details_section = computed(() => proposal.value ? JSON.stringify([section_key.value, view.value.file_cache_scope, view.value.access?.can_manage]) : section_key.value);
const provisional = computed(() => !proposal.value && Boolean(props.report.change_summary?.provisional));
const details_key = computed(() => JSON.stringify([details_section.value, provisional.value]));
const summary_version = computed(() => {
  const { count, added, removed } = props.report.change_summary || {};
  return provisional.value ? JSON.stringify([count, added, removed]) : "";
});
const loaded = shallowRef(null), list_loading = ref(false), list_error = ref("");
const boundary = computed(() => !proposal.value && Boolean(props.report.change_summary?.unavailable));
const inline = computed(() => !proposal.value && Array.isArray(props.report.change_summary?.changes) ? props.report.change_summary : null);
const details = computed(() => {
  if (!proposal.value && !props.report.change_summary) return props.report;
  if (boundary.value) return null;
  return inline.value || (loaded.value?.key === details_key.value ? loaded.value.value : null);
});
const stats = computed(() => new Map((details.value?.diff_stats || []).map((item) => [item.path, item])));
const files = computed(() => {
  if (proposal.value) return (details.value?.files || []).map((stat) => ({ path: stat.path, stat }));
  const paths = details.value?.changes || [];
  const edited = props.report.change_summary && !inline.value ? new Set(details.value?.edited || []) : null;
  return paths.filter(path => !edited || edited.has(path)).map(path => ({ path, stat: stats.value.get(path) }));
});
const totals = computed(() => files.value.reduce((sum, file) => ({
  added: sum.added + (file.stat?.added || 0),
  removed: sum.removed + (file.stat?.removed || 0),
}), { added: 0, removed: 0 }));
const counted = computed(() => files.value.some((file) => Number.isInteger(file.stat?.added)));
const summary = computed(() => proposal.value ? { ...proposal.value, counted: true } : props.report.change_summary ||
  { count: files.value.length, counted: counted.value, ...totals.value });
const open = ref(new Set());
const expanded = ref(false);
watch([section_key, () => summary.value.count > 0], ([key, has_changes]) => {
  if (!has_changes) return;
  expanded.value = read_recent(opened_sections, key) ?? summary.value.count <= FOLDED_ABOVE;
  remember_recent(opened_sections, key, expanded.value);
}, { immediate: true });
function toggle_section() {
  expanded.value = !expanded.value;
  if (!expanded.value) close_preview();
  remember_recent(opened_sections, section_key.value, expanded.value);
}
async function load_changes(refresh = false) {
  if (boundary.value || inline.value || (proposal.value && view.value.share)) return;
  list_error.value = "";
  const key = details_key.value;
  const section = details_section.value;
  const version = summary_version.value;
  const request_key = JSON.stringify([key, version]);
  const wanted = () => key === details_key.value && version === summary_version.value;
  const cached = read_recent(loaded_changes, key);
  if (cached && !details.value) loaded.value = { key, value: cached };
  if (cached && !refresh) return;
  let request = loading_changes.get(request_key);
  if (!request) {
    request = bridge.request(`${execution_path.value}/${proposal.value ? "proposal/diff" : "changes"}`);
    loading_changes.set(request_key, request);
  }
  list_loading.value = !details.value;
  try {
    const result = await request;
    if (!wanted()) return;
    const value = proposal.value ? { files: result.diffs || [] } : result;
    const result_key = JSON.stringify([section, Boolean(value.provisional)]);
    remember_recent(loaded_changes, result_key, value);
    loaded.value = { key, value };
  } catch (error) {
    if (wanted() && proposal.value && (error.status === 403 || error.code === "reading_boundary")) {
      loaded_changes.delete(key);
      loaded.value = null;
      list_error.value = "reading_boundary";
      return;
    }
    if (!wanted() || details.value) return;
    if (view.value.share && error.status === 404) {
      loaded.value = { key, value: { changes: [] } };
    } else {
      list_error.value = error.code === "reading_boundary" ? "reading_boundary" : error.message;
    }
  } finally {
    if (loading_changes.get(request_key) === request) loading_changes.delete(request_key);
    if (wanted()) list_loading.value = false;
  }
}
watch([details_key, expanded, boundary, () => Boolean(inline.value), summary_version], ([key, shown], previous = []) => {
  if (key !== previous[0]) list_loading.value = false;
  list_error.value = "";
  if (shown && summary.value.count && (proposal.value || provisional.value || !details.value)) load_changes(Boolean(proposal.value) || provisional.value);
}, { immediate: true });
const execution_patches = ref(null), loading = ref(false), failure = ref("");
const patches = computed(() => proposal.value
  ? new Map((details.value?.files || []).map((file) => [file.path, file])) : execution_patches.value);
/** The patches of the whole execution, read once on first use. */
async function load_patches() {
  if (proposal.value || patches.value || loading.value) return;
  const key = details_key.value;
  loading.value = true;
  failure.value = "";
  try {
    const result = await bridge.request(`${execution_path.value}/diff`);
    if (key === details_key.value) execution_patches.value = new Map((result.diffs || []).map((item) => [item.path, item]));
  } catch (error) { if (key === details_key.value) failure.value = error.message; }
  finally { if (key === details_key.value) loading.value = false; }
}

const mouse = window.matchMedia("(hover: hover) and (pointer: fine)");
// The floating preview: which file, whether a click pinned it, and where it sits (fixed, beside its row).
const floating = ref(""), pinned = ref(false), place = ref({});
const selection = ref(null), editing = ref(null);
let drag_pointer = null;
let panel = null, anchor = null, open_timer = 0, close_timer = 0;
const can_annotate = computed(() => !view.value.share && Boolean(view.value.access?.can_manage));
const parsed_patches = computed(() => new Map(Array.from(patches.value || [], ([path, value]) => [path, patch_lines(value.patch)])));
/**
 * Place the preview below or above the whole file list, on the side with more room, so the other rows stay in reach
 * while it is open; it is at least as wide as the list and as tall as that side allows (user 2026-11-20, #5931). A list
 * too tall to leave room on either side falls back to the row itself.
 */
function position() {
  if (!anchor?.isConnected) return close_preview();
  const list = anchor.closest("ul")?.getBoundingClientRect();
  const row = anchor.getBoundingClientRect();
  const room_of = (rect) => ({ below: window.innerHeight - rect.bottom - PREVIEW_GAP - PREVIEW_MARGIN, above: rect.top - PREVIEW_GAP - PREVIEW_MARGIN });
  const fits = (space) => Math.max(space.below, space.above) >= PREVIEW_MIN_HEIGHT;
  const rect = list && fits(room_of(list)) ? list : row;
  const space = room_of(rect);
  const width = Math.min(Math.max(PREVIEW_MIN_WIDTH, (list || row).width), PREVIEW_MAX_WIDTH, window.innerWidth - PREVIEW_MARGIN * 2);
  const left = Math.max(PREVIEW_MARGIN, Math.min((list || row).left, window.innerWidth - PREVIEW_MARGIN - width));
  const edge = space.below >= space.above
    ? { top: `${rect.bottom + PREVIEW_GAP}px`, maxHeight: `${Math.max(space.below, 0)}px` }
    : { bottom: `${window.innerHeight - rect.top + PREVIEW_GAP}px`, maxHeight: `${Math.max(space.above, 0)}px` };
  place.value = { left: `${left}px`, width: `${width}px`, ...edge };
}
function show_preview(path, row) {
  window.clearTimeout(close_timer);
  anchor = row;
  floating.value = path;
  position();
  load_patches();
  window.addEventListener("scroll", position, true);
  window.addEventListener("resize", position);
  document.addEventListener("pointerdown", outside_press, true);
  document.addEventListener("keydown", escape_key);
}
function close_preview() {
  window.clearTimeout(open_timer);
  window.clearTimeout(close_timer);
  floating.value = "";
  pinned.value = false;
  cancel_annotation();
  anchor = null;
  window.removeEventListener("scroll", position, true);
  window.removeEventListener("resize", position);
  document.removeEventListener("pointerdown", outside_press, true);
  document.removeEventListener("keydown", escape_key);
}
/** Resting on a row opens its preview after a moment (sooner when another preview is showing). */
function enter_row(path, event) {
  if (!mouse.matches || pinned.value) return;
  window.clearTimeout(close_timer);
  window.clearTimeout(open_timer);
  const row = event.currentTarget;
  open_timer = window.setTimeout(() => show_preview(path, row), floating.value ? PREVIEW_SWITCH_MS : PREVIEW_OPEN_MS);
}
/** Leaving the row and the panel closes an unpinned preview. */
function leave() {
  window.clearTimeout(open_timer);
  if (!pinned.value && floating.value) close_timer = window.setTimeout(close_preview, PREVIEW_CLOSE_MS);
}
const enter_panel = () => window.clearTimeout(close_timer);
function outside_press(event) {
  if (editing.value || drag_pointer !== null || panel?.contains(event.target) || anchor?.contains(event.target)) return;
  close_preview();
}
function escape_key(event) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  if (editing.value || selection.value) cancel_annotation(); else close_preview();
  event.preventDefault();
}
/** A click pins (or unpins) the preview with a mouse; on touch screens it opens the patch inside the list. */
function press(path, event) {
  if (editing.value) return;
  cancel_annotation();
  if (mouse.matches) {
    if (floating.value === path && pinned.value) return close_preview();
    show_preview(path, event.currentTarget);
    pinned.value = true;
    return;
  }
  const next = new Set(open.value);
  if (next.has(path)) next.delete(path); else next.add(path);
  open.value = next;
  load_patches();
}
const keep_panel = (element) => { if (element) panel = element; };
watch(details_key, () => {
  close_preview();
  open.value = new Set();
  execution_patches.value = null;
  failure.value = "";
  loading.value = false;
});
onBeforeUnmount(close_preview);
const folder = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
const name = (path) => path.slice(path.lastIndexOf("/") + 1);

function cancel_annotation() {
  drag_pointer = null;
  selection.value = editing.value = null;
}
function select_start(path, index) {
  selection.value = { path, first: index, last: index };
  if (floating.value === path) {
    pinned.value = true;
    window.clearTimeout(open_timer);
    window.clearTimeout(close_timer);
  }
}
/** Capture the mouse so a drag can end on either gutter, on the code, or outside the panel. */
function start_drag(path, index, event) {
  if (editing.value || drag_pointer !== null || event.pointerType === "touch" || event.button !== 0) return;
  event.preventDefault();
  select_start(path, index);
  drag_pointer = event.pointerId;
  event.currentTarget.setPointerCapture(event.pointerId);
}
function move_drag(event) {
  if (event.pointerId !== drag_pointer) return;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-diff-line]");
  if (row && event.currentTarget.contains(row)) selection.value.last = Number(row.dataset.diffLine);
}
function finish_drag(event) {
  if (event.pointerId !== drag_pointer) return;
  if (event.type === "pointercancel" || event.type === "lostpointercapture") return cancel_annotation();
  move_drag(event);
  drag_pointer = null;
  edit_selection(false);
}
function select_line(path, index, event) {
  if (editing.value || (event.detail && event.pointerType !== "touch" && mouse.matches)) return;
  // A keyboard activation selects one line. Touch taps mark the two ends (tap twice for one line).
  if (!event.detail) { select_start(path, index); edit_selection(false); }
  else if (selection.value?.path !== path) select_start(path, index);
  else { selection.value.last = index; edit_selection(true); }
}
function edit_selection(touch) {
  const { path, first, last } = selection.value;
  const excerpt = diff_excerpt(parsed_patches.value.get(path) || [], first, last, {
    path, execution_id: props.report.id, diff_member: props.report.member,
  });
  if (excerpt) editing.value = { excerpt, touch }; else cancel_annotation();
}
function selected(path, index) {
  const range = selection.value;
  return range?.path === path && index >= Math.min(range.first, range.last) && index <= Math.max(range.first, range.last);
}
function save_annotation(comment) {
  add_excerpt({ ...editing.value.excerpt, comment });
  cancel_annotation();
}
</script>

<template>
  <div v-if="summary.count && (!proposal || !view.share)" class="execution-changes">
    <div class="execution-changes-box">
    <button type="button" class="execution-changes-head" :aria-expanded="expanded" @click="toggle_section">
      <span class="execution-changes-title">{{ proposal ? t('拟改 {count} 个文件', { count: summary.count }) : t('已修改 {count} 个文件', { count: summary.count }) }}</span>
      <span v-if="summary.counted" class="execution-changes-count"><b class="is-add">+{{ summary.added }}</b> <b class="is-del">-{{ summary.removed }}</b></span>
      <UIcon name="i-lucide-chevron-down" class="execution-changes-chevron" />
    </button>
    <ul v-if="expanded && list_loading && !details" class="execution-changes-list" :aria-label="t('正在读取改动…')" aria-busy="true">
      <li v-for="row in summary.count" :key="row" class="execution-changes-row" aria-hidden="true"><USkeleton class="h-3 w-1/2" /></li>
    </ul>
    <p v-else-if="expanded && (boundary || list_error === 'reading_boundary')" class="execution-changes-note">{{ t('暂不可见') }}</p>
    <p v-else-if="expanded && list_error" class="execution-changes-note">
      {{ t('读取改动失败：{value1}', { value1: list_error }) }}
      <button type="button" class="execution-changes-retry" @click="load_changes">{{ t('重试') }}</button>
    </p>
    <ul v-else-if="expanded && files.length" class="execution-changes-list">
      <li v-for="file in files" :key="file.path">
        <button type="button" class="execution-changes-row" :aria-expanded="open.has(file.path) || (pinned && floating === file.path)" :title="file.path"
          @click="previews && file.stat && !file.stat.skipped && press(file.path, $event)" @pointerenter="previews && file.stat && !file.stat.skipped && enter_row(file.path, $event)" @pointerleave="leave">
          <span class="execution-changes-path" :class="proposal && `is-${file.stat?.op}`"><span class="execution-changes-folder">{{ folder(file.path) }}</span>{{ name(file.path) }}</span>
          <span v-if="proposal && file.stat?.high_sensitivity" class="execution-changes-sensitive">{{ t('高敏路径') }}</span>
          <span v-if="file.stat?.skipped" class="execution-changes-note" :title="file.stat.skipped === 'binary' ? '' : t('文件超过 1 MB，只记录了改动，没有保存逐行差异')">{{ file.stat.skipped === 'binary' ? t('二进制文件') : t('未记录差异') }}</span>
          <span v-else-if="Number.isInteger(file.stat?.added)" class="execution-changes-count"><b class="is-add">+{{ file.stat.added }}</b> <b class="is-del">-{{ file.stat.removed }}</b></span>
          <UIcon v-if="previews && file.stat && !file.stat.skipped" name="i-lucide-chevron-down" class="execution-changes-chevron" />
        </button>
        <Teleport to="body" :disabled="floating !== file.path">
        <div v-if="(open.has(file.path) || floating === file.path) && file.stat && !file.stat.skipped" :ref="floating === file.path ? keep_panel : undefined"
          class="execution-changes-patch" :class="{ 'is-floating': floating === file.path }" :style="floating === file.path ? place : null"
          @pointerenter="enter_panel" @pointerleave="leave">
          <div v-if="floating === file.path" class="execution-changes-preview-head">
            <span class="execution-changes-path"><span class="execution-changes-folder">{{ folder(file.path) }}</span>{{ name(file.path) }}</span>
            <button v-if="pinned" type="button" class="execution-changes-close" :aria-label="t('关闭预览')" @click="close_preview"><UIcon name="i-lucide-x" /></button>
          </div>
          <div v-if="loading && !patches" :aria-label="t('正在读取改动…')" aria-busy="true">
            <div v-for="row in 3" :key="row" class="execution-changes-patch-skeleton" aria-hidden="true">
              <USkeleton class="h-3 w-6 shrink-0" /><USkeleton class="h-3 w-6 shrink-0" />
              <USkeleton class="h-3" :class="row === 2 ? 'w-3/5' : 'w-2/5'" />
            </div>
          </div>
          <p v-else-if="failure" class="execution-changes-note">{{ t('读取改动失败：{value1}', { value1: failure }) }}</p>
          <template v-else-if="patches?.get(file.path)">
            <!-- A patch too long to keep is stored empty (a minified file is one huge line), so there are no lines to draw. -->
            <p v-if="!patches.get(file.path).patch" class="execution-changes-note">{{ patches.get(file.path).truncated ? t('改动太长，无法显示差异') : t('没有逐行内容变化') }}</p>
            <pre v-else><code @pointermove="move_drag" @pointerup="finish_drag" @pointercancel="finish_drag" @lostpointercapture="finish_drag"><span v-for="(line, index) in parsed_patches.get(file.path)" :key="index"
              :class="[`is-${line.kind}`, { 'is-selected': selected(file.path, index) }]" :data-diff-line="line.old_line || line.new_line ? index : undefined"><span class="execution-changes-numbers"><span v-for="side in ['old_line', 'new_line']" :key="side" class="execution-changes-number"><button
                v-if="can_annotate && line[side]" type="button" :disabled="Boolean(editing)" :aria-label="t('批注差异行 {value1}', { value1: line[side] })"
                @pointerdown="start_drag(file.path, index, $event)" @click="select_line(file.path, index, $event)">{{ line[side] }}</button><template v-else>{{ line[side] }}</template></span></span><span class="execution-changes-text">{{ line.text }}<span v-if="proposal && line.show_cr" class="execution-changes-cr" aria-hidden="true">␍</span></span>
</span></code></pre>
            <Teleport v-if="editing?.excerpt.path === file.path" to="body" :disabled="!editing.touch">
              <ExcerptEditCard :inline="!editing.touch" :class="{ 'is-docked': editing.touch }" class="execution-changes-editor"
                :removable="false" :context="excerpt_source(editing.excerpt)" @keydown.esc.stop="!$event.isComposing && cancel_annotation()"
                @save="save_annotation" @cancel="cancel_annotation" />
            </Teleport>
            <p v-if="patches.get(file.path).patch && patches.get(file.path).truncated" class="execution-changes-note">{{ t('改动较长，只显示前面一部分') }}</p>
          </template>
        </div>
        </Teleport>
      </li>
    </ul>
    <ProposalBar v-if="proposal" :room-id="roomId" :execution-id="report.id" :proposal="proposal" @reissue="emit('reissue', $event)" />
    </div>
  </div>
</template>

<style scoped>
/* As Codex shows a turn's changes: the list always fills the card, a file's diff opens inside that same width and
   scrolls sideways on its own, so opening or closing a file never changes the card's width (user 2026-11-16: on phones
   the list was narrower closed than open). */
.execution-changes { width: 100%; min-width: 0; margin-top: 4px; line-height: round(1.4em, 1px); }
/* Inside the execution report's own frame the list draws no lines of its own (user 2026-11-17: "too many frame
   lines"): the summary row, a row per file and the other-sources row are told apart by weight and colour, a row shows a
   hover tint, and an opened patch sits on a tinted panel. */
.execution-changes-box { width: 100%; margin: 0 -6px; width: calc(100% + 12px); }
.execution-changes-head { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 28px; padding: 3px 6px; border-radius: 4px; color: var(--ui-text-toned); text-align: left; cursor: pointer; }
.execution-changes-head:hover { background: var(--ui-bg-elevated); }
.execution-changes-title { flex: 1; min-width: 0; }
.execution-changes-head[aria-expanded="true"] .execution-changes-chevron { transform: rotate(180deg); }
.execution-changes-list { width: 100%; margin: 0; padding: 0; list-style: none; }
.execution-changes-list > li { min-width: 0; }
.execution-changes-row { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; min-height: 28px; padding: 3px 6px; border-radius: 4px; text-align: left; cursor: pointer; }
.execution-changes-row:hover, .execution-changes-row[aria-expanded="true"] { background: var(--ui-bg-elevated); }
.execution-changes-path { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.execution-changes-folder { color: var(--ui-text-dimmed); }
.execution-changes-path.is-create { color: var(--ui-success); }
.execution-changes-path.is-delete { color: var(--ui-error); }
.execution-changes-sensitive { flex-shrink: 0; color: var(--ui-warning); font-size: 11px; }
.execution-changes-cr { color: var(--ui-text-dimmed); }
.execution-changes-count { flex-shrink: 0; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 16px; font-variant-numeric: tabular-nums; }
.execution-changes-count .is-add { color: var(--ui-success, #3fb27f); font-weight: 500; }
.execution-changes-count .is-del { color: var(--ui-error, #e5534b); font-weight: 500; }
.execution-changes-note { flex-shrink: 0; margin: 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 15px; }
.execution-changes-retry { margin-inline-start: 4px; text-decoration: underline; }
.execution-changes-chevron { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); transition: transform .15s; }
.execution-changes-row[aria-expanded="true"] .execution-changes-chevron { transform: rotate(180deg); }
.execution-changes-patch { min-width: 0; margin: 2px 0 6px; border-radius: 6px; --patch-bg: color-mix(in srgb, var(--ui-bg-elevated) 70%, var(--ui-bg)); background: var(--patch-bg); overflow: hidden; }
.execution-changes-patch pre { max-width: 100%; max-height: 360px; margin: 0; overflow: auto; font: 11.5px/18px ui-monospace, SFMono-Regular, Consolas, monospace; overscroll-behavior: contain; scrollbar-width: thin; }
.execution-changes-patch-skeleton { display: flex; align-items: center; gap: 12px; height: 18px; padding: 0 8px; }
.execution-changes-patch code { display: block; min-width: max-content; }
.execution-changes-patch code > span { display: flex; white-space: pre; }
/* Both line numbers stay put while a long line scrolls sideways. */
.execution-changes-numbers { display: flex; position: sticky; left: 0; flex-shrink: 0; background: var(--patch-bg, var(--ui-bg)); color: var(--ui-text-dimmed); user-select: none; }
.execution-changes-number { width: 8ch; padding: 0 1ch; text-align: right; }
.execution-changes-number button { position: relative; width: 100%; text-align: right; cursor: pointer; }
.execution-changes-number button:not(:disabled):is(:hover, :focus-visible)::before { content: '+'; position: absolute; left: 0; color: var(--ui-primary); }
.execution-changes-patch code > .is-selected { background: color-mix(in srgb, var(--ui-primary) 22%, var(--patch-bg)); }
.execution-changes-editor.is-docked { z-index: 61; }
.execution-changes-text { padding: 0 12px 0 6px; }
.execution-changes-patch .is-add { background: color-mix(in srgb, var(--ui-success, #3fb27f) 14%, transparent); color: var(--ui-text-highlighted); }
.execution-changes-patch .is-add .execution-changes-number { background: color-mix(in srgb, var(--ui-success, #3fb27f) 22%, var(--patch-bg, var(--ui-bg))); }
.execution-changes-patch .is-del { background: color-mix(in srgb, var(--ui-error, #e5534b) 14%, transparent); color: var(--ui-text-highlighted); }
.execution-changes-patch .is-del .execution-changes-number { background: color-mix(in srgb, var(--ui-error, #e5534b) 22%, var(--patch-bg, var(--ui-bg))); }
.execution-changes-patch .is-hunk { color: var(--ui-text-dimmed); font-size: 10.5px; line-height: 17px; background: color-mix(in srgb, var(--ui-primary) 8%, transparent); }
.execution-changes-patch .is-hunk .execution-changes-number { background: color-mix(in srgb, var(--ui-primary) 8%, var(--patch-bg, var(--ui-bg))); }
.execution-changes-patch .is-ctx { color: var(--ui-text-muted); }
.execution-changes-patch > p { padding: 6px 10px; }
/* The mouse preview floats over the page beside its row; once a click pins it, its header has a close key. */
.execution-changes-patch.is-floating { --patch-bg: var(--ui-bg); position: fixed; z-index: 60; display: flex; flex-direction: column; margin: 0; border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg); box-shadow: 0 12px 32px rgb(0 0 0 / .35); overflow: hidden; font-size: 12px; line-height: 17px; }
/* Floating, the patch takes whatever height the panel was given instead of the inline 360px. */
.execution-changes-patch.is-floating pre { flex: 1 1 auto; min-height: 0; max-height: none; font-size: 12px; line-height: 19px; }
.execution-changes-patch.is-floating .execution-changes-preview-head { flex-shrink: 0; }
.execution-changes-preview-head { display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 3px 6px 3px 10px; border-bottom: 1px solid var(--ui-border-muted); background: var(--ui-bg-elevated); }
.execution-changes-preview-head .execution-changes-path { direction: ltr; }
.execution-changes-close { display: inline-flex; padding: 3px; border-radius: 4px; color: var(--ui-text-dimmed); cursor: pointer; }
.execution-changes-close:hover { color: var(--ui-text-highlighted); background: var(--ui-bg-accented); }
@media (pointer: coarse) { .execution-changes-row, .execution-changes-head { min-height: 30px; } }
</style>
