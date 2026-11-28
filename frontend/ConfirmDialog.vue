<script setup>
import { ref, watch } from "vue";
import { t } from "./i18n.js";
/**
 * The page's own confirmation: the same look on every device, unlike the browser's confirm(). With `value` set (a
 * string, not null) it also asks for a name: the field takes the focus with its text selected up to `selectEnd`, Enter
 * confirms, and the parent closes it once the name is taken, or shows `error` under the field and leaves it open.
 */
const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, default: "" },
  // What the action changes, one line each, so the user knows before confirming.
  items: { type: Array, default: () => [] },
  confirmLabel: { type: String, default: t("确认") },
  danger: Boolean,
  inputLabel: { type: String, default: "" },
  error: { type: String, default: "" },
  // Where the selection of the name ends when the dialog opens (before a file's extension); -1 selects it all.
  selectEnd: { type: Number, default: -1 },
  busy: Boolean,
});
const open = defineModel("open", { type: Boolean, default: false });
const value = defineModel("value", { type: [String, null], default: null });
const emit = defineEmits(["confirm"]);
const field = ref(null);

// The dialog focuses its first field on opening and, a moment later (after its opening animation), selects all of it.
// Asking for a name, the selection is set to end at `selectEnd` (before a file's extension) as the field appears, and
// put back there if the dialog selects the whole name while it is still opening.
const OPENING_MS = 600;
let opening_until = 0;
function place_selection(input) {
  input.focus();
  input.setSelectionRange(0, props.selectEnd < 0 ? input.value.length : props.selectEnd);
}
watch(field, (input) => {
  if (!input) return;
  opening_until = performance.now() + OPENING_MS;
  requestAnimationFrame(() => place_selection(input));
});
function keep_selection(event) {
  const input = event.target;
  if (props.selectEnd < 0 || performance.now() > opening_until) return;
  if (input.selectionStart === 0 && input.selectionEnd === input.value.length) place_selection(input);
}

// Confirm before closing: a parent may clear what the dialog was about once it closes. Asking for a name, the parent
// closes it itself when the name is taken.
function confirm() {
  if (props.busy) return;
  emit("confirm");
  if (value.value === null) open.value = false;
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :description="description" :content="{ onInteractOutside: (event) => event.preventDefault()}" :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal', body: 'dialog-body' }">
    <template #body>
      <ul v-if="items.length" class="confirm-dialog-items">
        <li v-for="item in items" :key="item">{{ item }}</li>
      </ul>
      <form v-if="value !== null" class="confirm-dialog-field" @submit.prevent="confirm">
        <input ref="field" v-model="value" @select="keep_selection" :aria-label="inputLabel || title" :aria-invalid="Boolean(error)" maxlength="200" />
        <p v-if="error" class="confirm-dialog-error" role="alert">{{ error }}</p>
      </form>
      <slot />
      <div class="dialog-actions">
        <UButton :label="t('取消')" color="neutral" variant="ghost" @click="open = false" />
        <UButton :label="confirmLabel" :color="danger ? 'error' : 'primary'" :loading="busy" @click="confirm" />
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.confirm-dialog-items { display: grid; gap: 6px; margin: 0 0 16px; padding-left: 18px; color: var(--ui-text-toned); font-size: 13px; line-height: 1.6; list-style: disc; }
.confirm-dialog-field { display: grid; gap: 6px; margin: 0 0 16px; }
.confirm-dialog-field input { width: 100%; padding: 7px 10px; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--ui-bg); font-size: 13px; }
.confirm-dialog-field input:focus { outline: none; border-color: var(--ui-primary); }
.confirm-dialog-field input[aria-invalid="true"] { border-color: var(--ui-error); }
.confirm-dialog-error { margin: 0; color: var(--ui-error); font-size: 12px; line-height: 1.5; }
</style>
