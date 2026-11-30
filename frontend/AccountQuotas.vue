<script setup>
/**
 * Account usage limits and balances, each account (and model group) once (rule one of #15754). The panel is one compact
 * table, one line per account: name (a model group by its short name alone, `Gemini`, #17189), then 5h and 7d as `48%  09:10` over a 2px
 * bar; ∞ where there is no such limit, — where nothing was read; how old a reading is, under the name, once it is
 * over an hour old (#16200, #17248, #17250). The owner drags lines into order; the first PINNED_LINES are the ones under the message box (`pill`), with a
 * dashed rule below them, so no pin or arrow is needed. One order for the whole site. The pinned line shows both
 * windows, the labels once at the end: `Claude 65% / 33%　5h / 7d` (#15913, #15954, #18041). Without `pill` the table stands alone (the
 * room page, read-only). `account` narrows everything to one account (the private chat).
 */
import { computed, inject, ref } from "vue";
import { format_plan_label } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { cell_text, line_age, ordered_lines, PINNED_LINES, quota_lines, reset_time, time_zone } from "./quota.js";

// `ring` (phones, #16430, #16432): a button in the message box's tool row, two coloured rings (outer 7d, inner 5h) for
// each pinned line in the owner's order, as the desktop line shows them (#17091; a balance has no ring), and a dot when
// an account not shown runs low; the same table opens on a tap.
const props = defineProps({ pill: Boolean, ring: Boolean, account: { type: String, default: "" } });
const { view, bridge } = inject("discussion");
const lines = computed(() => quota_lines(view.value).filter((line) => !props.account || line.account === props.account));
const ordered = computed(() => props.account ? lines.value : ordered_lines(view.value, lines.value));
const pinned = computed(() => ordered.value.slice(0, props.account ? ordered.value.length : PINNED_LINES));
// The order is the manager's, kept by the site; elsewhere (a share, a guest) the table is read-only.
const can_order = computed(() => !props.account && Boolean(view.value?.access?.can_manage) && typeof bridge.save_quota_pins === "function" && ordered.value.length > 1);
const can_set_plan = computed(() => view.value?.can_set_quota_plan && typeof bridge.save_quota_plan === "function");
const plan_column = computed(() => can_set_plan.value && ordered.value.some(line => line.plan_options.length));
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
  : `${line_name(line)} 5h ${cell_text(line.five)}，7d ${cell_text(line.seven)}`;
const label = computed(() => t("账号额度：{value1}", { value1: pinned.value.map(line_text).join("，") }));
const RING = { outer: 7, inner: 4.2 };
const arc = (radius, window) => {
  const length = 2 * Math.PI * radius;
  return `${length * Math.min(Number.isFinite(window?.used) ? window.used : 0, 1)} ${length}`;
};
const ringed = computed(() => pinned.value.filter((line) => !line.balance));
const others_low = computed(() => ordered.value.filter((line) => !ringed.value.includes(line)).reduce((worst, line) => (worst === "error" || line.level === "error") ? "error" : worst || line.level, ""));
const ring_label = computed(() => ringed.value.length ? t("账号额度：{value1}", { value1: ringed.value.map(line_text).join("，") }) : t("账号额度"));
const level_of = (window) => (window?.used >= 1 ? "error" : window?.used >= 0.8 ? "warn" : "");
const reset_title = (window) => (window?.resets_at ? t("{time} 重置", { time: reset_time(window.resets_at) }) : undefined);
const reset_short = (window) => (window?.resets_at ? reset_time(window.resets_at) : "");

// Dragging: the line follows the pointer over the rows; letting go saves the new order's top lines.
const dragging = ref("");
const draft = ref(null);
const shown = computed(() => draft.value || ordered.value);
function save(order) { bridge.save_quota_pins(order.slice(0, PINNED_LINES).map((line) => line.key)); }
function start_drag(line, event) {
  if (!can_order.value) return;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  dragging.value = line.key;
  draft.value = [...ordered.value];
}
function move_drag(event) {
  if (!dragging.value) return;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-quota-line]");
  const target = row?.dataset.quotaLine;
  if (!target || target === dragging.value) return;
  const order = [...draft.value], from = order.findIndex((line) => line.key === dragging.value), to = order.findIndex((line) => line.key === target);
  order.splice(to, 0, ...order.splice(from, 1));
  draft.value = order;
}
function finish_drag(cancelled = false) {
  if (!dragging.value) return;
  if (!cancelled && draft.value) save(draft.value);
  dragging.value = "";
  draft.value = null;
}
function move_by_key(line, step) {
  const order = [...ordered.value], from = order.indexOf(line), to = from + step;
  if (from < 0 || to < 0 || to >= order.length) return;
  order.splice(to, 0, ...order.splice(from, 1));
  save(order);
}
</script>

<template>
  <UPopover v-if="(pill || ring) && lines.length" :content="{ side: 'top', align: ring ? 'start' : 'end', sideOffset: 6 }">
    <button v-if="ring" type="button" class="account-quota-ring" :aria-label="ring_label">
      <svg v-for="line in ringed" :key="line.key" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
        <template v-for="(window, place) in { outer: line.seven, inner: line.five }" :key="place">
          <circle class="account-quota-ring-track" cx="9" cy="9" :r="RING[place]" :class="{ 'is-open': window?.open }" />
          <circle v-if="Number.isFinite(window?.used)" class="account-quota-ring-fill" :class="level_of(window) && `is-${level_of(window)}`" cx="9" cy="9" :r="RING[place]"
            :stroke-dasharray="arc(RING[place], window)" transform="rotate(-90 9 9)" />
        </template>
      </svg>
      <i v-if="others_low" class="context-meter-dot" :class="`is-${others_low}`" aria-hidden="true" />
    </button>
    <button v-else type="button" class="account-quota-pill" :aria-label="label">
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
      <div class="account-quota-panel" :class="{ 'has-plan-column': plan_column }">
        <small v-if="time_zone()" class="account-quota-zone" :title="t('重置时间按本机时区')">{{ time_zone() }}</small>
        <table class="account-quota-table" :aria-label="t('账号额度')">
          <thead><tr><th v-if="can_order" /><th>{{ t("账号") }}</th><th>5h</th><th>7d</th><th v-if="plan_column" /></tr></thead>
          <tbody @pointermove="move_drag" @pointerup="finish_drag()" @pointercancel="finish_drag(true)">
            <template v-for="(line, index) in shown" :key="line.key">
              <tr :data-quota-line="line.key"
                :class="{ 'is-dragging': dragging === line.key }">
                  <td v-if="can_order" class="account-quota-handle">
                    <button type="button" :aria-label="t('{value1}，第 {value2} 位；拖动或用上下方向键调整顺序', { value1: line_name(line), value2: index + 1 })" :title="t('拖动调整顺序')"
                      @pointerdown.prevent="start_drag(line, $event)" @keydown.up.prevent="move_by_key(line, -1)" @keydown.down.prevent="move_by_key(line, 1)"><UIcon name="i-lucide-grip-vertical" /></button>
                  </td>
                  <th scope="row">
                    <span>{{ line_name(line) }}</span>
                    <small v-if="line.plan" class="account-quota-plan" :title="plan_name(line)">{{ plan_name(line) }}</small>
                    <small v-if="line_age(line)" class="account-quota-age">{{ line_age(line) }}</small>
                  </th>
                  <td v-if="line.balance" colspan="2" class="account-quota-balance">{{ t("余额 {amount} {currency}", { amount: line.balance.amount, currency: line.balance.currency }) }}</td>
                  <template v-else>
                    <td v-for="window in [line.five, line.seven]" :key="window === line.five ? 'five' : 'seven'" :title="reset_title(window)">
                      <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
                      <small v-if="reset_short(window)">{{ reset_short(window) }}</small>
                      <span v-if="Number.isFinite(window?.used)" class="account-quota-bar"><i :class="level_of(window) && `is-${level_of(window)}`" :style="{ width: `${Math.min(window.used, 1) * 100}%` }" /></span>
                    </td>
                  </template>
                  <td v-if="plan_column" class="account-quota-plan-cell">
                    <UDropdownMenu v-if="line.plan_options.length" :items="plan_menu(line)" :modal="false" :content="{ side: 'top', align: 'end' }">
                      <button type="button" :aria-label="t('设置 {account} 的订阅套餐', { account: line_name(line) })" :title="t('设置 {account} 的订阅套餐', { account: line_name(line) })"><UIcon name="i-lucide-settings-2" aria-hidden="true" /></button>
                    </UDropdownMenu>
                  </td>
                </tr>
              <!-- Where the lines under the message box end, marked by an eye icon on the dashed rule (#17035, #18348). -->
              <tr v-if="index === PINNED_LINES - 1 && shown.length > PINNED_LINES" class="account-quota-divider">
                <td :colspan="3 + Number(can_order) + Number(plan_column)"><span :title="t('以上显示在输入框下方')" :aria-label="t('以上显示在输入框下方')"><UIcon name="i-lucide-eye" aria-hidden="true" /></span></td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </template>
  </UPopover>
  <table v-else-if="!pill && lines.length" class="account-quota-table is-standalone" :aria-label="t('账号额度')">
    <caption class="account-quota-caption" :title="t('重置时间按本机时区')">{{ time_zone() }}</caption>
    <thead><tr><th>{{ t("账号") }}</th><th>5h</th><th>7d</th></tr></thead>
    <tbody>
      <tr v-for="line in lines" :key="line.key">
        <th scope="row">
          <span>{{ line_name(line) }}</span>
          <small v-if="line.plan" class="account-quota-plan" :title="plan_name(line)">{{ plan_name(line) }}</small>
          <small v-if="line_age(line)" class="account-quota-age">{{ line_age(line) }}</small>
        </th>
        <td v-if="line.balance" colspan="2" class="account-quota-balance">{{ t("余额 {amount} {currency}", { amount: line.balance.amount, currency: line.balance.currency }) }}</td>
        <template v-else>
          <td v-for="window in [line.five, line.seven]" :key="window === line.five ? 'five' : 'seven'" :title="reset_title(window)">
            <strong :class="level_of(window) && `is-${level_of(window)}`">{{ cell_text(window) }}</strong>
            <small v-if="reset_short(window)">{{ reset_short(window) }}</small>
            <span v-if="Number.isFinite(window?.used)" class="account-quota-bar"><i :class="level_of(window) && `is-${level_of(window)}`" :style="{ width: `${Math.min(window.used, 1) * 100}%` }" /></span>
          </td>
        </template>
      </tr>
    </tbody>
  </table>
</template>

<style>
/* The line under the message box: the line's own grey and size, so it reads as part of it, never above it. */
.account-quota-pill { display: inline-flex; flex: none; align-items: center; gap: 12px; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; }
.account-quota-pill:hover, .account-quota-pill[aria-expanded="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-muted); }
.account-quota-pill > .iconify { width: 12px; height: 12px; margin-right: -6px; opacity: .8; }
.account-quota-item { display: inline-flex; align-items: baseline; gap: 5px; }
.account-quota-name { color: var(--ui-text-muted); }
.account-quota-legend { color: var(--ui-text-dimmed); }
.account-quota-pill b { font-weight: 400; }
/* Muted with grey so the limits stay quiet beside the text (#17092): the calm green most, amber and red a little. */
:root { --quota-ok: color-mix(in oklab, var(--ui-success) 55%, var(--ui-text-dimmed)); --quota-warn: color-mix(in oklab, var(--ui-warning) 75%, var(--ui-text-dimmed));
  --quota-error: color-mix(in oklab, var(--ui-error) 80%, var(--ui-text-dimmed)); }
.account-quota-pill b.is-warn, .account-quota-table .is-warn { color: var(--quota-warn); }
.account-quota-pill b.is-error, .account-quota-table .is-error { color: var(--quota-error); }
@media (pointer: coarse) { .account-quota-pill { min-height: 32px; } }
/* The phone's button: outer ring 7d, inner 5h, green while there is room, amber from 80%, red when used up; a dashed
   track where there is no such limit. 32px to tap, like the icons beside it. */
.account-quota-ring { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: 32px; height: 32px; padding: 0 7px; border: 0; border-radius: 8px; background: none; cursor: pointer; }
.account-quota-ring:hover, .account-quota-ring[aria-expanded="true"] { background: var(--ui-bg-elevated); }
.account-quota-ring-track { fill: none; stroke: var(--ui-border-accented); stroke-width: 2px; }
.account-quota-ring-track.is-open { stroke-dasharray: 1.5 2; }
.account-quota-ring-fill { fill: none; stroke: var(--quota-ok); stroke-width: 2px; stroke-linecap: round; }
.account-quota-ring-fill.is-warn { stroke: var(--quota-warn); }
.account-quota-ring-fill.is-error { stroke: var(--quota-error); }
.account-quota-ring > .context-meter-dot { position: absolute; top: 6px; right: 5px; }
/* The panel: one compact table, one line per account (#16200, #18052, #18366). */
.account-quota-panel { position: relative; width: min(308px, 100vw - 24px); padding: 7px 10px; font-size: 12px; line-height: 16px; color: var(--ui-text-muted); }
.account-quota-panel.has-plan-column { width: min(356px, 100vw - 24px); }
.account-quota-zone { position: absolute; top: 7px; right: 10px; color: var(--ui-text-dimmed); font-size: 10.5px; line-height: 16px; }
.account-quota-caption { caption-side: bottom; padding-top: 4px; color: var(--ui-text-dimmed); font-size: 11px; text-align: left; }
.account-quota-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.account-quota-table.is-standalone { max-width: 480px; margin: 0 0 12px; color: var(--ui-text-muted); }
.account-quota-table thead th { padding: 0 10px 3px 0; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; text-align: left; }
.account-quota-table thead th:last-child { padding-right: 0; }
.account-quota-table tbody tr > * { position: relative; padding: 3px 10px 5px 0; border-top: 1px solid var(--ui-border); vertical-align: middle; white-space: nowrap; }
.account-quota-table tbody tr > :last-child { padding-right: 0; }
/* The rule under the third line is all the hint the order needs (#16876): above it is what shows under the box. */
/* A dashed rule after the third line with a centred eye icon (#17027, #17035, #18348, #18395). */
.account-quota-table tbody tr.account-quota-divider > td { width: auto; height: 18px; padding: 3px 0 0; border-top: 0; line-height: 12px; }
.account-quota-divider span { display: flex; align-items: center; gap: 5px; color: var(--ui-text-dimmed); }
.account-quota-divider span::before, .account-quota-divider span::after { content: ""; flex: 1; border-top: 1px dashed currentColor; opacity: .55; }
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
/* An old reading says how old under the name, readable on touch where a hover title never shows (#17248). */
.account-quota-table tbody th small.account-quota-age { display: block; margin: 0; font-size: 10.5px; line-height: 13px; white-space: nowrap; }
.account-quota-table td { width: 96px; }
.account-quota-table td:last-child { width: 86px; }
.account-quota-table .account-quota-balance { width: auto; }
.account-quota-table td strong { font-weight: 500; color: var(--ui-text-highlighted); }
.account-quota-table td small { margin-left: 4px; color: var(--ui-text-dimmed); font-size: 11px; }
/* The bar is a 2px rule along the cell's foot, not a layer of its own. */
.account-quota-bar { position: absolute; right: 10px; bottom: 1px; left: 0; height: 2px; overflow: hidden; border-radius: 1px; background: var(--ui-border); }
.account-quota-table td:last-child > .account-quota-bar { right: 0; }
.account-quota-bar i { display: block; height: 100%; background: var(--ui-text-dimmed); }
.account-quota-bar i.is-warn { background: var(--quota-warn); }
.account-quota-bar i.is-error { background: var(--quota-error); }
.account-quota-table .account-quota-handle { width: 1%; padding-right: 3px; }
.account-quota-handle button { display: inline-grid; place-items: center; width: 16px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); cursor: grab; touch-action: none; }
.account-quota-handle button:hover, .account-quota-handle button:focus-visible { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.account-quota-handle .iconify { width: 12px; height: 12px; }
@media (pointer: coarse) { .account-quota-handle button, .account-quota-plan-cell button { width: 32px; height: 32px; } }
</style>
