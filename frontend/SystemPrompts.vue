<script>
// Last list read in this page: the settings dialog remounts this section each time it opens, so it shows this at once
// and refreshes quietly instead of showing placeholders again.
let cached_prompts = null;
</script>

<script setup>
/**
 * 系统提示词: what the owner writes for every member this computer wakes and for each platform's members, kept in this
 * computer's launch-settings.json (`system_prompts`, user 2026-11-25). The runner puts them ahead of a member's own prompt
 * and sends them as its system prompt where the software allows, else with the first task of each session
 * (free_runner.mjs `expert_prompt_delivery`); manually started and external members get none. The account's own
 * CLAUDE.md / AGENTS.md stay untouched, so plain AI windows outside CoDiscuss are not affected.
 */
import { computed, inject, nextTick, ref, watch } from "vue";
import MemberTextDialog from "./MemberTextDialog.vue";
import { ADAPTER_PROFILES, API_PROVIDERS, custom_host_rule_model, effective_host_model_rules, host_model_rule_id } from "../runner/adapters/profiles.mjs";
import { MAX_EXPERT_PROMPT } from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

const { view, bridge } = inject("discussion");
const PROGRAM = "program", HOST = "host", ADD = "add";
const prompts = ref(cached_prompts || {});
const loaded = ref(Boolean(cached_prompts)), unavailable = ref(""), saving = ref(false);
const open = ref(false), editing = ref(""), draft = ref("");
const rule_overrides = ref(cached_prompts?.host_model_rules || {}), pending_rules = ref({});
const tab = ref(HOST), host_drafts = ref({}), platform = ref(""), model = ref("");
const tab_strip = ref(null);
watch(tab, async () => {
  await nextTick();
  tab_strip.value?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
});
let write_version = 0;
const model_rules = computed(() => effective_host_model_rules(rule_overrides.value));
const active_rule = computed(() => model_rules.value.find(rule => rule.id === tab.value));
const host_draft = computed({
  get: () => host_drafts.value[tab.value] ?? saved_text(tab.value),
  set: value => { host_drafts.value[tab.value] = value; },
});
const platforms = computed(() => Object.keys(view.value.launch.profiles)
  .filter(name => Object.hasOwn(API_PROVIDERS, name) && bridge.platform_configured(name)
    && bridge.launch_model_state(name, view.value.launch).supported)
  .map(name => ({ value: name, label: platform_label(name) })));
const catalog = computed(() => platform.value ? bridge.launch_model_state(platform.value, view.value.launch) : null);
const model_items = computed(() => {
  const used = new Set(model_rules.value.map(rule => host_model_rule_id(rule.model)));
  return (catalog.value?.items || []).filter(item => {
    const id = host_model_rule_id(item.value);
    if (item.disabled || item.value === "__default__" || used.has(id) || !custom_host_rule_model(id)) return false;
    used.add(id);
    return true;
  });
});
function saved_text(id) {
  return id === HOST ? prompts.value.host || "" : model_rules.value.find(rule => rule.id === id)?.text || "";
}
// Tabs holding edits not yet saved; marked on the tab so switching away does not hide them.
const dirty_tabs = computed(() => new Set(Object.entries(host_drafts.value)
  .filter(([id, text]) => id !== ADD && text.trim() !== saved_text(id)).map(([id]) => id)));
const can_add = computed(() => model_items.value.some(item => item.value === model.value));
const host_changed = computed(() => tab.value === ADD ? can_add.value
  : tab.value === HOST ? host_draft.value.trim() !== (prompts.value.host || "")
    : active_rule.value && (active_rule.value.custom || Boolean(host_draft.value.trim()))
      && host_draft.value.trim() !== active_rule.value.text);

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
const fixed = computed(() => {
  if (editing.value === HOST) return null;
  const sections = Object.values(ADAPTER_PROFILES).filter((profile) => profile.platform === editing.value && profile.rules)
    .flatMap((profile) => profile.rules.map((rule) => ({
      label: t("{software}：{note}（{when}）", { software: profile.label, note: RULE_NOTES[rule.id]?.() || rule.id, when: RULE_WHEN[rule.when]?.() || rule.when }),
      text: rule.text("codiscuss") })));
  return sections.length ? { summary: t("程序固定附加的规则（只读）"), sections } : null;
});

function remember(value) {
  prompts.value = value;
  cached_prompts = value;
}

/** Read as soon as settings open, not on expanding; a failed refresh keeps what is already shown. */
async function load() {
  const version = write_version;
  try {
    const saved = await bridge.read_system_prompts();
    if (version !== write_version) return;
    remember(saved);
    rule_overrides.value = prompts.value.host_model_rules || {};
    loaded.value = true;
    unavailable.value = "";
  }
  catch (error) { if (!loaded.value) unavailable.value = error.message; }
}
load();

function open_experience() { document.dispatchEvent(new CustomEvent("discuss:experience")); }
function edit(key) {
  tab.value = HOST;
  host_drafts.value = {};
  platform.value = "";
  model.value = "";
  editing.value = key;
  draft.value = rows.value.find((row) => row.key === key)?.text || "";
}

function set_override(id, value) {
  const next = { ...rule_overrides.value };
  if (value) next[id] = value;
  else delete next[id];
  rule_overrides.value = next;
}

async function save_rule(id, change, selected = tab.value) {
  if (pending_rules.value[id]) return;
  write_version++;
  const before = rule_overrides.value[id];
  const { create, ...fields } = change || {};
  set_override(id, change === null ? null : { ...before, ...fields });
  pending_rules.value[id] = true;
  tab.value = selected;
  try {
    const saved = await bridge.save_system_prompts({ host_model_rules: { [id]: change } });
    set_override(id, saved.host_model_rules?.[id]);
    const confirmed = { ...prompts.value.host_model_rules };
    if (saved.host_model_rules?.[id]) confirmed[id] = saved.host_model_rules[id];
    else delete confirmed[id];
    remember({ ...prompts.value, host_model_rules: confirmed });
    bridge.notify("info", t("主持模型规则已保存。"));
    return true;
  } catch (error) {
    set_override(id, before);
    bridge.notify("error", error.message);
    return false;
  } finally { delete pending_rules.value[id]; }
}

function select_platform(name) {
  platform.value = name;
  model.value = "";
  bridge.load_launch_models(name, Boolean(view.value.launch.profiles[name]?.api_key_ref));
}

/** One step: the chosen model and the text written below it are saved together and open as the model's tab. */
async function add_rule() {
  const id = host_model_rule_id(model.value), text = (host_drafts.value[ADD] || "").trim();
  const saved = await save_rule(id, { create: true, text }, id);
  if (saved) {
    delete host_drafts.value[ADD];
    platform.value = "";
    model.value = "";
  } else if (tab.value === id) tab.value = ADD;
}

async function remove_or_reset(rule) {
  const selected = rule.custom ? HOST : rule.id;
  const before = host_drafts.value[rule.id];
  delete host_drafts.value[rule.id];
  if (await save_rule(rule.id, null, selected)) return;
  if (before !== undefined) host_drafts.value[rule.id] ??= before;
  if (tab.value === selected) tab.value = rule.id;
}

function close_editor(value) {
  if (!value) editing.value = "";
}

async function save_host_tab() {
  if (tab.value === ADD) return add_rule();
  const id = tab.value, original = host_draft.value, text = original.trim();
  delete host_drafts.value[id];
  const saved = id === HOST ? await save_prompt(HOST, text) : await save_rule(id, { text });
  if (!saved && editing.value === HOST) host_drafts.value[id] ??= original;
}

/** Shown at once; a refusal puts the saved text back and says why. */
async function save_prompt(key, text) {
  write_version++;
  const layer = [PROGRAM, HOST].includes(key);
  const before = layer ? prompts.value[key] : prompts.value.platforms?.[key];
  const patch = layer ? { [key]: text } : { platforms: { [key]: text } };
  const update = (value) => remember(layer ? { ...prompts.value, [key]: value }
    : { ...prompts.value, platforms: { ...prompts.value.platforms, [key]: value } });
  update(text);
  saving.value = true;
  try {
    const saved = await bridge.save_system_prompts(patch);
    update(layer ? saved[key] : saved.platforms?.[key]);
    return true;
  } catch (error) {
    update(before);
    bridge.notify("error", error.message);
    return false;
  } finally { saving.value = false; }
}

function save() {
  const key = editing.value;
  if (key === HOST) return save_host_tab();
  editing.value = "";
  return save_prompt(key, draft.value.trim());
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
            <UButton v-if="row.key === HOST" :label="t('主持模型规则')" color="neutral" variant="ghost" size="xs" @click="edit(HOST); tab = model_rules[0]?.id || ADD" />
            <UButton :label="row.key === HOST ? t('经验') : t('编辑')" color="neutral" variant="ghost" size="xs" :disabled="Boolean(blocked_reason)" :title="blocked_reason || undefined" :aria-label="t('编辑 {value1} 的系统提示词', { value1: row.label })" @click="row.key === HOST ? open_experience() : edit(row.key)" />
          </div>
        </div>
      </template>
    </UCollapsible>
    <MemberTextDialog v-if="editing === HOST" :open="true" :title="t('{value1} 的系统提示词', { value1: current.label })"
      :label="t('主持规则正文')" :max="MAX_EXPERT_PROMPT" :changed="Boolean(host_changed)"
      :saving="tab === HOST ? saving : Boolean(pending_rules[tab])" @update:open="close_editor" @save="save">
      <template #lead>
        <div ref="tab_strip" class="host-tabs" role="group" :aria-label="t('主持模型规则')">
          <UButton type="button" color="neutral" variant="ghost" size="sm" :class="{ 'is-dirty': dirty_tabs.has(HOST) }"
            :aria-pressed="tab === HOST" :label="t('通用')" @click="open_experience()" />
          <UButton v-for="rule in model_rules" :key="rule.id" type="button" color="neutral" variant="ghost" size="sm"
            :class="{ 'is-off': !rule.enabled, 'is-dirty': dirty_tabs.has(rule.id) }" :aria-pressed="tab === rule.id"
            :label="rule.label" :title="rule.enabled ? undefined : t('已关闭')" @click="tab = rule.id" />
          <UButton type="button" icon="i-lucide-plus" color="neutral" variant="ghost" size="sm"
            :aria-pressed="tab === ADD" :label="t('添加')" @click="tab = ADD" />
        </div>
      </template>
      <template #editor="{ save: submit }">
        <div class="host-pane">
          <div class="host-head">
            <template v-if="active_rule">
              <USwitch :model-value="active_rule.enabled" :label="t('启用')" :disabled="Boolean(pending_rules[tab])"
                @update:model-value="(enabled) => save_rule(tab, { enabled })" />
              <p>{{ active_rule.enabled ? t('只在 {model} 担任主持人时发送，与“通用”一起生效。', { model: active_rule.label }) : t('已关闭：{model} 担任主持人时不发送这段。', { model: active_rule.label }) }}</p>
              <UButton type="button" :color="active_rule.custom ? 'error' : 'neutral'" variant="ghost" size="sm" :label="active_rule.custom ? t('删除') : t('恢复默认')"
                :disabled="Boolean(pending_rules[tab]) || (!active_rule.custom && active_rule.enabled && !active_rule.modified && host_drafts[tab] === undefined)"
                @click="remove_or_reset(active_rule)" />
            </template>
            <p v-else-if="tab === ADD">{{ t('选好平台和模型，写下只对这个模型生效的主持规则，保存后出现在上方标签里。') }}</p>
            <p v-else>{{ t('只发给当下的房间主持人，换了主持人跟着换；写你派活、选人的偏好，比如哪家额度多、谁擅长什么。主持人照你的明确要求也会更新这里。') }}</p>
          </div>
          <div v-if="tab === ADD" class="host-picker">
            <USelect :model-value="platform || undefined" :items="platforms" :placeholder="t('选择平台')" :aria-label="t('平台')"
              class="w-full" @update:model-value="select_platform" />
            <USelect v-model="model" :items="model_items" :placeholder="platform && !model_items.length && !catalog?.loading ? catalog?.error || t('没有可添加的模型') : t('选择模型')"
              :aria-label="t('模型')" :disabled="!platform || (!catalog?.loading && !model_items.length)" :loading="catalog?.loading" class="w-full" />
          </div>
          <UTextarea v-model="host_draft" :maxlength="MAX_EXPERT_PROMPT" class="host-text" :class="{ 'is-off': active_rule && !active_rule.enabled }"
            :disabled="tab === ADD && !can_add" :placeholder="tab === ADD ? t('选好模型后在这里写正文') : undefined"
            :aria-label="active_rule || tab === ADD ? t('主持规则正文') : t('{value1} 的系统提示词', { value1: current.label })"
            @keydown.enter.ctrl.prevent="submit" @keydown.enter.meta.prevent="submit" />
          <div class="host-text-meta">
            <span>{{ active_rule && !active_rule.custom && !host_draft.trim() ? t('正文不能为空') : host_draft.trim() ? t('Ctrl + Enter 保存') : t('留空表示不使用') }}</span>
            <span>{{ host_draft.length }} / {{ MAX_EXPERT_PROMPT }}</span>
          </div>
        </div>
      </template>
    </MemberTextDialog>
    <MemberTextDialog v-else :open="Boolean(editing)" v-model:draft="draft" :title="t('{value1} 的系统提示词', { value1: current.label })"
      :description="editing === PROGRAM ? t('发给本机唤醒的所有成员，补充做法与偏好；不改变权限和技能规则。') : t('发给 {value1} 平台的所有成员，含本地软件、模型 API、预设与工作流里的专家。', { value1: current.label })"
      :label="t('{value1} 的系统提示词', { value1: current.label })" :max="MAX_EXPERT_PROMPT" :rows="8" :fixed="fixed"
      :note="draft.trim() ? t('Ctrl + Enter 保存') : t('留空表示不使用')"
      :changed="draft.trim() !== current.text" :saving="saving" @update:open="close_editor" @save="save" />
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
.host-tabs { display: flex; align-items: flex-end; gap: 2px; height: 42px; overflow-x: auto; padding: 2px 2px 0; border-bottom: 1px solid var(--ui-border); scrollbar-width: thin; }
.host-tabs > button { position: relative; flex: none; border-radius: 0; white-space: nowrap; color: var(--ui-text-muted); }
.host-tabs > button[aria-pressed="true"] { color: var(--channel-accent); background: none; box-shadow: inset 0 -2px var(--channel-accent); }
.host-tabs > button.is-off { text-decoration: line-through; opacity: .55; }
.host-tabs > button.is-dirty::after { content: ""; position: absolute; top: 5px; right: 2px; width: 6px; height: 6px; border-radius: 50%; background: var(--channel-accent); }
.host-pane { display: flex; flex-direction: column; gap: 8px; height: clamp(220px, 42dvh, 410px); }
.host-head { display: flex; align-items: center; gap: 12px; min-height: 36px; font-size: 12px; color: var(--ui-text-muted); }
.host-head p { flex: 1; min-width: 0; margin: 0; line-height: 1.45; }
.host-head > button { flex: none; }
/* Narrow screens wrap the General description to three lines; every tab reserves them so the text box never moves. */
@media (max-width: 480px) { .host-head { min-height: 54px; } }
.host-picker { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.host-text { display: flex; flex: 1; min-height: 0; }
.host-text :deep(textarea) { flex: 1; width: 100%; height: 100%; resize: none; }
.host-text.is-off :deep(textarea) { color: var(--ui-text-dimmed); }
.host-text-meta { display: flex; justify-content: space-between; gap: 8px; color: var(--ui-text-dimmed); font-size: 11px; }
.host-text-meta span:last-child { flex-shrink: 0; font-variant-numeric: tabular-nums; }
</style>
