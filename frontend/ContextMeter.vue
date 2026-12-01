<script setup>
/**
 * How full one member's session context is, and nothing else: the context belongs to the member's session, while
 * usage limits belong to an account and are shown once per account (AccountQuotas; the design language of #15754).
 * Drawn as a thin bar (Fable #16956): rings mean account limits, a bar means context; it fills from the left as the
 * context is used, like a disk-usage bar. Grey while all is well (green is the status dot's colour in the same rows),
 * amber from 80%, red from 95%, since software compacts before 100%; bar and figure turn together. The figure sits to the
 * bar's right; where the window is unknown the bar is a dashed line with no figure; never read yet, an empty slot of the
 * same width keeps the rows aligned. Pressing it opens the details. Three places: `alert` (a name or a working card) only
 * once it needs attention, `row` (the right column) and `full` (a member card's end, the private chat) always.
 */
import { computed } from "vue";
import { use_detail_popover } from "./detail-popover.js";
import { t } from "./i18n.js";
import { context_fraction, tokens } from "./quota.js";

const props = defineProps({
  // The member's usage report from the room view (`free.members[].usage`).
  usage: { type: Object, default: null },
  // `alert` | `row` | `full`, see above.
  mode: { type: String, default: "alert" },
  // In `full` mode, name the reading with “上下文” where no label sits beside it.
  labelled: Boolean,
});
const { open, content: popover_content, remember_trigger } = use_detail_popover();
const CONTEXT_WARN = 0.8, CONTEXT_ERROR = 0.95;
const BAR = computed(() => ({ width: props.mode === "full" ? 48 : 28, height: 3 }));
const fraction = computed(() => context_fraction(props.usage));
const percent = computed(() => fraction.value === null ? "" : `${Math.round(fraction.value * 100)}%`);
const level = computed(() => (fraction.value || 0) >= CONTEXT_ERROR ? "error" : (fraction.value || 0) >= CONTEXT_WARN ? "warn" : "");
const shown = computed(() => Boolean(props.usage?.context_used) && (props.mode !== "alert" || Boolean(level.value)));
// The summary spells out the figures; an unknown window says so.
const summary = computed(() => props.usage?.context_window ? `${tokens(props.usage.context_used)} / ${tokens(props.usage.context_window)}`
  : t('已用 {used}，窗口大小未知', { used: tokens(props.usage?.context_used || 0) }));
const label = computed(() => fraction.value === null ? t('上下文已用 {used}，窗口大小未知', { used: tokens(props.usage?.context_used || 0) }) : t('上下文已用 {value1}', { value1: percent.value }));
</script>

<template>
  <UPopover v-if="shown" v-model:open="open" :content="popover_content">
    <button type="button" class="context-meter" :class="level && `is-${level}`" :data-mode="mode" :aria-label="label" @pointerdown="remember_trigger" @focus="remember_trigger" @click.stop="remember_trigger">
      <span v-if="mode === 'full' && labelled" class="context-meter-label">{{ t('上下文') }}</span>
      <svg :viewBox="`0 0 ${BAR.width} ${BAR.height}`" :width="BAR.width" :height="BAR.height" aria-hidden="true">
        <template v-if="fraction !== null">
          <rect class="context-meter-track" x="0" y="0" :width="BAR.width" :height="BAR.height" :rx="BAR.height / 2" />
          <rect class="context-meter-fill" x="0" y="0" :width="Math.max(BAR.width * fraction, BAR.height)" :height="BAR.height" :rx="BAR.height / 2" />
        </template>
        <line v-else class="context-meter-unknown" x1="0" :y1="BAR.height / 2" :x2="BAR.width" :y2="BAR.height / 2" />
      </svg>
      <span v-if="percent" class="context-meter-figure">{{ percent }}</span>
      <span v-if="mode === 'full'" class="context-meter-muted">{{ summary }}</span>
    </button>
    <template #content>
      <div class="context-meter-panel">
        <div class="context-meter-head">
          <span class="context-meter-muted">{{ t('上下文已用') }}</span>
          <strong v-if="percent">{{ percent }}</strong>
          <span class="context-meter-figures">{{ usage.context_window ? `~${tokens(usage.context_used)} / ${tokens(usage.context_window)}` : `~${tokens(usage.context_used)}` }}</span>
        </div>
        <div v-if="fraction !== null" class="context-meter-bar" :class="level && `is-${level}`"><div :style="{ width: `${fraction * 100}%` }" /></div>
        <p v-else class="context-meter-muted">{{ t('这款软件不报告上下文窗口大小') }}</p>
      </div>
    </template>
  </UPopover>
  <!-- Never read yet: the slot keeps its width, so the other rows stay where they are. -->
  <span v-else-if="mode === 'row'" class="context-meter" data-mode="row" aria-hidden="true" />
</template>

<style>
/* Laid out after dsh's composer meter: a quiet ring and tabular figures that brighten on hover. It takes the size and
   line of the row it sits in, and its hover background reaches past its text, so its figures line up with the text
   above and below (#15466). Only the ring and a small dot carry colour; the figures stay grey, never louder than the
   names beside them. */
.context-meter { display: inline-flex; flex: none; align-items: center; gap: 5px; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 5px; background: none; color: var(--ui-text-dimmed); font: inherit; font-weight: 400; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; }
.context-meter[data-mode="alert"], .context-meter[data-mode="row"] { margin: 0; font-size: 11px; line-height: 16px; }
/* The right column stacks one per member: a fixed box with the ring at its left edge and the figure after it, so the
   rings form one column and the figures line up whatever their width, ring-only (an unknown window) included (#16194). */
.context-meter[data-mode="row"] { box-sizing: content-box; width: calc(28px + 6px + 3.2em); justify-content: flex-start; gap: 6px; }
.context-meter[data-mode="row"] .context-meter-figure { min-width: 3.2em; text-align: right; }
.context-meter:hover, .context-meter[aria-expanded="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-muted); }
/* The bar: a faint track filled as far as the context is used; grey, amber from 80%, red from 95% (#16956). */
.context-meter svg { flex: none; }
.context-meter-track { fill: var(--ui-border); }
.context-meter-fill { fill: var(--ui-text-dimmed); }
.context-meter-unknown { stroke: var(--ui-text-dimmed); stroke-width: 1px; stroke-dasharray: 2 2; }
.context-meter.is-warn { color: var(--ui-warning); }
.context-meter.is-warn .context-meter-fill { fill: var(--ui-warning); }
.context-meter.is-error { color: var(--ui-error); }
.context-meter.is-error .context-meter-fill { fill: var(--ui-error); }
.context-meter-peak { display: inline-flex; align-items: center; gap: 4px; }
.context-meter-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--ui-text-dimmed); }
.context-meter-dot.is-warn { background: var(--ui-warning); }
.context-meter-dot.is-error { background: var(--ui-error); }
.context-meter-rows dd.is-warn { color: var(--ui-warning); }
.context-meter-rows dd.is-error { color: var(--ui-error); }
.context-meter-panel { display: flex; flex-direction: column; width: min(264px, var(--reka-popover-content-available-width, calc(100vw - 24px))); max-height: calc(var(--reka-popover-content-available-height, 70vh) - 2px); padding: 12px; overflow-y: auto; overscroll-behavior: contain; font-size: 12px; line-height: 20px; color: var(--ui-text-muted); }
.context-meter-head { flex: none; display: flex; align-items: center; gap: 6px; }
.context-meter-head strong { color: var(--ui-text-highlighted); font-weight: 500; }
.context-meter-figures { margin-left: auto; color: var(--ui-text-highlighted); font-weight: 500; font-variant-numeric: tabular-nums; }
.context-meter-muted { color: var(--ui-text-dimmed); }
.context-meter-bar { flex: none; height: 4px; margin: 8px 0 4px; overflow: hidden; border-radius: 2px; background: var(--ui-border); }
.context-meter-bar > div { height: 100%; border-radius: 2px; background: var(--ui-text-muted); }
.context-meter-bar.is-warn > div { background: var(--ui-warning); }
.context-meter-bar.is-error > div { background: var(--ui-error); }
.context-meter-rows { display: grid; gap: 4px; margin: 8px 0 0; padding-top: 8px; border-top: 1px solid var(--ui-border); }
.context-meter-rows > div { display: grid; grid-template-columns: 1fr auto; column-gap: 8px; }
.context-meter-rows dt { color: var(--ui-text-dimmed); }
.context-meter-rows dd { margin: 0; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.context-meter-rows small { grid-column: 1 / -1; color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
.context-meter-label { color: var(--ui-text-dimmed); }
/* Fingers need a bigger target than the 18px line; the reading itself stays small. */
@media (pointer: coarse) { .context-meter, .token-usage { min-height: 32px; } }
</style>
