<script>
// Last preview per target, kept across visits so the tab shows it at once and refreshes quietly.
const cache = new Map();
let last_options = null;
</script>

<script setup>
/**
 * 预览 tab of the experience page: pick a host on a model, or a platform's members, and see what this computer's prompt
 * settings give it, in the order the runner sends them. The text comes from the computer (`prompts.preview`), built by
 * the same code that delivers it, so it matches word for word. Each part says where it comes from and links to where
 * it is edited. Room-level parts (a room's host strategy, member card notes, workflows) are not part of this page.
 */
import { computed, inject, ref, watch } from "vue";
import { custom_host_rule_model } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { prompts } from "./system-prompts-store.js";

const props = defineProps({ entries: { type: Array, default: () => [] }, revision: { type: String, default: "" }, renderStrategy: Function, role: { type: String, default: "" } });
const emit = defineEmits(["go", "entry", "options"]);
const { bridge } = inject("discussion");
const FOLDED_LINES = 6;
const options = ref(last_options || []), target_key = ref(""), preview = ref(null), expanded = ref({}), sources_open = ref(false);

const key_of = target => target ? [target.role, target.platform || "", target.model || ""].join("|") : "";
const target_of = key => options.value.find(item => key_of(item) === key);
const option_label = item => item.role === "host" ? t("{model} 主持人", { model: item.label }) : t("{platform} 成员", { platform: item.label });
// Two choices instead of one long list: who (host or member), then which model or platform.
const ROLE_ITEMS = [{ value: "host", label: t("主持人") }, { value: "member", label: t("成员") }];
const role = computed({
  get: () => target_of(target_key.value)?.role || props.role || "host",
  set: value => { if (value !== role.value) target_key.value = key_of(options.value.find(item => item.role === value)) || target_key.value; },
});
const select_items = computed(() => options.value.filter(item => item.role === role.value).map(item => ({ value: key_of(item), label: item.label })));
let request = 0;
async function load(key = target_key.value) {
  const mine = ++request, target = target_of(key);
  if (cache.has(key)) preview.value = cache.get(key);
  try {
    const result = await bridge.read_prompt_preview(target ? { role: target.role, platform: target.platform, ...(target.model ? { model: target.model } : {}) } : undefined);
    if (mine !== request) return;
    options.value = last_options = result.options || [];
    emit("options", options.value);
    const wanted = !key && props.role ? (result.options || []).find(item => item.role === props.role) : null;
    const shown = key || key_of(wanted || result.target || result.default_target);
    // Opened for a role whose default is not what came back: read that one right away.
    if (wanted && key_of(wanted) !== key_of(result.target)) { target_key.value = shown; load(shown); return; }
    target_key.value = shown;
    cache.set(shown, result);
    preview.value = result;
  } catch (error) {
    if (!preview.value) bridge.notify("error", error.message);
  }
}
load();
watch(target_key, (key, before) => { if (before && key !== before) { expanded.value = {}; sources_open.value = false; load(key); } });
// Settings changed elsewhere on the page: read again so the preview follows.
watch(() => [JSON.stringify(prompts.value || {}), props.revision], () => load());

const segments = computed(() => preview.value?.segments || []);
const strategy_rules = computed(() => {
  const ids = segments.value.find(item => item.kind === "dispatch_strategy")?.locator?.experience_ids || [];
  return ids.map(id => props.entries.find(row => row.id === id)).filter(Boolean);
});
const folded = (segment, index) => !expanded.value[index] && segment.text.split("\n").length > FOLDED_LINES;
const editable_tag = segment => segment.editable;
function link(segment) {
  const locator = segment.locator || {};
  if (segment.kind === "program") return { label: t("成员"), go: { tab: "members", focus: "program" } };
  if (segment.kind === "platform") return { label: t("成员"), go: { tab: "members", focus: locator.platform } };
  if (segment.kind === "host_model_rule") return custom_host_rule_model(locator.model_rule_id || "")
    ? { label: t("主持人"), go: { tab: "host", focus: locator.model_rule_id } }
    : { label: t("内置"), go: { tab: "builtin", focus: locator.model_rule_id } };
  if (segment.kind === "fixed_rule") return { label: t("内置"), go: { tab: "builtin", focus: `${locator.adapter}:${locator.rule_id}` } };
  return null;
}
const target = computed(() => target_of(target_key.value));
function write_one() {
  const chosen = target.value;
  if (!chosen) return;
  emit("go", chosen.role === "host" ? { tab: "host", add: true } : { tab: "members", add: chosen.platform });
}
function strategy_click(event) {
  const id = event.target.closest?.("[data-entry]")?.dataset.entry;
  if (id) emit("entry", id);
}
</script>

<template>
  <section class="experience-section">
    <div class="experience-preview-pick">
      <USelect v-model="role" :items="ROLE_ITEMS" size="sm" class="experience-preview-role" :aria-label="t('身份')" />
      <USelect v-model="target_key" :items="select_items" size="sm" class="experience-preview-target" :aria-label="t('预览对象')"
        :content="{ align: 'end', sideOffset: 4, collisionPadding: 16 }" :ui="{ content: 'experience-select-menu', itemLabel: 'experience-select-label' }" />
    </div>
    <div v-if="preview && !segments.length" class="experience-group experience-empty-card is-first">
      <p>{{ t("还没有给{target}写过提示。", { target: target ? option_label(target) : "" }) }}</p>
      <UButton icon="i-lucide-plus" size="sm" variant="soft" :label="t('写一条')" @click="write_one" />
    </div>
    <article v-for="(segment, index) in segments" :key="segment.kind + index" class="experience-group experience-preview-part">
      <header class="experience-preview-head">
        <span class="experience-tag" :class="{ 'is-accent': editable_tag(segment) }">{{ segment.label }}</span>
        <button v-if="segment.kind === 'dispatch_strategy' && strategy_rules.length" type="button" class="experience-link" :aria-expanded="sources_open" @click="sources_open = !sources_open">{{ t("依据 {count} 条", { count: strategy_rules.length }) }}</button>
        <button v-else-if="link(segment)" type="button" class="experience-link" @click="emit('go', link(segment).go)">{{ link(segment).label }} ›</button>
      </header>
      <ul v-if="segment.kind === 'dispatch_strategy' && sources_open" class="experience-sources">
        <li v-for="row in strategy_rules" :key="row.id"><button type="button" class="experience-link" @click="emit('entry', row.id)">{{ row.text.split("\n")[0] }}</button></li>
      </ul>
      <div v-if="segment.kind === 'dispatch_strategy' && renderStrategy" class="markdown-body experience-organized" :class="{ 'is-folded': folded(segment, index) }" @click="strategy_click" v-html="renderStrategy(segment.text)" />
      <p v-else class="experience-text" :class="{ 'is-folded': folded(segment, index) }">{{ segment.text }}</p>
      <button v-if="folded(segment, index) || expanded[index]" type="button" class="experience-link" @click="expanded[index] = !expanded[index]">{{ expanded[index] ? t("收起") : t("展开") }}</button>
    </article>
    <p class="experience-meta">{{ t("房间里选的主持策略、成员卡片上的提示和工作流另算。") }}</p>
  </section>
</template>
