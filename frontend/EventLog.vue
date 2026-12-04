<script>
const recent_events = new Map();
</script>

<script setup>
import { format_clock_time } from "./timezone.js";
import { t } from './i18n.js';
/**
 * The room event log: a simplified trajectory. The website writes every room state change (messages, requests and the
 * message each hangs under, executions, batches, queue, scheduler choices) to an append-only log; this page lists it in
 * order, split into turns at each user message. Selecting a row opens an inspector with the raw record, what was open at
 * that moment (replayed from the log) and the other records about the same request, execution or message. It does not
 * look inside the AI software: the execution waterfall shows phases. Owner only.
 */
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { cache_scope } from "./latest-guard.js";
import { EVENT_GROUPS, EXECUTION_STATUS, PURPOSES, REQUEST_STATUS, event_entities, event_text, state_at } from "./timeline-model.js";

const emit = defineEmits(["detail"]);
const { view, bridge } = inject("discussion");
const room_id = computed(() => view.value.room?.id);
const cache_key = computed(() => JSON.stringify([cache_scope(view.value), room_id.value, Boolean(view.value.access?.can_manage)]));
const events = ref([]);
const members = ref({});
const more = ref(false);
const error = ref("");
const selected = ref(null);
const inspector_close = ref(null);
let selected_trigger = null;
const filter = ref("");
const reading = ref(false);
let read_version = 0;
const EVENT_PAGE_SIZE = 500;
let follow_up = false, has_snapshot = false;
onBeforeUnmount(() => { read_version++; });

// Paging cursors are event ids; rows are shown by arrival time (`at`), since a write is stored after its effects.
const cursor = { first: 0, last: 0 };
const by_time = (left, right) => left.at - right.at || left.id - right.id;

/** Read the newest page, or older (`before`) or newer (`after`) records, and merge them in time order. */
async function load(mode = "reset") {
  const id = room_id.value;
  if (!id) return;
  if (reading.value && mode !== "reset") {
    if (mode === "newer") follow_up = true;
    return;
  }
  const version = ++read_version, key = cache_key.value;
  const list = events.value;
  const query = mode === "older" && list.length ? `?before=${cursor.first}` : mode === "newer" && cursor.last ? `?after=${cursor.last}` : "";
  reading.value = true;
  try {
    const result = await bridge.request(`/api/rooms/${id}/events${query}`);
    if (version !== read_version || key !== cache_key.value) return;
    // Every room change asks for newer records; when there are none, keep the lists so the rows are not rebuilt.
    if (mode === "newer" && !result.events.length && result.last_id === cursor.last && has_snapshot) {
      error.value = ""; return;
    }
    members.value = result.members;
    if (mode === "reset" || !list.length) Object.assign(cursor, { first: result.first_id, last: result.last_id });
    else if (mode === "older") cursor.first = result.first_id || cursor.first;
    else cursor.last = Math.max(cursor.last, result.last_id);
    if (mode !== "newer" || !query) more.value = result.more;
    events.value = mode === "reset" ? result.events : [...new Map([...list, ...result.events].map((event) => [event.id, event])).values()].sort(by_time);
    has_snapshot = true;
    if (mode === "newer" && result.events.length === EVENT_PAGE_SIZE) follow_up = true;
    if (mode !== "older") {
      const recent = [...events.value].sort((left, right) => left.id - right.id).slice(-EVENT_PAGE_SIZE).sort(by_time);
      recent_events.set(key, { events: recent, members: members.value, first: recent.length ? Math.min(...recent.map((event) => event.id)) : 0,
        last: cursor.last, more: more.value || events.value.length > recent.length });
    }
    error.value = "";
  } catch (failure) {
    if (version === read_version && key === cache_key.value && (mode !== "newer" || !has_snapshot)) error.value = t('读取事件记录失败：{value1}', { value1: failure.message });
  } finally {
    if (version === read_version && key === cache_key.value) {
      reading.value = false;
      if (follow_up) { follow_up = false; load("newer"); }
    }
  }
}
watch(cache_key, (key) => {
  read_version++;
  reading.value = follow_up = false;
  const cached = recent_events.get(key);
  has_snapshot = Boolean(cached);
  events.value = cached?.events || [];
  members.value = cached?.members || {};
  more.value = cached?.more || false;
  Object.assign(cursor, { first: cached?.first || 0, last: cached?.last || 0 });
  selected.value = null; filter.value = ""; error.value = "";
  load(cached ? "newer" : "reset");
}, { immediate: true });
// If a read is under way, remember this update and catch up once it finishes.
watch(() => view.value.room, (room, previous) => { if (room?.id && room.id === previous?.id) load("newer"); });

const name = (id) => (id && members.value[String(id)] ? bridge.display_name(members.value[String(id)]) : id ? t('成员 {value1}', { value1: id }) : "");
const clock = (ms) => format_clock_time(ms, { hour12: false }) + `.${String(ms % 1000).padStart(3, "0")}`;
const entity_label = (key) => {
  const [kind, id] = key.split(":");
  return kind === "request" ? t('请求 R{value1}', { value1: id }) : kind === "execution" ? t('执行 E{value1}', { value1: id }) : `#${id}`;
};

const user_message = (event) => event?.kind === "message.posted" && event.data.source === "user";
const message_write = (event) => event?.kind === "api.write" && event.data.path === "/messages";

/**
 * Rows to show: each with its index into `events` (for replay) and a turn boundary before every user message — before
 * the write that sent it when that write is logged, so a turn starts with the user's input.
 */
const rows = computed(() => {
  let turn = 0;
  const list = events.value;
  return list.flatMap((event, index) => {
    const boundary = (message_write(event) && user_message(list[index + 1])) || (user_message(event) && !message_write(list[index - 1]));
    if (boundary) turn += 1;
    if (filter.value && !event_entities(event).includes(filter.value)) return [];
    const group = event.kind.split(".")[0];
    return [{ event, index, boundary: boundary && !filter.value, turn, group, label: EVENT_GROUPS[group] || group, text: event_text(event, name) }];
  });
});
const selected_index = computed(() => events.value.findIndex((event) => event.id === selected.value));
const selected_event = computed(() => events.value[selected_index.value]);
const snapshot = computed(() => (selected_event.value ? state_at(events.value, selected_index.value) : null));
const related = computed(() => {
  if (!selected_event.value) return [];
  const keys = new Set(event_entities(selected_event.value));
  return keys.size ? rows.value.filter((row) => row.event.id !== selected.value && event_entities(row.event).some((key) => keys.has(key))) : [];
});

async function select(row, event) {
  if (selected.value === row.event.id) return close_inspector();
  selected_trigger = event.currentTarget;
  selected.value = row.event.id;
  await nextTick();
  if (selected_trigger && getComputedStyle(selected_trigger).visibility === "hidden") inspector_close.value?.focus({ preventScroll: true });
}
async function close_inspector() {
  selected.value = null;
  await nextTick();
  selected_trigger?.focus({ preventScroll: true });
  selected_trigger = null;
}
/** Step the inspector to the previous or next shown row, so a moment can be replayed record by record. */
function step(offset) {
  const position = rows.value.findIndex((row) => row.event.id === selected.value) + offset;
  if (rows.value[position]) selected.value = rows.value[position].event.id;
}
function on_key(event) {
  if (!selected.value || !["Escape", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  if (event.key === "Escape") {
    event.stopPropagation();
    close_inspector();
  } else step(event.key === "ArrowUp" ? -1 : 1);
}
</script>

<template>
  <section class="merged-section event-log" :aria-label="t('事件记录')" @keydown="on_key">
    <div class="page-heading"><div><h2>{{ t('事件记录') }}</h2><p>{{ t('网站如实记下的用户与程序的每次写入（含被拒的）及其引起的状态变化，按发生顺序排列；点一行看原始记录、此刻仍未结束的请求与执行，以及同一对象的其他记录。AI 可用') }} <code>codiscuss room events</code> {{ t('读取同一份记录。') }}</p></div></div>
    <div class="ev" :class="{ 'has-inspector': selected_event }">
      <div class="ev-ledger">
        <header class="ev-head">
          <span class="ev-title">{{ t('{value1} 条记录', { value1: rows.length }) }}</span>
          <span class="ev-filter-slot"><button v-if="filter" type="button" class="ev-chip is-active" @click="filter = ''">{{ t('只看 {value1} ✕', { value1: entity_label(filter) }) }}</button></span>
          <UButton :label="t('加载更早')" color="neutral" variant="link" size="xs" :disabled="!more || Boolean(filter)" :loading="reading" @click="load('older')" />
        </header>
        <div v-if="reading && !has_snapshot" class="ev-rows" role="status" :aria-label="t('正在读取事件记录')"><div v-for="row in 8" :key="row" class="ev-row"><USkeleton class="h-5 w-14" /><USkeleton class="h-5 w-8" /><USkeleton class="h-5 w-2/3" /></div></div>
        <p v-else-if="error" role="alert" class="fine-print ev-error">{{ error }}<UButton :label="t('重试')" color="neutral" variant="link" size="xs" :loading="reading" @click="load()" /></p>
        <p v-else-if="!events.length" class="fine-print ev-error">{{ t('还没有事件记录。此功能上线前的历史没有记录。') }}</p>
        <ol v-if="events.length" class="ev-rows" role="listbox" :aria-label="t('事件')">
          <template v-for="row in rows" :key="row.event.id">
            <li v-if="row.boundary" class="ev-turn" aria-hidden="true">{{ t('第 {value1} 轮', { value1: row.turn }) }}</li>
            <li role="option" tabindex="0" class="ev-row" :class="[`is-${row.group}`, { 'is-rejected': row.event.kind === 'api.rejected', 'is-selected': row.event.id === selected, 'is-after': selected_event && row.index > selected_index }]"
              :aria-selected="row.event.id === selected" @click="select(row, $event)" @keydown.enter="select(row, $event)">
              <time class="ev-time">{{ clock(row.event.at) }}</time>
              <span class="ev-tag">{{ row.label }}</span>
              <span class="ev-text">{{ row.text }}</span>
            </li>
          </template>
        </ol>
      </div>
      <aside v-if="selected_event" class="ev-inspector" :aria-label="t('记录详情')">
        <header class="ev-head">
          <span class="ev-title">{{ clock(selected_event.at) }} · {{ selected_event.kind }}</span>
          <span class="ev-actions">
            <button type="button" class="ev-icon" :aria-label="t('上一条')" @click="step(-1)">↑</button>
            <button type="button" class="ev-icon" :aria-label="t('下一条')" @click="step(1)">↓</button>
            <button ref="inspector_close" type="button" class="ev-icon" :aria-label="t('关闭')" @click="close_inspector">✕</button>
          </span>
        </header>
        <div v-keep-reading class="ev-body">
          <p class="ev-line">{{ event_text(selected_event, name) }}</p>
          <div class="ev-chips">
            <template v-for="key in event_entities(selected_event)" :key="key">
              <button type="button" class="ev-chip" :class="{ 'is-active': filter === key }" @click="filter = filter === key ? '' : key">{{ t('只看 {value1}', { value1: entity_label(key) }) }}</button>
              <button v-if="key.startsWith('message:')" type="button" class="subtle-link" @click="emit('detail', Number(key.split(':')[1]))">{{ t('查看 {value1}', { value1: entity_label(key) }) }}</button>
            </template>
          </div>
          <h3>{{ t('此刻未结束的') }}</h3>
          <ul class="ev-state">
            <li v-for="item in snapshot.requests" :key="`r${item.request_id}`">{{ t('请求 R{value1} → {value2} · {value3} · 挂在 #{value4} · {value5}', { value1: item.request_id, value2: name(item.member_id), value3: PURPOSES[item.purpose] || item.purpose, value4: item.message_id, value5: REQUEST_STATUS[item.status] || item.status }) }}<template v-if="item.execution_id"> {{ t('· 执行 E{value1}', { value1: item.execution_id }) }}</template></li>
            <li v-for="item in snapshot.executions" :key="`e${item.execution_id}`">{{ t('执行 E{value1} · {value2} · {value3} · 已过 {value4} 秒', { value1: item.execution_id, value2: name(item.member_id), value3: EXECUTION_STATUS[item.status] || item.status, value4: Math.round((selected_event.at - item.at) / 1000) }) }}</li>
            <li v-for="item in snapshot.queue" :key="`q${item.queue_id}`">{{ t('{value1} 排队等候 #{value2}', { value1: name(item.member_id), value2: item.message_id }) }}</li>
            <li v-for="item in snapshot.chains" :key="`c${item.chain_id}`">{{ t('任务链 #{value1} 到限暂停', { value1: item.chain_id }) }}</li>
            <li v-if="!snapshot.requests.length && !snapshot.executions.length && !snapshot.queue.length && !snapshot.chains.length" class="fine-print">{{ t('无（只计已加载的记录）') }}</li>
          </ul>
          <template v-if="related.length">
            <h3>{{ t('同一对象的其他记录') }}</h3>
            <ul class="ev-related">
              <li v-for="row in related" :key="row.event.id"><button type="button" class="ev-link" @click="selected = row.event.id"><time class="ev-time">{{ clock(row.event.at) }}</time> {{ row.text }}</button></li>
            </ul>
          </template>
          <h3>{{ t('原始记录') }}</h3>
          <pre class="ev-raw">{{ JSON.stringify({ id: selected_event.id, kind: selected_event.kind, at: selected_event.at, data: selected_event.data }, null, 2) }}</pre>
        </div>
      </aside>
      <aside v-else class="ev-inspector ev-inspector-empty" aria-hidden="true">{{ t("点一行查看详情") }}</aside>
    </div>
  </section>
</template>

<style scoped>
:global(html[data-theme^="channel"] .content-page > .event-log) { max-width: 1280px; }
.ev, .ev-inspector {
  --ev-border: var(--ui-border-muted);
  --ev-muted: var(--ui-text-muted);
  --ev-mono: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 13px; line-height: 20px;
}
.event-log { container-type: inline-size; }
.ev { display: grid; grid-template-columns: minmax(0, 1fr) clamp(280px, 36%, 420px); align-items: start; gap: 12px; margin-top: 4px; }
.ev-ledger, .ev-inspector { min-width: 0; border: 1px solid var(--ev-border); border-radius: 10px; background: var(--ui-bg-muted); }
.ev-inspector { position: sticky; top: 8px; max-height: calc(100dvh - 180px); display: flex; flex-direction: column; box-shadow: var(--channel-shadow-float, 0 8px 24px #0004); }
.ev-inspector.ev-inspector-empty { padding: 20px 14px; border-style: dashed; background: none; box-shadow: none; color: var(--ev-muted); font-size: 12px; text-align: center; }
.ev-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; border-bottom: 1px solid var(--ev-border); }
.ev-ledger > .ev-head { display: grid; grid-template-columns: 13ch minmax(0, 1fr) max-content; }
.ev-ledger .ev-title, .ev-filter-slot > button { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ev-ledger:lang(en) > .ev-head { grid-template-columns: 17ch minmax(0, 1fr) max-content; }
.ev-title { font-weight: 600; font-family: var(--ev-mono); font-size: 12px; }
.ev-actions { display: inline-flex; gap: 4px; margin-left: auto; }
.ev-icon { width: 24px; height: 24px; border-radius: 6px; color: var(--ev-muted); }
.ev-icon:hover { background: var(--channel-ghost-hover, color-mix(in oklab, var(--ui-text) 6%, transparent)); color: var(--ui-text); }
.ev-error { padding: 0 14px; }
.ev-error[role="alert"] { color: var(--ui-error); }
.ev-rows { margin: 0; padding: 4px 0; list-style: none; }
.ev-turn { margin: 6px 14px 2px; padding-top: 6px; border-top: 2px solid var(--ev-border); color: var(--ev-muted); font-size: 11px; font-family: var(--ev-mono); }
.ev-row { display: grid; grid-template-columns: 92px 40px minmax(0, 1fr); align-items: baseline; gap: 8px; padding: 2px 14px; cursor: pointer; }
.ev-row:hover { background: var(--channel-ghost-hover, color-mix(in oklab, var(--ui-text) 4%, transparent)); }
.ev-row:focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -2px; }
.ev-row.is-selected { background: color-mix(in oklab, var(--channel-accent) 16%, transparent); }
.ev-row.is-after { opacity: .45; }
.ev-time { color: var(--ev-muted); font-family: var(--ev-mono); font-size: 11px; }
.ev-tag { justify-self: start; padding: 0 5px; border-radius: 4px; background: color-mix(in oklab, var(--ev-hue) 18%, transparent); color: var(--ev-hue); font-size: 11px; white-space: nowrap; }
.ev-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Group hues share one lightness and avoid green, amber and red, which stay for done, warning and failure. */
.ev-row { --ev-hue: var(--ev-muted); }
.ev-row.is-message { --ev-hue: light-dark(oklch(0.55 0.11 255), oklch(0.72 0.11 255)); }
.ev-row.is-api { --ev-hue: light-dark(oklch(0.50 0.02 255), oklch(0.78 0.02 255)); }
.ev-row.is-rejected { --ev-hue: var(--ui-error); }
.ev-row.is-rejected .ev-text { color: var(--ui-error); }
.ev-row.is-request { --ev-hue: light-dark(oklch(0.55 0.11 300), oklch(0.72 0.11 300)); }
.ev-row.is-execution { --ev-hue: light-dark(oklch(0.55 0.11 215), oklch(0.72 0.11 215)); }
.ev-row.is-batch, .ev-row.is-queue, .ev-row.is-chain { --ev-hue: light-dark(oklch(0.55 0.11 335), oklch(0.72 0.11 335)); }
.ev-body { overflow: auto; padding: 10px 14px 14px; }
.ev-body h3 { margin: 14px 0 4px; color: var(--ev-muted); font-size: 12px; font-weight: 600; }
.ev-line { margin: 0; word-break: break-word; }
.ev-chips { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 8px; }
.ev-chip { padding: 0 8px; border: 1px solid var(--ev-border); border-radius: 999px; font-size: 12px; }
.ev-chip.is-active { border-color: var(--channel-accent); color: var(--channel-accent); }
.ev-state, .ev-related { margin: 0; padding-left: 16px; }
.ev-related { padding-left: 0; list-style: none; }
.ev-link { text-align: left; }
.ev-link:hover { text-decoration: underline; }
.ev-raw { margin: 0; padding: 8px; overflow: auto; border-radius: 6px; background: color-mix(in oklab, var(--ui-text) 5%, transparent); font-family: var(--ev-mono); font-size: 11px; line-height: 16px; }
@media (hover: none) { .ev-row { padding-block: 6px; } }
@container (max-width: 660px) {
  .ev { grid-template-columns: minmax(0, 1fr); }
  .ev-ledger, .ev-inspector { grid-area: 1 / 1; }
  .ev-inspector-empty { display: none; }
  .ev.has-inspector .ev-ledger { visibility: hidden; }
  .ev-row { grid-template-columns: max-content 32px minmax(0, 1fr); }
}
/* Keep the message column aligned even when the translated badge is wider. */
.ev-row:lang(en) { grid-template-columns: 92px 76px minmax(0, 1fr); }
@container (max-width: 660px) {
  .ev-row:lang(en) { grid-template-columns: max-content 76px minmax(0, 1fr); }
}
</style>
