<script setup>
import { computed, ref } from "vue";
import UPopover from "@nuxt/ui/components/Popover.vue";
import { use_model_search } from "./ModelEffortPicker.vue";
import { t } from "./i18n.js";

const props = defineProps({
  mode: String,
  params: { type: Object, default: () => ({}) },
  imageSettings: { type: Object, default: () => ({}) },
  videoSettings: { type: Object, default: () => ({}) },
  attachments: { type: Array, default: () => [] },
  // Ways to produce the result ({ value, label, icon, disabled, hint }); `method` is the one in effect.
  methods: { type: Array, default: () => [] },
  method: { type: String, default: "" },
  defaultMethod: { type: String, default: "" },
  disabled: Boolean,
  settingsDisabled: Boolean,
  generating: Boolean,
});
const emit = defineEmits(["update:params", "open-settings"]);
const panel_open = ref(false);

const IMAGE_PIXELS = 8294400;
const HOST_VIDEO_MAX_SECONDS = 600;
const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"];
const VIDEO_SIZES = ["720x1280", "1280x720", "1024x1792", "1792x1024"];
const QUALITIES = ["low", "medium", "high", "xhigh", "max"];
const IMAGE_RATIO_META = {
  "1024x1024": { short: "1:1", shape: "square" },
  "1536x1024": { short: "3:2", shape: "wide" },
  "1024x1536": { short: "2:3", shape: "tall" },
};

const is_image = computed(() => props.mode === "image");
const is_model = computed(() => props.mode === "model");
// A request written for the host instead of a call to the media service.
const via_host = computed(() => is_model.value || (props.mode === "video" && props.method !== "service"));
const settings = computed(() => is_image.value ? props.imageSettings : is_model.value ? {} : props.videoSettings);
const limits = computed(() => settings.value?.limits || {});
const max_n = computed(() => props.params.output_format === "svg" ? 1 : limits.value.max_n ?? 10);
const max_pixels = computed(() => limits.value.max_pixels ?? IMAGE_PIXELS);
const max_megapixels = computed(() => (max_pixels.value / 1_000_000).toFixed(1).replace(/\.0$/, ""));
const service_seconds = computed(() => limits.value.max_seconds ?? 12);
const max_seconds = computed(() => via_host.value ? HOST_VIDEO_MAX_SECONDS : service_seconds.value);
const max_quality = computed(() => limits.value.max_quality ?? "max");
const pictures = computed(() => props.attachments.filter(item =>
  (item.file?.type || item.content_type || item.type || "").startsWith("image/")));
const is_edit = computed(() => pictures.value.length > 0);

const size_presets = computed(() => IMAGE_SIZES.filter(size => {
  const [width, height] = size.split("x").map(Number);
  return width * height <= max_pixels.value;
}));
const chosen_size = computed(() => {
  const size = props.params.size || "";
  if (size === "auto") return "";
  return is_image.value && size && !size_presets.value.includes(size) ? "custom" : size;
});
const is_custom_size = computed(() => Boolean(props.params.custom_size || chosen_size.value === "custom"));
const default_side = computed(() => Math.floor(Math.min(1024, Math.sqrt(max_pixels.value)) / 16) * 16);
const dimensions = computed(() => props.params.size?.includes("x")
  ? props.params.size.split("x").map(Number) : [default_side.value, default_side.value]);

const options = values => values.map(value => ({ value, label: value }));
const automatic = (values = []) => [{ value: "", label: t("默认") }, ...options(values)];

const image_size_cards = computed(() => [
  {
    value: "",
    label: max_pixels.value < IMAGE_PIXELS ? t("未选择") : t("默认"),
    shape: "auto",
    disabled: max_pixels.value < IMAGE_PIXELS,
  },
  ...size_presets.value.map(size => ({
    value: size,
    label: IMAGE_RATIO_META[size]?.short || size.replace("x", "×"),
    detail: size.replace("x", "×"),
    shape: IMAGE_RATIO_META[size]?.shape || "square",
  })),
  { value: "custom", label: t("自定义"), shape: "custom" },
]);

function video_shape(size) {
  const [width, height] = size.split("x").map(Number);
  if (!width || !height || width === height) return "square";
  return width > height ? "wide" : "tall";
}

const video_size_cards = computed(() => [
  { value: "", label: t("默认"), shape: "auto" },
  ...(limits.value.allowed_sizes ?? VIDEO_SIZES).map(size => ({
    value: size,
    label: size.replace("x", "×"),
    shape: video_shape(size),
  })),
]);

const video_duration_presets = computed(() => [4, 8, 12].filter(sec => sec <= service_seconds.value));
const quality_options = computed(() => automatic(QUALITIES.slice(0, QUALITIES.indexOf(max_quality.value) + 1)));
const format_options = computed(() => [
  { value: "", label: t("默认") },
  ...(is_edit.value ? ["png", "jpeg", "webp", "gif"] : ["png", "jpeg", "webp", "gif", "svg"])
    .map(value => ({ value, label: value.toUpperCase() })),
]);
const background_options = computed(() => [
  { value: "", label: t("默认") },
  { value: "opaque", label: t("不透明") },
  ...(["", "png", "webp"].includes(props.params.output_format || "") ? [{ value: "transparent", label: t("透明") }] : []),
]);
const complexity_options = computed(() => [
  { value: "", label: t("默认") },
  { value: "low", label: t("低") },
  { value: "medium", label: t("中") },
  { value: "high", label: t("高") },
]);
const moderation_options = computed(() => [
  { value: "", label: t("默认") },
  { value: "low", label: t("宽松") },
]);
const fidelity_options = computed(() => [
  { value: "", label: t("默认") },
  { value: "low", label: t("低") },
  { value: "high", label: t("高") },
]);
const roles = computed(() => [
  { value: "reference", label: t("参考图") },
  { value: "mask", label: t("蒙版") },
  { value: "markup", label: t("标注") },
]);
const models = computed(() => [...new Set(settings.value?.catalog || [])]
  .sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }))
  .map(value => ({ value, label: value })));
const { items: model_items, on_input: search_models, on_open: reset_model_search } = use_model_search(() => models.value);

const unavailable_method = computed(() => props.methods.find(item => item.disabled && item.hint));
const chosen_method_label = computed(() => props.params.method
  ? props.methods.find(item => item.value === props.method)?.label : "");
const panel_title = computed(() => is_image.value ? t("生图参数") : is_model.value ? t("模型参数") : t("视频参数"));
const panel_icon = computed(() => is_image.value ? "i-lucide-image" : is_model.value ? "i-lucide-box" : "i-lucide-clapperboard");

const has_custom_params = computed(() => Object.keys(props.params).some(key => key !== "n"));
const image_count = computed(() => Math.min(props.params.n ?? 1, max_n.value));
const active_size_caption = computed(() => {
  if (!props.params.size || props.params.size === "auto") return "";
  return props.params.size.replace("x", " × ");
});

const trigger_summary = computed(() => {
  if (props.generating) return t("生成中");
  if (is_image.value) {
    const parts = [];
    if (is_custom_size.value) parts.push(`${dimensions.value[0]}×${dimensions.value[1]}`);
    else if (props.params.size && props.params.size !== "auto")
      parts.push(IMAGE_RATIO_META[props.params.size]?.short || props.params.size.replace("x", "×"));
    if (props.params.quality) parts.push(props.params.quality);
    if (props.params.output_format) parts.push(props.params.output_format.toUpperCase());
    if (parts.length) return parts.slice(0, 3).join(" · ");
    if (props.params.model) return props.params.model;
    return t("媒体参数");
  }
  const parts = chosen_method_label.value ? [chosen_method_label.value] : [];
  if (is_model.value) {
    if (props.params.split) parts.push(t("拆分部件"));
    return parts.length ? parts.join(" · ") : t("媒体参数");
  }
  if (props.params.size) parts.push(props.params.size.replace("x", "×"));
  if (props.params.seconds) parts.push(`${props.params.seconds}s`);
  if (parts.length) return parts.slice(0, 3).join(" · ");
  if (props.params.model && !via_host.value) return props.params.model;
  return t("媒体参数");
});

const quota_summary = computed(() => via_host.value ? t("交给主持人")
  : is_image.value ? t("最高 {quality} · {mp} MP", { quality: max_quality.value, mp: max_megapixels.value })
    : t("最长 {seconds} 秒", { seconds: max_seconds.value }));

function update(patch) {
  const params = { ...props.params, ...patch };
  for (const key of Object.keys(params)) if (params[key] === undefined || params[key] === "") delete params[key];
  emit("update:params", params);
}

function set_method(value) {
  // The service caps a clip's length; a length chosen for another method is brought back under it.
  const seconds = value === "service" && props.params.seconds > service_seconds.value ? service_seconds.value : props.params.seconds;
  update({ method: value === props.defaultMethod ? undefined : value, seconds });
}

function pick_file(key, event) {
  const [file] = event.target.files;
  event.target.value = "";
  if (file) update({ [key]: file });
}

function set_image_count(event) {
  const count = Number(event.target.value);
  update({ n: count > 1 ? count : undefined });
}

function reset_options() {
  emit("update:params", is_image.value && props.params.n > 1 ? { n: props.params.n } : {});
}

function set_option(key, value) {
  if (key === "size" && value === "custom") {
    update({ size: `${dimensions.value[0]}x${dimensions.value[1]}`, custom_size: true });
    return;
  }
  if (key === "size") update({ size: value, custom_size: undefined });
  else if (key === "output_format") update({
    output_format: value, ...(value === "svg" ? { n: 1 } : {}),
    ...(!["png", "webp", ""].includes(value) && props.params.background === "transparent" ? { background: undefined } : {}),
    ...(!["jpeg", "webp"].includes(value) ? { output_compression: undefined } : {}),
    ...(value !== "gif" ? { frame_count: undefined, frame_duration_ms: undefined } : {}),
    ...(value !== "svg" ? { svg_model: undefined, svg_reasoning_effort: undefined } : {}),
    ...(value === "gif" && Object.values(props.params.attachment_roles || {}).includes("mask") ? { attachment_roles: undefined } : {}),
  });
  else update({ [key]: value });
}

function set_number(key, event, min, max, step = 1) {
  const input = event.target;
  const value = Number.isFinite(input.valueAsNumber)
    ? Math.min(max, Math.max(min, Math.round(input.valueAsNumber / step) * step))
    : undefined;
  input.value = value ?? "";
  update({ [key]: value });
}

function set_dimension(index, event) {
  const input = event.target;
  const next = [...dimensions.value];
  const other = next[1 - index];
  const min = Math.ceil(Math.max(other / 3, 655360 / other) / 16) * 16;
  const max = Math.floor(Math.min(3840, other * 3, max_pixels.value / other) / 16) * 16;
  const value = input.valueAsNumber;
  if (Number.isFinite(value) && min <= max) next[index] = Math.min(max, Math.max(min, Math.round(value / 16) * 16));
  input.value = next[index];
  update({ size: next.join("x"), custom_size: true });
}

function set_role(id, role) {
  // Mask and markup are mutually exclusive. The rest of the attachments remain references.
  const attachment_roles = role === "reference" ? { ...props.params.attachment_roles } : {};
  if (role === "reference") delete attachment_roles[id];
  else attachment_roles[id] = role;
  update({ attachment_roles });
}

function role_disabled(item, role) {
  if (role === "reference") return false;
  const mime = item.file?.type || item.content_type || item.type;
  return pictures.value.length < 2 || mime !== "image/png" || (role === "mask" && props.params.output_format === "gif");
}
</script>

<template>
  <div class="media-bar" role="group" :aria-label="t('媒体参数')">
    <UPopover v-model:open="panel_open" :content="{ side: 'top', align: 'start', sideOffset: 8, collisionPadding: 12 }" :ui="{ content: 'channel-menu media-popover' }">
      <button
        type="button"
        class="media-trigger"
        :class="{ 'is-customized': has_custom_params, 'is-open': panel_open }"
        :disabled="disabled || generating"
        :aria-label="t('媒体参数')"
        :title="`${trigger_summary} · ${quota_summary}`"
      >
        <UIcon name="i-lucide-sliders-horizontal" class="media-trigger-icon" aria-hidden="true" />
        <span class="media-trigger-text">{{ trigger_summary }}</span>
        <UIcon name="i-lucide-chevron-up" class="media-trigger-caret" aria-hidden="true" />
      </button>

      <template #content>
        <div class="media-panel">
          <header class="media-panel-head">
            <div class="media-panel-title">
              <UIcon :name="panel_icon" class="media-head-icon" aria-hidden="true" />
              <strong>{{ panel_title }}</strong>
              <span class="media-quota-pill" :title="quota_summary">{{ quota_summary }}</span>
            </div>
            <div class="media-panel-actions">
              <button v-if="has_custom_params" type="button" class="media-head-btn" @click="reset_options">
                {{ t('恢复默认') }}
              </button>
              <button type="button" class="media-head-btn" :disabled="disabled || settingsDisabled" @click="panel_open = false; emit('open-settings', mode)">
                <UIcon name="i-lucide-settings-2" aria-hidden="true" />
                <span>{{ t('设置') }}</span>
              </button>
            </div>
          </header>

          <div class="media-panel-body">
            <!-- How the result is produced: the host and its members, or the media service -->
            <div v-if="methods.length" class="media-block">
              <span class="media-label">{{ t('生成方式') }}</span>
              <div class="media-method-grid" :data-count="methods.length" role="radiogroup" :aria-label="t('生成方式')">
                <button
                  v-for="item in methods"
                  :key="item.value || 'default'"
                  type="button"
                  role="radio"
                  class="media-ratio-btn"
                  :aria-checked="method === item.value"
                  :disabled="item.disabled"
                  :title="item.disabled ? item.hint : item.label"
                  @click="set_method(item.value)"
                >
                  <UIcon v-if="item.icon" :name="item.icon" class="media-method-icon" aria-hidden="true" />
                  <span>{{ item.label }}</span>
                </button>
              </div>
              <small v-if="unavailable_method" class="media-method-hint">{{ t('{method}：{hint}', { method: unavailable_method.label, hint: unavailable_method.hint }) }}</small>
            </div>

            <!-- Model selector -->
            <div v-if="!is_model" class="media-block" :class="{ 'is-off': via_host }">
              <div class="media-label-row">
                <span class="media-label">{{ t('模型') }}</span>
                <small v-if="settings?.model && !params.model" class="media-meta">{{ settings.model }}</small>
              </div>
              <UInputMenu
                mode="autocomplete"
                ignore-filter
                :model-value="params.model || ''"
                :items="model_items"
                value-key="value"
                :placeholder="settings?.model || t('默认')"
                :aria-label="t('模型')"
                :disabled="via_host"
                :ui="{ content: 'channel-select-menu model-select-menu' }"
                size="xs"
                class="w-full min-w-0"
                @input="search_models"
                @update:open="reset_model_search"
                @update:model-value="update({ model: $event })"
              />
            </div>

            <!-- Image parameters -->
            <template v-if="is_image">
              <div class="media-block">
                <div class="media-label-row">
                  <span class="media-label">{{ t('尺寸') }}</span>
                  <small v-if="active_size_caption" class="media-meta">{{ active_size_caption }} px</small>
                </div>
                <div class="media-ratio-grid" role="radiogroup" :aria-label="t('尺寸')">
                  <button
                    v-for="card in image_size_cards"
                    :key="card.value || 'default'"
                    type="button"
                    role="radio"
                    class="media-ratio-btn"
                    :aria-checked="(is_custom_size ? 'custom' : chosen_size) === card.value"
                    :disabled="card.disabled"
                    :title="card.disabled ? t('此房间的生图像素受限，请在媒体参数中指定尺寸。') : card.detail || card.label"
                    @click="!card.disabled && set_option('size', card.value)"
                  >
                    <i v-if="card.shape !== 'auto'" class="media-ratio-frame" :data-shape="card.shape" aria-hidden="true" />
                    <span>{{ card.label }}</span>
                  </button>
                </div>

                <div v-if="is_custom_size" class="media-custom-dims">
                  <label class="media-dim-field">
                    <span class="media-dim-tag">W</span>
                    <input type="number" :value="dimensions[0]" min="16" max="3840" step="16" :aria-label="t('宽度（像素）')" @change="set_dimension(0, $event)">
                    <small>px</small>
                  </label>
                  <span class="media-dim-x" aria-hidden="true">×</span>
                  <label class="media-dim-field">
                    <span class="media-dim-tag">H</span>
                    <input type="number" :value="dimensions[1]" min="16" max="3840" step="16" :aria-label="t('高度（像素）')" @change="set_dimension(1, $event)">
                    <small>px</small>
                  </label>
                </div>
              </div>

              <div class="media-block">
                <span class="media-label">{{ t('画质') }}</span>
                <div class="media-seg-strip" role="radiogroup" :aria-label="t('画质')">
                  <button
                    v-for="item in quality_options"
                    :key="item.value || 'default'"
                    type="button"
                    role="radio"
                    :aria-checked="(params.quality ?? '') === item.value"
                    @click="set_option('quality', item.value)"
                  >{{ item.label }}</button>
                </div>
              </div>

              <div class="media-grid-2">
                <label class="media-field">
                  <span class="media-label">{{ t('格式') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.output_format ?? ''" @change="set_option('output_format', $event.target.value)">
                      <option v-for="item in format_options" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>

                <label class="media-field">
                  <span class="media-label">{{ t('背景') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.background ?? ''" @change="set_option('background', $event.target.value)">
                      <option v-for="item in background_options" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>

                <label class="media-field">
                  <span class="media-label">{{ t('复杂度') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.complexity ?? ''" @change="set_option('complexity', $event.target.value)">
                      <option v-for="item in complexity_options" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>

                <label class="media-field">
                  <span class="media-label">{{ t('内容审核') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.moderation ?? ''" @change="set_option('moderation', $event.target.value)">
                      <option v-for="item in moderation_options" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>

                <label v-if="is_edit" class="media-field">
                  <span class="media-label">{{ t('输入保真度') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.input_fidelity ?? ''" @change="set_option('input_fidelity', $event.target.value)">
                      <option v-for="item in fidelity_options" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>

                <label v-if="params.output_format === 'jpeg' || params.output_format === 'webp'" class="media-field">
                  <span class="media-label">{{ t('压缩率') }}</span>
                  <span class="media-input-suffix">
                    <input type="number" :value="params.output_compression ?? ''" :placeholder="t('默认')" :min="0" :max="100" step="1" @change="set_number('output_compression', $event, 0, 100, 1)">
                    <small>%</small>
                  </span>
                </label>
              </div>

              <!-- Format-specific advanced subcard -->
              <div v-if="params.output_format === 'gif'" class="media-subcard media-grid-2">
                <label class="media-field">
                  <span class="media-label">{{ t('GIF 帧数') }}</span>
                  <input class="media-plain-input" type="number" :value="params.frame_count ?? ''" :placeholder="t('默认')" :min="2" :max="16" step="1" @change="set_number('frame_count', $event, 2, 16, 1)">
                </label>
                <label class="media-field">
                  <span class="media-label">{{ t('GIF 帧时长（毫秒）') }}</span>
                  <span class="media-input-suffix">
                    <input type="number" :value="params.frame_duration_ms ?? ''" :placeholder="t('默认')" :min="20" :max="2000" step="10" @change="set_number('frame_duration_ms', $event, 20, 2000, 10)">
                    <small>ms</small>
                  </span>
                </label>
              </div>

              <div v-if="params.output_format === 'svg' && !is_edit" class="media-subcard media-grid-2">
                <label class="media-field">
                  <span class="media-label">{{ t('SVG 模型') }}</span>
                  <input class="media-plain-input" :value="params.svg_model || ''" :placeholder="t('默认')" @change="update({ svg_model: $event.target.value.trim() })">
                </label>
                <label class="media-field">
                  <span class="media-label">{{ t('SVG 推理强度') }}</span>
                  <span class="media-select-wrap">
                    <select :value="params.svg_reasoning_effort ?? ''" @change="set_option('svg_reasoning_effort', $event.target.value)">
                      <option v-for="item in automatic(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>
              </div>

              <!-- Reference / Mask / Markup role assignment -->
              <div v-if="is_edit" class="media-roles-box">
                <p class="media-roles-hint">{{ t('蒙版和标注只可二选一，使用透明 PNG。输入保真度应按模型能力选择。') }}</p>
                <label v-for="item in pictures" :key="item.id" class="media-role-row">
                  <img v-if="item.preview_url" :src="item.preview_url" alt="" class="media-role-thumb">
                  <span v-else class="media-role-thumb is-icon"><UIcon name="i-lucide-image" aria-hidden="true" /></span>
                  <span class="media-role-name" :title="item.file?.name || item.file_name || item.name">{{ item.file?.name || item.file_name || item.name }}</span>
                  <span class="media-select-wrap media-role-select">
                    <select :value="params.attachment_roles?.[item.id] || 'reference'" @change="set_role(item.id, $event.target.value)">
                      <option v-for="role in roles" :key="role.value" :value="role.value" :disabled="role_disabled(item, role.value)">{{ role.label }}</option>
                    </select>
                    <UIcon name="i-lucide-chevron-down" class="media-select-caret" aria-hidden="true" />
                  </span>
                </label>
              </div>
            </template>

            <!-- 3D model request -->
            <template v-else-if="is_model">
              <div class="media-grid-2">
                <div v-for="picker in [{ key: 'image', label: t('参考图'), icon: 'i-lucide-image', accept: 'image/*' }, { key: 'mesh', label: t('参考模型'), icon: 'i-lucide-box', accept: '.glb,.gltf,.obj,.fbx,.stl' }]" :key="picker.key" class="media-field">
                  <span class="media-label">{{ picker.label }}</span>
                  <span class="media-file">
                    <label class="media-file-pick" :title="params[picker.key]?.name">
                      <UIcon :name="params[picker.key] ? picker.icon : 'i-lucide-upload'" aria-hidden="true" />
                      <span class="media-file-name" :class="{ 'is-empty': !params[picker.key] }">{{ params[picker.key]?.name || t('选择文件') }}</span>
                      <input type="file" :accept="picker.accept" :aria-label="picker.label" @change="pick_file(picker.key, $event)">
                    </label>
                    <button v-if="params[picker.key]" type="button" class="media-file-clear" :aria-label="t('移除{label}', { label: picker.label })" @click="update({ [picker.key]: undefined })">
                      <UIcon name="i-lucide-x" aria-hidden="true" />
                    </button>
                  </span>
                </div>
              </div>
            </template>

            <!-- Video parameters -->
            <template v-else>
              <div class="media-block">
                <span class="media-label">{{ t('分辨率') }}</span>
                <div class="media-ratio-grid is-video" role="radiogroup" :aria-label="t('分辨率')">
                  <button
                    v-for="card in video_size_cards"
                    :key="card.value || 'default'"
                    type="button"
                    role="radio"
                    class="media-ratio-btn"
                    :aria-checked="(params.size || '') === card.value"
                    @click="set_option('size', card.value)"
                  >
                    <i v-if="card.shape !== 'auto'" class="media-ratio-frame" :data-shape="card.shape" aria-hidden="true" />
                    <span>{{ card.label }}</span>
                  </button>
                </div>
              </div>

              <div class="media-block">
                <div class="media-label-row">
                  <span class="media-label">{{ t('时长（秒）') }}</span>
                  <small v-if="!via_host" class="media-meta">{{ t('最长 {seconds} 秒', { seconds: max_seconds }) }}</small>
                </div>
                <div class="media-duration-row">
                  <div class="media-seg-strip" role="group" :aria-label="t('时长（秒）')">
                    <button type="button" :aria-checked="!params.seconds" @click="update({ seconds: undefined })">{{ t('默认') }}</button>
                    <button v-for="sec in video_duration_presets" :key="sec" type="button" :aria-checked="params.seconds === sec" @click="update({ seconds: sec })">{{ sec }}s</button>
                  </div>
                  <span class="media-input-suffix media-duration-input">
                    <input type="number" :value="params.seconds ?? ''" :placeholder="t('默认')" :min="1" :max="max_seconds" step="1" :aria-label="t('时长（秒）')" @change="set_number('seconds', $event, 1, max_seconds, 1)">
                    <small>s</small>
                  </span>
                </div>
              </div>

              <div v-if="is_edit && !via_host" class="media-video-ref-note">
                <UIcon name="i-lucide-image" aria-hidden="true" />
                <span>{{ t('视频使用第一张图片附件作为参考图。') }}</span>
              </div>
            </template>

            <label v-if="is_image" class="media-count-section">
              <span class="media-label">{{ t('生成数量') }}</span>
              <span class="media-count">
                <select :value="image_count" :aria-label="t('生成数量')"
                  :disabled="disabled || generating || max_n <= 1" @change="set_image_count">
                  <option v-for="count in max_n" :key="count" :value="count">×{{ count }}</option>
                </select>
                <UIcon name="i-lucide-chevron-down" class="media-count-caret" aria-hidden="true" />
              </span>
            </label>

            <div v-if="is_model" class="media-count-section">
              <span class="media-label">{{ t('拆分部件') }}</span>
              <button type="button" role="switch" class="media-switch" :aria-checked="Boolean(params.split)" :aria-label="t('拆分部件')" @click="update({ split: params.split ? undefined : true })"><i aria-hidden="true" /></button>
            </div>
          </div>
        </div>
      </template>
    </UPopover>

  </div>
</template>

<style scoped>
.media-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 0 1 auto;
}

.media-count-section {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--ui-border);
}

.media-count {
  position: relative;
  flex: none;
}

.media-count select {
  appearance: none;
  display: block;
  width: 58px;
  height: 30px;
  padding-inline: 9px 21px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 8px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text-toned);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.media-count select:disabled {
  opacity: .55;
  cursor: default;
}

.media-count-caret {
  position: absolute;
  top: 50%;
  inset-inline-end: 8px;
  transform: translateY(-50%);
  width: 12px;
  height: 12px;
  pointer-events: none;
  color: var(--ui-text-muted);
}

.media-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  min-width: 0;
  max-width: 220px;
  padding: 0 9px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--ui-bg-muted) 55%, transparent);
  color: var(--ui-text-toned);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}

:global(:root[data-theme="channel-light"]) .media-trigger {
  border-color: #dfe3ea;
  background: #f6f7f9;
}

.media-trigger:not(:disabled):hover,
.media-trigger.is-open {
  background: var(--channel-ghost-hover);
  border-color: var(--ui-border-accented);
  color: var(--ui-text-highlighted);
}

.media-trigger.is-customized {
  border-color: color-mix(in srgb, var(--channel-accent) 36%, var(--ui-border));
  background: color-mix(in srgb, var(--channel-accent) 10%, transparent);
  color: var(--ui-text-highlighted);
}

.media-trigger.is-customized .media-trigger-icon {
  color: var(--channel-accent);
}

.media-trigger:disabled {
  opacity: .45;
}

.media-trigger-icon {
  flex-shrink: 0;
  width: 13.5px;
  height: 13.5px;
  color: var(--ui-text-muted);
}

.media-trigger-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.media-trigger-caret {
  flex-shrink: 0;
  width: 12px;
  height: 12px;
  color: var(--ui-text-dimmed);
  transition: transform .15s ease;
}

.media-trigger.is-open .media-trigger-caret {
  transform: rotate(180deg);
}

/* Studio parameter panel */
.media-panel {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(412px, calc(100vw - 24px));
  max-height: min(68dvh, 510px);
  font-size: 12px;
}

.media-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--ui-border-muted);
}

.media-panel-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.media-head-icon {
  flex-shrink: 0;
  width: 15px;
  height: 15px;
  color: var(--channel-accent);
}

.media-panel-title strong {
  flex-shrink: 0;
  color: var(--ui-text-highlighted);
  font-size: 13px;
  font-weight: 600;
}

.media-quota-pill {
  min-width: 0;
  overflow: hidden;
  padding: 2px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ui-text) 7%, transparent);
  color: var(--ui-text-muted);
  font-size: 10.5px;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

.media-panel-actions {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 4px;
}

.media-head-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  border-radius: 5px;
  color: var(--ui-text-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.media-head-btn > [class*="icon"] {
  width: 13px;
  height: 13px;
}

.media-head-btn:not(:disabled):hover {
  background: var(--channel-ghost-hover);
  color: var(--ui-text-highlighted);
}

.media-panel-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 14px 14px;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.media-block,
.media-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.media-label-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.media-label {
  color: var(--ui-text-muted);
  font-size: 11.5px;
  font-weight: 500;
}

.media-meta {
  min-width: 0;
  overflow: hidden;
  color: var(--ui-text-dimmed);
  font-size: 11px;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

/* Visual aspect ratio selector */
.media-ratio-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
}

.media-ratio-grid.is-video {
  grid-template-columns: repeat(auto-fit, minmax(72px, 1fr));
}

.media-ratio-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 0 6px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: color-mix(in srgb, var(--ui-bg) 70%, transparent);
  color: var(--ui-text-toned);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition: border-color .12s ease, background-color .12s ease, color .12s ease;
}

.media-ratio-btn:not(:disabled):hover {
  border-color: var(--ui-border-accented);
  color: var(--ui-text-highlighted);
}

.media-ratio-btn[aria-checked="true"] {
  border-color: color-mix(in srgb, var(--channel-accent) 55%, transparent);
  background: color-mix(in srgb, var(--channel-accent) 15%, transparent);
  color: var(--ui-text-highlighted);
}

:global(:root[data-theme="channel-light"]) .media-ratio-btn[aria-checked="true"] {
  color: var(--channel-accent);
  background: color-mix(in srgb, var(--channel-accent) 9%, #ffffff);
}

.media-ratio-btn:disabled {
  opacity: .4;
}

.media-ratio-frame {
  flex-shrink: 0;
  border: 1.5px solid currentColor;
  border-radius: 2px;
  opacity: .8;
}

.media-ratio-frame[data-shape="square"] { width: 11px; height: 11px; }
.media-ratio-frame[data-shape="wide"] { width: 14px; height: 9px; }
.media-ratio-frame[data-shape="tall"] { width: 9px; height: 14px; }
.media-ratio-frame[data-shape="custom"] { width: 11px; height: 11px; border-style: dashed; }

/* Generation method cards */
.media-method-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 5px;
}

.media-method-grid[data-count="4"] {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.media-method-grid .media-ratio-btn > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.media-method-icon {
  flex-shrink: 0;
  width: 13px;
  height: 13px;
  opacity: .85;
}

.media-method-hint {
  color: var(--ui-text-dimmed);
  font-size: 11px;
  line-height: 1.45;
}

.media-block.is-off {
  opacity: .5;
}

/* Reference file pickers */
.media-file {
  display: flex;
  align-items: center;
  height: 30px;
  min-width: 0;
  border: 1px dashed var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
}

.media-file:hover,
.media-file:focus-within {
  border-color: var(--ui-border-accented);
}

.media-file-pick {
  position: relative;
  display: flex;
  flex: 1;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 100%;
  padding: 0 8px;
  cursor: pointer;
}

.media-file-pick > [class*="icon"] {
  flex-shrink: 0;
  width: 13px;
  height: 13px;
  color: var(--ui-text-dimmed);
}

.media-file-pick input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.media-file-name {
  min-width: 0;
  overflow: hidden;
  color: var(--ui-text);
  font-size: 12px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.media-file-name.is-empty {
  color: var(--ui-text-muted);
}

.media-file-clear {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 26px;
  height: 100%;
  color: var(--ui-text-dimmed);
}

.media-file-clear:hover {
  color: var(--ui-text-highlighted);
}

.media-file-clear > [class*="icon"] {
  width: 12px;
  height: 12px;
}

/* Switch */
.media-switch {
  position: relative;
  flex: none;
  width: 34px;
  height: 20px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 999px;
  background: color-mix(in srgb, var(--ui-bg-muted) 75%, transparent);
  transition: background-color .12s ease, border-color .12s ease;
}

.media-switch i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--ui-text-muted);
  transition: transform .12s ease, background-color .12s ease;
}

.media-switch[aria-checked="true"] {
  border-color: color-mix(in srgb, var(--channel-accent) 55%, transparent);
  background: var(--channel-accent);
}

.media-switch[aria-checked="true"] i {
  background: #ffffff;
  transform: translateX(14px);
}

/* Custom pixel inputs */
.media-custom-dims {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}

.media-dim-field,
.media-input-suffix {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
}

.media-dim-field:focus-within,
.media-input-suffix:focus-within,
.media-select-wrap:focus-within,
.media-stepper:focus-within,
.media-plain-input:focus {
  border-color: var(--ui-border-accented);
}

.media-dim-tag {
  flex-shrink: 0;
  margin-right: 6px;
  color: var(--ui-text-dimmed);
  font-size: 10.5px;
  font-weight: 600;
}

.media-dim-field input,
.media-input-suffix input {
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--ui-text-highlighted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  appearance: textfield;
}

.media-dim-field input::-webkit-inner-spin-button,
.media-dim-field input::-webkit-outer-spin-button,
.media-input-suffix input::-webkit-inner-spin-button,
.media-input-suffix input::-webkit-outer-spin-button,
.media-stepper input::-webkit-inner-spin-button,
.media-stepper input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.media-dim-field small,
.media-input-suffix small {
  flex-shrink: 0;
  margin-left: 4px;
  color: var(--ui-text-dimmed);
  font-size: 11px;
}

.media-dim-x {
  color: var(--ui-text-dimmed);
  font-size: 12px;
}

/* Segmented pills inside panel (Quality / Duration presets) */
.media-seg-strip {
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 7px;
  background: color-mix(in srgb, var(--ui-bg-muted) 75%, transparent);
}

.media-seg-strip button {
  flex: 1;
  min-height: 24px;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--ui-text-muted);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color .12s ease, color .12s ease;
}

.media-seg-strip button:hover {
  color: var(--ui-text-highlighted);
}

.media-seg-strip button[aria-checked="true"] {
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
  box-shadow: var(--channel-shadow-control);
}

:global(:root[data-theme="channel-light"]) .media-seg-strip {
  background: #f2f4f7;
}

:global(:root[data-theme="channel-light"]) .media-seg-strip button[aria-checked="true"] {
  background: #ffffff;
  color: var(--channel-accent);
}

/* 2-column form grid & custom selects */
.media-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 8px;
}

.media-select-wrap {
  position: relative;
  display: flex;
  align-items: center;
  height: 30px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
}

.media-select-wrap select {
  width: 100%;
  height: 100%;
  min-width: 0;
  padding: 0 24px 0 8px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--ui-text);
  font-size: 12px;
  appearance: none;
  cursor: pointer;
}

.media-select-wrap select option {
  background: var(--ui-bg-elevated);
  color: var(--ui-text);
}

.media-select-caret {
  position: absolute;
  right: 7px;
  width: 13px;
  height: 13px;
  color: var(--ui-text-dimmed);
  pointer-events: none;
}

.media-plain-input {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text);
  font-size: 12px;
}

/* Stepper */
.media-stepper {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 28px;
  align-items: center;
  height: 30px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
  overflow: hidden;
}

.media-stepper.is-locked {
  opacity: .55;
}

.media-stepper button {
  display: grid;
  place-items: center;
  height: 100%;
  color: var(--ui-text-muted);
  font-size: 14px;
}

.media-stepper button:not(:disabled):hover {
  background: var(--channel-ghost-hover);
  color: var(--ui-text-highlighted);
}

.media-stepper button:disabled {
  opacity: .35;
}

.media-stepper input {
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--ui-text-highlighted);
  font-size: 12px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  appearance: textfield;
}

.media-subcard {
  padding: 9px 10px;
  border: 1px solid var(--ui-border-muted);
  border-radius: 8px;
  background: color-mix(in srgb, var(--ui-bg-muted) 50%, transparent);
}

/* Video duration row */
.media-duration-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 76px;
  gap: 8px;
  align-items: center;
}

.media-duration-input input {
  text-align: right;
}

/* Image edit roles & video reference hint */
.media-roles-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border: 1px solid var(--ui-border-muted);
  border-radius: 8px;
  background: color-mix(in srgb, var(--ui-bg-muted) 50%, transparent);
}

.media-roles-hint {
  margin: 0 0 2px;
  color: var(--ui-text-muted);
  font-size: 11px;
  line-height: 1.45;
}

.media-role-row {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr) 118px;
  align-items: center;
  gap: 8px;
}

.media-role-thumb {
  width: 26px;
  height: 26px;
  border-radius: 5px;
  object-fit: cover;
  border: 1px solid var(--ui-border-muted);
}

.media-role-thumb.is-icon {
  display: grid;
  place-items: center;
  background: var(--ui-bg);
  color: var(--ui-text-dimmed);
}

.media-role-name {
  min-width: 0;
  overflow: hidden;
  color: var(--ui-text);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.media-video-ref-note {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--channel-accent) 9%, transparent);
  color: var(--ui-text-toned);
  font-size: 11.5px;
}

.media-video-ref-note > [class*="icon"] {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  color: var(--channel-accent);
}

@media (pointer: coarse) {
  .media-count select {
    height: 38px;
  }
  .media-trigger {
    height: 38px;
    padding: 0 10px;
  }
}

@media (max-width: 700px) {
  .media-trigger {
    max-width: 118px;
    padding: 0 8px;
  }
  .media-ratio-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 359px) {
  .media-trigger-text,
  .media-trigger-caret {
    display: none;
  }
  .media-trigger {
    width: 38px;
    justify-content: center;
    padding: 0;
  }
}
</style>
