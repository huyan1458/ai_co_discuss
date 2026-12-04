<script setup>
/**
 * 内置 tab of the experience page: what the program itself gives the AIs.
 * - 主持规则: the built-in rules for a host on a given model (HOST_MODEL_RULES). The owner can edit, turn off or reset
 *   each one; the change is kept in `system_prompts.host_model_rules`. "另写一条" starts a rule of the owner's own for
 *   that model, which then lives in the 主持人 tab.
 * - 固定规则 · 只读: the rules the runner always adds for a software (adapter profile `rules`), folded by default.
 */
import { computed, inject, nextTick, ref } from "vue";
import { ADAPTER_PROFILES, effective_host_model_rules, host_model_rule_id } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { prompts, save_host_rule } from "./system-prompts-store.js";

const props = defineProps({ inUse: { type: Array, default: () => [] }, focus: String });
const emit = defineEmits(["write", "focused"]);
const { bridge } = inject("discussion");
const editing = ref(""), draft = ref(""), pending = ref({}), fixed_open = ref(false), opened = ref({});

const in_use = rule => props.inUse.some(model => host_model_rule_id(model) === host_model_rule_id(rule.model));
// Built-in rules only; in use first, then by model name.
const rules = computed(() => effective_host_model_rules(prompts.value?.host_model_rules).filter(rule => !rule.custom)
  .sort((a, b) => Number(in_use(b)) - Number(in_use(a)) || a.label.localeCompare(b.label)));

// What each fixed rule is for, in words for people; the model gets the original text, shown when the row is opened.
const RULE_NOTES = {
  progress: () => t("提醒它在任务中途写一句进展，否则等待时卡片上看不到它做到哪了"),
  commands_only: () => t("提醒它不要用命令行看目录、读文件，否则这一轮会被中断"),
};
const RULE_WHEN = { always: () => t("每次任务"), read_only: () => t("仅只读权限时") };
const fixed = computed(() => Object.entries(ADAPTER_PROFILES).filter(([, profile]) => profile.rules)
  .flatMap(([adapter, profile]) => profile.rules.map(rule => ({ key: `${adapter}:${rule.id}`, software: profile.label,
    note: RULE_NOTES[rule.id]?.() || rule.id, when: RULE_WHEN[rule.when]?.() || rule.when, text: rule.text("codiscuss") }))));

async function save(rule, change) {
  pending.value[rule.id] = true;
  await save_host_rule(bridge, rule.id, change);
  delete pending.value[rule.id];
}
function start(rule) { editing.value = rule.id; draft.value = rule.text; }
function submit(rule) {
  const text = draft.value.trim();
  editing.value = "";
  if (text && text !== rule.text) save(rule, { text });
}
function menu(rule) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(rule) },
    { label: t("重置"), icon: "i-lucide-rotate-ccw", disabled: !rule.modified, onSelect: () => save(rule, null) },
    { label: t("另写一条"), icon: "i-lucide-plus", onSelect: () => emit("write", rule.model) }]];
}
const highlighted = ref("");
async function focus_rule(id) {
  if (!id) return;
  if (id.includes(":")) fixed_open.value = true;
  await nextTick();
  document.getElementById("experience-builtin-" + id)?.scrollIntoView({ block: "center" });
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
  emit("focused");
}
if (props.focus) focus_rule(props.focus);
</script>

<template>
  <section class="experience-section">
    <div class="experience-toolbar"><span class="experience-toolbar-note">{{ t("只在对应模型主持时生效") }}</span></div>
    <h2 class="experience-group-title">{{ t("主持规则") }}</h2>
    <ul class="experience-group">
      <li v-for="rule in rules" :id="'experience-builtin-' + rule.id" :key="rule.id" class="experience-row"
        :class="{ 'is-off': !rule.enabled, 'is-highlighted': highlighted === rule.id }" tabindex="-1">
        <form v-if="editing === rule.id" class="experience-editor" @submit.prevent="submit(rule)">
          <textarea v-model="draft" class="experience-field" rows="4" maxlength="4000" :aria-label="rule.label" />
          <div class="experience-actions">
            <UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!draft.trim() || draft.trim() === rule.text" />
            <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="editing = ''" />
          </div>
        </form>
        <template v-else>
          <div class="experience-row-main">
            <p class="experience-text">{{ rule.text }}</p>
            <p class="experience-tags">
              <span class="experience-tag">{{ t("{model} 主持时", { model: rule.label }) }}</span>
              <span v-if="in_use(rule)" class="experience-tag is-accent">{{ t("在用") }}</span>
              <span v-if="rule.modified" class="experience-tag">{{ t("已改") }}</span>
            </p>
          </div>
          <div class="experience-row-tools">
            <USwitch :model-value="rule.enabled" size="sm" :disabled="pending[rule.id]" :aria-label="rule.label" @update:model-value="save(rule, { enabled: $event })" />
            <UDropdownMenu :items="menu(rule)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
              <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[rule.id]" :aria-label="t('更多操作')" :title="t('更多操作')" />
            </UDropdownMenu>
          </div>
        </template>
      </li>
    </ul>
    <div class="experience-group">
      <button type="button" class="experience-row experience-fixed-head" :aria-expanded="fixed_open" @click="fixed_open = !fixed_open">
        <span>{{ t("固定规则 · 只读 {count} 条", { count: fixed.length }) }}</span>
        <UIcon name="i-lucide-chevron-down" class="experience-fixed-chevron" :class="{ 'is-up': fixed_open }" />
      </button>
      <template v-if="fixed_open">
        <div v-for="rule in fixed" :id="'experience-builtin-' + rule.key" :key="rule.key" class="experience-row" :class="{ 'is-highlighted': highlighted === rule.key }" tabindex="-1">
          <div class="experience-row-main">
            <button type="button" class="experience-text experience-fixed-note" :aria-expanded="Boolean(opened[rule.key])" @click="opened[rule.key] = !opened[rule.key]">{{ rule.note }}</button>
            <p class="experience-tags"><span class="experience-tag">{{ rule.software }}</span><span class="experience-tag">{{ rule.when }}</span></p>
            <p v-if="opened[rule.key]" class="experience-quote">{{ rule.text }}</p>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>
