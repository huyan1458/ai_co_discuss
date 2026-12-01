<script setup>
/**
 * Operations a member's software refused without asking, since a headless run cannot ask for approval. Laid out like
 * the progress notes, each names the tool and what it tried. On a completed run the row folds quietly (the member
 * worked around the refusal); on a failed or stopped run it stays open for diagnosis.
 */
import { ref } from "vue";

defineProps({
  /** The refused operations: {tool, detail, rule}. */
  denials: { type: Array, required: true },
  /** Start collapsed for completed runs whose answer still landed, keeping the record inspectable without noise. */
  folded: Boolean,
});
const open = ref(false);
</script>

<template>
  <div class="channel-answer-summary channel-execution-denials">
    <small>{{ t("被拒操作") }}</small>
    <div class="channel-message-text">
      <ul v-if="(!folded || open) && denials.length">
        <li v-for="(item, index) in denials" :key="`${item.tool}:${item.detail}:${index}`"><code>{{ item.tool }}</code> {{ item.detail }}</li>
      </ul>
      <UButton v-if="folded" :label="open ? t('收起') : t('{count} 次', { count: denials.length })" :trailing-icon="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        variant="link" color="neutral" size="xs" class="channel-answer-toggle" :class="{ 'is-folded': !open }" :aria-expanded="open"
        :aria-label="open ? t('收起被拒操作') : t('展开 {count} 次被拒操作', { count: denials.length })" @click="open = !open" />
    </div>
  </div>
</template>

<style scoped>
.channel-execution-denials > small { line-height: 20px; }
.channel-execution-denials > .channel-message-text {
  line-height: 24px;
  line-height: round(nearest, calc(23.8px * var(--card-text-scale, 1)), 1px);
}
.channel-execution-denials code { line-height: inherit; }
.channel-answer-toggle { line-height: 18px; }
/* Folded, the toggle stands on the label's baseline like the progress notes toggle does. */
.channel-answer-toggle.is-folded { min-height: 0; margin-top: 0; }
</style>
