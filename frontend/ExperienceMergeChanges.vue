<script setup>
/**
 * What an effective MOSS merge changed, rule by rule (matched by entry id), with the whole before/after on demand.
 * Props: `job` — a merge admission with `before` and `after` texts.
 */
import { computed, ref } from "vue";
import { t } from "./i18n.js";
import { entry_changes } from "./experience-diff.js";

const props = defineProps({ job: { type: Object, required: true } });
const changes = computed(() => props.job.before != null && props.job.after != null ? entry_changes(props.job.before, props.job.after) : null);
const full_open = ref(false);
</script>

<template>
  <div v-if="changes" class="experience-merge-body">
    <template v-if="changes.changed.length">
      <small>{{ t("改了 {count} 句", { count: changes.changed.length }) }}</small>
      <p v-for="(line, index) in changes.changed" :key="'c' + index" class="experience-merge-line">
        <template v-if="line.parts"><span v-for="(part, k) in line.parts.removed.filter(p => p.changed)" :key="'r' + k" class="experience-removed">{{ part.text }}</span> <span v-for="(part, k) in line.parts.added" :key="'a' + k" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template>
        <template v-else><span class="experience-removed">{{ line.before }}</span> <span class="experience-added">{{ line.after }}</span></template>
      </p>
    </template>
    <template v-if="changes.added.length">
      <small>{{ t("加了 {count} 句", { count: changes.added.length }) }}</small>
      <p v-for="(line, index) in changes.added" :key="'n' + index" class="experience-merge-line"><span class="experience-added">{{ line }}</span></p>
    </template>
    <template v-if="changes.removed.length">
      <small>{{ t("删了 {count} 句", { count: changes.removed.length }) }}</small>
      <p v-for="(line, index) in changes.removed" :key="'d' + index" class="experience-merge-line"><span class="experience-removed">{{ line }}</span></p>
    </template>
    <button type="button" class="experience-link" @click="full_open = !full_open">{{ t("其余 {count} 句没变 · 全文", { count: changes.same }) }} ›</button>
    <div v-if="full_open" class="experience-merge-full">
      <div><small>{{ t("合并前") }}</small><p class="experience-text">{{ job.before }}</p></div>
      <div><small>{{ t("合并后") }}</small><p class="experience-text">{{ job.after }}</p></div>
    </div>
  </div>
</template>
