<script>
const environment_cache = new Map();
let catalog_cache;
</script>
<script setup>
/**
 * The skills of one account, and for a hosted account with its own Windows user its whole AI environment: one skills
 * folder and one system prompt shared by Claude Code, Codex and Antigravity (laid out like the owner's).
 *
 * Lists every installed skill with where it came from (room skills, the library, added by the account), installs library
 * skills and removes them, and opens the library itself. `account` is "" for the owner, whose own folder is read; the
 * owner's room skills come from setup and its prompt is its own file, so neither is set up or edited here.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import { official_skill_selection } from './skill_selection.mjs';
import SkillLibrary from "./SkillLibrary.vue";
import { locale, t } from '../i18n.js';

const props = defineProps({ account: { type: String, required: true } });
const { reload, notify, refreshed } = inject("panel");
const env = ref(null), library = ref([]), official = ref([]), search = ref(""), loading = ref(false);
const busy = ref(""), pending = ref(new Map()), prompt = ref(""), prompt_open = ref(false), library_open = ref(false);
const owner = computed(() => !props.account);
const base = computed(() => (owner.value ? "owner/env" : `accounts/${props.account}/env`));
let load_version = 0;
async function load() {
  const target = base.value, version = ++load_version;
  loading.value = true;
  try {
    const [status, skills, shipped] = await Promise.all([call(target), call("skill-library"), call(`official-skills?lang=${locale}`)]);
    if (version !== load_version || target !== base.value) return;
    if (!env.value || env.value.error || prompt.value === env.value.prompt) prompt.value = status.prompt;
    env.value = status; library.value = skills; official.value = shipped;
    environment_cache.set(target, { status });
    catalog_cache = { skills, shipped };
  } catch (failure) {
    if (version === load_version && target === base.value && (!env.value || env.value.error)) env.value = { error: failure.message };
  } finally { if (version === load_version && target === base.value) loading.value = false; }
}
function open_account() {
  selected.value = new Set();
  const cached = environment_cache.get(base.value);
  env.value = cached?.status || null;
  if (catalog_cache) {
    library.value = catalog_cache.skills;
    official.value = catalog_cache.shipped;
  }
  prompt.value = cached?.status?.prompt || "";
  load();
}
onMounted(open_account);
watch(refreshed, load);
watch(() => props.account, open_account);
/** Where an installed skill came from, and whether it can be removed here (room skills stay; the owner's own too). */
function source(skill) {
  if (skill.discussion) return { label: t('共议内置'), tag: "is-blue", removable: false };
  if (skill.official) return { label: t('官方随包'), tag: "is-blue", removable: true };
  if (skill.library) return { label: t('技能库'), tag: "is-green", removable: true };
  return { label: owner.value ? t('手动安装') : t('账号自行安装'), tag: "is-gray", removable: !owner.value };
}
const skill_key = name => name.toLowerCase();
const operation_key = name => `${base.value}/${skill_key(name)}`;
function with_skill(skills, name, replacement) {
  const rest = skills.filter(skill => skill_key(skill.name) !== skill_key(name));
  return replacement ? [...rest, replacement] : rest;
}
const installed = computed(() => {
  let skills = env.value?.skills || [];
  for (const { target, name, replacement } of pending.value.values()) {
    if (target === base.value) skills = with_skill(skills, name, replacement);
  }
  return [...skills].sort((left, right) => Number(right.discussion) - Number(left.discussion) || left.name.localeCompare(right.name));
});
const by_name = computed(() => new Map(installed.value.map(skill => [skill_key(skill.name), skill])));
const official_by_name = computed(() => new Map(official.value.map(skill => [skill_key(skill.name), skill])));
const installed_skill = name => by_name.value.get(skill_key(name));
const official_skill = name => official_by_name.value.get(skill_key(name));
const replacing = name => Boolean(installed_skill(name) && !installed_skill(name).official);
const description = skill => (skill.official && official_skill(skill.name)?.description) || skill.description;
const available = computed(() => library.value.filter(skill => {
  const current = installed_skill(skill.name);
  return !current?.library && !current?.discussion;
}));
const selected = ref(new Set());
const eligible = skill => Boolean(env.value && !env.value.error) && !pending.value.has(operation_key(skill.name))
  && (!installed_skill(skill.name)?.official || installed_skill(skill.name)?.outdated);
const selection = computed(() => official_skill_selection(official.value, search.value, selected.value, eligible));
function select_skills(skills, checked) {
  for (const skill of skills) {
    if (checked) selected.value.add(skill.name);
    else selected.value.delete(skill.name);
  }
}
// A short installed list starts open so its names show at once; a long one (the owner's often holds dozens) starts
// folded with a count per source. Once the owner toggles it, that choice stays.
const INSTALLED_OPEN_MAX = 12;
const installed_toggled = ref(null);
const installed_open = computed({
  get: () => installed_toggled.value ?? installed.value.length <= INSTALLED_OPEN_MAX,
  set: (value) => { installed_toggled.value = value; },
});
const summary = computed(() => {
  const counts = new Map();
  for (const skill of installed.value) counts.set(source(skill).label, (counts.get(source(skill).label) || 0) + 1);
  return [...counts].map(([label, count]) => `${label} ${count}`).join(" · ");
});
// Shown on the folded row too, so a newer shipped version is noticed without opening the list.
const outdated = computed(() => installed.value.filter(skill => skill.outdated));
/** The state tag of a shipped skill in the official list, or null while it is not installed. */
function state_tag(skill) {
  const current = installed_skill(skill.name);
  if (current?.outdated) return { label: t('可更新'), tag: 'is-blue' };
  if (current?.modified) return { label: t('已本地修改'), tag: 'is-amber' };
  if (current?.official) return { label: t('已安装'), tag: 'is-green' };
  return replacing(skill.name) ? { label: t('同名技能已存在'), tag: 'is-gray' } : null;
}
const official_installed = computed(() => official.value.filter(skill => installed_skill(skill.name)?.official).length);
const layout_ok = computed(() => env.value?.layout && Object.values(env.value.layout).every(Boolean));

async function init() {
  busy.value = "init";
  try { await call(`${base.value}/init`, {}); notify("info", t('AI 环境已初始化')); await load(); reload(); }
  catch (failure) { notify("error", failure.message); }
  finally { busy.value = ""; }
}

/** Keep independent skill changes interactive, and roll back only the item that failed. */
async function change(skills, origin) {
  const target = base.value;
  const changes = skills.filter(skill => !pending.value.has(operation_key(skill.name))).map(skill => ({
    target, key: operation_key(skill.name), name: skill.name,
    replacement: origin ? { ...skill, official: origin === 'official', library: origin === 'library', outdated: false, modified: false } : null,
  }));
  if (!changes.length) return;
  const names = changes.map(item => item.name);
  // Never replace or remove a local edit silently: the copy is backed up, but the owner confirms first.
  const edited = names.filter(name => installed_skill(name)?.modified).join(', ');
  if (edited && !window.confirm(origin ? t('{value1} 有本地修改，更新会替换为随包版本，原副本先备份到该账号服务目录的 backups/skills/。继续吗？', { value1: edited })
    : t('{value1} 有本地修改，移除前会备份到该账号服务目录的 backups/skills/。继续吗？', { value1: edited }))) return;
  const update = origin === 'official' && names.every(name => installed_skill(name)?.outdated);
  for (const item of changes) pending.value.set(item.key, item);
  try {
    const result = await call(`${target}/skills`, origin ? { install: names, source: origin } : { remove: names });
    const cached = environment_cache.get(target);
    if (cached) {
      let current = cached.status.skills;
      for (const { name, replacement } of changes) current = with_skill(current, name, replacement);
      cached.status = { ...cached.status, skills: current };
      if (target === base.value) env.value = cached.status;
    }
    if (target === base.value && origin === 'official') select_skills(skills, false);
    const name = names.join(', ');
    notify("info", update ? t('已更新技能 {value1}', { value1: name })
      : origin ? t('已安装技能 {value1}', { value1: name }) : t('已移除技能 {value1}', { value1: name }));
    for (const backup of result?.backups || []) notify("info", t('{name} 的原副本已备份到 {path}', backup));
  } catch (failure) { notify("error", failure.message); }
  finally {
    for (const item of changes) pending.value.delete(item.key);
    if (target === base.value) load();
  }
}
async function save_prompt() {
  busy.value = "prompt";
  try { await call(`${base.value}/prompt`, { text: prompt.value }); notify("info", t('系统提示词已保存，下次唤醒成员起生效')); await load(); }
  catch (failure) { notify("error", failure.message); }
  finally { busy.value = ""; }
}

function close_library() { library_open.value = false; load(); }
</script>

<template>
  <div class="env">
    <div class="env-head">
      <span>{{ t('技能') }} <small>{{ owner ? t('~\\.agents\\skills，由 Claude Code、Codex、Antigravity 共用') : t('由 Claude Code、Codex、Antigravity 共用') }}</small></span>
      <span class="env-tools">
        <button type="button" class="panel-button is-outline is-small" @click="library_open = true"><UIcon name="i-lucide-library" />{{ t('管理技能库') }}</button>
        <button type="button" class="panel-icon-button" :class="{ 'is-spinning': loading }" :disabled="loading" :title="t('重新读取')" :aria-label="t('重新读取')" @click="load"><UIcon name="i-lucide-refresh-cw" /></button>
      </span>
    </div>

    <p v-if="env?.error" class="panel-note is-amber"><UIcon name="i-lucide-circle-alert" />{{ env.error }}</p>
    <template v-else>
      <div v-if="!owner" class="env-line">
        <UIcon :name="layout_ok ? 'i-lucide-circle-check' : 'i-lucide-circle-dashed'" :class="layout_ok ? 'is-ok' : 'is-warn'" />
        <div class="env-text"><strong>{{ layout_ok ? t('AI 环境已初始化') : t('AI 环境未初始化') }}</strong>
          <small>{{ layout_ok ? t('已安装共议内置技能、系统提示词与随包工作流') : t('初始化将安装共议内置技能、系统提示词与随包工作流') }}</small></div>
        <button type="button" class="panel-button is-small" :class="layout_ok ? 'is-outline' : 'is-primary'" :disabled="!env || Boolean(busy)" @click="init">
          <UIcon :name="busy === 'init' ? 'i-lucide-loader' : 'i-lucide-wand-sparkles'" :class="{ 'animate-spin': busy === 'init' }" />{{ layout_ok ? t('重新初始化') : t('初始化') }}</button>
      </div>

      <div class="env-block">
        <div class="env-row">
          <button type="button" class="env-toggle" :disabled="!installed.length" @click="installed_open = !installed_open">
            <strong>{{ t('已安装（{value1}）', { value1: installed.length }) }}</strong><small>{{ installed.length ? summary : t('暂无已安装技能') }}</small>
            <span v-if="outdated.length" class="panel-tag is-blue">{{ t('{value1} 个可更新', { value1: outdated.length }) }}</span>
            <span v-else-if="env && installed.some(skill => skill.discussion || skill.official)" class="panel-tag is-green"
              :title="t('共议内置技能随共议更新自动同步；官方随包技能有新版时这里显示可更新。技能库与手动安装的技能不检查版本。')">{{ t('随包技能均为最新') }}</span>
            <UIcon v-if="installed.length" :name="installed_open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" /></button>
          <button v-if="outdated.length" type="button" class="panel-button is-outline is-small" :disabled="outdated.every(skill => pending.has(operation_key(skill.name)))"
            @click="change(outdated.map(skill => official_skill(skill.name) || skill), 'official')">{{ t('全部更新') }}</button>
        </div>
        <div v-for="skill in installed_open ? installed : []" :key="skill.name" class="env-skill">
          <span><b>{{ skill.name }}</b><em :class="source(skill).tag">{{ source(skill).label }}</em><em v-if="skill.modified" class="is-amber">{{ t('已本地修改') }}</em><small :title="description(skill)">{{ description(skill) || t('（SKILL.md 没写描述）') }}</small></span>
          <button v-if="skill.outdated" type="button" class="panel-button is-outline is-small" :disabled="pending.has(operation_key(skill.name))" @click="change([official_skill(skill.name) || skill], 'official')">{{ t('更新') }}</button>
          <button v-if="source(skill).removable" type="button" class="panel-button is-plain is-small" :disabled="pending.has(operation_key(skill.name))" @click="change([skill])">{{ t('移除') }}</button>
        </div>
      </div>

      <div v-if="available.length" class="env-block">
        <strong>{{ t('可从技能库安装') }}</strong>
        <div v-for="skill in available" :key="skill.name" class="env-skill">
          <span><b>{{ skill.name }}</b><small :title="skill.description">{{ skill.description || t('（SKILL.md 没写描述）') }}</small></span>
          <button type="button" class="panel-button is-outline is-small" :disabled="pending.has(operation_key(skill.name))" @click="change([skill], 'library')">
            <UIcon name="i-lucide-plus" />{{ t('安装') }}</button>
        </div>
      </div>
      <div class="env-block">
        <div class="env-heading"><strong>{{ t('官方随包技能') }}</strong>
          <small v-if="official.length">{{ t('已安装 {installed} / {total}', { installed: official_installed, total: official.length }) }}</small></div>
        <input v-model="search" :disabled="!env && !catalog_cache" class="panel-input" type="search" :placeholder="t('搜索技能名称或描述')" :aria-label="t('搜索技能名称或描述')" />
        <div v-if="!env && !catalog_cache" role="status" :aria-label="t('读取中…')">
          <USkeleton class="env-skeleton h-5 w-20 bg-accented" /><div class="env-skill"><USkeleton class="env-skeleton h-7 w-40 bg-accented" /></div>
        </div>
        <p v-else-if="!selection.groups.length" class="env-empty">{{ t('没有匹配的官方随包技能') }}</p>
        <div v-for="group in selection.groups" :key="group.key">
          <label class="env-group"><input type="checkbox" :checked="group.all" :indeterminate="group.partial" :disabled="!group.choices.length"
            @change="select_skills(group.choices, $event.target.checked)" /> <strong>{{ group.label }}</strong></label>
          <label v-for="skill in group.skills" :key="skill.name" class="env-skill env-official">
            <input type="checkbox" :disabled="!eligible(skill)" :checked="selected.has(skill.name) && eligible(skill)"
              @change="select_skills([skill], $event.target.checked)" />
            <span><b>{{ skill.label }}</b><small :title="skill.description">{{ skill.name }} · {{ skill.description }}</small>
              <small v-if="replacing(skill.name)" class="env-backup-note">{{ t('内容不同时，替换前会自动备份已安装的副本') }}</small></span>
            <em v-if="state_tag(skill)" :class="state_tag(skill).tag">{{ state_tag(skill).label }}</em>
          </label>
        </div>
        <div class="env-actions"><button type="button" class="panel-button is-primary is-small" :disabled="!selection.picked.length"
          @click="change(selection.picked, 'official')">{{ t('安装所选技能（{count}）', { count: selection.picked.length }) }}</button></div>
      </div>
      <div v-if="!owner" class="env-block">
        <button type="button" class="env-toggle" :disabled="!env" @click="prompt_open = !prompt_open">
          <strong>{{ t('系统提示词') }}</strong><small>{{ t('发给该账号由共议唤醒的所有成员，不写入 CLAUDE.md、AGENTS.md') }}</small>
          <UIcon :name="prompt_open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" /></button>
        <template v-if="prompt_open">
          <textarea v-model="prompt" class="panel-input env-prompt" spellcheck="false" />
          <div class="env-actions">
            <button type="button" class="panel-button is-primary is-small" :disabled="prompt === env?.prompt || Boolean(busy)" @click="save_prompt">
              <UIcon v-if="busy === 'prompt'" name="i-lucide-loader" class="animate-spin" />{{ t('保存') }}</button>
          </div>
        </template>
      </div>
    </template>
  </div>

  <UModal :open="library_open" :title="t('技能库')" :description="t('集中存放导入的技能，可在各账号的技能分区中安装。')" :ui="{ content: 'max-w-3xl' }" @update:open="(open) => !open && close_library()">
    <template #body><SkillLibrary /></template>
  </UModal>
</template>

<style scoped>
.env-group { display: flex; align-items: center; gap: 8px; }
:global(html[data-motion="off"]) .env-skeleton { animation: none; }
.env { display: flex; flex-direction: column; gap: 4px; }
.env-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--panel-muted); font-size: 13px; font-weight: 500; }
.env-head > span:first-child { min-width: 0; }
.env-head small { margin-left: 6px; color: var(--panel-faint); font-weight: 400; }
.env-tools { display: flex; align-items: center; gap: 6px; margin-inline-start: auto; }
.env-tools, .env-tools > button, .env-skill > button { flex-shrink: 0; white-space: nowrap; }
.env-line { display: flex; align-items: center; gap: 12px; padding: 12px 4px; border-top: 1px solid var(--panel-line); font-size: 13px; }
.env-line > [class*="icon"] { width: 20px; height: 20px; flex-shrink: 0; }
.env-line .is-ok { color: var(--panel-green); }
.env-line .is-warn { color: var(--panel-amber); }
.env-text { display: flex; flex: 1; flex-direction: column; gap: 3px; }
.env-text strong { font-size: 14px; }
.env-text small { color: var(--panel-faint); font-size: 12px; }
.env-block { display: flex; flex-direction: column; gap: 4px; padding: 14px 4px; border-top: 1px solid var(--panel-line); }
.env-block > strong { margin-bottom: 4px; font-size: 14px; }
.env-heading { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; }
.env-heading strong { font-size: 14px; }
.env-heading small { color: var(--panel-faint); font-size: 12px; }
.env-empty { margin: 0; color: var(--panel-faint); font-size: 13px; }
.env-skill { display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 6px 10px; border-radius: 10px; }
.env-skill:hover { background: var(--panel-tint); }
.env-skill > span { display: flex; flex: 1; align-items: baseline; gap: 8px; min-width: 0; overflow: hidden; font-size: 13px; }
.env-skill.env-official { flex-wrap: nowrap; padding-inline-start: 22px; }
.env-skill.env-official > span { flex-basis: auto; }
.env-official > span { flex-direction: column; align-items: stretch; gap: 2px; }
.env-official .env-backup-note { white-space: normal; }
.env-skill b { flex-shrink: 0; font-weight: 600; }
.env-skill em { flex-shrink: 0; padding: 1px 6px; border-radius: 6px; font-size: 11px; font-style: normal; }
.env-skill em.is-blue { background: var(--panel-blue-soft); color: var(--panel-blue); }
.env-skill em.is-green { background: var(--panel-green-soft); color: var(--panel-green); }
.env-skill em.is-amber { background: var(--panel-amber-soft); color: var(--panel-amber); }
.env-skill em.is-gray { background: var(--panel-tint); color: var(--panel-muted); }
.env-skill small { overflow: hidden; color: var(--panel-faint); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.env-actions { display: flex; justify-content: flex-end; }
.env-toggle { display: flex; align-items: baseline; gap: 8px; width: 100%; text-align: left; }
.env-row { display: flex; align-items: center; gap: 8px; }
.env-row > .env-toggle { flex: 1; min-width: 0; }
.env-toggle strong { font-size: 14px; }
.env-toggle small { flex: 1; color: var(--panel-faint); font-size: 12px; }
.env-toggle > [class*="icon"] { width: 16px; height: 16px; align-self: center; color: var(--panel-faint); }
.env-prompt { height: 220px; padding: 12px 14px; resize: vertical; font-family: ui-monospace, Consolas, monospace; font-size: 13px; line-height: 1.6; }
@media (max-width: 640px) {
  .env-skill { flex-wrap: wrap; align-items: flex-start; gap: 6px 10px; }
  .env-skill > span { flex-basis: 100%; }
  .env-skill:not(.env-official) > span { flex-wrap: wrap; gap: 4px 8px; }
  .env-skill b, .env-skill em { max-width: 100%; overflow-wrap: anywhere; }
  .env-skill small { width: 100%; white-space: normal; overflow-wrap: anywhere; }
  .env-skill > button:first-of-type { margin-inline-start: auto; }
}
</style>
