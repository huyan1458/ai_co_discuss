<script setup>
import { t } from './i18n.js';
import { computed, inject } from "vue";

/**
 * The owner's answer to a member's question, shown in the transcript as the question it answered: each question with all
 * of its options, the chosen ones marked and the rest dimmed, the free answer, or the room action (ask the host to
 * recommend, or leave it to the host). The same card shows while the answer is being saved and once it is (user #26228).
 * `answer` is the message's `question_answer` (backend/questions.py `answered_by`).
 */
const props = defineProps({ answer: { type: Object, required: true } });
const { bridge } = inject("discussion");
const ACTIONS = { recommend: () => t("请主持人先讨论并给推荐"), delegate: () => t("交给主持人决定") };
const action_label = computed(() => ACTIONS[props.answer.action]?.() || "");
const rows = computed(() => props.answer.questions.map((item) => {
  const given = props.answer.answers.find((entry) => entry.id === item.id) || {};
  const selected = new Set(given.selected || []);
  return { item, selected, custom: given.custom || "", skipped: !action_label.value && !selected.size && !given.custom };
}));
</script>

<template>
  <section class="question-answer" :aria-label="t('回答问题 #{value1}', { value1: answer.id })">
    <header class="question-answer-head">
      <UIcon name="i-lucide-message-circle-question" class="question-answer-icon" />
      <span>{{ t('回答 {value1} 的问题 #{value2}', { value1: bridge.display_name(answer.asker), value2: answer.id }) }}</span>
    </header>
    <p v-if="action_label" class="question-answer-action"><UIcon name="i-lucide-corner-down-right" />{{ action_label }}</p>
    <div v-for="row in rows" :key="row.item.id" class="question-answer-item">
      <p class="question-answer-title">{{ row.item.question }}<span v-if="row.skipped" class="question-answer-skipped">{{ t('（跳过）') }}</span></p>
      <ul v-if="row.item.options.length" class="question-answer-options">
        <li v-for="(option, index) in row.item.options" :key="option.id" :class="{ 'is-selected': row.selected.has(option.id) }"
          :aria-label="row.selected.has(option.id) ? t('已选：{value1}', { value1: option.label }) : option.label">
          <span class="question-answer-marker" aria-hidden="true"><UIcon v-if="row.selected.has(option.id)" name="i-lucide-check" /><template v-else>{{ index + 1 }}</template></span>
          <span class="question-answer-label">{{ option.label }}</span>
        </li>
      </ul>
      <p v-if="row.custom" class="question-answer-custom"><UIcon name="i-lucide-pencil" />{{ row.custom }}</p>
    </div>
    <p v-if="answer.text" class="question-answer-text">{{ answer.text }}</p>
  </section>
</template>

<style scoped>
/* Same tokens as the question card above the composer (QuestionCard.vue), so the answer reads as that card, settled. */
.question-answer { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; padding: 10px 12px; border: 1px solid var(--channel-edge-float, var(--ui-border)); border-radius: 12px; font-size: 13px; line-height: 20px; }
.question-answer-head { display: flex; align-items: center; gap: 6px; color: var(--ui-primary); font-size: 12px; font-weight: 600; line-height: 18px; }
.question-answer-icon { flex-shrink: 0; width: 14px; height: 14px; }
.question-answer-action, .question-answer-custom { display: flex; align-items: flex-start; gap: 6px; color: var(--ui-text-highlighted); font-weight: 500; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-answer-action :deep(.iconify), .question-answer-custom :deep(.iconify) { flex-shrink: 0; width: 14px; height: 14px; margin-top: 3px; color: var(--ui-primary); }
.question-answer-item { display: flex; flex-direction: column; gap: 4px; }
.question-answer-title { color: var(--ui-text-highlighted); font-weight: 600; }
.question-answer-skipped { color: var(--ui-text-dimmed); font-weight: 400; }
.question-answer-options { display: flex; flex-direction: column; gap: 2px; }
.question-answer-options li { display: flex; align-items: flex-start; gap: 8px; padding: 3px 8px; border: 1px solid transparent; border-radius: 8px; color: var(--ui-text-dimmed); opacity: .6; }
.question-answer-options li.is-selected { border-color: color-mix(in srgb, var(--ui-primary) 36%, transparent); background: color-mix(in srgb, var(--ui-primary) 10%, transparent); color: var(--ui-text-highlighted); opacity: 1; }
.question-answer-marker { display: inline-grid; flex-shrink: 0; place-items: center; width: 18px; height: 18px; margin-top: 1px; border-radius: 5px; background: var(--channel-ghost-active, var(--ui-bg-accented)); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.question-answer-options li.is-selected .question-answer-marker { background: var(--ui-primary); color: var(--ui-bg); }
.question-answer-marker :deep(.iconify) { width: 12px; height: 12px; }
.question-answer-label { min-width: 0; overflow-wrap: anywhere; }
.question-answer-text { color: var(--ui-text); white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .question-answer { gap: 6px; padding: 8px 10px; border-radius: 10px; font-size: 12px; line-height: 18px; }
  .question-answer-options li { gap: 7px; padding: 2px 6px; }
  .question-answer-marker { width: 16px; height: 16px; font-size: 10px; }
}
</style>
