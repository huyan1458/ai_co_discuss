<script setup>
/**
 * 系统提示词: what the owner writes for every member this computer wakes and for each platform's members, kept in this
 * computer's launch-settings.json (`system_prompts`, user 2026-11-25). The runner puts them ahead of a member's own prompt
 * and sends them as its system prompt where the software allows, else with the first task of each session
 * (free_runner.mjs `expert_prompt_delivery`); manually started and external members get none. The account's own
 * CLAUDE.md / AGENTS.md stay untouched, so plain AI windows outside CoDiscuss are not affected.
 */
import { computed, inject, ref, watch } from "vue";
import MemberTextDialog from "./MemberTextDialog.vue";
import { ADAPTER_PROFILES, API_PROVIDERS, effective_host_model_rules } from "../runner/adapters/profiles.mjs";
import { MAX_EXPERT_PROMPT } from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

const { bridge } = inject("discussion");
const PROGRAM = "program", HOST = "host";
const prompts = ref({});
const loaded = ref(false), unavailable = ref(""), saving = ref(false);
const open = ref(false), editing = ref(""), draft = ref("");
const rule_overrides = ref({}), pending_rules = ref({});
const rule_id = ref(""), rule_draft = ref("");
const model_rules = computed(() => effective_host_model_rules(rule_overrides.value));
const active_rule = computed(() => model_rules.value.find((rule) => rule.id === rule_id.value));
const dialog_draft = computed({
  get: () => active_rule.value ? rule_draft.value : draft.value,
  set: (value) => { if (active_rule.value) rule_draft.value = value; else draft.value = value; },
});

const platform_label = (name) => name === "Custom" ? t("自定义 API") : bridge.platform_identity(name)?.label || name;
const rows = computed(() => [{ key: PROGRAM, label: t("所有成员"), text: prompts.value.program || "" },
  { key: HOST, label: t("主持人"), text: prompts.value.host || "" },
  ...Object.keys(API_PROVIDERS).map((name) => ({ key: name, label: platform_label(name), text: prompts.value.platforms?.[name] || "" }))]);
const blocked_reason = computed(() => unavailable.value
  ? t('系统提示词保存在这台电脑上，需要连接本机服务或已配对电脑：{value1}', { value1: unavailable.value })
  : !loaded.value ? t('读取中…') : "");
const current = computed(() => rows.value.find((row) => row.key === editing.value) || { label: "", text: "" });
const set_count = computed(() => rows.value.filter((row) => row.text).length);
// What each fixed rule is for, in words for people; the model gets the original text, shown folded below it.
const RULE_NOTES = {
  progress: () => t("提醒它在任务中途写一句进展，否则等待时卡片上看不到它做到哪了"),
  commands_only: () => t("提醒它不要用命令行看目录、读文件，否则这一轮会被中断"),
};
const RULE_WHEN = { always: () => t("每次任务"), read_only: () => t("仅只读权限时") };
// The rules the runner always adds for this platform's software; shown so the owner does not write them again.
const HOST_RULE_NOTES = {
  "neon-ui-delivery": () => t("同一席能实现和核验时一次交回。派前核对工具和成员，修复后验最终产物。同环境重试前先确认条件变了。"),
  "carbon-single-stage": () => t("每完成一阶段就汇报进展。用户提问或叫停时先回应，汇报先写结论和需要用户决定的事。"),
};
const fixed = computed(() => {
  if (editing.value === HOST) return null;
  const sections = Object.values(ADAPTER_PROFILES).filter((profile) => profile.platform === editing.value && profile.rules)
    .flatMap((profile) => profile.rules.map((rule) => ({
      label: t("{software}：{note}（{when}）", { software: profile.label, note: RULE_NOTES[rule.id]?.() || rule.id, when: RULE_WHEN[rule.when]?.() || rule.when }),
      text: rule.text("codiscuss") })));
  return sections.length ? { summary: t("程序固定附加的规则（只读）"), sections } : null;
});

async function load() {
  try {
    prompts.value = await bridge.read_system_prompts();
    rule_overrides.value = prompts.value.host_model_rules || {};
    loaded.value = true;
    unavailable.value = "";
  }
  catch (error) { unavailable.value = error.message; }
}
watch(open, (value) => { if (value && !loaded.value) load(); });

function edit(key) {
  rule_id.value = '';
  editing.value = key;
  draft.value = rows.value.find((row) => row.key === key)?.text || "";
}

function set_override(id, value) {
  const next = { ...rule_overrides.value };
  if (value) next[id] = value;
  else delete next[id];
  rule_overrides.value = next;
}

async function save_rule(id, change) {
  if (pending_rules.value[id]) return;
  const before = rule_overrides.value[id];
  set_override(id, change === null ? null : { ...before, ...change });
  pending_rules.value[id] = true;
  try {
    const saved = await bridge.save_system_prompts({ host_model_rules: { [id]: change } });
    set_override(id, saved.host_model_rules?.[id]);
    bridge.notify("info", t("主持模型规则已保存。"));
  } catch (error) {
    set_override(id, before);
    bridge.notify("error", error.message);
  } finally { delete pending_rules.value[id]; }
}

function edit_rule(rule) {
  rule_draft.value = rule.text;
  rule_id.value = rule.id;
}

function close_editor(value) {
  if (value) return;
  if (rule_id.value) rule_id.value = "";
  else editing.value = "";
}

/** Shown at once; a refusal puts the saved text back and says why. */
async function save() {
  if (active_rule.value) {
    const id = rule_id.value;
    rule_id.value = "";
    return save_rule(id, { text: rule_draft.value.trim() });
  }
  const key = editing.value, text = draft.value.trim(), before = prompts.value;
  editing.value = "";
  const layer = [PROGRAM, HOST].includes(key);
  const patch = layer ? { [key]: text } : { platforms: { [key]: text } };
  prompts.value = layer ? { ...before, [key]: text } : { ...before, platforms: { ...before.platforms, [key]: text } };
  saving.value = true;
  try { prompts.value = await bridge.save_system_prompts(patch); }
  catch (error) { prompts.value = before; bridge.notify("error", error.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <section class="channel-reading-setting">
    <UCollapsible v-model:open="open">
      <button type="button" class="prompts-header" :aria-expanded="open">
        <h3>{{ t('系统提示词') }}</h3><small>{{ t('发给本机唤醒的成员') }}</small>
        <span>{{ !loaded ? '' : set_count ? t('已设置 {count} 项', { count: set_count }) : t('未设置') }}</span><UIcon :name="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
      </button>
      <template #content>
        <div class="prompts-settings">
          <p v-if="unavailable" class="fine-print">{{ blocked_reason }}</p>
          <div v-for="row in rows" :key="row.key" class="prompts-row">
            <span>{{ row.label }}</span>
            <USkeleton v-if="!loaded && !unavailable" class="h-4 w-2/3" />
            <p v-else :class="{ 'is-empty': !row.text || unavailable }" :title="blocked_reason || row.text">{{ unavailable ? '—' : row.text ? row.text.replace(/\s+/g, ' ').trim() : t('未设置') }}</p>
            <UButton :label="t('编辑')" color="neutral" variant="ghost" size="xs" :disabled="Boolean(blocked_reason)" :title="blocked_reason || undefined" :aria-label="t('编辑 {value1} 的系统提示词', { value1: row.label })" @click="edit(row.key)" />
          </div>
        </div>
      </template>
    </UCollapsible>
    <MemberTextDialog :open="Boolean(editing)" v-model:draft="dialog_draft" :title="active_rule ? t('编辑 {model} 的主持规则', { model: active_rule.label }) : t('{value1} 的系统提示词', { value1: current.label })"
      :description="active_rule ? t('这段正文只在该模型担任普通房间主持人且规则启用时发送。') : editing === PROGRAM ? t('发给本机唤醒的所有成员，补充做法与偏好；不改变权限和技能规则。') : editing === HOST ? t('只发给当下的房间主持人，换了主持人跟着换；写你派活、选人的偏好，比如哪家额度多、谁擅长什么。主持人照你的明确要求也会更新这里。') : t('发给 {value1} 平台的所有成员，含本地软件、模型 API、预设与工作流里的专家。', { value1: current.label })"
      :label="active_rule ? t('主持规则正文') : t('{value1} 的系统提示词', { value1: current.label })" :max="MAX_EXPERT_PROMPT" :rows="8" :fixed="fixed"
      :note="active_rule && !rule_draft.trim() ? t('正文不能为空') : dialog_draft.trim() ? t('Ctrl + Enter 保存') : t('留空表示不使用')"
      :changed="active_rule ? Boolean(rule_draft.trim()) && rule_draft.trim() !== active_rule.text : draft.trim() !== current.text" :saving="saving"
      @update:open="close_editor" @save="save">
      <template #lead>
        <details v-if="editing === HOST" v-show="!active_rule" class="host-rules">
          <summary>{{ t('按主持模型生效的规则') }}</summary>
          <section v-for="rule in model_rules" :key="rule.id" class="host-rule" :data-rule="rule.id">
            <header><strong>{{ rule.label }}</strong><span>{{ !rule.enabled ? t('已关闭') : rule.modified ? t('已修改') : t('默认') }}</span></header>
            <p class="host-rule-note">{{ HOST_RULE_NOTES[rule.id]?.() }}</p>
            <p class="host-rule-text" tabindex="0">{{ rule.text }}</p>
            <div class="host-rule-actions">
              <USwitch :model-value="rule.enabled" :aria-label="t('启用 {model} 的主持规则', { model: rule.label })" :disabled="Boolean(pending_rules[rule.id])" @update:model-value="(enabled) => save_rule(rule.id, { enabled })" />
              <UButton type="button" color="neutral" variant="ghost" size="xs" :label="t('编辑正文')" :disabled="Boolean(pending_rules[rule.id])" @click="edit_rule(rule)" />
              <UButton type="button" color="neutral" variant="ghost" size="xs" :label="t('恢复默认')" :disabled="Boolean(pending_rules[rule.id]) || (rule.enabled && !rule.modified)" @click="save_rule(rule.id, null)" />
            </div>
          </section>
        </details>
      </template>
    </MemberTextDialog>
  </section>
</template>

<style scoped>
.prompts-header { display: flex; width: 100%; align-items: baseline; gap: 8px; padding: 0; border: 0; background: none; color: inherit; cursor: pointer; text-align: left; }
.prompts-header h3 { flex-shrink: 0; margin: 0; white-space: nowrap; }
.prompts-header small { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.prompts-header span { min-width: 0; margin-left: auto; overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 480px) { .prompts-header small { display: none; } }
.prompts-header > :last-child { align-self: center; color: var(--ui-text-dimmed); }
/* The 62px header already leaves room below its title, so the list needs no top padding (and no negative top margin, which UCollapsible's overflow-hidden animation clips) and keeps the space at its end instead. */
.prompts-settings { display: grid; gap: 6px; padding-bottom: 14px; }
.prompts-settings .fine-print { margin: 0 0 4px; }
.prompts-row { display: grid; grid-template-columns: 72px minmax(0, 1fr) auto; align-items: center; gap: 10px; color: var(--ui-text-dimmed); font-size: 12px; }
.prompts-row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prompts-row p { margin: 0; overflow: hidden; color: var(--ui-text); text-overflow: ellipsis; white-space: nowrap; }
.prompts-row p.is-empty { color: var(--ui-text-dimmed); }
.host-rules { border: 1px solid var(--ui-border); border-radius: 6px; font-size: 12px; }
.host-rules > summary { padding: 7px 10px; cursor: pointer; }
.host-rule { display: grid; gap: 4px; padding: 7px 10px; border-top: 1px solid var(--ui-border); }
.host-rule header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.host-rule header span, .host-rule-note { color: var(--ui-text-dimmed); }
.host-rule-note, .host-rule-text { margin: 0; line-height: 1.4; }
.host-rule-text { height: 2.8em; overflow-y: auto; scrollbar-gutter: stable; white-space: pre-wrap; overflow-wrap: anywhere; }
.host-rule-actions { display: grid; grid-template-columns: 38px max-content max-content; align-items: center; justify-items: start; gap: 8px; }
</style>
