<script setup>
/**
 * Room templates above the new-room form: one click fills the form from a template; each template's menu sets or
 * clears the default, overwrites it with the form, renames or deletes it. "Save as template" opens the shared dialog.
 */
import { computed, inject, ref } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import RoomTemplateDialog from "./RoomTemplateDialog.vue";
import { t } from "./i18n.js";

const { view, bridge } = inject("discussion");
const NAME_MAX = 60;

const templates = computed(() => view.value.launch.room_templates || []);
const default_id = computed(() => view.value.launch.default_room_template_id || "");
const active_id = computed(() => view.value.active_room_template_id || "");
const directory = computed(() => view.value.launch.workspace?.cwd || "");

const saving_open = ref(false);
const renaming = ref(null);
const rename_value = ref(null);
const rename_error = ref("");
const deleting = ref(null);
// Writes in flight per template, so one template's menu waits without blocking the others.
const busy = ref({});

function apply(template) {
  if (!bridge.apply_room_template(template.id)) bridge.notify("error", t("找不到模板「{name}」，可能已被删除", { name: template.name }));
}

async function run(template, work) {
  busy.value = { ...busy.value, [template.id]: true };
  try { await work(); }
  catch (error) { bridge.notify("error", error.message); }
  finally {
    const { [template.id]: _, ...rest } = busy.value;
    busy.value = rest;
  }
}

function toggle_default(template) {
  const making = template.id !== default_id.value;
  run(template, async () => {
    await bridge.set_default_room_template(making ? template.id : "");
    bridge.notify("info", making ? t("已将「{name}」设为默认模板", { name: template.name }) : t("已取消默认模板"));
  });
}

function overwrite(template) {
  run(template, async () => {
    const draft = bridge.capture_create_template_draft({ include_directories: Boolean(template.include_directories && directory.value) });
    await bridge.save_room_template({ id: template.id, name: template.name, template: draft });
    bridge.notify("info", t("已用当前表单更新模板「{name}」", { name: template.name }));
  });
}

function start_rename(template) {
  renaming.value = template;
  rename_value.value = template.name;
  rename_error.value = "";
}

async function confirm_rename() {
  const template = renaming.value;
  const name = String(rename_value.value || "").trim();
  if (!template) return;
  if (!name) { rename_error.value = t("模板名称不能为空"); return; }
  if (name.length > NAME_MAX) { rename_error.value = t("模板名称最多 {count} 字", { count: NAME_MAX }); return; }
  renaming.value = null;
  rename_value.value = null;
  if (name === template.name) return;
  run(template, () => bridge.rename_room_template(template.id, name));
}

function confirm_delete() {
  const template = deleting.value;
  deleting.value = null;
  if (!template) return;
  run(template, async () => {
    await bridge.delete_room_template(template.id);
    bridge.notify("info", t("已删除模板「{name}」", { name: template.name }));
  });
}

function menu_items(template) {
  const is_default = template.id === default_id.value;
  return [[
    { label: is_default ? t("取消默认") : t("设为默认"), icon: is_default ? "i-lucide-star-off" : "i-lucide-star", onSelect: () => toggle_default(template) },
    { label: t("用当前表单覆盖"), icon: "i-lucide-save", onSelect: () => overwrite(template) },
    { label: t("重命名"), icon: "i-lucide-pencil", onSelect: () => start_rename(template) },
  ], [
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => { deleting.value = template; } },
  ]];
}
</script>

<template>
  <div class="room-template-bar" role="group" :aria-label="t('房间模板')">
    <span class="room-template-bar-label"><UIcon name="i-lucide-layout-template" />{{ t("模板") }}</span>
    <div v-if="templates.length" class="room-template-chips">
      <div v-for="template in templates" :key="template.id" class="room-template-chip"
        :class="{ 'is-active': template.id === active_id, 'is-busy': busy[template.id] }">
        <button type="button" class="room-template-chip-apply" :aria-pressed="template.id === active_id"
          :title="template.id === default_id ? t('{name}（默认模板）：点击套用', { name: template.name }) : t('{name}：点击套用', { name: template.name })" @click="apply(template)">
          <UIcon v-if="template.id === default_id" name="i-lucide-star" class="room-template-star" :aria-label="t('默认')" />
          <span>{{ template.name }}</span>
        </button>
        <UDropdownMenu :items="menu_items(template)" :ui="{ content: 'channel-menu' }">
          <button type="button" class="room-template-chip-menu" :aria-label="t('管理模板「{name}」', { name: template.name })" :disabled="busy[template.id]">
            <UIcon :name="busy[template.id] ? 'i-lucide-loader-circle' : 'i-lucide-chevron-down'" :class="{ 'animate-spin': busy[template.id] }" />
          </button>
        </UDropdownMenu>
      </div>
    </div>
    <span v-else class="room-template-empty">{{ t("把常用的成员与设置存成模板，下次一键套用") }}</span>
    <UButton class="room-template-save" icon="i-lucide-bookmark-plus" :label="t('存为模板')" size="xs" color="neutral" variant="ghost" @click="saving_open = true" />

    <RoomTemplateDialog v-model:open="saving_open" source="create" :directory="directory" />
    <ConfirmDialog :open="Boolean(renaming)" v-model:value="rename_value" :title="t('重命名模板')" :input-label="t('模板名称')" :error="rename_error" :confirm-label="t('保存')"
      @update:open="!$event && (renaming = null, rename_value = null)" @confirm="confirm_rename" />
    <ConfirmDialog :open="Boolean(deleting)" :title="t('删除模板')" :description="deleting ? t('删除模板「{name}」？已建的房间不受影响。', { name: deleting.name }) : ''" :confirm-label="t('删除')" danger
      @update:open="!$event && (deleting = null)" @confirm="confirm_delete" />
  </div>
</template>

<style scoped>
/* One row while it fits: label, templates (wrapping when many), and "save as template" at the right edge. */
/* The form is a fixed-height flex column: without flex: none the bar shrinks to one row and its wrapped chips cover step 1. */
.room-template-bar { display: flex; flex: none; align-items: flex-start; gap: 8px 10px; min-height: 28px; }
.room-template-bar-label { display: inline-flex; flex-shrink: 0; align-items: center; gap: 5px; height: 28px; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; }
.room-template-bar-label > [class*="icon"] { width: 14px; height: 14px; color: var(--channel-accent); }
.room-template-chips { display: flex; flex: 1; flex-wrap: wrap; gap: 6px; min-width: 0; }
.room-template-empty { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; line-height: 28px; white-space: nowrap; text-overflow: ellipsis; }
.room-template-save { flex-shrink: 0; height: 28px; margin-left: auto; }
.room-template-chip { display: inline-flex; align-items: stretch; max-width: 220px; height: 28px; border: 1px solid var(--ui-border); border-radius: 999px; color: var(--ui-text-toned); font-size: 12px; transition: border-color .15s, background-color .15s; }
.room-template-chip:hover { border-color: var(--ui-border-accented); }
.room-template-chip.is-active { border-color: color-mix(in srgb, var(--channel-accent) 55%, transparent); background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); }
.room-template-chip-apply { display: inline-flex; align-items: center; gap: 5px; min-width: 0; padding: 0 4px 0 12px; border-radius: 999px 0 0 999px; }
.room-template-chip-apply > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.room-template-star { flex-shrink: 0; width: 12px; height: 12px; color: light-dark(#9a6700, #e0b44a); }
/* The menu trigger is always shown, since a phone has no hover. */
.room-template-chip-menu { display: grid; flex-shrink: 0; place-items: center; width: 24px; padding-right: 4px; border-radius: 0 999px 999px 0; color: var(--ui-text-dimmed); }
.room-template-chip-menu:hover:not(:disabled) { color: var(--ui-text-highlighted); }
.room-template-chip-menu > [class*="icon"] { width: 13px; height: 13px; }
.room-template-chip :is(button):focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -2px; }

@media (max-width: 600px) {
  .room-template-bar { gap: 6px; }
  .room-template-empty { display: none; }
  .room-template-chip { max-width: 160px; }
}
</style>
