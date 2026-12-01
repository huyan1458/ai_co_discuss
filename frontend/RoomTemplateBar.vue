<script setup>
/** The new-room header's selector groups applying, managing and saving room templates. */
import { computed, inject, ref } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import RoomTemplateDialog from "./RoomTemplateDialog.vue";
import { t } from "./i18n.js";

const { view, bridge } = inject("discussion");
const NAME_MAX = 60;

const templates = computed(() => view.value.launch.room_templates || []);
const default_id = computed(() => view.value.launch.default_room_template_id || "");
const active_id = computed(() => view.value.active_room_template_id || "");
const can_manage = computed(() => view.value.launch.available || view.value.launch.remote);
const directory = computed(() => view.value.launch.workspace?.cwd || "");

const saving_open = ref(false);
const menu_open = ref(false);
const renaming = ref(null);
const rename_value = ref(null);
const rename_error = ref("");
const deleting = ref(null);
// Writes in flight per template, so one template's menu waits without blocking the others.
const busy = ref({});
const template_label = template => template.id === "default" && template.name === "默认" ? t("默认") : template.name;
const active = computed(() => templates.value.find(template => template.id === active_id.value));
const selected = computed(() => active.value || templates.value.find(template => template.id === default_id.value));
const update_label = computed(() => active.value ? t("用当前表单更新「{name}」", { name: template_label(active.value) }) : "");

function apply(template) {
  if (bridge.apply_room_template(template.id)) menu_open.value = false;
  else bridge.notify("error", t("找不到模板「{name}」，可能已被删除", { name: template.name }));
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

function make_default(template) {
  run(template, async () => {
    await bridge.set_default_room_template(template.id);
    bridge.notify("info", t("已将「{name}」设为默认模板", { name: template_label(template) }));
  });
}

function overwrite(template) {
  run(template, async () => {
    const draft = bridge.capture_create_template_draft({ include_directories: Boolean(template.include_directories && directory.value) });
    await bridge.save_room_template({ id: template.id, name: template.name, template: draft });
    bridge.notify("info", t("已用当前表单更新模板「{name}」", { name: template_label(template) }));
  });
}

function start_rename(template) {
  menu_open.value = false;
  renaming.value = template;
  rename_value.value = template_label(template);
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
  if (name === template_label(template)) return;
  run(template, () => bridge.rename_room_template(template.id, name));
}

function confirm_delete() {
  const template = deleting.value;
  deleting.value = null;
  if (!template) return;
  run(template, async () => {
    await bridge.delete_room_template(template.id);
    bridge.notify("info", t("已删除模板「{name}」", { name: template_label(template) }));
  });
}

function start_delete(template) {
  menu_open.value = false;
  deleting.value = template;
}
function start_save() {
  menu_open.value = false;
  saving_open.value = true;
}
function protected_template(template) {
  return templates.value.length === 1 && template.id === "default" && template.name === "默认" && !template.updated_at;
}
</script>

<template>
  <div class="room-template-bar">
    <UPopover v-model:open="menu_open" :content="{ align: 'end', sideOffset: 6 }" :ui="{ content: 'channel-menu room-template-popover z-[100]' }">
      <button type="button" class="room-template-trigger" :aria-label="t('房间模板')" :title="selected ? template_label(selected) : t('房间模板')">
        <UIcon name="i-lucide-layout-template" />
          <UIcon v-if="selected && selected.id === default_id" name="i-lucide-star" class="room-template-star" />
        <span class="room-template-name">{{ selected ? template_label(selected) : t("房间模板") }}</span>
        <UIcon name="i-lucide-chevron-down" />
      </button>
      <template #content>
        <div class="room-template-list">
          <div v-for="template in templates" :key="template.id" class="room-template-row" :aria-busy="Boolean(busy[template.id])">
            <button type="button" class="room-template-apply" :aria-pressed="template.id === active_id" :title="template_label(template)" @click="apply(template)">
              <span class="room-template-check"><UIcon v-if="template.id === active_id" name="i-lucide-check" /></span>
              <span class="room-template-name">{{ template_label(template) }}</span>
            </button>
            <span v-if="busy[template.id]" class="room-template-loading"><UIcon name="i-lucide-loader-circle" class="animate-spin" /></span>
            <div class="room-template-tools" :class="{ 'is-busy': busy[template.id] }">
              <span :title="template.id === default_id ? t('当前默认模板') : t('设为默认')" :class="{ 'is-default': template.id === default_id }">
                <button type="button" :aria-label="template.id === default_id ? t('当前默认模板') : t('设为默认')" :disabled="!can_manage || busy[template.id] || template.id === default_id" @click="make_default(template)">
                  <UIcon name="i-lucide-star" mode="svg" :class="{ 'room-template-star': template.id === default_id }" />
                </button>
              </span>
              <span :title="t('重命名')">
                <button type="button" :aria-label="t('重命名')" :disabled="!can_manage || busy[template.id]" @click="start_rename(template)"><UIcon name="i-lucide-pencil" /></button>
              </span>
              <span :title="protected_template(template) ? t('删除（至少保留一个默认模板）') : t('删除')">
                <button type="button" :aria-label="protected_template(template) ? t('删除（至少保留一个默认模板）') : t('删除')" :disabled="!can_manage || busy[template.id] || protected_template(template)" @click="start_delete(template)"><UIcon name="i-lucide-trash-2" /></button>
              </span>
            </div>
          </div>
        </div>
        <div class="room-template-save">
          <button v-if="active" type="button" :title="update_label" :disabled="!can_manage || busy[active.id]" @click="overwrite(active)">
            <UIcon name="i-lucide-save" /><span class="room-template-name">{{ update_label }}</span>
          </button>
          <button type="button" :disabled="!can_manage" @click="start_save">
            <UIcon name="i-lucide-bookmark-plus" /><span>{{ t("存为新模板…") }}</span>
          </button>
        </div>
      </template>
    </UPopover>
    <RoomTemplateDialog v-model:open="saving_open" source="create" :directory="directory" start_new />
    <ConfirmDialog :open="Boolean(renaming)" v-model:value="rename_value" :title="t('重命名模板')" :input-label="t('模板名称')" :error="rename_error" :confirm-label="t('保存')"
      @update:open="!$event && (renaming = null, rename_value = null)" @confirm="confirm_rename" />
    <ConfirmDialog :open="Boolean(deleting)" :title="t('删除模板')" :description="deleting ? t('删除模板「{name}」？已建的房间不受影响。', { name: template_label(deleting) }) : ''" :confirm-label="t('删除')" danger
      @update:open="!$event && (deleting = null)" @confirm="confirm_delete" />
  </div>
</template>

<style scoped>
.room-template-bar { position: absolute; inset-block-start: 20px; inset-inline-end: 52px; max-width: min(220px, 42%); }
.room-template-trigger { display: flex; align-items: center; gap: 5px; height: 28px; max-width: 100%; padding: 0 8px; border: 1px solid var(--ui-border); border-radius: 7px; color: var(--ui-text-toned); font-size: 12px; }
.room-template-trigger:hover, .room-template-trigger[data-state="open"] { border-color: var(--ui-border-accented); background: var(--ui-bg-elevated); }
.room-template-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.room-template-star { color: light-dark(#9a6700, #e0b44a); }
.room-template-row .room-template-star { fill: currentColor; }
:global(.room-template-popover) { display: flex; flex-direction: column; width: min(280px, calc(100vw - 16px)); min-width: 0 !important; max-height: min(360px, var(--reka-popover-content-available-height)); padding: 4px; font-size: 12px; }
.room-template-list { min-height: 0; overflow-y: auto; }
.room-template-row { position: relative; display: flex; align-items: center; min-height: 34px; border-radius: 6px; }
.room-template-apply, .room-template-save button { display: flex; align-items: center; gap: 7px; min-width: 0; min-height: 32px; padding: 0 7px; text-align: start; border-radius: 6px; }
.room-template-apply { flex: 1; }
.room-template-apply[aria-pressed="true"] { color: var(--ui-text-highlighted); font-weight: 600; }
.room-template-check { display: grid; flex: none; place-items: center; width: 14px; color: var(--channel-accent); }
:is(.room-template-trigger, .room-template-list, .room-template-save) :deep(:is(svg, [class*="i-lucide"])) { flex: none; width: 14px; height: 14px; }
.room-template-tools { display: flex; flex: none; gap: 2px; padding-inline-end: 3px; }
.room-template-tools > span { display: flex; border-radius: 5px; }
.room-template-tools button, .room-template-loading { display: grid; place-items: center; width: 26px; height: 28px; border-radius: 5px; }
.room-template-loading { position: absolute; inset-inline-end: 3px; pointer-events: none; color: var(--ui-text-muted); }
.room-template-tools.is-busy { visibility: hidden; }
.room-template-save { flex: none; border-top: 1px solid var(--ui-border); padding-top: 4px; }
.room-template-save button { width: 100%; }
.room-template-popover button:hover:not(:disabled) { background: var(--channel-ghost-hover, var(--ui-bg-elevated)); }
.room-template-popover button:disabled { cursor: default; opacity: .46; pointer-events: none; }
.room-template-popover .is-default button { opacity: 1; }
.room-template-popover button:focus-visible, .room-template-trigger:focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -2px; }
@media (hover: hover) and (pointer: fine) and (min-width: 601px) {
  .room-template-row:not(:hover, :focus-within) .room-template-tools > span:not(.is-default) { opacity: 0; }
}
@media (max-width: 600px) {
  .room-template-bar { inset-block-start: 9px; inset-inline-end: 42px; }
}
</style>
