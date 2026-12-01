<script>
// How far outside the transcript's visible area a folded row starts reading its texts.
const PRELOAD_MARGIN = "800px 0px";
// One observer per transcript, however many rows it holds.
const near_observers = new WeakMap();

/** Report whether `element` is near the transcript's visible area; returns the function that stops reporting. */
function observe_near(element, report) {
  const root = element.closest(".channel-transcript");
  if (!root || typeof IntersectionObserver === "undefined") return () => {};
  let shared = near_observers.get(root);
  if (!shared) {
    const reports = new Map();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) reports.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: PRELOAD_MARGIN });
    shared = { observer, reports };
    near_observers.set(root, shared);
  }
  shared.reports.set(element, report);
  shared.observer.observe(element);
  return () => { shared.reports.delete(element); shared.observer.unobserve(element); };
}
</script>

<script setup>
/**
 * An execution's progress notes as a secondary row, laid out like the answer summary.
 * While the member works the row is open and is the card's content; afterwards it folds after the result, and the
 * texts are read ahead as the row nears the screen. It owns its open state so toggling never re-renders the list.
 * An ended execution's step count opens its own detail panel, independently of the notes.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import ExecutionDetails from "./ExecutionDetails.vue";
import { t } from "./i18n.js";

const props = defineProps({
  /** Number of notes the execution has; the texts may not be loaded yet. */
  count: { type: Number, default: 0 },
  /** Steps the ended execution took (commands, tools, edits); 0 when unknown or still running. */
  steps: { type: Number, default: 0 },
  runId: Number,
  readSegments: Function,
  /** Loaded notes, or null before the first read. */
  notes: { type: Array, default: null },
  /** Open and without a toggle while the member is still working. */
  live: Boolean,
  /** Read missing notes; returns a failure message, or nothing after success. */
  load: { type: Function, default: null },
  /** Told whether the folded row is near the screen, so its texts can be read before it is opened. */
  preload: { type: Function, default: null },
});
const steps_label = computed(() => t('{count} 步', { count: props.steps }));
const open = ref(false);
const loading = ref(false), failure = ref("");
const row = ref(null);
let stop_observing = null;

onMounted(() => {
  // A row with steps but no notes has nothing to read.
  if (props.live || !props.preload || !props.count) return;
  stop_observing = observe_near(row.value, (near) => {
    if (!near) props.preload(false);
    else if ((props.notes?.length ?? -1) < props.count) props.preload(true);
  });
});
onBeforeUnmount(() => {
  stop_observing?.();
  props.preload?.(false);
});

async function read() {
  if (loading.value || !props.load) return;
  loading.value = true;
  failure.value = "";
  try { failure.value = await props.load() || ""; }
  finally { loading.value = false; }
}

function toggle() {
  open.value = !open.value;
  // Notes read while the member worked may miss the last few, so a shorter list is read again.
  if (open.value && (props.notes?.length ?? -1) < props.count) read();
}
</script>

<template>
  <div ref="row" class="channel-answer-summary channel-execution-notes">
    <small>{{ count || live ? t("过程说明") : t("过程") }}</small>
    <div class="channel-message-text">
      <ol v-if="(live || open) && notes?.length" :class="{ 'is-live': live }">
        <li v-for="note in notes" :key="note.seq">{{ note.text }}</li>
      </ol>
      <ol v-else-if="open && loading" class="notes-loading" role="status" :aria-label="t('正在读取过程说明')">
        <li v-for="line in Math.min(count, 2)" :key="line"><USkeleton class="note-placeholder" :class="line === 2 ? 'w-2/3' : 'w-full'" /></li>
      </ol>
      <p v-else-if="open && failure" class="fine-print load-failure" role="status">{{ failure }}<UButton :label="t('重试')" color="neutral" variant="link" size="xs" @click="read" /></p>
      <UButton v-if="!live && count" :label="open ? t('收起') : t('{count} 段', { count })" :trailing-icon="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        variant="link" color="neutral" size="xs" class="channel-answer-toggle" :class="{ 'is-folded': !open }" :aria-expanded="open"
        :aria-label="open ? t('收起过程说明') : t('展开 {count} 段过程说明', { count })" @click="toggle" />
      <template v-if="!live && steps">
        <span v-if="count" class="channel-run-separator"> · </span>
        <ExecutionDetails v-if="runId" :run-id="runId" :read-segments="readSegments" :label="steps_label" class="execution-steps" />
        <span v-else class="execution-steps">{{ steps_label }}</span>
      </template>
      <!-- More about how the answer was made, on the same line (the answer card's tokens, #16077). -->
      <slot />
    </div>
  </div>
</template>

<style scoped>
.channel-execution-notes > small { line-height: 20px; }
.channel-execution-notes > .channel-message-text {
  line-height: 24px;
  line-height: round(nearest, calc(23.8px * var(--card-text-scale, 1)), 1px);
}
ol { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; white-space: pre-wrap; overflow-wrap: anywhere; }
/* Each placeholder occupies the same line box and gap as a single-line remark. */
.notes-loading li { position: relative; }
.notes-loading li::before { content: "\00a0"; }
.note-placeholder { position: absolute; top: 4px; left: 0; height: 14px; }
.load-failure { margin: 0; line-height: 18px; }
.load-failure :deep(button), .channel-answer-toggle { line-height: 18px; }
/* While working, the latest remark is where the member is now; earlier ones step back. */
ol.is-live li { opacity: .65; }
ol.is-live li:last-child { opacity: 1; }
/* Folded, the toggle stands on the label's baseline like the summary text does. */
.channel-answer-toggle.is-folded { min-height: 0; margin-top: 0; }
.execution-steps { color: var(--ui-text-dimmed); font-size: 12px; white-space: pre; }
</style>
