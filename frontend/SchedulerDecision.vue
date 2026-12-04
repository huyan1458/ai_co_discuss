<script setup>
import { t } from './i18n.js';
/**
 * One smart-scheduling decision with its odds, the model's input and the correction form.
 * It owns the input panel and the form, so opening them or typing never re-renders the message list.
 */
import { computed, inject, ref } from "vue";
import ScheduleCard from "./ScheduleCard.vue";
import LoadingOrb from "./loading/LoadingOrb.vue";
import FeedbackPreview from "./FeedbackPreview.vue";
import { feedback_client, send_feedback } from "./feedback.js";

const props = defineProps({
  decision: Object,
  /** Free collaboration: every decision is advisory, and the correction can also pick everyone or no one. */
  free: Boolean,
});
/** `rated` carries the saved verdict, for a list that keeps its own copy of the decision (the room view holds only recent ones). */
const emit = defineEmits(["rated"]);
const { view, bridge, act } = inject("discussion");
const DECISION_OPTIONS = { __host__: t('交给主持人'), __note__: t('仅补充信息'), continue: t('继续下一轮'), __all__: t('全体各自回应'), __all_seq__: t('全体依次回应'), __none__: t('无需回应') };
// "Only these few" choices carry the names after a prefix, as the scheduler writes them.
const SOME_PREFIX = "__some__:";
// The select needs a non-empty value for "not specified"; it is saved as an empty answer.
const UNSET_CORRECTION = "__unset__";
const option_name = (name) => DECISION_OPTIONS[name]
  || (String(name).startsWith(SOME_PREFIX) ? t('{value1} 各自回应', { value1: String(name).slice(SOME_PREFIX.length).split("、").map(bridge.display_name).join("、") }) : bridge.display_name(name));
const ESCAPE_REGEX = /[.*+?^${}()|[\]\\]/g;
/** Replace stored member IDs inside a saved decision label with their current display names. */
const decision_label = computed(() => {
  const raw = String(props.decision?.label || "");
  if (!raw) return raw;
  const ids = new Set([
    ...(view.value.room?.members || []).map((member) => member.name),
    ...Object.keys(view.value.room?.labels || {}),
    ...Object.keys(bridge.identities || {}),
  ]);
  for (const item of props.decision.detail || []) {
    for (const value of item.choices || []) {
      if (String(value).startsWith(SOME_PREFIX)) {
        for (const member of String(value).slice(SOME_PREFIX.length).split("、")) ids.add(member);
      } else if (!DECISION_OPTIONS[value]) {
        ids.add(value);
      }
    }
  }
  const replacements = [...ids]
    .filter((id) => id && bridge.display_name(id) && bridge.display_name(id) !== id)
    .sort((left, right) => right.length - left.length);
  if (!replacements.length) return raw;
  const pattern = new RegExp(`(^|[^A-Za-z0-9_-])(${replacements.map((id) => id.replace(ESCAPE_REGEX, "\\$&")).join("|")})(?![A-Za-z0-9_-])`, "g");
  return raw.replace(pattern, (_, prefix, match) => `${prefix}${bridge.display_name(match)}`);
});

/** Every option of one question with its probability, most likely first, so a close call is visible at a glance. */
function decision_odds(item) {
  return (item.choices || []).map((value) => ({ value, name: option_name(value), probability: item.probabilities?.[value] }))
    .sort((left, right) => (right.probability ?? -1) - (left.probability ?? -1));
}
/** Model of the decision, read from the record itself. */
const model = computed(() => {
  try { return (JSON.parse(props.decision.context || "{}") || {}).model || ""; } catch { return ""; }
});

// The model's input is fetched only when asked for; it is several KB per decision and not part of the room view.
const input = ref({ open: false, loading: false, loaded: false, data: null });
/** Open or close the input; the first opening loads it, a failure is reported and leaves it closed. */
async function toggle_input() {
  const current = input.value;
  if (current.loading) return;
  if (current.open || current.loaded) { input.value = { ...current, open: !current.open }; return; }
  input.value = { ...current, loading: true };
  try { input.value = { open: true, loading: false, loaded: true, data: summarize_input(await bridge.load_decision_input(props.decision.id)) }; }
  catch (failure) {
    input.value = { open: false, loading: false, loaded: false, data: null };
    bridge.notify("error", t('读取完整输入失败：{value1}', { value1: failure.message }));
  }
}
/** Message numbers as a short list: consecutive numbers collapse into a range. */
function message_span(ids) {
  const runs = [];
  for (const id of ids) {
    const last = runs.at(-1);
    if (last && id === last[1] + 1) last[1] = id; else runs.push([id, id]);
  }
  return runs.map(([from, to]) => from === to ? `#${from}` : `#${from}–#${to}`).join("、");
}
/**
 * Split the saved state into the fixed background, the room facts and which messages were passed (numbers only);
 * options keep only their descriptions, since the card already shows their probabilities.
 */
function summarize_input(saved) {
  const state = saved?.input;
  if (!state?.state) return null;
  const blocks = String(state.state).split("\n\n");
  const lines = blocks[0].split("\n");
  // These prefixes belong to saved model input, which stays Chinese in every interface language.
  const start = lines.findIndex((line) => line.startsWith("房间："));
  const message_block = blocks.find((block) => /^(近期消息|本轮及最近发言)/.test(block)) || "";
  const pending_block = blocks.find((block) => block.startsWith("待处理的用户消息")) || "";
  const ids = (block) => [...block.matchAll(/^#(\d+)/gm)].map((match) => Number(match[1]));
  const recent = ids(message_block);
  return {
    background: (start > 0 ? lines.slice(0, start) : []).join("\n"),
    facts: (start >= 0 ? lines.slice(start) : lines).join("\n"),
    messages: recent.length ? t('{value1} 条：{value2}', { value1: recent.length, value2: message_span(recent) }) : t('无'),
    pending: message_span(ids(pending_block)),
    questions: (state.questions || []).map((question) => ({ instructions: question.instructions,
      choices: (question.choices || []).map((choice) => ({ name: option_name(choice.value), description: choice.description })) })),
  };
}

/** Clicking the current verdict again withdraws it; a bad one saves at once and opens an optional correction form. */
const correcting = ref(null);
// The verdict shows at once while it is saved; the room's copy takes over when the save settles, a failure reverting it.
const pending_feedback = ref(undefined);
const feedback = computed(() => pending_feedback.value !== undefined ? pending_feedback.value : props.decision.feedback);
async function rate(rating) {
  const { decision } = props;
  const withdraw = feedback.value === rating;
  correcting.value = !withdraw && rating === "bad" ? { should_be: decision.should_be || "", note: decision.note || "" } : null;
  pending_feedback.value = withdraw ? null : rating;
  try {
    const saved = { rating: withdraw ? null : rating,
      ...(rating === "bad" && !withdraw ? { should_be: decision.should_be, note: decision.note } : {}) };
    if (await act("rate_decision", { decision_id: decision.id, ...saved })) emit("rated", saved);
  } finally { pending_feedback.value = undefined; }
}
function save_correction() {
  const { should_be, note } = correcting.value;
  correcting.value = null;
  act("rate_decision", { decision_id: props.decision.id, rating: "bad", should_be, note })
    .then((done) => { if (done) emit("rated", { rating: "bad", should_be, note }); });
}
// What the developers get of a decision: its question, options, choice and the room state the model saw.
const REPORTED_FIELDS = ["id", "kind", "after_message_id", "label", "confidence", "applied", "provider", "created_at", "context", "detail", "input"];
function decision_report(base, { should_be, note }) {
  return { kind: "scheduler", text: note.trim(), client: feedback_client(bridge),
    snapshot: { ...Object.fromEntries(REPORTED_FIELDS.map((key) => [key, base[key] ?? null])), rating: "bad", should_be, note: note.trim() } };
}
/** Save here as usual, then send; the form stays open until the report arrives, and a failed send keeps the save. */
const reporting = ref(false);
async function save_and_send() {
  if (reporting.value) return;
  const answer = { ...correcting.value };
  reporting.value = true;
  try {
    if (await act("rate_decision", { decision_id: props.decision.id, rating: "bad", should_be: answer.should_be, note: answer.note })) {
      emit("rated", { rating: "bad", should_be: answer.should_be, note: answer.note });
    }
    const base = await bridge.load_decision_input(props.decision.id).catch((failure) => {
      bridge.notify("error", t("发给开发者失败：{value1}", { value1: failure.message }));
      return null;
    });
    if (base && await send_feedback(bridge, decision_report(base, answer))) correcting.value = null;
  } finally { reporting.value = false; }
}
/** Who could have answered: every member present, plus the host; a free room's routing can also pick everyone or no one. */
const correction_options = computed(() => [{ label: t('未指定'), value: UNSET_CORRECTION }, ...(view.value.room.members || []).filter((member) => member.status === "active")
  .map((member) => ({ label: bridge.display_name(member.name), value: member.name })),
  ...(props.free ? ["__all__", "__all_seq__", "__none__"].map((value) => ({ label: DECISION_OPTIONS[value], value })) : [])]);
</script>

<template>
  <ScheduleCard class="channel-routing-slot" :class="{ 'is-analysing': !decision }" icon="i-lucide-zap" :skipped="free || !decision?.applied" :title="decision?.title" :label="decision ? t('智能调度决策') : t('智能调度分析中')" :toggle-label="t('展开或收起判断详情')" :expandable="Boolean(decision?.detail?.length)">
    <template v-if="!decision" #icon><LoadingOrb state="searching" :size="20" inline class="channel-schedule-icon" aria-hidden="true" /></template>
    <template #text><span class="channel-routing-label" :title="decision_label || undefined">{{ decision ? t('智能调度：{value1}', { value1: decision_label }) : t('智能调度：正在分析') }}</span><span v-if="decision" class="channel-routing-stats"><small v-if="decision.confidence !== null">{{ t('置信度 {value1}', { value1: Number(decision.confidence).toFixed(2) }) }}</small><small v-if="decision.duration">{{ t('耗时 {value1}', { value1: decision.duration }) }}</small></span></template>
    <template #actions>
      <button v-if="decision && view.access?.can_manage" type="button" class="channel-schedule-rate" :class="{ 'is-on': feedback === 'good' }" :aria-pressed="feedback === 'good'" :aria-label="t('这次调度判断得好')" :title="t('判断得好')" @click="rate('good')"><UIcon name="i-lucide-thumbs-up" /></button>
      <button v-if="decision && view.access?.can_manage" type="button" class="channel-schedule-rate" :class="{ 'is-on': feedback === 'bad' }" :aria-pressed="feedback === 'bad'" :aria-label="t('这次调度判断得不好')" :title="t('判断得不好')" @click="rate('bad')"><UIcon name="i-lucide-thumbs-down" /></button>
    </template>
    <div v-if="decision" class="channel-schedule-meta">
      <div class="channel-schedule-odds-list">
        <p v-for="(item, index) in decision.detail" :key="index" class="channel-schedule-odds">
          <b v-if="decision.detail.length > 1">{{ t('第 {value1} 题', { value1: index + 1 }) }}</b>
          <span v-for="option in decision_odds(item)" :key="option.value" :class="{ 'is-chosen': option.value === item.choice }">{{ option.name }}<small v-if="option.probability !== undefined">{{ Number(option.probability).toFixed(2) }}</small></span>
        </p>
      </div>
      <span class="channel-schedule-model">{{ [decision.provider_label, model].filter(Boolean).join(" · ") }}</span>
      <UButton :label="input.open ? t('收起输入') : t('模型输入')" :trailing-icon="input.open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        :loading="input.loading" variant="link" color="neutral" size="xs" class="channel-schedule-input-toggle"
        :aria-expanded="input.open" :aria-label="input.open ? t('收起模型看到的完整输入') : t('查看模型看到的完整输入')" @click="toggle_input" />
    </div>
    <p v-if="input.open && input.data === null" class="channel-schedule-input is-empty">{{ t('这条判断没有保存输入。') }}</p>
    <div v-else-if="input.open" class="channel-schedule-input">
      <p v-if="input.data.background"><b>{{ t('固定背景') }}</b><span :title="input.data.background">{{ input.data.background }}</span></p>
      <p><b>{{ t('房间与成员') }}</b><span :title="input.data.facts">{{ input.data.facts }}</span></p>
      <p><b>{{ t('对话上下文') }}</b><span>{{ t('近期消息 {value1}', { value1: input.data.messages }) }}<template v-if="input.data.pending">{{ t('；待处理 {value1}', { value1: input.data.pending }) }}</template></span></p>
      <template v-for="(question, index) in input.data.questions" :key="index">
        <p><b>{{ t('问题{value1}', { value1: input.data.questions.length > 1 ? ` ${index + 1}` : "" }) }}</b><span :title="question.instructions">{{ question.instructions }}</span></p>
        <p v-for="choice in question.choices" :key="choice.name" class="is-choice"><b>{{ choice.name }}</b><span :title="choice.description">{{ choice.description }}</span></p>
      </template>
    </div>
  </ScheduleCard>
  <form v-if="correcting && feedback === 'bad'" class="channel-schedule-correction" @submit.prevent="save_correction">
    <label>{{ t('应该由谁回答') }}<USelect :model-value="correcting.should_be || UNSET_CORRECTION" :items="correction_options" :aria-label="t('应该由谁回答')" size="xs" class="channel-schedule-correction-select"
      @update:model-value="correcting.should_be = $event === UNSET_CORRECTION ? '' : $event" /></label>
    <UInput v-model="correcting.note" maxlength="200" :placeholder="t('想说的话（可选）')" :aria-label="t('对这次调度判断想说的话')" size="xs" class="channel-schedule-correction-note" />
    <span class="channel-schedule-correction-actions">
      <UButton type="submit" :label="t('保存')" size="xs" variant="soft" color="primary" />
      <UButton :label="t('保存并发给开发者')" :loading="reporting" size="xs" variant="soft" color="neutral" @click="save_and_send" />
      <UButton :label="t('关闭')" size="xs" variant="ghost" color="neutral" @click="correcting = null" />
    </span>
    <FeedbackPreview :load="() => bridge.load_decision_input(decision.id)" :report="(base) => decision_report(base, correcting)" />
  </form>
</template>

<style scoped>
.channel-schedule-meta:lang(en) { flex-wrap: wrap; }
.channel-schedule-meta:lang(en) .channel-schedule-model { flex-shrink: 1; min-width: 0; overflow-wrap: anywhere; white-space: normal; }
.channel-schedule-odds:lang(en) span { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; }
.channel-schedule-input:lang(en) p > b { white-space: normal; overflow-wrap: anywhere; }
.channel-schedule-correction-actions:lang(en) { flex-wrap: wrap; max-inline-size: 100%; }
.channel-schedule-correction-actions:lang(en) > button { white-space: nowrap; }
</style>
