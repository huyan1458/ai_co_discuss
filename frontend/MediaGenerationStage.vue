<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";

const props = defineProps({
  src: { type: String, default: "" },
  poster: { type: String, default: "" },
  alt: { type: String, default: "" },
  mode: { type: String, default: "image" },
  aspectRatio: { type: String, default: "1 / 1" },
  loading: Boolean,
  // Bytes of an already generated file are downloading: show a quiet loading state, not the generation effect.
  fetching: Boolean,
  reveal: Boolean,
  failed: Boolean,
  statusText: { type: String, default: "" },
  attachmentId: { type: String, default: "" },
});
const emit = defineEmits(["revealed", "open", "error"]);

// Grok-style reveal: one continuous defocus -> focus pull on the real image (no pixel mosaic, no light sweep).
const IMAGE_REVEAL_MS = 2200;
const VIDEO_REVEAL_MS = 860;
const REVEAL_MAX_BLUR_PX = 36;
const REVEAL_FADE_IN = 0.16;

// Shared 64×64 monochrome grain tile generated once per session for zero-allocation diffusion denoising texture.
let shared_grain_url = "";
function get_grain_url() {
  if (shared_grain_url || typeof document === "undefined") return shared_grain_url;
  const tile = document.createElement("canvas");
  tile.width = 64;
  tile.height = 64;
  const ctx = tile.getContext("2d");
  if (!ctx) return "";
  const img_data = ctx.createImageData(64, 64);
  const data = img_data.data;
  let seed = 0x9e3779b9;
  for (let i = 0; i < data.length; i += 4) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const v = (seed >>> 0) & 255;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
  ctx.putImageData(img_data, 0, 0);
  shared_grain_url = tile.toDataURL("image/png");
  return shared_grain_url;
}

const stage_el = ref(null);
const video_el = ref(null);
// Phases: "latent" (generating or fetching bytes) -> "revealing" (blur-to-sharp focus pull) -> "ready" | "failed"
const phase = ref(props.failed ? "failed" : "latent");
const reveal_progress = ref(0);
const decode_failed = ref(false);
const grain_bg = ref("");

let load_seq = 0;
let reveal_raf = 0;
let reveal_start = 0;

function motion_off() {
  return typeof document !== "undefined" && document.documentElement.dataset.motion === "off";
}

const normalized_ratio = computed(() => {
  const raw = String(props.aspectRatio || "").trim();
  if (!raw) return props.mode === "video" ? "16 / 9" : "1 / 1";
  if (raw.includes("/")) {
    const [w, h] = raw.split("/").map(part => Number(part.trim()));
    if (w > 0 && h > 0) return `${w} / ${h}`;
  }
  if (raw.includes("x") || raw.includes("×")) {
    const [w, h] = raw.split(/[x×]/i).map(part => Number(part.trim()));
    if (w > 0 && h > 0) return `${w} / ${h}`;
  }
  return props.mode === "video" ? "16 / 9" : "1 / 1";
});

const ratio_numeric = computed(() => {
  const [w, h] = normalized_ratio.value.split("/").map(part => Number(part.trim()));
  return w > 0 && h > 0 ? w / h : 1;
});

const shape_class = computed(() => {
  if (ratio_numeric.value > 1.12) return "is-wide";
  if (ratio_numeric.value < 0.88) return "is-tall";
  return "is-square";
});

const is_failed = computed(() => Boolean(props.failed || decode_failed.value));

const effective_status = computed(() => {
  if (props.statusText) return props.statusText;
  if (is_failed.value) return t("媒体未能加载");
  if (props.fetching) return props.mode === "video" ? t("正在载入视频…") : t("正在载入图片…");
  if (props.mode === "video") {
    return props.src && !props.loading ? t("正在载入视频…") : t("正在渲染视频…");
  }
  return props.src && !props.loading ? t("正在解析像素…") : t("正在生成画面…");
});

const can_open = computed(() => !is_failed.value && Boolean(props.src) && phase.value === "ready" && props.mode === "image");

function stop_reveal_loop() {
  if (reveal_raf) {
    cancelAnimationFrame(reveal_raf);
    reveal_raf = 0;
  }
  reveal_start = 0;
}

function finish_reveal() {
  stop_reveal_loop();
  reveal_progress.value = 1;
  phase.value = "ready";
  emit("revealed");
}

function tick_image_reveal(now) {
  reveal_raf = 0;
  if (motion_off() || (typeof document !== "undefined" && document.hidden)) {
    finish_reveal();
    return;
  }
  if (!reveal_start) reveal_start = now;
  const p = Math.min(1, Math.max(0, (now - reveal_start) / IMAGE_REVEAL_MS));
  reveal_progress.value = p;
  if (p >= 1) {
    finish_reveal();
    return;
  }
  reveal_raf = requestAnimationFrame(tick_image_reveal);
}

function tick_video_reveal(now) {
  reveal_raf = 0;
  if (motion_off() || (typeof document !== "undefined" && document.hidden)) {
    finish_reveal();
    return;
  }
  if (!reveal_start) reveal_start = now;
  const p = Math.min(1, Math.max(0, (now - reveal_start) / VIDEO_REVEAL_MS));
  reveal_progress.value = p;
  if (p >= 1) {
    finish_reveal();
    return;
  }
  reveal_raf = requestAnimationFrame(tick_video_reveal);
}

async function start_image_pipeline(url, seq) {
  decode_failed.value = false;
  if (!url || props.loading) {
    phase.value = props.failed ? "failed" : "latent";
    reveal_progress.value = 0;
    return;
  }
  if (typeof Image === "undefined") {
    phase.value = "ready";
    reveal_progress.value = 1;
    return;
  }
  phase.value = "latent";
  const img = new Image();
  img.decoding = "async";
  const loaded = await new Promise(resolve => {
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = url;
  });
  if (seq !== load_seq) return;
  if (!loaded) {
    decode_failed.value = true;
    phase.value = "failed";
    emit("error", { src: url, attachmentId: props.attachmentId, mode: props.mode });
    return;
  }
  if (typeof img.decode === "function") {
    await img.decode().catch(() => {});
    if (seq !== load_seq) return;
  }

  if (!props.reveal || motion_off()) {
    finish_reveal();
    return;
  }

  grain_bg.value = get_grain_url();
  reveal_progress.value = 0;
  phase.value = "revealing";
  await nextTick();
  if (seq !== load_seq) return;
  reveal_start = 0;
  reveal_raf = requestAnimationFrame(tick_image_reveal);
}

function on_video_ready() {
  if (props.mode !== "video" || phase.value === "ready") return;
  decode_failed.value = false;
  if (!props.reveal || motion_off()) {
    finish_reveal();
    return;
  }
  grain_bg.value = get_grain_url();
  reveal_progress.value = 0;
  phase.value = "revealing";
  reveal_start = 0;
  stop_reveal_loop();
  reveal_raf = requestAnimationFrame(tick_video_reveal);
}

function on_video_error() {
  if (props.mode !== "video") return;
  decode_failed.value = true;
  phase.value = "failed";
  emit("error", { src: props.src, attachmentId: props.attachmentId, mode: props.mode });
}

watch(
  () => [props.src, props.mode, props.loading, props.failed],
  ([url, mode, is_loading, failed]) => {
    const seq = ++load_seq;
    stop_reveal_loop();
    if (failed) {
      phase.value = "failed";
      return;
    }
    if (!url || is_loading) {
      decode_failed.value = false;
      phase.value = "latent";
      reveal_progress.value = 0;
      return;
    }
    if (mode === "video") {
      decode_failed.value = false;
      phase.value = "latent";
      reveal_progress.value = 0;
      if (video_el.value && video_el.value.readyState >= 2) on_video_ready();
      return;
    }
    void start_image_pipeline(url, seq);
  },
  { immediate: true },
);

onMounted(() => {
  grain_bg.value = get_grain_url();
});

onBeforeUnmount(() => {
  load_seq++;
  stop_reveal_loop();
});

// Optical styles driven purely from reveal_progress state.
// Focus curve: ease-out cubic, so most of the defocus clears early and the last detail settles softly.
const focus_progress = computed(() => 1 - Math.pow(1 - reveal_progress.value, 3));

const native_img_style = computed(() => {
  if (phase.value === "ready") return undefined;
  const p = reveal_progress.value;
  const e = focus_progress.value;
  const opacity = Math.min(1, p / REVEAL_FADE_IN);
  const blur = REVEAL_MAX_BLUR_PX * (1 - e);
  const scale = 1.06 - 0.06 * e;
  const saturate = 1.3 - 0.3 * e;
  const brightness = 1.1 - 0.1 * e;
  return {
    opacity: opacity.toFixed(3),
    transform: `scale(${scale.toFixed(4)})`,
    filter: blur > 0.08
      ? `blur(${blur.toFixed(2)}px) saturate(${saturate.toFixed(3)}) brightness(${brightness.toFixed(3)})`
      : "none",
  };
});

const video_reveal_style = computed(() => {
  if (phase.value === "ready") return undefined;
  if (phase.value !== "revealing") return { opacity: "0" };
  const p = reveal_progress.value;
  const blur = 18 * Math.pow(1 - p, 2.1);
  const scale = 1.035 - 0.035 * (1 - Math.pow(1 - p, 2.2));
  return {
    opacity: Math.min(1, p * 1.35).toFixed(3),
    transform: `scale(${scale.toFixed(4)})`,
    filter: blur > 0.08 ? `blur(${blur.toFixed(2)}px)` : "none",
  };
});

const grain_overlay_style = computed(() => {
  const e = phase.value === "revealing" ? focus_progress.value : 0;
  const alpha = 0.14 * (1 - e);
  return {
    opacity: alpha.toFixed(3),
    backgroundImage: grain_bg.value ? `url(${grain_bg.value})` : undefined,
  };
});

const latent_backdrop_style = computed(() => {
  if (phase.value === "latent") return undefined;
  const opacity = Math.max(0, 1 - reveal_progress.value / REVEAL_FADE_IN);
  return { opacity: opacity.toFixed(3) };
});

function handle_stage_click() {
  if (!can_open.value) return;
  emit("open", { src: props.src, attachmentId: props.attachmentId, mode: props.mode });
}
</script>

<template>
  <div
    ref="stage_el"
    class="media-gen-stage"
    :class="[
      shape_class,
      `is-${phase}`,
      { 'is-clickable': can_open, 'is-video': mode === 'video', 'is-failed': is_failed },
    ]"
    :style="{ aspectRatio: normalized_ratio }"
    :data-attachment-id="attachmentId || undefined"
    :role="can_open ? 'button' : 'group'"
    :tabindex="can_open ? 0 : undefined"
    :aria-busy="phase === 'latent' || phase === 'revealing' || undefined"
    :aria-label="alt || (mode === 'video' ? t('生成的视频') : t('生成的图片'))"
    @click="handle_stage_click"
    @keydown.enter.prevent="handle_stage_click"
    @keydown.space.prevent="handle_stage_click"
  >
    <!-- Native final image: cleanly remains as the sole DOM layer once reveal completes (0% idle CPU). -->
    <img
      v-if="mode === 'image' && src && (phase === 'revealing' || phase === 'ready')"
      class="stage-native-img"
      :src="src"
      :alt="alt || t('生成的图片')"
      :style="native_img_style"
      draggable="false"
    >

    <!-- Native video player: preloads seamlessly beneath the latent nebula and blooms into focus when ready. -->
    <video
      v-if="mode === 'video' && src && !is_failed"
      ref="video_el"
      class="stage-native-video"
      :src="src"
      :poster="poster || undefined"
      :style="video_reveal_style"
      controls
      playsinline
      preload="metadata"
      @loadeddata="on_video_ready"
      @canplay="on_video_ready"
      @error="on_video_error"
    />

    <!-- Latent field: a dim defocused glow under moving grain, the "noise before the picture" state. -->
    <div
      v-if="(phase === 'latent' || phase === 'revealing') && !is_failed && !fetching"
      class="stage-latent-field"
      :style="latent_backdrop_style"
      aria-hidden="true"
    >
      <span class="latent-glow" />
    </div>

    <!-- Diffusion grain layer: animated noise while generating, dissolving as the image comes into focus. -->
    <div
      v-if="(phase === 'latent' || phase === 'revealing') && !is_failed && !fetching && grain_bg"
      class="stage-grain-layer"
      :style="grain_overlay_style"
      aria-hidden="true"
    />

    <!-- Quiet status pill anchored at bottom-left while generating or fetching bytes. -->
    <div v-if="phase === 'latent' && !is_failed" class="stage-status-pill" role="status">
      <i class="stage-status-dot" aria-hidden="true" />
      <span>{{ effective_status }}</span>
    </div>

    <!-- Calm failure state keeping the frame's proportions steady. -->
    <div v-if="is_failed" class="stage-failed-overlay" role="status">
      <UIcon name="i-lucide-image-off" class="stage-failed-icon" aria-hidden="true" />
      <span>{{ effective_status }}</span>
    </div>

    <!-- Subtle zoom affordance on hover when image is ready. -->
    <span v-if="can_open" class="stage-zoom-badge" aria-hidden="true">
      <UIcon name="i-lucide-maximize-2" />
    </span>
  </div>
</template>

<style scoped>
.media-gen-stage {
  --stage-bg: #1f2229;
  --stage-border: #ffffff16;
  --stage-glow: rgb(170 180 205 / .16);
  --stage-pill-bg: rgb(20 22 28 / .68);
  --stage-pill-border: #ffffff1c;
  --stage-pill-fg: #dce2ee;

  position: relative;
  width: 100%;
  overflow: hidden;
  border-radius: 11px;
  border: 1px solid var(--stage-border);
  background: var(--stage-bg);
  isolation: isolate;
  user-select: none;
  -webkit-user-select: none;
}

.media-gen-stage.is-clickable {
  cursor: zoom-in;
}

.stage-native-img,
.stage-native-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

.stage-native-img {
  object-fit: cover;
  transform-origin: center center;
}

.stage-native-video {
  object-fit: contain;
  background: #0d0f13;
  transform-origin: center center;
}

.media-gen-stage.is-revealing .stage-native-img {
  will-change: transform, filter, opacity;
}

.stage-latent-field {
  position: absolute;
  inset: 0;
  z-index: 1;
  overflow: hidden;
  pointer-events: none;
  background: var(--stage-bg);
}

.latent-glow {
  position: absolute;
  inset: 12%;
  border-radius: 50%;
  background: radial-gradient(circle, var(--stage-glow) 0%, transparent 70%);
  filter: blur(24px);
  animation: stage-glow-breathe 3.6s ease-in-out infinite;
  will-change: opacity, transform;
}

.stage-grain-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  background-size: 64px 64px;
  background-repeat: repeat;
  mix-blend-mode: overlay;
  animation: stage-grain-shift .5s steps(1) infinite;
}

.stage-status-pill {
  position: absolute;
  left: 10px;
  bottom: 10px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: calc(100% - 20px);
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--stage-pill-border);
  background: var(--stage-pill-bg);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  color: var(--stage-pill-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  pointer-events: none;
}

.stage-status-pill > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stage-status-dot {
  flex-shrink: 0;
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--channel-accent, #8791ff);
  box-shadow: 0 0 8px color-mix(in srgb, var(--channel-accent, #8791ff) 75%, transparent);
  animation: stage-dot-breathe 1.6s ease-in-out infinite;
}

.stage-failed-overlay {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 16px;
  text-align: center;
  color: var(--ui-text-muted);
  font-size: 12.5px;
  line-height: 1.45;
}

.stage-failed-icon {
  width: 22px;
  height: 22px;
  opacity: .72;
}

.stage-zoom-badge {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 5;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid #ffffff24;
  background: rgb(15 17 22 / .58);
  color: #f1f5f9;
  opacity: 0;
  pointer-events: none;
}

.stage-zoom-badge > [class*="icon"] {
  width: 13.5px;
  height: 13.5px;
}

@media (hover: hover) {
  .media-gen-stage.is-clickable:hover .stage-zoom-badge {
    opacity: 1;
  }
}

@keyframes stage-glow-breathe {
  0%, 100% { opacity: .6; transform: scale(.94); }
  50% { opacity: 1; transform: scale(1.04); }
}

/* Jump the noise tile between offsets so the grain boils like diffusion noise instead of sliding. */
@keyframes stage-grain-shift {
  0% { background-position: 0 0; }
  25% { background-position: -23px 17px; }
  50% { background-position: 31px -9px; }
  75% { background-position: -11px -29px; }
}

@keyframes stage-dot-breathe {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .42; transform: scale(.8); }
}
</style>

<style>
/* Unscoped light-theme & reduced-motion rules so Vue's scoped compiler never strips root selectors. */
:root[data-theme="channel-light"] .media-gen-stage {
  --stage-bg: #eef2f8;
  --stage-border: #d5deeb;
  --stage-glow: rgb(100 116 139 / .16);
  --stage-pill-bg: rgb(255 255 255 / .84);
  --stage-pill-border: #cbd5e1;
  --stage-pill-fg: #334155;
}

:root[data-motion="off"] .media-gen-stage .latent-glow,
:root[data-motion="off"] .media-gen-stage .stage-grain-layer,
:root[data-motion="off"] .media-gen-stage .stage-status-dot {
  animation: none !important;
}
</style>
