<script setup>
/**
 * Account usage limits and balances, each account (and model group) once (rule one of #15754). The panel is one compact
 * table, one line per account: name (a model group by its short name alone, `Gemini`, #17189), then 5h and 7d as `48%  09:10` over a 2px
 * bar; ∞ where there is no such limit, — where nothing was read (#16200). Accounts above the movable display divider
 * appear under the message box (`pill`). One selection and order for the whole site. The pinned line shows both
 * windows, the labels once at the end: `Claude 65% / 33%　5h / 7d` (#15913, #15954, #18041). Without `pill` the table stands alone (the
 * room page, read-only). `account` narrows everything to one account (the private chat).
 */
import { computed, inject, nextTick, ref, shallowRef, watch } from "vue";
import { format_plan_label } from "../runner/adapters/profiles.mjs";
import { use_detail_popover } from "./detail-popover.js";
import { t } from "./i18n.js";
import { cell_detail, cell_text, ordered_lines, pinned_lines, quota_lines, quota_read_at, remaining_fraction, reset_time, time_zone, used_level } from "./quota.js";

// `ring` (phones, #16430, #16432): a button in the message box's tool row, two coloured rings (outer 7d, inner 5h) for
// each pinned line in the owner's order, as the desktop line shows them (#17091; a balance has no ring), and a dot when
// an account not shown runs low; the same table opens on a tap.
const props = defineProps({ pill: Boolean, ring: Boolean, account: { type: String, default: "" } });
const { open: quota_open, content: popover_content, remember_trigger } = use_detail_popover({ align: "end" });
// Fill the phone viewport while keeping the shared vertical clearance above the composer.
const quota_content = computed(() => {
  const content = popover_content.value;
  if (!window.matchMedia("(max-width: 700px)").matches) return content;
  return { ...content, collisionPadding: { ...content.collisionPadding, left: 0, right: 0 } };
});
const { view, bridge } = inject("discussion");
const opened_at = ref(0);
const lines = computed(() => {
  const now = Math.max(opened_at.value, Date.now() / 1000);
  return quota_lines(view.value, now).filter((line) => !props.account || line.account === props.account);
});
const ordered = computed(() => props.account ? lines.value : ordered_lines(view.value, lines.value));
const pinned = computed(() => props.account ? lines.value : pinned_lines(view.value, lines.value));
// The order is the manager's, kept by the site; elsewhere (a share, a guest) the table is read-only.
const can_order = computed(() => !props.account && Boolean(view.value?.access?.can_manage) && typeof bridge.save_quota_pins === "function");
const can_set_plan = computed(() => view.value?.can_set_quota_plan && typeof bridge.save_quota_plan === "function");
const plan_column = computed(() => can_set_plan.value && ordered.value.some(line => line.plan_options.length));
const child_column = computed(() => lines.value.some(line => line.child_windows.length));
const detail_column = computed(() => plan_column.value || child_column.value);
const short_group = (group) => group.split(/\s+/)[0];
// A model group goes by its family alone (`Gemini`, #15961).
const line_name = (line) => line.group ? short_group(line.group) : line.name;
const plan_name = (line) => format_plan_label(line.account, line.plan);
function plan_menu(line) {
  return [{ value: "", label: t("未设置") }, ...line.plan_options].map(({ value, label }) => ({
    label, icon: line.plan === value ? "i-lucide-check" : undefined,
    onSelect: () => { if (line.plan !== value) bridge.save_quota_plan(line.account, value); },
  }));
}
const line_text = (line) => line.balance ? `${line_name(line)} ${line.balance.amount} ${line.balance.currency}`.trim()
  : t("{name}：5h {five}，7d {seven}", { name: line_name(line), five: cell_detail(line.five), seven: cell_detail(line.seven) });
const label = computed(() => pinned.value.length ? t("账号额度：{value1}", { value1: pinned.value.map(line_text).join("，") }) : t("账号额度"));
const RING = { outer: 7, inner: 4.2 };
const arc = (radius, window) => {
  const length = 2 * Math.PI * radius;
  return `${length * remaining_fraction(window?.used)} ${length}`;
};
const ringed = computed(() => pinned.value.filter((line) => !line.balance));
const others_low = computed(() => ordered.value.filter((line) => !ringed.value.includes(line)).reduce((worst, line) => (worst === "error" || line.level === "error") ? "error" : worst || line.level, ""));
const ring_label = computed(() => ringed.value.length ? t("账号额度：{value1}", { value1: ringed.value.map(line_text).join("，") }) : t("账号额度"));
const level_of = (window) => used_level(window?.used);
const reading_detail = (window) => window?.resets_at && !window.reset
  ? t("{reading}，{time} 重置", { reading: cell_detail(window), time: reset_time(window.resets_at) })
  : cell_detail(window);
const reading_title = (window, line) => [reading_detail(window), quota_read_at(window?.read_at || line.updated_at)].filter(Boolean).join("\n");
const reset_short = (window) => window?.reset ? t("已重置") : window?.resets_at ? reset_time(window.resets_at) : "";
function child_title(window, line) {
  return [
    t("{model} 本周已用 {percent}%", { model: window.group, percent: Math.round(window.used * 100) }),
    window.reset ? t("已重置") : window.resets_at ? t("{time} 重置", { time: reset_time(window.resets_at) }) : "",
    quota_read_at(window.read_at || line.updated_at),
  ].filter(Boolean).join("\n");
}
const refreshing = ref(false);
const can_refresh = computed(() => Boolean(view.value?.access?.can_manage && bridge.refresh_account_quotas && !props.account.startsWith("api:")));
async function refresh() {
  if (!can_refresh.value || refreshing.value) return;
  refreshing.value = true;
  try { await bridge.refresh_account_quotas(props.account); }
  finally { refreshing.value = false; }
}
watch(quota_open, opened => {
  if (!opened) return;
  opened_at.value = Date.now() / 1000;
  void refresh();
});

// The divider moves like a row. Only accounts above it are saved.
const DIVIDER = { key: "display-divider" };
const table_rows = computed(() => {
  const rows = [...ordered.value];
  const count = pinned.value.length;
  if (can_order.value || (count > 0 && count < rows.length)) rows.splice(count, 0, DIVIDER);
  return rows;
});
const dragging = ref("");
const draft = shallowRef(null);
const shown = computed(() => draft.value || table_rows.value);
const divider_index = computed(() => shown.value.indexOf(DIVIDER));
let drag_pointer = null;
let drag_y = 0;
function save(order) {
  const pins = order.slice(0, order.indexOf(DIVIDER)).map((line) => line.key);
  if (pins.length !== pinned.value.length || pins.some((key, index) => key !== pinned.value[index].key)) {
    bridge.save_quota_pins(pins);
  }
}
function start_drag(row, event) {
  if (!can_order.value || drag_pointer !== null || event.button !== 0) return;
  event.currentTarget.closest("tbody").setPointerCapture(event.pointerId);
  drag_pointer = event.pointerId;
  drag_y = event.clientY;
  dragging.value = row.key;
  draft.value = [...table_rows.value];
}
function move_row(rows, from, to) {
  const order = [...rows];
  order.splice(to, 0, ...order.splice(from, 1));
  return order;
}
function move_drag(event) {
  if (drag_pointer !== event.pointerId) return;
  const direction = Math.sign(event.clientY - drag_y);
  drag_y = event.clientY;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-quota-line]");
  const target = row?.dataset.quotaLine;
  const from = draft.value.findIndex((line) => line.key === dragging.value);
  const to = draft.value.findIndex((line) => line.key === target);
  if (to >= 0 && direction && Math.sign(to - from) === direction) draft.value = move_row(draft.value, from, to);
}
function finish_drag(event) {
  if (drag_pointer !== event.pointerId) return;
  if (event.type === "pointerup") save(draft.value);
  drag_pointer = null;
  dragging.value = "";
  draft.value = null;
}
function move_by_key(line, step, event) {
  const rows = table_rows.value;
  const from = rows.indexOf(line), boundary = rows.indexOf(DIVIDER);
  // The order below the divider isn't saved. Up moves a hidden account directly above it.
  const to = from > boundary && step < 0 ? boundary : from + step;
  if (from < 0 || to < 0 || to >= rows.length) return;
  const button = event.currentTarget;
  save(move_row(rows, from, to));
  nextTick(() => button.focus({ preventScroll: true }));
}
</script>

<template>
  <UPopover v-if="(pill || ring) && (lines.length || can_refresh)" v-model:open="quota_open" :content="quota_content">
    <button v-if="ring" type="button" class="account-quota-ring" :aria-label="ring_label" :title="ring_label" @pointerdown="remember_trigger" @focus="remember_trigger" @click="remember_trigger">
      <UIcon v-if="!ringed.length" name="i-lucide-gauge" aria-hidden="true" />
      <svg v-for="line in ringed" :key="line.key" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
        <template v-for="(window, place) in { outer: line.seven, inner: line.five }" :key="place">
          <circle class="account-quota-ring-track" cx="9" cy="9" :r="RING[place]" :class="{ 'is-open': window?.open, 'is-error': level_of(window) === 'error' }" />
          <circle v-if="remaining_fraction(window?.used) > 0" class="account-quota-ring-fill" :class="{ 'is-warn': level_of(window) === 'warn' }" cx="9" cy="9" :r="RING[place]"
            :stroke-dasharray="arc(RING[place], window)" transform="rotate(-90 9 9)" />
        </template>
      </svg>
      <i v-if="others_low" class="context-meter-dot" :class="`is-${others_low}`" aria-hidden="true" />
    </button>
    <button v-else type="button" class="account-quota-pill" :aria-label="label" :title="label" @pointerdown="remember_trigger" @focus="remember_trigger" @click="remember_trigger">
      <UIcon name="i-lucide-gauge" aria-hidden="true" />
      <!-- Both windows, fixed (user #15954); their labels once at the end (#15913, #18041). -->
      <span v-for="line in pinned" :key="line.key" class="account-quota-item">
        <span class="account-quota-name">{{ line_name(line) }}</span>
        <template v-if="line.balance">{{ `${line.balance.amount} ${line.balance.currency}`.trim() }}</template>
        <span v-else><b :class="level_of(line.five) && `is-${level_of(line.five)}`">{{ cell_text(line.five) }}</b> / <b :class="level_of(line.seven) && `is-${level_of(line.seven)}`">{{ cell_text(line.seven) }}</b></span>
      </span>
      <span v-if="pinned.some((line) => !line.balance)" class="account-quota-legend">5h / 7d</span>
    </button>
    <template #content>
      <div class="account-quota-panel">
        <div class="account-quota-toolbar">
          <small class="account-quota-zone" :title="t('重置时间按显示时区')">{{ time_zone() }}</small>
          <button v-if="can_refresh" type="button" :disabled="refreshing" @click="refresh"
            :title="t('刷新额度')" :aria-label="t('刷新额度')"><UIcon name="i-lucide-refresh-cw" aria-hidden="true" /></button>
        </div>
        <table class="account-quota-table" :class="{ 'has-child-column': child_column }" :aria-label="t('账号额度')">
          <thead><tr><th v-if="can_order" class="account-quota-handle" /><th>{{ t("账号") }}</th><th>5h</th><th>7d</th><th v-if="detail_column" class="account-quota-plan-cell" /></tr></thead>
          <tbody @pointermove="move_drag" @pointerup="finish_drag" @pointercancel="finish_drag" @lostpointercapture="finish_drag">
            <template v-for="(line, index) in shown" :key="line.key">
              <tr v-if="line === DIVIDER" class="account-quota-divider" :data-quota-line="line.key" :class="{ 'is-dragging': dragging === line.key }">
                <td :colspan="3 + Number(can_order) + Number(detail_column)">
                  <button v-if="can_order" type="button" :aria-label="t('显示线：以上显示在输入框下方；拖动或用上下方向键调整')" :title="t('显示线：以上显示在输入框下方；拖动或用上下方向键调整')"
                    @pointerdown.prevent="start_drag(line, $event)" @keydown.up.prevent="move_by_key(line, -1, $event)" @keydown.down.prevent="move_by_key(line, 1, $event)"><UIcon name="i-lucide-eye" aria-hidden="true" /></button>
                  <span v-else :title="t('以上显示在输入框下方')" :aria-label="t('以上显示在输入框下方')"><UIcon name="i-lucide-eye" aria-hidden="true" /></span>
                </td>
              </tr>
              <tr v-else :data-quota-line="line.key"
                :class="{ 'is-dragging': dragging === line.key }">
                  <td v-if="can_order" class="account-quota-handle">
                    <button type="button" :aria-label="t('{value1}，第 {value2} 位；拖动或用上下方向键调整顺序', { value1: line_name(line), value2: index + 1 - Number(index > divider_index) })" :title="t('拖动调整顺序')"
                      @pointerdown.prevent="start_drag(line, $event)" @keydown.up.prevent="move_by_key(line, -1, $event)" @keydown.down.prevent="move_by_key(line, 1, $event)"><UIcon name="i-lucide-grip-vertical" /></button>
                  </td>
                  <th scope="row">
                    <span>{{ line_name(line) }}</span>
                    <small v-if="line.plan" class="account-quota-plan" :title="plan_name(line)">{{ plan_name(line) }}</small>
                  </th>
                  <td v-if="line.balance" colspan="2" class="account-quota-balance" :class="{ 'is-stale': line.stale }" :title="quota_read_at(line.updated_at)">{{ t("余额 {amount} {currency}", { amount: line.balance.amount, currency: line.balance.currency }) }}</td>
                  <template v-else>
                    <td v-for="(window, slot) in [line.five, line.seven]" :key="slot" :class="{ 'is-stale': window?.stale }" :title="reading_title(window, line)" :aria-label="reading_title(window, line)">
                      <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
                      <small v-if="reset_short(window)">{{ reset_short(window) }}</small>
                      <span v-if="Number.isFinite(window?.used)" class="account-quota-bar" aria-hidden="true"><i :class="{ 'is-warn': level_of(window) === 'warn' }" :style="{ width: `${remaining_fraction(window.used) * 100}%` }" /></span>
                    </td>
                  </template>
                  <td v-if="detail_column" class="account-quota-plan-cell">
                    <div v-for="(window, slot) in line.child_windows" :key="slot" class="account-quota-child" :class="{ 'is-stale': window.stale }" :title="child_title(window, line)" :aria-label="child_title(window, line)">
                      <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
                      <small>{{ window.group }}</small>
                      <span class="account-quota-bar" aria-hidden="true"><i :class="{ 'is-warn': level_of(window) === 'warn' }" :style="{ width: `${remaining_fraction(window.used) * 100}%` }" /></span>
                    </div>
                    <UDropdownMenu v-if="can_set_plan && line.plan_options.length" :items="plan_menu(line)" :modal="false" :content="{ side: 'top', align: 'end' }">
                      <button type="button" :aria-label="t('设置 {account} 的订阅套餐', { account: line_name(line) })" :title="t('设置 {account} 的订阅套餐', { account: line_name(line) })"><UIcon name="i-lucide-settings-2" aria-hidden="true" /></button>
                    </UDropdownMenu>
                  </td>
                </tr>
            </template>
          </tbody>
        </table>
      </div>
    </template>
  </UPopover>
  <table v-else-if="!pill && lines.length" class="account-quota-table is-standalone" :class="{ 'has-child-column': child_column }" :aria-label="t('账号额度')">
    <caption class="account-quota-caption" :title="t('重置时间按显示时区')">{{ time_zone() }}</caption>
    <thead><tr><th>{{ t("账号") }}</th><th>5h</th><th>7d</th><th v-if="child_column" class="account-quota-plan-cell" /></tr></thead>
    <tbody>
      <tr v-for="line in lines" :key="line.key">
        <th scope="row">
          <span>{{ line_name(line) }}</span>
          <small v-if="line.plan" class="account-quota-plan" :title="plan_name(line)">{{ plan_name(line) }}</small>
        </th>
        <td v-if="line.balance" colspan="2" class="account-quota-balance" :class="{ 'is-stale': line.stale }" :title="quota_read_at(line.updated_at)">{{ t("余额 {amount} {currency}", { amount: line.balance.amount, currency: line.balance.currency }) }}</td>
        <template v-else>
          <td v-for="(window, slot) in [line.five, line.seven]" :key="slot" :class="{ 'is-stale': window?.stale }" :title="reading_title(window, line)" :aria-label="reading_title(window, line)">
            <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
            <small v-if="reset_short(window)">{{ reset_short(window) }}</small>
            <span v-if="Number.isFinite(window?.used)" class="account-quota-bar" aria-hidden="true"><i :class="{ 'is-warn': level_of(window) === 'warn' }" :style="{ width: `${remaining_fraction(window.used) * 100}%` }" /></span>
          </td>
        </template>
        <td v-if="child_column" class="account-quota-plan-cell">
          <div v-for="(window, slot) in line.child_windows" :key="slot" class="account-quota-child" :class="{ 'is-stale': window.stale }" :title="child_title(window, line)" :aria-label="child_title(window, line)">
            <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
            <small>{{ window.group }}</small>
            <span class="account-quota-bar" aria-hidden="true"><i :class="{ 'is-warn': level_of(window) === 'warn' }" :style="{ width: `${remaining_fraction(window.used) * 100}%` }" /></span>
          </div>
        </td>
      </tr>
    </tbody>
  </table>
</template>

<style>
/* The line under the message box: the line's own grey and size, so it reads as part of it, never above it. */
.account-quota-pill { display: inline-flex; flex: none; align-items: center; gap: 12px; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; }
.account-quota-pill:hover, .account-quota-pill[aria-expanded="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-muted); }
.account-quota-pill > .iconify { width: 12px; height: 12px; opacity: .8; }
.account-quota-pill > .iconify:not(:last-child) { margin-right: -6px; }
.account-quota-item { display: inline-flex; align-items: baseline; gap: 5px; }
.account-quota-name { color: var(--ui-text-muted); }
.account-quota-legend { color: var(--ui-text-dimmed); }
.account-quota-pill b { font-weight: 400; }
/* Muted with grey so the limits stay quiet beside the text (#17092): the calm green most, amber and red a little. */
:root { --quota-ok: color-mix(in oklab, var(--ui-success) 55%, var(--ui-text-dimmed)); --quota-warn: color-mix(in oklab, var(--ui-warning) 75%, var(--ui-text-dimmed));
  --quota-error: color-mix(in oklab, var(--ui-error) 80%, var(--ui-text-dimmed)); }
.account-quota-pill b.is-warn { color: var(--quota-warn); }
.account-quota-pill b.is-error { color: var(--quota-error); }
@media (pointer: coarse) { .account-quota-pill { min-height: 32px; } }
/* The phone's button: outer ring 7d, inner 5h, green while there is room, amber from 80%, red when used up; a dashed
   track where there is no such limit. 32px to tap, like the icons beside it. */
.account-quota-ring { position: relative; display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px; min-width: 32px; min-height: 32px; padding: 0 7px; border: 0; border-radius: 8px; background: none; color: var(--ui-text-muted); cursor: pointer; }
.account-quota-ring > .iconify { width: 16px; height: 16px; }
.account-quota-ring:hover, .account-quota-ring[aria-expanded="true"] { background: var(--ui-bg-elevated); }
.account-quota-ring-track { fill: none; stroke: var(--ui-border-accented); stroke-width: 2px; }
.account-quota-ring-track.is-open { stroke-dasharray: 1.5 2; }
.account-quota-ring-fill { fill: none; stroke: var(--quota-ok); stroke-width: 2px; stroke-linecap: round; }
.account-quota-ring-fill.is-warn { stroke: var(--quota-warn); }
.account-quota-ring-track.is-error { stroke: var(--quota-error); }
.account-quota-ring > .context-meter-dot { position: absolute; top: 6px; right: 5px; }
/* The panel: one compact table, one line per account (#16200, #18052, #18366). */
.account-quota-panel { position: relative; width: min(max(308px, var(--reka-popover-trigger-width, 308px)), var(--reka-popover-content-available-width, calc(100vw - 24px))); min-width: min-content; max-width: var(--reka-popover-content-available-width, calc(100vw - 24px)); max-height: calc(var(--reka-popover-content-available-height, 70vh) - 2px); padding: 7px 10px; overflow-y: auto; overscroll-behavior: contain; font-size: 12px; line-height: 16px; color: var(--ui-text-muted); }
.account-quota-zone { position: absolute; top: 7px; right: 10px; color: var(--ui-text-dimmed); font-size: 10.5px; line-height: 16px; }
.account-quota-caption { caption-side: bottom; padding-top: 4px; color: var(--ui-text-dimmed); font-size: 11px; text-align: left; }
.account-quota-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.account-quota-table.is-standalone { max-width: 480px; margin: 0 0 12px; color: var(--ui-text-muted); }
.account-quota-table thead th { padding: 0 10px 3px 0; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; text-align: left; }
.account-quota-table thead th:last-child { padding-right: 0; }
.account-quota-table tbody tr > * { position: relative; padding: 3px 10px 5px 0; border-top: 1px solid var(--ui-border); vertical-align: middle; white-space: nowrap; }
.account-quota-table tbody tr > :last-child { padding-right: 0; }
/* The movable dashed rule separates the accounts shown in the composer from those only shown here. */
.account-quota-table tbody tr.account-quota-divider > td { width: auto; height: 18px; padding: 3px 0 0; border-top: 0; line-height: 12px; }
.account-quota-divider :is(button, span) { display: flex; align-items: center; gap: 5px; color: var(--ui-text-dimmed); }
.account-quota-divider :is(button, span)::before, .account-quota-divider :is(button, span)::after { content: ""; flex: 1; border-top: 1px dashed currentColor; opacity: .55; }
.account-quota-divider button { width: 100%; min-height: 18px; padding: 0; border: 0; border-radius: 4px; background: none; cursor: grab; touch-action: none; }
.account-quota-divider button:hover, .account-quota-divider button:focus-visible { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.account-quota-divider .iconify { flex: none; width: 12px; height: 12px; }
.account-quota-table tbody tr.account-quota-divider + tr > * { border-top: 0; }
.account-quota-table tbody tr.is-dragging > * { background: var(--ui-bg-elevated); }
.account-quota-table tbody th { padding-right: 12px; font-weight: 500; text-align: left; color: var(--ui-text); }
.account-quota-table tbody th small { margin-left: 5px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 400; }
.account-quota-plan { display: inline-block; max-width: 78px; vertical-align: bottom; overflow: hidden; text-overflow: ellipsis; }
.account-quota-table .account-quota-plan-cell { width: 1%; padding-block: 0; }
.account-quota-plan-cell button { display: grid; place-items: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); cursor: pointer; }
.account-quota-plan-cell button:hover, .account-quota-plan-cell button:focus-visible, .account-quota-plan-cell button[aria-expanded="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.account-quota-plan-cell .iconify { width: 13px; height: 13px; }
.account-quota-table td { width: 96px; }
.account-quota-table td:last-child { width: 86px; }
.account-quota-table .account-quota-balance { width: auto; }
.account-quota-table td strong { font-weight: 500; color: var(--ui-text-highlighted); }
.account-quota-table td strong.is-warn { color: var(--quota-warn); }
.account-quota-table td strong.is-error { color: var(--quota-error); }
.account-quota-table td small { margin-left: 4px; color: var(--ui-text-dimmed); font-size: 11px; }
/* The bar is a 2px rule along the cell's foot, not a layer of its own. At 0% it stays an empty track while the red 0%
   numeral carries the warning, so 0% reads as empty beside a full 100% bar (#20827, #20841). */
.account-quota-bar { position: absolute; right: 10px; bottom: 1px; left: 0; height: 2px; overflow: hidden; border-radius: 1px; background: var(--ui-border); }
.account-quota-table td:last-child > .account-quota-bar { right: 0; }
.account-quota-bar i { display: block; height: 100%; background: var(--ui-text-dimmed); }
.account-quota-bar i.is-warn { background: var(--quota-warn); }
.account-quota-table.has-child-column .account-quota-plan-cell { width: 1%; white-space: nowrap; }
/* A model's own weekly limit (Claude's Fable) reads as one short line, `84% Fable`, as `79% 周三06:00` does; its reset is in the hint (#23016). */
/* Laid out as the other cells are: the cell's own padding, and the bar along the cell's foot (#23023). */
.account-quota-table .account-quota-plan-cell:has(.account-quota-child) { padding-block: 3px 5px; }
.account-quota-child { display: block; }
.account-quota-child .account-quota-bar { right: 0; }
.account-quota-table .account-quota-handle { width: 1%; padding-right: 3px; }
.account-quota-handle button { display: inline-grid; place-items: center; width: 16px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); cursor: grab; touch-action: none; }
.account-quota-handle button:hover, .account-quota-handle button:focus-visible { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.account-quota-handle .iconify { width: 12px; height: 12px; }
@media (max-width: 700px) {
  .account-quota-panel { width: var(--reka-popover-content-available-width, 100vw); }
  .account-quota-panel:lang(en) { min-width: 0; overflow-x: auto; }
}
@media (pointer: coarse) {
  .account-quota-handle button, .account-quota-plan-cell button { width: 32px; height: 32px; }
  .account-quota-divider button { min-height: 32px; }
}
.account-quota-toolbar { display: flex; justify-content: space-between; align-items: center; }
.account-quota-toolbar button { display: inline-grid; place-items: center; width: 32px; height: 32px; }
.account-quota-toolbar button:disabled, .account-quota-table td.is-stale, .account-quota-child.is-stale { opacity: .65; }
</style>
