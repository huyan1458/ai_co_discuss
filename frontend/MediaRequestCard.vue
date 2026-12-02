<script setup>
import { computed, onBeforeUnmount, reactive, watch } from "vue";
import UAvatar from "@nuxt/ui/components/Avatar.vue";
import UBadge from "@nuxt/ui/components/Badge.vue";
import UButton from "@nuxt/ui/components/Button.vue";
import MediaGenerationStage from "./MediaGenerationStage.vue";
import { t } from "./i18n.js";

const props = defineProps({
  embedded: Boolean,
  transcriptShell: Boolean,
  mode: { type: String, default: "" },
  prompt: { type: String, default: "" },
  promptHtml: { type: String, default: "" },
  request: { type: Object, default: () => ({}) },
  status: { type: String, default: "completed" },
  statusText: { type: String, default: "" },
  errorText: { type: String, default: "" },
  items: { type: Array, default: () => [] },
  references: { type: Array, default: () => [] },
  reveal: Boolean,
  loadSource: Function,
  authorName: { type: String, default: "" },
  avatarSrc: { type: String, default: "" },
  avatarText: { type: String, default: "" },
  avatarStyle: { type: String, default: "user" },
  timeLabel: { type: String, default: "" },
  replyTo: { type: Number, default: 0 },
  canRetry: Boolean,
  retryLabel: { type: String, default: "" },
  canPublish: Boolean,
  publishLabel: { type: String, default: "" },
  canDiscard: Boolean,
  discardLabel: { type: String, default: "" },
  busy: Boolean,
});

const emit = defineEmits([
  "open",
  "open-reference",
  "open-reply",
  "revealed",
  "stage-error",
  "retry",
  "publish",
  "discard",
]);

const KNOWN_RATIOS = {
  "1024x1024": "1:1",
  "1536x1024": "3:2",
  "1024x1536": "2:3",
  "1280x720": "16:9",
  "720x1280": "9:16",
  "1792x1024": "16:9",
  "1024x1792": "9:16",
};

const resolved_mode = computed(() => {
  const m = props.mode || props.request?.mode || "";
  return m === "video" ? "video" : "image";
});

const is_video = computed(() => resolved_mode.value === "video");
const is_edit = computed(() => props.request?.action === "edit" || props.references.length > 0);

const prompt_text = computed(() => String(props.prompt || props.request?.prompt || "").trim());

const mode_badge = computed(() => {
  if (is_video.value) {
    return {
      icon: "i-lucide-clapperboard",
      label: is_edit.value ? t("图生视频") : t("视频生成"),
    };
  }
  return {
    icon: is_edit.value ? "i-lucide-wand-sparkles" : "i-lucide-sparkles",
    label: is_edit.value ? t("改图") : t("API 生图"),
  };
});

function parse_dimensions(size) {
  if (!size || size === "auto") return null;
  const parts = String(size).trim().split(/[x×]/i).map(Number);
  if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) return parts;
  return null;
}

const default_aspect_ratio = computed(() => {
  const dims = parse_dimensions(props.request?.size);
  if (dims) return `${dims[0]} / ${dims[1]}`;
  return is_video.value ? "16 / 9" : "1 / 1";
});

const ratio_value = computed(() => {
  const [w, h] = default_aspect_ratio.value.split("/").map(part => Number(part.trim()));
  return w > 0 && h > 0 ? w / h : 1;
});

const single_shape_class = computed(() => {
  if (ratio_value.value > 1.12) return "is-wide";
  if (ratio_value.value < 0.88) return "is-tall";
  return "is-square";
});

const LEVEL_LABELS = computed(() => ({
  low: t("低"),
  medium: t("中"),
  high: t("高"),
}));

const ROLE_LABELS = computed(() => ({
  reference: t("参考图"),
  mask: t("蒙版"),
  markup: t("标注"),
}));

const param_chips = computed(() => {
  const req = props.request || {};
  const chips = [];

  if (req.size && req.size !== "auto") {
    const clean = String(req.size).trim().toLowerCase();
    const full = clean.replace("x", " × ");
    const ratio = KNOWN_RATIOS[clean];
    chips.push({
      key: "size",
      label: ratio ? `${ratio} · ${clean.replace("x", "×")}` : clean.replace("x", "×"),
      shortLabel: ratio || clean.replace("x", "×"),
      title: full,
    });
  }

  if (req.quality && req.quality !== "auto") {
    chips.push({ key: "quality", label: String(req.quality), title: t("画质：{quality}", { quality: req.quality }) });
  }

  if (req.output_format) {
    const fmt = String(req.output_format).toUpperCase();
    chips.push({ key: "format", label: fmt, title: fmt });
  }

  if (!is_video.value && Number(req.n) > 1) {
    chips.push({ key: "n", label: t("{count} 张", { count: Number(req.n) }) });
  }

  if (is_video.value && Number(req.seconds) > 0) {
    chips.push({ key: "seconds", label: t("{seconds} 秒", { seconds: Number(req.seconds) }) });
  }

  if (req.background === "transparent") {
    chips.push({ key: "bg", label: t("透明底") });
  } else if (req.background === "opaque") {
    chips.push({ key: "bg", label: t("不透明底") });
  }

  if (req.complexity && LEVEL_LABELS.value[req.complexity]) {
    chips.push({ key: "complexity", label: t("复杂度：{level}", { level: LEVEL_LABELS.value[req.complexity] }) });
  }

  if (req.input_fidelity && LEVEL_LABELS.value[req.input_fidelity]) {
    chips.push({ key: "fidelity", label: t("保真度：{level}", { level: LEVEL_LABELS.value[req.input_fidelity] }) });
  }

  if (req.frame_count && Number(req.frame_count) > 0) {
    chips.push({ key: "frames", label: t("{count} 帧", { count: Number(req.frame_count) }) });
  }

  if (req.frame_duration_ms && Number(req.frame_duration_ms) > 0) {
    chips.push({ key: "frame_ms", label: t("{ms} ms/帧", { ms: Number(req.frame_duration_ms) }) });
  }

  if (req.moderation === "low") {
    chips.push({ key: "moderation", label: t("宽松审核") });
  }

  if (req.model) {
    chips.push({ key: "model", label: String(req.model), title: String(req.model), isModel: true });
  }

  return chips;
});

const status_meta = computed(() => {
  if (props.status === "running") {
    return {
      tone: "running",
      color: "primary",
      label: props.statusText || (is_video.value ? t("正在生成视频…") : t("正在生成图片…")),
    };
  }
  if (props.status === "publishing") {
    return {
      tone: "running",
      color: "primary",
      label: props.statusText || t("正在发布…"),
    };
  }
  if (props.status === "partial") {
    return {
      tone: "warning",
      color: "warning",
      label: props.statusText || t("部分完成"),
    };
  }
  if (props.status === "failed") {
    return {
      tone: "error",
      color: "error",
      label: props.statusText || t("生成失败"),
    };
  }
  return null;
});

/** Use the normal relay/cache path. For new direct images fetch bytes before the stage decodes them. */
async function read_stage_source(item, signal) {
  const src = await props.loadSource(item.file, { signal, takeover: false });
  if (!item.reveal || !item.file.content_type?.startsWith("image/") || src.startsWith("blob:")) return src;
  const url = new URL(src, location.href);
  if (url.origin !== location.origin) return src;
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("media source unavailable");
  const blob = await response.blob();
  signal.throwIfAborted();
  const object_url = URL.createObjectURL(blob);
  signal.addEventListener("abort", () => URL.revokeObjectURL(object_url), { once: true });
  return object_url;
}

const sources = reactive(new Map());
const source_reads = new Map();
watch(() => props.items, (items) => {
  for (const [id, controller] of source_reads) {
    if (items.some(item => item.id === id)) continue;
    controller.abort();
    source_reads.delete(id);
    sources.delete(id);
  }
  if (!props.loadSource) return;
  for (const item of items) {
    if (!item.file || source_reads.has(item.id)) continue;
    const controller = new AbortController();
    source_reads.set(item.id, controller);
    read_stage_source(item, controller.signal).then(src => {
      if (!controller.signal.aborted) sources.set(item.id, { src });
    }).catch(() => {
      if (controller.signal.aborted) return;
      sources.set(item.id, { failed: true });
      emit("stage-error", { item, index: props.items.findIndex(entry => entry.id === item.id) });
    });
  }
}, { immediate: true });
onBeforeUnmount(() => { for (const controller of source_reads.values()) controller.abort(); });

const slot_items = computed(() => {
  const expected = is_video.value ? 1 : Math.max(1, Math.min(10, Number(props.request?.n) || 1));
  if (props.items?.length) {
    const mapped = props.items.map((item, idx) => {
      const source = sources.get(item.id);
      return {
        key: item.id || item.attachmentId || `slot-${idx}`,
        src: item.src || source?.src || "",
        poster: item.poster || "",
        alt: item.alt || prompt_text.value || mode_badge.value.label,
        aspectRatio: item.aspectRatio || default_aspect_ratio.value,
        loading: Boolean(item.loading ?? (item.file ? !source : props.status === "running" && !item.src)),
        // Already-generated file still downloading (e.g. over the relay on another device): not a generation.
        fetching: Boolean(item.file && !source && !item.src && !(item.reveal ?? props.reveal)),
        reveal: Boolean(item.reveal ?? props.reveal),
        failed: Boolean(item.failed ?? (source?.failed || (props.status === "failed" && !item.src))),
        statusText: item.statusText || props.statusText || "",
        attachmentId: item.attachmentId || item.id || "",
        raw: item,
      };
    });
    // Pad remaining requested slots if still running or partially failed so layout never shifts.
    if ((props.status === "running" || props.status === "publishing" || props.status === "partial" || props.status === "completed") && mapped.length < expected) {
      for (let i = mapped.length; i < expected; i++) {
        mapped.push({
          key: `pending-slot-${i}`,
          src: "",
          poster: "",
          alt: prompt_text.value || mode_badge.value.label,
          aspectRatio: default_aspect_ratio.value,
          loading: props.status === "running" || props.status === "publishing",
          reveal: props.reveal,
          failed: props.status === "partial" || props.status === "completed",
          statusText: props.status === "partial" ? t("该张未能保存") : (props.statusText || ""),
          attachmentId: "",
          raw: null,
        });
      }
    }
    return mapped;
  }

  const count = props.status === "failed" ? 1 : expected;
  return Array.from({ length: count }, (_, idx) => ({
    key: `placeholder-${idx}`,
    src: "",
    poster: "",
    alt: prompt_text.value || mode_badge.value.label,
    aspectRatio: default_aspect_ratio.value,
    loading: props.status === "running" || props.status === "publishing",
    reveal: props.reveal,
    failed: props.status === "failed",
    statusText: props.status === "failed" ? (props.errorText || t("生成失败")) : (props.statusText || ""),
    attachmentId: "",
    raw: null,
  }));
});

const has_footer = computed(() =>
  Boolean(props.errorText || props.canPublish || props.canRetry || props.canDiscard),
);
</script>

<template>
  <component
    :is="embedded || transcriptShell ? 'div' : 'article'"
    class="media-request-card"
    :class="[
      embedded ? 'is-embedded' : [transcriptShell ? '' : 'channel-message channel-sending-message', 'is-standalone'],
      { 'is-transcript-shell': transcriptShell },
      `is-status-${status}`,
    ]"
    :data-author="!embedded ? avatarStyle : undefined"
  >
    <!-- Standalone header matching .channel-message-byline pixel-for-pixel so pending -> saved swaps with 0px shift. -->
    <div v-if="!embedded" class="channel-message-byline">
      <UAvatar
        :src="avatarSrc || undefined"
        :text="avatarText || '?'"
        :alt="authorName || t('用户')"
        size="md"
        class="channel-avatar"
        :class="avatarStyle"
      />
      <div class="channel-message-meta">
        <div class="channel-message-author">
          <strong>{{ authorName || t('用户') }}</strong>
        </div>
      </div>
      <div class="channel-message-provenance channel-message-facts">
        <UBadge
          v-if="status_meta"
          :label="status_meta.label"
          :color="status_meta.color"
          variant="soft"
          size="xs"
        />
        <time v-if="timeLabel">{{ timeLabel }}</time>
      </div>
    </div>

    <UButton
      v-if="!embedded && replyTo"
      :label="t('回复 #{value1}', { value1: replyTo })"
      icon="i-lucide-corner-up-left"
      variant="link"
      color="neutral"
      size="xs"
      class="channel-message-reference"
      @click="emit('open-reply', replyTo)"
    />

    <!-- Prompt text -->
    <div v-if="promptHtml" class="media-req-prompt channel-message-text markdown-body" v-html="promptHtml" />
    <p v-else-if="prompt_text" class="media-req-prompt channel-message-text">{{ prompt_text }}</p>

    <!-- Structured request parameter chips -->
    <div class="media-req-meta" role="group" :aria-label="t('生成参数')">
      <span class="media-req-chip is-mode">
        <UIcon :name="mode_badge.icon" class="media-req-chip-icon" aria-hidden="true" />
        <span>{{ mode_badge.label }}</span>
      </span>
      <span
        v-for="chip in param_chips"
        :key="chip.key"
        class="media-req-chip"
        :class="{ 'is-model': chip.isModel }"
        :title="chip.title || chip.label"
      >
        <span class="chip-full">{{ chip.label }}</span>
        <span v-if="chip.shortLabel" class="chip-short">{{ chip.shortLabel }}</span>
      </span>
      <span v-if="embedded && status_meta" class="media-req-inline-status" :data-tone="status_meta.tone" role="status">
        <i v-if="status_meta.tone === 'running'" class="media-req-status-dot" aria-hidden="true" />
        <span>{{ status_meta.label }}</span>
      </span>
    </div>

    <!-- Input reference / mask / markup thumbnails when editing images or conditioning video -->
    <div v-if="references.length" class="media-req-refs" :aria-label="t('参考图')">
      <span class="media-req-refs-label">{{ t('输入参考') }}</span>
      <div class="media-req-refs-list">
        <button
          v-for="(ref_item, idx) in references"
          :key="ref_item.id || ref_item.src || idx"
          type="button"
          class="media-req-ref-thumb"
          :title="ref_item.name || ROLE_LABELS[ref_item.role || 'reference']"
          @click="emit('open-reference', ref_item)"
        >
          <img v-if="ref_item.src" :src="ref_item.src" :alt="ref_item.name || ROLE_LABELS[ref_item.role || 'reference']">
          <UIcon v-else name="i-lucide-image" class="size-4" aria-hidden="true" />
          <b v-if="ref_item.role && ref_item.role !== 'reference'" class="media-req-ref-role">
            {{ ROLE_LABELS[ref_item.role] || ref_item.role }}
          </b>
        </button>
      </div>
    </div>

    <!-- Bottom stage grid: n=1 adaptive frame, n>=2 clean 2-column gallery, zero horizontal overflow on 390px phones -->
    <div
      class="media-req-grid"
      :class="slot_items.length > 1 ? 'is-multi' : ['is-single', single_shape_class]"
    >
      <MediaGenerationStage
        v-for="(slot, idx) in slot_items"
        :key="slot.key"
        :src="slot.src"
        :poster="slot.poster"
        :alt="slot.alt"
        :mode="resolved_mode"
        :aspect-ratio="slot.aspectRatio"
        :loading="slot.loading"
        :fetching="Boolean(slot.fetching)"
        :reveal="slot.reveal"
        :failed="slot.failed"
        :status-text="slot.statusText"
        :attachment-id="slot.attachmentId"
        @open="emit('open', { index: idx, item: slot.raw, ...$event })"
        @revealed="emit('revealed', idx)"
        @error="emit('stage-error', { index: idx, item: slot.raw, ...$event })"
      />
    </div>

    <!-- Failure / partial completion explanation & recovery actions -->
    <div v-if="has_footer || $slots.actions" class="media-req-footer">
      <p v-if="errorText" class="media-req-error" :class="{ 'is-partial': status === 'partial' }" role="alert">
        <UIcon :name="status === 'partial' ? 'i-lucide-triangle-alert' : 'i-lucide-circle-alert'" class="media-req-error-icon" aria-hidden="true" />
        <span>{{ errorText }}</span>
      </p>
      <div v-if="canPublish || canRetry || canDiscard || $slots.actions" class="media-req-actions">
        <slot name="actions">
          <UButton
            v-if="canPublish"
            type="button"
            size="xs"
            color="primary"
            variant="soft"
            icon="i-lucide-check"
            :loading="busy"
            :label="publishLabel || t('发布已生成附件')"
            @click="emit('publish')"
          />
          <UButton
            v-if="canRetry"
            type="button"
            size="xs"
            color="primary"
            variant="soft"
            icon="i-lucide-rotate-ccw"
            :loading="busy"
            :label="retryLabel || t('重试生成')"
            @click="emit('retry')"
          />
          <UButton
            v-if="canDiscard"
            type="button"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            :disabled="busy"
            :label="discardLabel || t('放弃媒体任务')"
            @click="emit('discard')"
          />
        </slot>
      </div>
    </div>
  </component>
</template>

<style scoped>
.media-request-card {
  --req-chip-bg: #ffffff09;
  --req-chip-border: #ffffff14;
  --req-chip-fg: var(--ui-text-muted);
  --req-mode-bg: color-mix(in srgb, var(--channel-accent, #8791ff) 14%, #ffffff05);
  --req-mode-border: color-mix(in srgb, var(--channel-accent, #8791ff) 34%, transparent);
  --req-mode-fg: color-mix(in srgb, var(--channel-accent, #8791ff) 82%, #ffffff);
  --req-ref-border: #ffffff1c;

  min-width: 0;
}

.media-request-card.is-standalone:not(.is-transcript-shell) {
  padding: 16px 18px 18px;
  border-radius: 10px;
  border: 1px solid var(--channel-edge-panel, var(--ui-border));
  background: var(--ui-bg-elevated, #313338);
  box-shadow: var(--channel-shadow-panel);
}

.media-req-prompt {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ui-text);
}

.media-req-prompt.markdown-body {
  white-space: normal;
}

.media-req-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 8px;
  min-width: 0;
}

.media-req-chip {
  display: inline-flex;
  align-items: center;
  gap: 4.5px;
  max-width: 100%;
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--req-chip-border);
  background: var(--req-chip-bg);
  color: var(--req-chip-fg);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.media-req-chip.is-mode {
  border-color: var(--req-mode-border);
  background: var(--req-mode-bg);
  color: var(--req-mode-fg);
  font-weight: 600;
}

.media-req-chip-icon {
  flex-shrink: 0;
  width: 12.5px;
  height: 12.5px;
}

.media-req-chip.is-model {
  max-width: min(196px, 56vw);
}

.media-req-chip.is-model > .chip-full {
  overflow: hidden;
  text-overflow: ellipsis;
}

.chip-short {
  display: none;
}

.media-req-inline-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ui-text-toned);
  background: color-mix(in srgb, var(--channel-accent, #8791ff) 12%, transparent);
}

.media-req-inline-status[data-tone="warning"] {
  color: var(--ui-warning);
  background: color-mix(in srgb, var(--ui-warning) 14%, transparent);
}

.media-req-inline-status[data-tone="error"] {
  color: var(--ui-error);
  background: color-mix(in srgb, var(--ui-error) 14%, transparent);
}

.media-req-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--channel-accent, #8791ff);
  animation: req-status-pulse 1.6s ease-in-out infinite;
}

@keyframes req-status-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: .38; }
}

.media-req-refs {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  min-width: 0;
}

.media-req-refs-label {
  flex-shrink: 0;
  color: var(--ui-text-dimmed);
  font-size: 11.5px;
}

.media-req-refs-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.media-req-ref-thumb {
  position: relative;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  overflow: hidden;
  border-radius: 7px;
  border: 1px solid var(--req-ref-border);
  background: var(--ui-bg-muted);
  color: var(--ui-text-muted);
}

.media-req-ref-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.media-req-ref-role {
  position: absolute;
  inset: auto 0 0 0;
  padding: 1px 2px;
  background: rgb(15 17 22 / .76);
  color: #f1f5f9;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.2;
  text-align: center;
}

.media-req-grid {
  margin-top: 10px;
  width: 100%;
  min-width: 0;
}

.media-req-grid.is-single.is-wide {
  max-width: min(100%, 480px);
}

.media-req-grid.is-single.is-square {
  max-width: min(100%, 380px);
}

.media-req-grid.is-single.is-tall {
  max-width: min(100%, 296px);
}

.media-req-grid.is-multi {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  max-width: min(100%, 520px);
}

.media-req-footer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  min-width: 0;
}

.media-req-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0;
  color: var(--ui-error);
  font-size: 12.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.media-req-error.is-partial {
  color: var(--ui-warning);
}

.media-req-error-icon {
  flex-shrink: 0;
  width: 15px;
  height: 15px;
  margin-top: 2px;
}

.media-req-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

@media (max-width: 700px) {
  .media-request-card.is-standalone:not(.is-transcript-shell) {
    margin: 0 8px 14px;
    padding: 14px 15px 16px;
  }

  .media-req-chip:has(.chip-short) > .chip-full {
    display: none;
  }

  .media-req-chip:has(.chip-short) > .chip-short {
    display: inline;
  }

  .media-req-grid.is-single.is-wide,
  .media-req-grid.is-single.is-square {
    max-width: 100%;
  }

  .media-req-grid.is-single.is-tall {
    max-width: min(100%, 268px);
  }
}
</style>

<style>
/* Unscoped light-theme & reduced-motion overrides so Vue's scoped compiler never strips root selectors. */
:root[data-theme="channel-light"] .media-request-card {
  --req-chip-bg: #f4f6fa;
  --req-chip-border: #dce3ee;
  --req-chip-fg: #475569;
  --req-mode-bg: color-mix(in srgb, var(--channel-accent, #0969da) 9%, #ffffff);
  --req-mode-border: color-mix(in srgb, var(--channel-accent, #0969da) 28%, transparent);
  --req-mode-fg: var(--channel-accent, #0969da);
  --req-ref-border: #cbd5e1;
}

:root[data-theme="channel-light"] .media-request-card.is-standalone:not(.is-transcript-shell) {
  background: #ffffff;
  border-color: #d6d6d6;
  box-shadow: var(--channel-shadow-panel);
}

:root[data-motion="off"] .media-request-card .media-req-status-dot {
  animation: none !important;
}
</style>
