<script>
const workflow_cache = new Map();
</script>

<script setup>
/**
 * The workflows in one account's library, each with its name, roles and state. The header behaves like the version
 * check on the overview page: a tag says whether the library matches the shipped workflows, an icon button re-checks,
 * and "同步到最新版" (enabled once something differs) asks first, then installs the shipped ones the library lacks and
 * replaces those whose copy differs (edited or older), backing each replaced copy up first. The rows mark which
 * workflows differ, and list the missing shipped ones after the installed ones.
 * `account` is "" for the owner. Workflows are edited and disabled in the CoDiscuss site's sidebar, not here.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import { t } from '../i18n.js';

const props = defineProps({ account: { type: String, required: true } });
const { notify, refreshed } = inject("panel");
const base = computed(() => (props.account ? `accounts/${props.account}/workflows` : "owner/workflows"));
const result = ref(workflow_cache.get(base.value) || null), loading = ref(false), syncing = ref(false), confirming = ref(false);
let load_revision = 0;

/** Read the library; `announce` (a click on the check button) says so when nothing differs. */
async function load(announce = false) {
  const target = base.value, revision = ++load_revision;
  const current = () => revision === load_revision && target === base.value;
  loading.value = true;
  try {
    const data = await call(target);
    if (!current()) return;
    workflow_cache.set(target, data);
    result.value = data;
    if (announce && !behind.value) notify("info", t('工作流已是随包最新版'));
  }
  catch (failure) { if (current() && (!result.value || result.value.error)) result.value = { error: failure.message }; }
  finally { if (current()) loading.value = false; }
}
onMounted(() => load());
watch(refreshed, () => load());
watch(base, (target) => {
  confirming.value = false;
  result.value = workflow_cache.get(target) || null;
  load();
});

const missing = computed(() => result.value?.missing || []);
/** Shown names of the workflows that differ from the shipped version. */
const outdated_ids = computed(() => new Set(result.value?.outdated || []));
const outdated = computed(() => [...outdated_ids.value].map((id) => result.value.workflows.find((flow) => flow.id === id)?.label || id));
const behind = computed(() => missing.value.length + outdated.value.length > 0);

/** Install the missing shipped workflows, then replace the differing ones (each backed up first). */
async function sync() {
  confirming.value = false;
  syncing.value = true;
  const target = base.value;
  try {
    let data = result.value;
    if (data?.missing?.length) {
      data = await call(`${target}/install`, {});
      workflow_cache.set(target, data);
      if (target === base.value) result.value = data;
    }
    if (data?.outdated?.length) data = await call(`${target}/update`, {});
    workflow_cache.set(target, data);
    if (target === base.value) {
      load_revision++;
      loading.value = false;
      result.value = data;
    }
    notify("info", t('工作流已同步到随包最新版，被替换的旧版已备份'));
  }
  catch (failure) { notify("error", failure.message); }
  finally { syncing.value = false; }
}
</script>

<template>
  <div class="flows">
    <div class="flows-head">
      <div class="flows-heading">
        <div class="flows-title">{{ t('工作流') }}
          <span class="flows-badge" role="status">
            <span v-if="loading" class="panel-tag is-gray">{{ t('正在检查…') }}</span>
            <span v-else-if="behind" class="panel-tag is-blue"><UIcon name="i-lucide-sparkles" />{{ t('{value1} 个可同步', { value1: missing.length + outdated.length }) }}</span>
            <span v-else-if="result && !result.error" class="panel-tag is-green"><UIcon name="i-lucide-check" />{{ t('已是最新') }}</span>
          </span>
        </div>
        <small :title="t('房间中可启用的多人分工流程，在共议网站侧栏编辑、停用')">{{ t('房间中可启用的多人分工流程，在共议网站侧栏编辑、停用') }}</small>
      </div>
      <div class="flows-actions">
        <button type="button" class="panel-icon-button" :class="{ 'is-spinning': loading }" :disabled="loading || syncing"
          :title="t('检查随包工作流')" :aria-label="t('检查随包工作流')" @click="load(true)"><UIcon name="i-lucide-refresh-cw" /></button>
        <button type="button" class="panel-button is-primary is-small" :disabled="!behind || loading || syncing"
          :title="behind ? '' : t('已是最新')" @click="confirming = true">
          <UIcon :name="syncing ? 'i-lucide-loader' : 'i-lucide-download'" :class="{ 'animate-spin': syncing }" />{{ t('同步到最新版') }}
        </button>
      </div>
    </div>
    <p v-if="result?.error" class="panel-note is-amber"><UIcon name="i-lucide-circle-alert" />{{ result.error }}</p>
    <div v-else-if="!result" role="status" :aria-label="t('读取中…')">
      <div v-for="row in 3" :key="row" class="flows-row min-h-[65px]">
        <USkeleton class="flows-skeleton flows-icon bg-accented" />
        <div class="flows-text"><USkeleton class="flows-skeleton h-4 w-28 bg-accented" /><USkeleton class="flows-skeleton h-3 w-44 max-w-full bg-accented" /></div>
      </div>
    </div>
    <template v-else>
      <p v-if="!result.workflows.length && !missing.length" class="flows-empty">{{ t('暂无工作流。') }}</p>
      <div v-for="flow in result.workflows" :key="flow.id" class="flows-row">
        <UIcon name="i-lucide-workflow" class="flows-icon" />
        <div class="flows-text">
          <strong>{{ flow.label }}
            <span class="panel-tag is-gray">{{ t('{value1} 个角色', { value1: flow.cards }) }}</span>
            <span v-if="outdated_ids.has(flow.id)" class="panel-tag is-blue" :title="t('与随包最新版不同，同步时会先备份再替换')">{{ t('有新版本') }}</span>
            <span v-if="flow.disabled" class="panel-tag is-gray">{{ t('已停用') }}</span>
            <span v-if="flow.error" class="panel-tag is-amber">{{ t('无法读取') }}</span></strong>
          <small :title="flow.error || flow.description">{{ flow.error || flow.description || flow.id }}</small>
        </div>
      </div>
      <div v-for="id in missing" :key="id" class="flows-row is-missing">
        <UIcon name="i-lucide-workflow" class="flows-icon" />
        <div class="flows-text">
          <strong>{{ id }} <span class="panel-tag is-blue">{{ t('未安装') }}</span></strong>
          <small>{{ t('随包工作流，同步到最新版时补装') }}</small>
        </div>
      </div>
    </template>
  </div>

  <UModal :open="confirming" :title="t('同步随包工作流')" @update:open="(open) => !open && (confirming = false)">
    <template #body>
      <p v-if="missing.length" class="flows-confirm">{{ t('补装：{value1}', { value1: missing.join("、") }) }}</p>
      <p v-if="outdated.length" class="flows-confirm">{{ t('替换为最新版：{value1}', { value1: outdated.join("、") }) }}</p>
      <p class="panel-note"><UIcon name="i-lucide-info" />{{ t('被替换的旧版先备份到该账号服务目录的 backups/workflows，在这里做过的修改也会被替换。') }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="confirming = false">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" @click="sync">{{ t('同步') }}</button>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
:global(html[data-motion="off"]) .flows-skeleton { animation: none; }
.flows { display: flex; flex-direction: column; gap: 4px; }
.flows-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; color: var(--panel-muted); font-size: 13px; font-weight: 500; }
.flows-heading { min-width: 0; }
.flows-title { display: flex; align-items: center; gap: 6px; height: 24px; white-space: nowrap; }
.flows-badge { display: flex; align-items: center; }
.flows-head small { display: -webkit-box; height: 32px; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; color: var(--panel-faint); font-weight: 400; line-height: 16px; }
.flows-actions { display: inline-flex; flex-shrink: 0; gap: 4px; }
.flows-empty { margin: 0; padding: 12px 4px; border-top: 1px solid var(--panel-line); color: var(--panel-faint); font-size: 13px; }
.flows-row { display: flex; align-items: center; gap: 12px; padding: 12px 4px; border-top: 1px solid var(--panel-line); }
.flows-icon { width: 20px; height: 20px; flex-shrink: 0; color: var(--panel-muted); }
.flows-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.flows-text strong { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.flows-text small { overflow: hidden; color: var(--panel-faint); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.flows-row.is-missing .flows-icon, .flows-row.is-missing strong { color: var(--panel-faint); }
.flows-actions > button { white-space: nowrap; }
.flows-text strong { flex-wrap: wrap; row-gap: 4px; }
.flows-text strong .panel-tag { flex-shrink: 0; white-space: nowrap; }
.flows-head:lang(en) { flex-wrap: wrap; }
.flows-title:lang(en) { flex-wrap: wrap; height: auto; min-height: 24px; white-space: normal; }
.flows-head:lang(en) .flows-heading { flex: 1 0 min(100%, 13rem); }
@media (max-width: 640px) {
  .flows-head { flex-wrap: wrap; }
  .flows-actions { margin-left: auto; }
}
.flows-confirm { margin: 0 0 8px; font-size: 14px; }
</style>
