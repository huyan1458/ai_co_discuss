<script setup>
/**
 * 保存归属 and 保存 for the open workflow, in the page's header bar on a desktop (#16186): they act on the whole draft
 * (name, canvas, SKILL.md, sub-workflows, 专家配置), not on the canvas, so they stay put whatever the canvas's width.
 * The scope reads in words; it opens a menu only while the draft is unsaved and a writable project is open, otherwise it
 * stays greyed in place. A phone or an upright tablet keeps both on the canvas's toolbar (WorkflowLibrary.vue).
 */
import { computed } from "vue";
import { use_workflow_library, workflow_key } from "./workflow-library.js";
import { t } from "./i18n.js";

const library = use_workflow_library();
const { draft, saved_id, saved_key, workflows, writable_roots, active_scope, active_project_name, scope_label, target_scope_items, draft_readonly, dirty, busy, loading } = library;
// 新建房间并启用 stays in place for an unsaved draft, greyed with the reason, so the bar does not move once it is saved.
const saved_item = computed(() => saved_id.value ? workflows.value.find((item) => workflow_key(item) === saved_key.value) || null : null);
const start_blocked = computed(() => !saved_id.value ? t("保存后才能用它建房") : library.start_problem(saved_item.value));
const scope_locked = computed(() => !draft.value || Boolean(saved_id.value) || !writable_roots.value.length);
const scope_title = computed(() => {
  if (!draft.value) return loading.value || "";
  if (draft_readonly.value) return t("只读项目目录，不可修改");
  return active_scope.value === "project" ? t("项目工作流：{name}", { name: active_project_name.value || t("当前项目") }) : t("全局工作流：本账号所有房间可用");
});
const save_title = computed(() => draft_readonly.value ? t("只读项目目录中的工作流不能修改") : dirty.value ? t("保存（Ctrl+S）：有未保存的修改") : t("没有未保存的修改"));
</script>

<template>
  <span class="workflow-save-controls">
    <UTooltip :text="start_blocked || t('用这个工作流新建房间：打开新建房间面板，成员已按卡片带入')"><span class="workflow-save-button">
      <UButton icon="i-lucide-square-plus" :label="t('新建房间并启用')" size="sm" color="neutral" variant="ghost" :disabled="!draft || Boolean(start_blocked)" @click="library.request_start(saved_item)" /></span></UTooltip>
    <UDropdownMenu :items="target_scope_items" :disabled="scope_locked" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
      <UButton :icon="draft_readonly ? 'i-lucide-lock' : active_scope === 'project' ? 'i-lucide-folder' : 'i-lucide-globe'" :label="scope_label"
        :trailing-icon="scope_locked ? undefined : 'i-lucide-chevron-down'" :title="scope_title" :aria-label="t('保存归属：{scope}', { scope: scope_label })"
        size="sm" color="neutral" variant="ghost" class="workflow-save-scope" :disabled="scope_locked" />
    </UDropdownMenu>
    <UTooltip :text="save_title"><span class="workflow-save-button">
      <UButton icon="i-lucide-save" :label="t('保存')" :aria-label="t('保存')" size="sm" class="channel-primary-button" :disabled="!draft || !dirty || draft_readonly" :loading="busy" @click="library.save()" />
      <i v-if="dirty && !draft_readonly" class="workflow-save-dirty" /></span></UTooltip>
  </span>
</template>

<style scoped>
.workflow-save-controls { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
/* A long project name shortens rather than pushing the buttons onto a second line. */
.workflow-save-scope { max-width: 220px; }
.workflow-save-scope :deep(span) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workflow-save-scope:disabled { opacity: .7; cursor: default; }
/* Unsaved changes: a dot on the save button's corner, as on the canvas. */
.workflow-save-button { position: relative; display: inline-flex; }
.workflow-save-dirty { position: absolute; top: -2px; right: -2px; width: 8px; height: 8px; border: 2px solid var(--ui-bg); border-radius: 50%; background: var(--ui-warning, #e0a33a); pointer-events: none; }
</style>
