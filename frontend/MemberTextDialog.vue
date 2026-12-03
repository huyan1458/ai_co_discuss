<script setup>
/**
 * One dialog shape for a member's long text (its description, its expert prompt): an optional saved source to start from,
 * the text, a live note on what saving it will mean, and the actions. Callers own the meaning; this owns the layout.
 */
import { computed } from "vue";

const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, default: "" },
  label: { type: String, required: true },
  placeholder: { type: String, default: "" },
  max: { type: Number, required: true },
  rows: { type: Number, default: 5 },
  /** What saving the current text will mean, updated as the user types. */
  note: { type: String, default: "" },
  /** A saved text the draft may start from, such as a platform default or a software preset: { tag, text, action }. */
  source: { type: Object, default: null },
  /** Read-only text sent ahead of the draft, folded by default: { summary, sections: [{ label, text }] }. */
  fixed: { type: Object, default: null },
  changed: Boolean,
  saving: Boolean,
  /** Shown but not editable, such as a prompt that comes from a workflow card. */
  readonly: Boolean,
  /** A visible name for the text box and a line on what the text is for. */
  caption: { type: String, default: "" },
  hint: { type: String, default: "" },
  /** Float beside what opened it instead of centring over the page: { top, right, width } in pixels; the page stays usable. */
  anchor: { type: Object, default: null },
});
const open = defineModel("open", { type: Boolean, default: false });
const draft = defineModel("draft", { type: String, default: "" });
const emit = defineEmits(["save"]);
// The counter only draws attention once the limit is close.
const near_limit = computed(() => draft.value.length >= props.max * 0.9);
const content = computed(() => ({
  onInteractOutside: (event) => event.preventDefault(),
  style: props.anchor
    ? { top: `${props.anchor.top}px`, right: `${props.anchor.right}px`, left: "auto", width: `${props.anchor.width}px`, translate: "none" }
    : { top: "clamp(12px, 10dvh, 96px)", bottom: "auto", translate: "-50% 0", maxHeight: "calc(100dvh - clamp(12px, 10dvh, 96px) - 12px)" },
}));

/** Saving an unchanged text would only close the dialog, so the button and the shortcut both wait for a change. */
function save() {
  if (props.changed && !props.saving && !props.readonly) emit("save");
}
</script>

<template>
  <UModal :content="content" v-model:open="open" :title="title" :description="description" :overlay="!anchor" :modal="!anchor" :ui="{ content: 'glass-panel studio-modal', body: anchor ? 'dialog-body' : 'dialog-body member-text-scroll' }">
    <template #body>
      <form class="member-text" @submit.prevent="save">
        <slot name="lead" />
        <details v-if="fixed" class="member-text-fixed">
          <summary><UIcon name="i-lucide-lock" />{{ fixed.summary }}<UIcon name="i-lucide-chevron-down" class="member-text-fixed-chevron" /></summary>
          <section v-for="section in fixed.sections" :key="section.label">
            <h4>{{ section.label }}</h4>
            <p>{{ section.text }}</p>
          </section>
        </details>
        <div v-if="source && !readonly" class="member-text-source">
          <UIcon name="i-lucide-bookmark" />
          <p><b>{{ source.tag }}</b>{{ source.text }}</p>
          <button type="button" :disabled="source.disabled" @click="draft = source.text">{{ source.action }}</button>
        </div>
        <div v-if="caption" class="member-text-caption"><span>{{ caption }}</span><small>{{ hint }}</small></div>
        <slot name="editor" :save="save">
          <UTextarea v-model="draft" :rows="rows" :maxlength="max" autoresize :maxrows="rows * 2" autofocus class="w-full" :aria-label="label" :placeholder="placeholder" :readonly="readonly"
            @keydown.enter.ctrl.prevent="save" @keydown.enter.meta.prevent="save" />
          <div class="member-text-meta">
            <span>{{ note }}</span>
            <span :class="{ 'is-near': near_limit }">{{ draft.length }} / {{ max }}</span>
          </div>
        </slot>
        <slot name="below" />
        <div class="member-text-footer">
          <div><slot name="extra" /></div>
          <UButton size="sm" :label="t('取消')" color="neutral" variant="ghost" class="member-text-cancel" @click="open = false" />
          <UButton v-if="!readonly" size="sm" type="submit" :label="t('保存')" class="channel-primary-button" :loading="saving" :disabled="!changed" />
        </div>
      </form>
    </template>
  </UModal>
</template>

<style scoped>
:global(.member-text-scroll) { min-height: 0; overflow-y: auto; }
.member-text { display: grid; gap: 8px; }
.member-text-fixed { border: 1px solid var(--ui-border); border-radius: 6px; color: var(--ui-text-dimmed); font-size: 12px; }
.member-text-fixed > summary { display: flex; align-items: center; gap: 6px; padding: 6px 10px; cursor: pointer; list-style: none; user-select: none; }
.member-text-fixed > summary::-webkit-details-marker { display: none; }
.member-text-fixed > summary > span { width: 13px; height: 13px; flex-shrink: 0; }
.member-text-fixed-chevron { margin-left: auto; transition: transform .15s; }
.member-text-fixed[open] .member-text-fixed-chevron { transform: rotate(180deg); }
.member-text-fixed > section { padding: 0 10px 8px; }
.member-text-fixed h4 { margin: 0 0 2px; color: var(--ui-text-muted); font-size: 11px; font-weight: 500; }
.member-text-fixed p { margin: 0; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.member-text-source { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: 8px; padding: 8px 10px; border: 1px dashed var(--ui-border-accented); border-radius: 6px; color: var(--ui-text-muted); font-size: 12px; }
.member-text-source > span { width: 13px; height: 13px; margin-top: 2px; color: var(--channel-accent); }
.member-text-source > p { display: -webkit-box; overflow: hidden; margin: 0; line-height: 1.6; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: pre-line; }
.member-text-source b { margin-right: 6px; color: var(--ui-text-toned); font-weight: 500; }
.member-text-source > button { padding: 0 6px; border-radius: 4px; color: var(--channel-accent); font-size: 12px; line-height: 20px; white-space: nowrap; }
.member-text-source > button:hover { background: var(--ui-bg-accented); }
.member-text-source > button:disabled { opacity: .5; cursor: default; }
.member-text-caption { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin-top: 4px; margin-bottom: -2px; color: var(--ui-text-muted); font-size: 12px; }
.member-text-caption > small { color: var(--ui-text-dimmed); font-size: 11px; }
.member-text-meta { display: flex; justify-content: space-between; gap: 12px; margin-top: -2px; color: var(--ui-text-dimmed); font-size: 11px; }
.member-text-meta > span:last-child { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.member-text-meta > .is-near { color: var(--ui-warning, #e0a33a); }
.member-text-footer { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.member-text-footer > div { flex: 1; min-width: 0; }
.member-text-cancel { min-height: 32px; font-size: 13px; }
</style>
