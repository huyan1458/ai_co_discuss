<script setup>
import { computed, ref, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";

const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, required: true },
  fields: { type: Array, required: true },
  sections: Boolean,
  save: { type: Function, required: true },
});
const open = defineModel("open", { type: Boolean, default: false });
const fields = ref([]);
const saving = ref(false);
const confirming = ref(false);
const encoder = new TextEncoder();
let opener;

watch(open, (shown) => {
  if (!shown) return;
  opener = document.activeElement;
  fields.value = props.fields.map((field) => ({
    ...field, text: field.value || field.default_text || "", restoring: false,
  }));
  confirming.value = false;
});

const has_default = (field) => field?.default_text !== undefined;
const is_default = (field) => field.restoring || !field.text.trim() || (!field.value && field.text === field.default_text);
const reset_disabled = (field) => is_default(field) && field.text === field.default_text;
const length = (field) => field.bytes ? encoder.encode(field.text).length : [...field.text].length;
const too_long = computed(() => fields.value.some((field) => length(field) > field.limit));
const changes = computed(() => Object.fromEntries(fields.value.flatMap((field) => {
  const value = has_default(field) && is_default(field) ? "" : field.text;
  return value !== field.value ? [[field.id, value]] : [];
})));
const dirty = computed(() => Object.keys(changes.value).length > 0);

function edit(field, text) {
  field.text = text;
  field.restoring = false;
}

function restore(field) {
  field.text = field.default_text;
  field.restoring = true;
}

function request_close() {
  if (saving.value || confirming.value) return;
  if (dirty.value) confirming.value = true;
  else open.value = false;
}

function focus_dialog(event) {
  event.preventDefault();
  event.target?.focus({ preventScroll: true });
}

function restore_focus(event) {
  if (!opener?.isConnected) return;
  event.preventDefault();
  opener.focus({ preventScroll: true });
}

async function save() {
  if (saving.value || !dirty.value || too_long.value) return;
  saving.value = true;
  try {
    if (await props.save(changes.value)) open.value = false;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UModal :open="open" :title="title" :description="description" :close="false"
    :content="{ onInteractOutside: (event) => event.preventDefault(), onOpenAutoFocus: focus_dialog, onCloseAutoFocus: restore_focus }"
    :ui="{ content: 'studio-modal moss-text-dialog', body: 'dialog-body moss-text-body', footer: 'moss-text-footer' }"
    @update:open="!$event && request_close()">
    <template #title>
      <span class="moss-text-title">{{ title }}
        <span v-if="!sections && fields[0]" aria-hidden="true" class="setting-state-tag" :class="{ 'is-modified': !is_default(fields[0]) }">
          {{ is_default(fields[0]) ? t("默认") : t("已修改") }}
        </span>
      </span>
    </template>
    <template #body>
      <section v-for="field in fields" :key="field.id" class="moss-text-field">
        <div v-if="sections" class="moss-text-heading">
          <label :for="'moss-editor-' + field.id">{{ field.label }}</label>
          <span class="setting-state-tag" :class="{ 'is-modified': !is_default(field) }">{{ is_default(field) ? t("默认") : t("已修改") }}</span>
          <UButton class="moss-text-section-reset" size="xs" color="neutral" variant="link" :disabled="saving || reset_disabled(field)"
            :label="t('恢复默认')" :aria-label="t('恢复 {name} 的默认格式', { name: field.label })" @click="restore(field)" />
        </div>
        <UTextarea :id="'moss-editor-' + field.id" :model-value="field.text" :rows="sections ? 3 : 8" :maxrows="16" autoresize fixed
          class="w-full" :aria-label="field.label || title" :aria-describedby="'moss-editor-size-' + field.id" :aria-invalid="length(field) > field.limit"
          :disabled="saving" :placeholder="field.placeholder" @update:model-value="edit(field, $event)" />
        <span :id="'moss-editor-size-' + field.id" class="moss-text-counter" :class="{ 'is-over': length(field) > field.limit }">
          {{ field.bytes ? t('{used} / {limit} 字节', { used: length(field), limit: field.limit }) : t('{used} / {limit}', { used: length(field), limit: field.limit }) }}
        </span>
      </section>
    </template>
    <template #footer>
      <UButton v-if="!sections && has_default(fields[0])" color="neutral" variant="link" :label="t('恢复默认')"
        :disabled="saving || reset_disabled(fields[0])" @click="restore(fields[0])" />
      <div class="moss-text-actions">
        <UButton color="neutral" variant="ghost" :label="t('取消')" :disabled="saving" @click="request_close" />
        <UButton :label="t('保存')" :loading="saving" :disabled="!dirty || too_long" @click="save" />
      </div>
    </template>
  </UModal>
  <ConfirmDialog v-model:open="confirming" :title="t('放弃修改？')" :description="t('未保存的修改将丢失。')"
    :confirm-label="t('放弃修改')" danger @confirm="open = false" />
</template>

<style>
html .moss-text-dialog, html[data-theme^="channel"] .studio-modal.moss-text-dialog {
  display: flex; flex-direction: column; max-width: 640px; background: var(--ui-bg-elevated);
  border: 1px solid var(--ui-border); box-shadow: 0 20px 64px #0006;
}
.moss-text-title { display: inline-flex; align-items: center; gap: 8px; }
.moss-text-dialog .moss-text-body { display: grid; gap: 18px; min-height: 0; overscroll-behavior: contain; }
.moss-text-field { display: grid; gap: 6px; min-width: 0; align-content: start; }
.moss-text-field + .moss-text-field { border-top: 1px solid var(--ui-border-muted); padding-top: 14px; }
.moss-text-heading { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.moss-text-heading label { font-weight: 600; }
.moss-text-section-reset { margin-inline-start: auto; }
.moss-text-dialog .moss-text-field textarea { font-size: 13px; font-weight: 400; line-height: 1.6; overflow-y: auto; }
.moss-text-counter { justify-self: end; font-size: 11px; color: var(--ui-text-muted); font-variant-numeric: tabular-nums; }
.moss-text-counter.is-over { color: var(--ui-error); }
.moss-text-dialog .moss-text-footer { justify-content: space-between; flex-shrink: 0; }
.moss-text-actions { display: flex; gap: 8px; margin-inline-start: auto; }
@media (max-width: 640px) {
  html .moss-text-dialog, html[data-theme^="channel"] .studio-modal.moss-text-dialog {
    inset: 0; width: 100%; height: 100dvh; max-width: none; max-height: none; translate: none; border: 0; border-radius: 0; box-shadow: none;
  }
  .moss-text-dialog .moss-text-body { flex: 1; max-height: none; align-content: start; }
  .moss-text-dialog .moss-text-footer { padding-bottom: max(12px, env(safe-area-inset-bottom)); }
}
</style>
