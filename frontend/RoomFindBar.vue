<script setup>
import { format_datetime } from "./timezone.js";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { clear_matches, paint_matches, search_params, search_pattern, snippet_parts } from "./search.js";
import { t } from "./i18n.js";
import { create_latest_guard } from "./latest-guard.js";
import LoadingOrb from "./loading/LoadingOrb.vue";

/**
 * The room's find bar, in VSCode's shape (Ctrl+F): case, whole word and regex switches inside the box, a match count,
 * previous and next, show only matches and clear; a fourth switch in the box widens the scope to every room. Every match on screen is
 * marked, the current one more strongly. Over every room the results list in a panel under the bar, grouped by room;
 * moving to one in another room opens that room (`open-room`) and the bar, panel and position stay.
 */
const props = defineProps({ roomId: { type: String, default: "" }, disabled: Boolean });
const emit = defineEmits(["locate", "open-room"]);
const { view, bridge, act } = inject("discussion");
const SEARCH_DELAY_MS = 250;
const KIND_LABELS = { message: t("消息"), execution: t("执行"), attachment: t("附件") };

const query = ref("");
const options = reactive({ case: false, word: false, regex: false });
const all_rooms = ref(false);
// Every room's results by relevance (title, then match count) or by the newest match.
const order = ref("relevance");
const ORDERS = [{ value: "relevance", label: t("相关度") }, { value: "recent", label: t("最近发言") }];
// Every room's results come as groups; `matches` is them in one row for stepping, each entry knowing its room.
const result = reactive({ matches: [], rooms: [], total: 0, truncated: false, loading: false, error: "", searched: "" });
const index = ref(-1);
// The all-rooms panel shows while there is a search; Esc hides it until the words or switches change.
const panel_hidden = ref(false);
// The bar folds behind one search button at every width (#17205) and floats while open; on phones over the title row.
const bar_open = ref(false);
// Phones fold it on any press outside, words or not (#17101); elsewhere it stays while it holds words.
const PHONE_QUERY = "(max-width: 700px)";
const input = ref(null);
const panel = ref(null);
let timer = null;
const searches = create_latest_guard();

const filtering = computed(() => Boolean(view.value.query));
const has_query = computed(() => Boolean(query.value));
const current = computed(() => result.searched === key() ? result.matches[index.value] || null : null);
const show_panel = computed(() => all_rooms.value && has_query.value && !panel_hidden.value && !props.disabled);
const count_text = computed(() => {
  if (!has_query.value) return "";
  if (result.error) return t("正则有误");
  if (result.loading && result.searched !== key()) return "…";
  if (!result.matches.length) return t("无结果");
  return `${index.value + 1}/${result.matches.length}${result.truncated ? "+" : ""}`;
});
const scope_label = computed(() => all_rooms.value ? t("范围：全部房间（点击只查本房间）") : t("范围：本房间（点击查全部房间）"));

/** What the current search asks, to tell a stale answer from the latest one; every room's search does not depend on the room. */
function key() { return `${all_rooms.value ? `*${order.value}` : props.roomId}\n${query.value}\n${options.case}${options.word}${options.regex}`; }

/** Ask the site for this room's or every room's matches; only the latest answer is kept. */
async function run_search() {
  clearTimeout(timer);
  const asked = key(), mine = searches.next();
  const wanted = () => searches.is_current(mine) && asked === key();
  if (!query.value || (!all_rooms.value && !props.roomId)) {
    Object.assign(result, { matches: [], rooms: [], total: 0, truncated: false, loading: false, error: "", searched: asked });
    index.value = -1;
    if (filtering.value) apply_filter(false);
    return;
  }
  result.loading = true;
  try {
    if (all_rooms.value) {
      const data = await bridge.request(`/api/search?${search_params(query.value, options, { archived: "1", order: order.value })}`);
      if (!wanted()) return;
      const rooms = data.rooms || [];
      const matches = rooms.flatMap((room) => (room.matches || []).map((match) => ({ ...match, room_id: room.room_id })));
      Object.assign(result, { matches, rooms, total: data.total || 0, truncated: Boolean(data.truncated), loading: false, error: "", searched: asked });
      // Start on the first result in the room on screen, so turning the switch on does not leave it.
      const here = matches.findIndex((match) => match.room_id === props.roomId);
      index.value = here;
      if (here >= 0) emit("locate", matches[here].anchor_message_id);
    } else {
      const data = await bridge.request(`/api/rooms/${props.roomId}/search?${search_params(query.value, options)}`);
      if (!wanted()) return;
      const matches = (data.matches || []).map((match) => ({ ...match, room_id: props.roomId }));
      Object.assign(result, { matches, rooms: [], total: data.total || matches.length, truncated: Boolean(data.truncated), loading: false, error: "", searched: asked });
      // The newest match, nearest where reading usually is.
      go(matches.length - 1);
    }
  } catch (error) {
    if (!wanted()) return;
    Object.assign(result, { matches: [], rooms: [], total: 0, truncated: false, loading: false, error: error.message, searched: asked });
    index.value = -1;
  }
  // A pattern the site rejected leaves the shown matches as they were.
  if (filtering.value && !result.error) apply_filter(true);
}

function schedule_search() {
  searches.invalidate();
  clearTimeout(timer);
  panel_hidden.value = false;
  result.loading = Boolean(query.value);
  timer = setTimeout(run_search, SEARCH_DELAY_MS);
}

/** Make match `at` the current one and bring it on screen, opening its room first when it is in another one. */
function go(at) {
  index.value = result.matches.length ? at : -1;
  const match = current.value;
  if (!match) return;
  if (match.room_id === props.roomId) emit("locate", match.anchor_message_id);
  else {
    // Opening the other room takes focus from the box; it comes back there so Enter goes on stepping.
    refocus = document.activeElement === input.value?.inputRef;
    emit("open-room", { room_id: match.room_id, anchor_message_id: match.anchor_message_id });
  }
  if (show_panel.value) nextTick(reveal_result);
}

/** Scroll only the results panel, leaving any enclosing scroller alone. */
function reveal_result() {
  const scroller = panel.value;
  const row = scroller?.querySelector(".channel-find-result.is-current");
  if (!row) return;
  const bounds = row.getBoundingClientRect();
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  const above = bounds.top < top, below = bounds.bottom > bottom;
  if (above && below) return;
  if (above || below) {
    const align_top = bounds.height > scroller.clientHeight ? below : above;
    scroller.scrollTop += align_top ? bounds.top - top : bounds.bottom - bottom;
  }
}

/** A result clicked in the panel: go there and fold the panel, as a dropdown list does; Enter keeps stepping. */
function pick(at) {
  panel_hidden.value = true;
  go(at);
}

function step(delta) {
  if (result.searched !== key() || !result.matches.length) return;
  const count = result.matches.length;
  go(((index.value < 0 ? (delta > 0 ? -1 : 0) : index.value) + delta + count) % count);
}

/** Show only the rows that match in the room on screen, the site matching as this search does, or everything again. */
function apply_filter(on) {
  act("filter", on ? { query: query.value, options: { ...options } } : { query: "", options: null });
}

function clear() {
  query.value = "";
  if (filtering.value) apply_filter(false);
  run_search();
}

/** × and Esc: clear the words and fold the bar. */
function close_bar() {
  clear();
  bar_open.value = false;
}

function on_keydown(event) {
  if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
  else if (event.key === "Escape") {
    event.preventDefault();
    // Esc first closes the all-rooms panel, then clears, as VSCode closes its widgets one at a time.
    if (show_panel.value) panel_hidden.value = true;
    else close_bar();
  }
}

function toggle(name) {
  options[name] = !options[name];
}

function toggle_scope() {
  all_rooms.value = !all_rooms.value;
}

// A room whose results were cut: the next room change keeps the words and searches that room in full.
let keep_words_for = null;
function open_cut_room(room_id) {
  all_rooms.value = false;
  if (room_id === props.roomId) { schedule_search(); return; }
  keep_words_for = room_id;
  emit("open-room", { room_id, anchor_message_id: null });
  clearTimeout(timer);
  searches.invalidate();
}

/** A press outside folds the all-rooms panel, and the bar when it is empty or on a phone; the words and marks stay. */
function on_outside_press(event) {
  if (event.target.closest?.(".channel-find, .channel-find-toggle")) return;
  if (!has_query.value || window.matchMedia(PHONE_QUERY).matches) bar_open.value = false;
  panel_hidden.value = true;
}

/** Back in the box after Esc closed the panel: show it again. */
function reopen_panel() { panel_hidden.value = false; }

watch([query, all_rooms, order, () => options.case, () => options.word, () => options.regex], schedule_search, { flush: "sync" });
// Another room starts with an empty bar in this room's scope; over every room the search and position carry on.
let refocus = false;
watch(() => props.roomId, (room_id) => {
  if (all_rooms.value) {
    if (refocus) setTimeout(() => input.value?.inputRef?.focus({ preventScroll: true }), 0);
    refocus = false;
    return;
  }
  if (keep_words_for === room_id) { keep_words_for = null; run_search(); return; }
  keep_words_for = null;
  query.value = "";
  run_search();
});

/** Where a result's row starts within the flat list, for the panel's current mark and clicks. */
function flat_index(room, at) {
  let offset = 0;
  for (const item of result.rooms) {
    if (item.room_id === room.room_id) return offset + at;
    offset += item.matches?.length || 0;
  }
  return -1;
}

function when(value) {
  const date = new Date(value || "");
  return Number.isNaN(date.getTime()) ? "" : format_datetime(date, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

// Marks follow the matches, the current row and every change to what the transcript has on screen.
const pattern = computed(() => search_pattern(result.searched === key() ? query.value : "", options));
let observer = null, frame = 0;
function repaint() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    const root = document.querySelector(".channel-transcript");
    if (observer && root && observer.root !== root) { observer.disconnect(); observer.root = root; observer.observe(root, { childList: true, subtree: true, characterData: true }); }
    const here = current.value?.room_id === props.roomId ? current.value.anchor_message_id : null;
    paint_matches(root, props.disabled ? null : pattern.value, here);
  });
}
watch([pattern, current, () => props.disabled, () => props.roomId], repaint);

/** Ctrl+F (this scope) and Ctrl+Shift+F (every room) open the find bar instead of the browser's find while the messages are shown. */
function on_global_key(event) {
  if (props.disabled || !(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== "f") return;
  event.preventDefault();
  // Ctrl+Shift+F, as in VSCode, searches every room; Ctrl+F keeps the scope the bar has.
  if (event.shiftKey && !all_rooms.value) toggle_scope();
  bar_open.value = true;
  panel_hidden.value = false;
  nextTick(() => { input.value?.inputRef?.focus(); input.value?.inputRef?.select(); });
}

/** The phone's filter menu opens the bar (#17101): its own search button gives way to the room's title there. */
function open_bar() {
  bar_open.value = true;
  panel_hidden.value = false;
  // After the menu has closed and handed focus back to its button, so the box keeps it.
  setTimeout(() => input.value?.inputRef?.focus(), 0);
}
defineExpose({ open_bar, active: computed(() => has_query.value || filtering.value) });

onMounted(() => {
  observer = Object.assign(new MutationObserver(repaint), { root: null });
  repaint();
  document.addEventListener("keydown", on_global_key);
  document.addEventListener("pointerdown", on_outside_press);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  cancelAnimationFrame(frame);
  observer?.disconnect();
  clear_matches();
  document.removeEventListener("keydown", on_global_key);
  document.removeEventListener("pointerdown", on_outside_press);
});
</script>

<template>
  <UButton icon="i-lucide-search" color="neutral" :variant="bar_open || has_query ? 'soft' : 'ghost'" size="sm" class="channel-icon-button channel-find-toggle" :aria-label="t('在房间内查找')" :aria-expanded="bar_open" :disabled="disabled" @click="bar_open = !bar_open; bar_open && nextTick(() => input?.inputRef?.focus())" />
  <div class="channel-search channel-find" :class="{ 'is-open': bar_open }" role="search" :title="disabled ? t('请在消息标签使用搜索和筛选') : undefined">
    <UInput ref="input" v-model="query" variant="none" size="sm" :placeholder="all_rooms ? t('在全部房间中查找') : t('查找')" :aria-label="all_rooms ? t('在全部房间中查找') : t('在房间内查找')" :disabled="disabled" class="channel-search-input channel-find-input" @keydown="on_keydown" @click="reopen_panel">
      <template #leading>
        <LoadingOrb v-if="result.loading && result.searched !== key()" state="searching" :size="20" inline class="channel-find-orb" aria-hidden="true" />
        <UIcon v-else name="i-lucide-search" class="size-4 text-dimmed" aria-hidden="true" />
      </template>
      <template #trailing>
        <UButton icon="i-lucide-case-sensitive" color="neutral" :variant="options.case ? 'soft' : 'ghost'" size="xs" class="channel-find-switch" @mousedown.prevent :aria-label="t('区分大小写')" :title="t('区分大小写')" :aria-pressed="options.case" :disabled="disabled" @click="toggle('case')" />
        <UButton icon="i-lucide-whole-word" color="neutral" :variant="options.word ? 'soft' : 'ghost'" size="xs" class="channel-find-switch" @mousedown.prevent :aria-label="t('全字匹配')" :title="t('全字匹配')" :aria-pressed="options.word" :disabled="disabled" @click="toggle('word')" />
        <UButton icon="i-lucide-regex" color="neutral" :variant="options.regex ? 'soft' : 'ghost'" size="xs" class="channel-find-switch" @mousedown.prevent :aria-label="t('使用正则表达式')" :title="t('使用正则表达式')" :aria-pressed="options.regex" :disabled="disabled" @click="toggle('regex')" />
        <UButton icon="i-lucide-layers" color="neutral" :variant="all_rooms ? 'soft' : 'ghost'" size="xs" class="channel-find-switch" @mousedown.prevent :aria-label="scope_label" :title="scope_label" :aria-pressed="all_rooms" :disabled="disabled" @click="toggle_scope" />
      </template>
    </UInput>
    <span class="channel-find-count" :class="{ 'is-empty': has_query && !result.matches.length && count_text !== '…' }" role="status" :title="result.error || undefined">{{ count_text }}</span>
    <UButton icon="i-lucide-arrow-up" color="neutral" variant="ghost" size="xs" class="channel-find-button" :aria-label="t('上一处（Shift+Enter）')" :title="t('上一处（Shift+Enter）')" :disabled="disabled || !result.matches.length" @click="step(-1)" />
    <UButton icon="i-lucide-arrow-down" color="neutral" variant="ghost" size="xs" class="channel-find-button" :aria-label="t('下一处（Enter）')" :title="t('下一处（Enter）')" :disabled="disabled || !result.matches.length" @click="step(1)" />
    <UButton icon="i-lucide-text-search" color="neutral" :variant="filtering ? 'soft' : 'ghost'" size="xs" class="channel-find-button" :aria-label="t('只显示命中')" :title="t('只显示命中')" :aria-pressed="filtering" :disabled="disabled || (!has_query && !filtering)" @click="apply_filter(!filtering)" />
    <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" class="channel-find-button" :aria-label="t('清除查找')" :title="t('清除查找（Esc）')" :disabled="disabled || (!has_query && !filtering && !bar_open)" @click="close_bar" />
    <!-- Over every room the results float under the bar, as VSCode's widgets float over the editor; nothing moves aside. -->
    <div v-if="show_panel" ref="panel" class="channel-find-results" role="listbox" :aria-label="t('全部房间的查找结果')">
      <div class="channel-find-results-order" role="radiogroup" :aria-label="t('排序')">
        <span>{{ t("排序") }}</span>
        <UButton v-for="item in ORDERS" :key="item.value" color="neutral" :variant="order === item.value ? 'soft' : 'ghost'" size="xs" role="radio" :aria-checked="order === item.value" @mousedown.prevent @click="order = item.value">{{ item.label }}</UButton>
      </div>
      <p v-if="result.loading && result.searched !== key()" class="channel-find-results-note">{{ t("正在搜索…") }}</p>
      <p v-else-if="result.error" class="channel-find-results-note is-error">{{ result.error }}</p>
      <p v-else-if="!result.rooms.length" class="channel-find-results-note">{{ t("全部房间都没有找到") }}</p>
      <section v-for="room in result.rooms" :key="room.room_id" class="channel-find-room">
        <header class="channel-find-room-head"><bdi dir="auto">{{ room.title || t("未命名房间") }}</bdi><UBadge v-if="room.archived" color="neutral" variant="subtle" size="sm">{{ t("已存档") }}</UBadge><span class="channel-find-room-count">{{ room.total }}</span></header>
        <button v-for="(match, at) in room.matches" :key="`${match.kind}-${match.message_id}-${match.execution_id || ''}-${match.attachment_id || ''}-${match.note_seq ?? ''}-${at}`" type="button" role="option"
          class="channel-find-result" :class="{ 'is-current': flat_index(room, at) === index }" :aria-selected="flat_index(room, at) === index" @mousedown.prevent @click="pick(flat_index(room, at))">
          <span class="channel-find-result-meta"><strong v-if="match.author">{{ bridge.display_name(match.author) }}</strong><span v-if="match.kind !== 'message'" class="channel-find-result-kind">{{ KIND_LABELS[match.kind] || match.kind }}</span><time v-if="match.created_at" :datetime="match.created_at">{{ when(match.created_at) }}</time><span class="channel-find-result-id">#{{ match.anchor_message_id }}</span></span>
          <span class="channel-find-result-snippet"><template v-for="(part, piece) in snippet_parts(match.snippet, match.ranges)" :key="piece"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
        </button>
        <button v-if="room.total > (room.matches?.length || 0)" type="button" class="channel-find-results-note channel-find-results-more" @mousedown.prevent @click="open_cut_room(room.room_id)">{{ t("这个房间还有 {count} 条，点此在该房间里逐条查看", { count: room.total - (room.matches?.length || 0) }) }}</button>
      </section>
    </div>
  </div>
</template>

<style scoped>
.channel-find-orb { flex: none; width: 14px; height: 14px; overflow: visible; }
</style>
