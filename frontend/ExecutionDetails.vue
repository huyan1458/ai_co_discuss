<script setup>
import { format_clock_time } from "./timezone.js";
import { computed, shallowRef, watch } from "vue";
import { use_detail_popover } from "./detail-popover.js";
import { t } from "./i18n.js";
import { execution_stages, format_duration, PHASE_KINDS, PHASE_LABELS, row_breakdown } from "./timeline-model.js";

const props = defineProps({
  runId: Number,
  readSegments: { type: Function, required: true },
  label: { type: String, required: true },
  elapsed: { type: Number, default: null },
  startedAt: Number,
});
const { open, content: popover_content, remember_trigger } = use_detail_popover();
const segments = shallowRef(null);
const failed = shallowRef(false);
const retry = shallowRef(0);
const is_elapsed = computed(() => props.elapsed !== null);

watch([open, () => props.runId, retry], ([opened, id], _previous, on_cleanup) => {
  if (!opened) return;
  let current = true;
  on_cleanup(() => { current = false; });
  failed.value = false;
  const cached = props.readSegments(id);
  if (Array.isArray(cached)) {
    segments.value = cached;
    return;
  }
  segments.value = null;
  cached.then((items) => {
    if (current) segments.value = items;
  }, () => {
    if (current) failed.value = true;
  });
}, { flush: "sync" });

const tool_phases = new Set(["command", "tool", "editing"]);
const steps = computed(() => [...(segments.value || [])].sort((a, b) => a.start_ms - b.start_ms));
const tools = computed(() => {
  const counts = new Map();
  // Match the live card: group by phase and tool in first reported order.
  for (const { phase, tool } of segments.value || []) {
    if (!tool_phases.has(phase)) continue;
    const key = JSON.stringify([phase, tool]);
    if (!counts.has(key)) counts.set(key, { key, label: tool || PHASE_LABELS[phase], count: 0 });
    counts.get(key).count += 1;
  }
  return [...counts.values()];
});
const end = computed(() => props.startedAt + props.elapsed);
const time_fields = { hour: "2-digit", minute: "2-digit", second: "2-digit" };
const parts = computed(() => {
  if (!steps.value.length) return [];
  // Segment offsets start at dispatch (member_executions.created_at). Keep the footer's existing end and exclude queue time.
  const item = { dispatched_at: props.startedAt, finished_at: end.value, segments: steps.value };
  const { wait, work, phases } = row_breakdown({ item, ...execution_stages(item, end.value * 1000) });
  const unreported = work - phases.reduce((sum, phase) => sum + phase.ms, 0);
  const rows = [
    { key: "wait", kind: "wait", label: t("首响等待"), ms: wait },
    ...phases.map(({ phase, ms }) => ({ key: phase, kind: PHASE_KINDS[phase], label: PHASE_LABELS[phase], ms })),
    { key: "other", kind: "other", label: t("未上报"), ms: unreported },
  ];
  return rows.filter(({ ms }) => ms > 0).map((row) => ({ ...row, share: row.ms / (props.elapsed * 1000) }));
});
const percent = (share) => share < .01 ? "<1%" : `${Math.round(share * 100)}%`;
</script>

<template>
  <UPopover v-model:open="open" :content="popover_content">
    <button type="button" class="token-usage" @pointerdown="remember_trigger" @focus="remember_trigger" @click.stop="remember_trigger">{{ label }}</button>
    <template #content>
      <div class="context-meter-panel">
        <div class="context-meter-head">
          <span class="context-meter-muted">{{ is_elapsed ? t("阶段耗时") : t("执行步骤") }}</span>
          <span class="context-meter-figures">{{ label }}</span>
        </div>
        <p v-if="failed" role="status">
          {{ t("阶段明细读取失败") }}
          <UButton :label="t('重试')" color="neutral" variant="link" size="xs" @click="retry++" />
        </p>
        <div v-else-if="!segments" class="grid gap-2 py-2" role="status" :aria-label="t('读取中…')">
          <USkeleton class="h-3 w-full" /><USkeleton class="h-3 w-2/3" />
        </div>
        <p v-else-if="!steps.length || (is_elapsed && !parts.length)">{{ t("无阶段明细") }}</p>
        <template v-else-if="is_elapsed">
          <div v-if="parts.length" class="run-detail-bar" aria-hidden="true">
            <span v-for="part in parts" :key="part.key" :data-kind="part.kind" :style="{ flexGrow: part.share }" />
          </div>
          <dl class="context-meter-rows">
            <div v-for="part in parts" :key="part.key">
              <dt>{{ part.label }}</dt><dd>{{ format_duration(part.ms) }} · {{ percent(part.share) }}</dd>
            </div>
          </dl>
        </template>
        <template v-else>
          <ul v-if="tools.length" class="run-detail-tools" :aria-label="t('工具调用次数')">
            <li v-for="tool in tools" :key="tool.key">{{ tool.label }} ×{{ tool.count }}</li>
          </ul>
          <ol class="run-detail-steps">
            <li v-for="(step, index) in steps" :key="index">
              <span>{{ PHASE_LABELS[step.phase] }}<template v-if="step.tool"> · {{ step.tool }}</template></span>
              <span>{{ format_duration(step.end_ms - step.start_ms) }}</span>
            </li>
          </ol>
        </template>
        <p v-if="is_elapsed && startedAt" class="context-meter-muted run-detail-clock">
          <time>{{ format_clock_time(startedAt * 1000, time_fields) }}</time> – <time>{{ format_clock_time(end * 1000, time_fields) }}</time>
        </p>
      </div>
    </template>
  </UPopover>
</template>

<style scoped>
.run-detail-tools { flex: none; display: flex; flex-wrap: wrap; gap: 0 8px; margin-block: 6px; overflow-wrap: anywhere; }
.run-detail-steps { flex: 0 1 auto; min-height: 0; max-height: min(240px, 40vh); overflow-y: auto; overscroll-behavior: contain; }
.run-detail-steps li { display: flex; justify-content: space-between; gap: 8px; overflow-wrap: anywhere; }
.run-detail-steps li span:last-child { flex: none; font-variant-numeric: tabular-nums; }
.run-detail-bar { flex: none; display: flex; height: 6px; margin: 8px 0; overflow: hidden; border-radius: 3px; }
.run-detail-bar span { min-width: 0; flex-basis: 0; background: var(--ui-border-accented); }
.run-detail-bar span + span { border-inline-start: 1px solid var(--ui-bg); }
.run-detail-bar [data-kind="model"] { background: var(--ui-primary); }
.run-detail-bar [data-kind="tool"] { background: color-mix(in srgb, var(--ui-primary) 55%, var(--ui-bg)); }
.run-detail-bar [data-kind="wait"] { background: var(--ui-text-dimmed); }
.run-detail-clock { flex: none; margin-top: 6px; font-variant-numeric: tabular-nums; }
</style>
