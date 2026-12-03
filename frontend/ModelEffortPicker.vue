<script>
import { computed, defineComponent, h, ref } from "vue";
import { t as speed_text } from "./i18n.js";
/** Filter from actual edits, never from the saved ID that autocomplete displays on open. */
export function use_model_search(get_items) {
  const query = ref("");
  return {
    items: computed(() => {
      const items = get_items();
      return query.value ? items.filter(item => item.label.toLowerCase().includes(query.value)) : items;
    }),
    on_input: event => { query.value = event.target.value.trim().toLowerCase(); },
    on_open: open => { if (!open) query.value = ""; },
  };
}

/** The same speed segments in expert cards, room cards, and model settings. */
export const SpeedTierSwitch = defineComponent({
  props: { items: { type: Array, default: () => [] }, value: String, label: { type: String, required: true }, locked: Boolean },
  emits: ["change"],
  setup(props, { emit }) {
    const selected = item => item.value === (props.value || "__default__");
    const disabled = item => props.locked || item.disabled;
    const select = item => emit("change", item.value === "__default__" ? "" : item.value);
    function on_key(event) {
      const forward = ["ArrowRight", "ArrowDown"].includes(event.key);
      if (!forward && !["ArrowLeft", "ArrowUp"].includes(event.key)) return;
      const buttons = [...event.currentTarget.querySelectorAll("button:enabled")];
      if (!buttons.length) return;
      event.preventDefault();
      const current = buttons.indexOf(event.target);
      const next = current < 0 ? 0 : (current + (forward ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
      buttons[next].click();
    }
    return () => {
      if (!props.items.length) {
        const reason = speed_text("此软件不支持设置速度档位。");
        return h("div", { class: "speed-tier-unavailable", role: "group", "aria-label": props.label, "aria-disabled": "true", title: reason }, reason);
      }
      const tabbable = props.items.find(item => selected(item) && !disabled(item)) || props.items.find(item => !disabled(item));
      return h("div", { class: ["expert-card-modes", "speed-tier-switch", { "is-locked": props.locked }],
        role: "radiogroup", "aria-label": props.label, onKeydown: on_key }, props.items.map(item =>
        h("button", { key: item.value, type: "button", role: "radio", "aria-checked": selected(item),
          tabindex: item === tabbable ? 0 : -1, disabled: disabled(item), title: item.hint,
          onClick: () => { if (!selected(item)) select(item); } }, item.label)));
    };
  },
});
</script>

<script setup>
/**
 * Model and strength for one member, the controls on the back of an expert card (#15717): the software's model list
 * with its refresh, the list's loading or error line with 重试, the strength slider (or the note on why there is
 * none) and 恢复默认. Shared by `ExpertCard.vue` and MOSS's software choice, so both read and refresh models the same way.
 *
 * Props: `name` is the member or platform name the catalog is kept under; `profile` the effective launch profile
 * (adapter, executable, model, effort); `portable` marks a card written into a preset rather than this computer's
 * launch settings (a workflow card, MOSS), which offers its profile's strength levels without a catalog.
 * Emits `model` with the chosen value (`__default__` for the software's own), `effort` with a level or "", and `reset`.
 * Its root takes no box (`display: contents`), so it sits in the card's own layout.
 */
import { inject, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import EffortSlider from "./EffortSlider.vue";
import ModelRefresh from "./ModelRefresh.vue";
import { t } from "./i18n.js";

const props = defineProps({ name: { type: String, required: true }, profile: { type: Object, required: true }, portable: Boolean, hideSpeed: Boolean });
const emit = defineEmits(["model", "effort", "service-tier", "reset"]);
const { view, bridge } = inject("discussion");

const models = computed(() => bridge.launch_model_state(props.name, view.value.launch, props.profile, props.portable));
// A portable card for software that lists no models (a model API) takes the model typed in.
const model_input = computed(() => props.portable && !adapter_profile(props.profile.adapter)?.models);
const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };
const effort_items = computed(() => {
  // A portable card or a software that lists no models (a model API) offers the levels its profile declares.
  const facts = adapter_profile(props.profile.adapter);
  const levels = models.value.efforts || (props.portable || !facts?.models ? facts?.efforts : null);
  return levels?.length ? [{ label: t('默认强度'), value: "" }, ...levels.map((level) => ({ label: EFFORT_LABELS[level] || level, value: level }))] : null;
});

/** Read a catalog with this member's effective profile without saving it to room settings. */
function load_models(force = false) {
  return bridge.load_launch_models(props.name, force, props.profile);
}
// The list is read as soon as the software is known (the card also reads it ahead of being turned over; reads share one request).
watch(() => [view.value.launch.available, props.profile.adapter], ([available, adapter]) => { if (available && adapter) load_models(); }, { immediate: true });
defineExpose({ load_models, models });
</script>

<template>
  <div class="model-effort-picker">
    <div class="expert-card-field">
      <span>{{ t('模型') }}</span>
      <UInput v-if="model_input" :model-value="profile.model || ''" :placeholder="t('留空使用默认模型')" :aria-label="t('{value1} 使用的模型', { value1: name })" size="xs" class="w-full" @update:model-value="emit('model', $event)" />
      <div v-else class="model-picker"><USelectMenu value-key="value" :model-value="profile.model || '__default__'" :items="models.items" :title="models.source" :ui="{ base: 'model-select', content: 'model-select-menu' }" :aria-label="t('{value1} 使用的模型', { value1: name })" size="xs" class="w-full" @update:model-value="emit('model', $event)" /><ModelRefresh :loading="models.refreshing" :disabled="!view.launch.available" @refresh="load_models(true)" /></div>
    </div>
    <div v-if="models.loading || models.error" class="expert-card-catalog model-catalog-slot">
      <span :title="models.error">{{ models.loading ? t('正在读取软件模型列表…') : models.error }}</span>
      <button v-if="!models.loading && models.error && view.launch.available" type="button" @click="load_models(true)">{{ t('重试') }}</button>
    </div>
    <div class="expert-card-effort model-effort-slot">
      <EffortSlider v-if="effort_items" :caption="t('强度')" :items="effort_items" :model-value="profile.effort || ''" :label="t('{value1} 的思考强度', { value1: name })" @update:model-value="emit('effort', $event)" />
      <p v-else class="model-effort-note" :title="models.effort_note">{{ models.effort_note }}</p>
    </div>
    <div v-if="!hideSpeed" class="expert-card-field model-speed-slot">
      <span>{{ t('速度') }}</span>
      <SpeedTierSwitch :value="profile.service_tier" :items="models.service_tier_items" :label="t('速度')" @change="emit('service-tier', $event)" />
    </div>
    <button type="button" class="expert-card-defaults" :title="t('留空使用 CLI 默认值')" :aria-label="t('恢复 {value1} 的默认模型与强度', { value1: name })" :disabled="!profile.model && !profile.effort && (hideSpeed || !profile.service_tier)" @click="emit('reset')">{{ t('恢复默认') }}</button>
  </div>
</template>

<style scoped>
.model-effort-picker { display: contents; }
.model-catalog-slot { display: flex; align-items: center; gap: 8px; min-block-size: 1.5em; }
.model-catalog-slot > span { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-effort-slot { display: grid; align-items: center; min-width: 0; block-size: 46px; }
.model-effort-note { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin: 0; color: var(--ui-text-muted); font-size: 11px; line-height: 1.6; }
</style>

<style>
.speed-tier-unavailable {
  display: block;
  height: 28px;
  min-width: 0;
  overflow: hidden;
  color: var(--ui-text-muted);
  font-size: 11px;
  line-height: 28px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
