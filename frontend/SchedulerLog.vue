<script setup>
/**
 * The room's smart-scheduling decisions in one list, newest first: which message each judged, what it chose and how
 * sure it was. Each row reuses the transcript's decision card, so odds, model input and rating work the same here.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import SchedulerDecision from "./SchedulerDecision.vue";
import { format_datetime } from "./timezone.js";
import { t } from "./i18n.js";

const emit = defineEmits(["detail"]);
const { view, bridge } = inject("discussion");
const room = computed(() => view.value.room);
const free = computed(() => !["active", "paused"].includes(room.value?.session?.status));
const SCHEDULER_LABELS = { jev: "TypeSafe Jev", decisions: "OpenAI Decisions" };
const FILTERS = [
  { value: "all", label: t("全部") },
  { value: "applied", label: t("已采用") },
  { value: "skipped", label: t("未采用") },
  { value: "bad", label: t("判断得不好") },
];
const FILTER_TESTS = { all: () => true, applied: (item) => item.applied, skipped: (item) => !item.applied, bad: (item) => item.feedback === "bad" };

// Loaded pages, keyed by decision id; `older` is the smallest id loaded, null before the first page.
const loaded = ref(new Map());
const older = ref(null);
const has_more = ref(false);
const loading = ref(false);
const filter = ref("all");

/** Read the next page (or the first, when `reset`); a failure keeps what is shown and says why. */
async function load_page(reset = false) {
  const room_id = room.value?.id;
  if (!room_id || loading.value) return;
  loading.value = true;
  try {
    const page = await bridge.load_decision_page(room_id, reset ? null : older.value);
    if (room.value?.id !== room_id) return;
    const rows = reset ? new Map() : new Map(loaded.value);
    for (const item of page.decisions) rows.set(item.id, item);
    loaded.value = rows;
    older.value = page.decisions.length ? Math.min(...page.decisions.map((item) => item.id)) : older.value;
    if (reset || page.decisions.length) has_more.value = page.has_more;
  } catch (failure) {
    bridge.notify("error", t("读取智能调度记录失败：{value1}", { value1: failure.message }));
  } finally { loading.value = false; }
}
onMounted(() => load_page(true));
watch(() => room.value?.id, () => { loaded.value = new Map(); older.value = null; has_more.value = false; load_page(true); });

function format_ms(ms) {
  if (ms == null) return "";
  return ms < 1000 ? t("{value1}毫秒", { value1: ms }) : t("{value1}秒", { value1: (ms / 1000).toFixed(1) });
}
/** The loaded pages plus the room view's recent decisions (newer, and its copy of a rating wins), as cards expect them. */
const decisions = computed(() => {
  const rows = new Map(loaded.value);
  for (const item of room.value?.scheduler_decisions || []) {
    const known = rows.get(item.id);
    rows.set(item.id, known ? { ...known, ...item, message: known.message } : item);
  }
  return [...rows.values()]
    // A skip asked the model nothing, so there is no decision to show (same rule as the transcript).
    .filter((item) => item.confidence !== null || item.applied || item.detail?.length || item.texts?.label?.template === "没有模型判断：{value1}")
    .sort((left, right) => right.id - left.id)
    .map((item) => {
      const provider_label = SCHEDULER_LABELS[item.provider] || item.provider;
      return { ...item, provider_label, duration: format_ms(item.detail?.[0]?.duration_ms),
        title: `${provider_label}${item.confidence === null ? "" : t("，置信度 {value1}", { value1: Number(item.confidence).toFixed(2) })}` };
    });
});
const shown = computed(() => decisions.value.filter(FILTER_TESTS[filter.value]));

/** Keep a verdict given here on the loaded copy too: older decisions are not in the room view. */
function rated(id, saved) {
  const item = loaded.value.get(id);
  if (!item) return;
  loaded.value = new Map(loaded.value).set(id, { ...item, feedback: saved.rating, should_be: saved.should_be || "", note: saved.note || "" });
}
function message_line(item) {
  if (!item.message) return t("消息 #{value1}", { value1: item.after_message_id });
  const author = bridge.display_name(item.message.author);
  return item.message.withdrawn ? t("{value1}：（已撤回）", { value1: author }) : `${author}：${item.message.excerpt.replace(/\s+/g, " ")}`;
}
</script>

<template>
  <section class="scheduler-log" role="tabpanel" :aria-label="t('智能调度')">
    <div class="timeline-switch" role="group" :aria-label="t('筛选智能调度记录')">
      <UButton v-for="option in FILTERS" :key="option.value" :label="option.label" size="xs" color="neutral"
        :variant="filter === option.value ? 'soft' : 'ghost'" :aria-pressed="filter === option.value" @click="filter = option.value" />
    </div>
    <p class="scheduler-log-note">{{ t("智能调度对每条消息回答几道固定的选择题，列出各选项的概率，程序按门槛决定是否采用；它不写理由。展开一条可看每题的概率与模型看到的输入。") }}</p>
    <div v-if="loading && !decisions.length" class="grid gap-3 py-2" role="status" :aria-label="t('正在读取智能调度记录')">
      <USkeleton v-for="row in 5" :key="row" class="h-16 w-full" />
    </div>
    <p v-else-if="!shown.length" class="scheduler-log-empty" role="status">
      {{ decisions.length ? t("没有符合筛选的记录") : t("这个房间还没有智能调度记录") }}
    </p>
    <ol v-else class="scheduler-log-list">
      <li v-for="item in shown" :key="item.id" class="scheduler-log-item">
        <button type="button" class="scheduler-log-message" :title="t('在消息中查看 #{value1}', { value1: item.after_message_id })" @click="emit('detail', item.after_message_id)">
          <span class="scheduler-log-id">#{{ item.after_message_id }}</span>
          <span class="scheduler-log-excerpt">{{ message_line(item) }}</span>
          <time class="scheduler-log-time">{{ format_datetime(item.created_at, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) }}</time>
        </button>
        <SchedulerDecision :decision="item" :free="free" @rated="rated(item.id, $event)" />
      </li>
    </ol>
    <UButton v-if="has_more && decisions.length" :label="t('加载更早的记录')" :loading="loading" color="neutral" variant="soft" size="sm" class="scheduler-log-more" @click="load_page()" />
  </section>
</template>

<style scoped>
.scheduler-log:lang(en) .timeline-switch { flex-wrap: wrap; }
.scheduler-log:lang(en) .timeline-switch > button { white-space: nowrap; }
</style>
