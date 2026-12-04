<script setup>
/**
 * The software one MOSS window runs on, the same for 主理人, the private chat and a group (#16489): a single-choice row of
 * this computer's configured software, one per saved preset so two API presets both show (#24035; shown when choosing or
 * changing), then a card with the chosen one's model and
 * strength (the expert card's `ModelEffortPicker`) and 更换软件. A group lists only software that the runner can start read-only
 * (`lockdown`, `lockdown_support`). `fallback` / `fallbackPreset` is the software used while nothing is chosen (a group
 * follows 主理人). A saved choice without `preset` (or with one no longer configured) means the first preset of its software.
 *
 * Props: `value` (`{adapter, preset, model, effort, service_tier}`), `choosing` (MOSS's first page: the row always, a hint before a pick),
 * `lockdown`, `fallback`, `fallbackPreset`; v-model `changing`. Emits `update` with patches to the choice.
 */
import { computed, inject } from "vue";
import { adapter_profile, lockdown_support } from "../runner/adapters/profiles.mjs";
import ModelEffortPicker from "./ModelEffortPicker.vue";
import { t } from "./i18n.js";

const props = defineProps({ value: { type: Object, default: () => ({}) }, choosing: Boolean, lockdown: Boolean, fallback: { type: String, default: "" }, fallbackPreset: { type: String, default: "" } });
const changing = defineModel("changing", { type: Boolean, default: false });
const emit = defineEmits(["update"]);
const { view, bridge } = inject("discussion");

// Keyed by the saved preset name (`Claude`, `OpenAI-2`); presets sharing a display name add the preset name to tell apart.
const presets = computed(() => {
  const result = new Map();
  for (const [preset, { adapter }] of Object.entries(view.value.launch.saved_profiles || {})) {
    const software = adapter_profile(adapter);
    if (!software || (props.lockdown && !lockdown_support(adapter, { no_desktop: Boolean(view.value.launch.full_access_only?.includes(adapter)) }).supported)) continue;
    const name = software.platform || bridge.platform_of(preset);
    result.set(preset, { ...bridge.identities[name], preset, adapter, name: software.platform ? t(software.label) : bridge.default_name(name) });
  }
  const items = [...result.values()];
  for (const item of items) if (items.some((other) => other !== item && other.name === item.name)) item.name = `${item.name} · ${item.preset}`;
  return result;
});
const current = computed(() => {
  const adapter = props.value.adapter || props.fallback, preset = props.value.adapter ? props.value.preset : props.fallbackPreset;
  const named = presets.value.get(preset);
  return named?.adapter === adapter ? named : [...presets.value.values()].find((item) => item.adapter === adapter) || null;
});
const adapter = computed(() => props.value.adapter || props.fallback);
const candidates = computed(() => [...presets.value.values()].map((item) => ({ ...item, selected: item === current.value })));
const chosen = computed(() => current.value);
const profile = computed(() => ({ ...(view.value.launch.profiles?.[chosen.value?.preset] || {}), adapter: adapter.value, model: props.value.model || "", effort: props.value.effort || "", service_tier: props.value.service_tier || "" }));
const show_row = computed(() => (props.choosing || changing.value || !chosen.value) && candidates.value.length);

function choose(item) {
  if (item === current.value && props.value.adapter) return;
  const patch = { adapter: item.adapter, preset: item.preset, model: "", effort: "" };
  const target = { ...view.value.launch.profiles?.[item.preset], ...patch };
  emit("update", { ...patch, ...incompatible_speed(item.preset, target) });
}

function incompatible_speed(preset, target) {
  if (!profile.value.service_tier) return {};
  const { service_tier_items } = bridge.launch_model_state(preset, view.value.launch, target, true);
  return service_tier_items?.some(({ value, disabled }) => value === profile.value.service_tier && !disabled) ? {} : { service_tier: "" };
}

function change_model(value) {
  const model = value === "__default__" ? "" : String(value || "").trim();
  emit("update", { model, effort: "", ...incompatible_speed(chosen.value.preset, { ...profile.value, model }) });
}
</script>

<template>
  <div class="moss-software">
    <div v-if="show_row" class="steward-software-choices" role="radiogroup" :aria-label="t('选择 MOSS 软件')">
      <button v-for="item in candidates" :key="item.preset" type="button" role="radio" :aria-checked="item.selected" :class="{ 'is-selected': item.selected }" @click="choose(presets.get(item.preset))">
        <UAvatar :src="item.icon" :text="item.initials" size="2xs" class="channel-avatar" :class="item.style" /><span>{{ item.name }}</span>
      </button>
    </div>
    <p v-else-if="!candidates.length && view.launch.available" class="fine-print">{{ lockdown ? t("这台电脑没有能在群窗口以只读档运行的 AI 软件。") : t("这台电脑还没有配置可用的 AI 软件。") }}</p>
    <div v-if="chosen" class="steward-software-card">
      <div class="steward-software-name"><UAvatar :src="chosen.icon" :text="chosen.initials" size="sm" class="channel-avatar" :class="chosen.style" /><strong>{{ chosen.name }}</strong>
        <small v-if="!value.adapter && fallback" class="steward-software-follow">{{ t("跟主理人相同") }}</small></div>
      <!-- The expert card's own model list, refresh and strength (#15717): one way to choose a model across the site. -->
      <ModelEffortPicker :key="chosen.preset" :name="chosen.preset" :profile="profile" portable
        @model="change_model" @effort="emit('update', { effort: $event })"
        @service-tier="emit('update', { service_tier: $event })" @reset="emit('update', { model: '', effort: '', service_tier: '' })" />
    </div>
    <!-- Before a pick, one hint line instead of an empty card's worth of blank (#17302); the card comes with the user's pick. -->
    <p v-else-if="choosing && candidates.length" class="steward-software-hint">{{ t("先选一个软件") }}</p>
    <slot />
    <UButton v-if="!choosing && !changing && chosen" class="justify-self-start" icon="i-lucide-arrow-left-right" :label="t('更换软件')" size="xs" color="neutral" variant="soft" @click="changing = true" />
  </div>
</template>

<style scoped>
.moss-software { display: grid; gap: 8px; min-width: 0; }
/* One pick among the configured software: the new-room chips' pill look, the chosen one filled (#15658). */
.steward-software-choices { display: flex; flex-wrap: wrap; gap: 6px; }
.steward-software-choices > button { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 3px 12px 3px 4px; border: 1px solid var(--ui-border); border-radius: 999px; color: var(--ui-text-toned); font-size: 13px; transition: background .12s, border-color .12s, color .12s; }
@media (hover: hover) { .steward-software-choices > button:hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); } }
.steward-software-choices > button.is-selected { border-color: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 70%, transparent); background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 16%, transparent); color: var(--ui-text-highlighted); font-weight: 600; }
/* The model list's loading or error line shares the 恢复默认 row instead of a blank row of its own (#15841). */
.steward-software-card { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-areas: "name name" "field field" "effort effort" "defaults catalog"; align-content: start; gap: 8px; width: min(100%, 340px); padding: 12px; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); text-align: left; }
.steward-software-name { grid-area: name; display: flex; align-items: center; gap: 8px; min-width: 0; }
.steward-software-name > strong { color: var(--ui-text-highlighted); font-size: 14px; }
.steward-software-follow { color: var(--ui-text-dimmed); font-size: 12px; }
.steward-software-card :deep(.model-effort-slot) { grid-area: effort; }
/* The shared model picker as it sits in MOSS's card: label and control in two columns, its notes and 恢复默认 in the flow. */
.steward-software-card :deep(.expert-card-field) { grid-area: field; display: grid; grid-template-columns: 3em minmax(0, 1fr); align-items: center; gap: 8px; color: var(--ui-text-muted); font-size: 12px; }
.steward-software-card:has(.model-speed-slot) { grid-template-areas: "name name" "field field" "effort effort" "speed speed" "defaults catalog"; }
.steward-software-card :deep(.expert-card-field.model-speed-slot) { grid-area: speed; }
.steward-software-card:lang(en) :deep(.speed-tier-switch) { flex-wrap: wrap; }
.steward-software-card :deep(.expert-card-catalog) { grid-area: catalog; display: flex; gap: 8px; min-width: 0; color: var(--ui-text-dimmed); font-size: 11px; text-align: right; }
.steward-software-card :deep(.expert-card-catalog > button) { flex-shrink: 0; color: var(--channel-accent); }
.steward-software-card :deep(.expert-card-note) { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.steward-software-card :deep(.expert-card-defaults) { grid-area: defaults; justify-self: start; padding: 0; color: var(--ui-text-muted); font-size: 12px; }
.steward-software-card :deep(.expert-card-defaults:hover:not(:disabled)) { color: var(--channel-accent); }
.steward-software-card :deep(.expert-card-defaults:disabled) { opacity: .4; }
.steward-software-hint { margin: 0; color: var(--ui-text-muted); font-size: 13px; }
.fine-print { margin: 0; color: var(--ui-text-muted); font-size: 13px; line-height: 1.55; }
</style>
