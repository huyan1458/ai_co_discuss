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
  reveal: Boolean,
  failed: Boolean,
  statusText: { type: String, default: "" },
  attachmentId: { type: String, default: "" },
});
const emit = defineEmits(["revealed", "open", "error"]);

const IMAGE_REVEAL_MS = 1240;
const VIDEO_REVEAL_MS = 860;
const PIXEL_STEPS = [16, 24, 38, 60, 96, 156, 256, 420];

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
const canvas_el = ref(null);
const video_el = ref(null);
// Phases: "latent" (generating or fetching bytes) -> "revealing" (progressive pixel/blur focus) -> "ready" | "failed"
const phase = ref(props.failed ? "failed" : "latent");
const reveal_progress = ref(0);
const decode_failed = ref(false);
const grain_bg = ref("");

let load_seq = 0;
let reveal_raf = 0;
let reveal_start = 0;
let decoded_image = null;
let sample_canvas = null;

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
  decoded_image = null;
  emit("revealed");
}

function draw_progressive_frame(p) {
  const canvas = canvas_el.value;
  const img = decoded_image;
  if (!canvas || !img) return;
  const host = stage_el.value;
  const rect = host ? host.getBoundingClientRect() : { width: 320, height: 320 };
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const cw = Math.max(32, Math.round((rect.width || 320) * dpr));
  const ch = Math.max(32, Math.round((rect.height || 320) * dpr));
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  // Map progress onto discrete-to-smooth resolution pyramid (16px -> 420px -> native).
  const idx = Math.min(PIXEL_STEPS.length - 1, Math.floor(Math.pow(p, 0.88) * PIXEL_STEPS.length));
  const long_edge = p > 0.84 ? Math.max(cw, ch) : PIXEL_STEPS[idx];
  const aspect = (img.naturalWidth || cw) / Math.max(1, img.naturalHeight || ch);
  const sw = aspect >= 1 ? long_edge : Math.max(8, Math.round(long_edge * aspect));
  const sh = aspect >= 1 ? Math.max(8, Math.round(long_edge / aspect)) : long_edge;

  if (!sample_canvas && typeof document !== "undefined") {
    sample_canvas = document.createElement("canvas");
  }
  if (!sample_canvas) return;
  if (sample_canvas.width !== sw || sample_canvas.height !== sh) {
    sample_canvas.width = sw;
    sample_canvas.height = sh;
  }
  const sctx = sample_canvas.getContext("2d");
  if (!sctx) return;

  try {
    sctx.imageSmoothingEnabled = true;
    sctx.clearRect(0, 0, sw, sh);
    sctx.drawImage(img, 0, 0, sw, sh);

    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = p >= 0.74;
    if (ctx.imageSmoothingEnabled) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(sample_canvas, 0, 0, sw, sh, 0, 0, cw, ch);
  } catch {
    // Fallback gracefully to CSS blur/scale reveal on the native <img> if canvas drawing fails.
  }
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
  if (p < 0.96) draw_progressive_frame(p);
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

  decoded_image = img;
  grain_bg.value = get_grain_url();
  reveal_progress.value = 0;
  phase.value = "revealing";
  await nextTick();
  if (seq !== load_seq) return;
  draw_progressive_frame(0);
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
    decoded_image = null;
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
  decoded_image = null;
  sample_canvas = null;
});

// Optical styles driven purely from reveal_progress state:
const canvas_reveal_style = computed(() => {
  const p = reveal_progress.value;
  const blur = 22 * Math.pow(1 - p, 2.15);
  const scale = 1.045 - 0.045 * (1 - Math.pow(1 - p, 2.4));
  const sat = 1.18 - 0.18 * p;
  const opacity = p < 0.72 ? 1 : Math.max(0, 1 - (p - 0.72) / 0.28);
  return {
    opacity: opacity.toFixed(3),
    transform: `scale(${scale.toFixed(4)})`,
    filter: `blur(${blur.toFixed(2)}px) saturate(${sat.toFixed(3)})`,
  };
});

const native_img_style = computed(() => {
  if (phase.value === "ready") return undefined;
  const p = reveal_progress.value;
  const opacity = p < 0.58 ? 0 : Math.min(1, (p - 0.58) / 0.42);
  const blur = Math.max(0, 5.5 * Math.pow(1 - p, 1.8));
  const scale = 1.018 - 0.018 * (1 - Math.pow(1 - p, 2));
  return {
    opacity: opacity.toFixed(3),
    transform: `scale(${scale.toFixed(4)})`,
    filter: blur > 0.08 ? `blur(${blur.toFixed(2)}px)` : "none",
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
  const p = phase.value === "revealing" ? reveal_progress.value : 0;
  const alpha = phase.value === "latent" ? 0.085 : 0.22 * Math.pow(1 - p, 1.9);
  return {
    opacity: alpha.toFixed(3),
    backgroundImage: grain_bg.value ? `url(${grain_bg.value})` : undefined,
  };
});

const sweep_style = computed(() => {
  const p = reveal_progress.value;
  const y = -35 + p * 155;
  const alpha = Math.sin(Math.min(1, p) * Math.PI) * 0.85;
  return {
    opacity: alpha.toFixed(3),
    transform: `translate3d(0, ${y.toFixed(1)}%, 0)`,
  };
});

const latent_backdrop_style = computed(() => {
  if (phase.value === "latent") return undefined;
  const opacity = Math.max(0, 1 - reveal_progress.value * 2.4);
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

    <!-- Progressive pixel-block + optical defocus canvas (unmounted immediately once phase === 'ready'). -->
    <canvas
      v-if="mode === 'image' && phase === 'revealing'"
      ref="canvas_el"
      class="stage-reveal-canvas"
      :style="canvas_reveal_style"
      aria-hidden="true"
    />

    <!-- Latent space nebula field: replaces the dead grey spinner box during both generation and byte download. -->
    <div
      v-if="(phase === 'latent' || phase === 'revealing') && !is_failed"
      class="stage-latent-field"
      :style="latent_backdrop_style"
      aria-hidden="true"
    >
      <span class="latent-orb is-orb-primary" />
      <span class="latent-orb is-orb-secondary" />
      <span class="latent-orb is-orb-warm" />
      <span class="latent-shimmer" />
    </div>

    <!-- Diffusion grain layer: subtle film grain in latent state, dissipating during pixel convergence. -->
    <div
      v-if="(phase === 'latent' || phase === 'revealing') && !is_failed && grain_bg"
      class="stage-grain-layer"
      :style="grain_overlay_style"
      aria-hidden="true"
    />

    <!-- Soft horizon light sweep across the resolving pixels. -->
    <div
      v-if="phase === 'revealing' && !is_failed"
      class="stage-reveal-sweep"
      :style="sweep_style"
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
  --stage-orb-1: rgb(135 145 255 / .24);
  --stage-orb-2: rgb(56 189 248 / .16);
  --stage-orb-3: rgb(232 121 249 / .12);
  --stage-shimmer: linear-gradient(
    112deg,
    transparent 24%,
    rgb(255 255 255 / .055) 46%,
    rgb(199 210 254 / .09) 50%,
    rgb(255 255 255 / .055) 54%,
    transparent 76%
  );
  --stage-pill-bg: rgb(20 22 28 / .68);
  --stage-pill-border: #ffffff1c;
  --stage-pill-fg: #dce2ee;
  --stage-sweep: linear-gradient(
    180deg,
    transparent 0%,
    rgb(199 210 254 / .08) 42%,
    rgb(255 255 255 / .22) 50%,
    rgb(135 145 255 / .08) 58%,
    transparent 100%
  );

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
.stage-native-video,
.stage-reveal-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

.stage-native-img,
.stage-reveal-canvas {
  object-fit: cover;
  transform-origin: center center;
}

.stage-native-video {
  object-fit: contain;
  background: #0d0f13;
  transform-origin: center center;
}

.stage-reveal-canvas {
  z-index: 2;
  pointer-events: none;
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

.latent-orb {
  position: absolute;
  border-radius: 50%;
  filter: blur(28px);
  will-change: transform, opacity;
}

.latent-orb.is-orb-primary {
  top: -12%;
  left: -8%;
  width: 68%;
  height: 68%;
  background: radial-gradient(circle, var(--stage-orb-1) 0%, transparent 72%);
  animation: stage-orb-drift-a 6.8s ease-in-out infinite alternate;
}

.latent-orb.is-orb-secondary {
  right: -10%;
  bottom: -14%;
  width: 66%;
  height: 66%;
  background: radial-gradient(circle, var(--stage-orb-2) 0%, transparent 72%);
  animation: stage-orb-drift-b 7.6s ease-in-out infinite alternate;
}

.latent-orb.is-orb-warm {
  top: 26%;
  left: 28%;
  width: 52%;
  height: 52%;
  background: radial-gradient(circle, var(--stage-orb-3) 0%, transparent 72%);
  animation: stage-orb-pulse 5.2s ease-in-out infinite;
}

.latent-shimmer {
  position: absolute;
  inset: -20% -60%;
  background: var(--stage-shimmer);
  animation: stage-shimmer-pass 3.2s cubic-bezier(.4, 0, .2, 1) infinite;
}

.stage-grain-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  background-size: 64px 64px;
  background-repeat: repeat;
  mix-blend-mode: overlay;
}

.stage-reveal-sweep {
  position: absolute;
  inset-inline: 0;
  top: 0;
  height: 36%;
  z-index: 4;
  pointer-events: none;
  background: var(--stage-sweep);
  will-change: transform, opacity;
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

@keyframes stage-orb-drift-a {
  0% { transform: translate3d(0, 0, 0) scale(1); }
  100% { transform: translate3d(22%, 18%, 0) scale(1.16); }
}

@keyframes stage-orb-drift-b {
  0% { transform: translate3d(0, 0, 0) scale(1.06); }
  100% { transform: translate3d(-20%, -16%, 0) scale(.94); }
}

@keyframes stage-orb-pulse {
  0%, 100% { opacity: .55; transform: scale(.92); }
  50% { opacity: 1; transform: scale(1.14); }
}

@keyframes stage-shimmer-pass {
  0% { transform: translate3d(-34%, 0, 0); }
  100% { transform: translate3d(34%, 0, 0); }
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
  --stage-orb-1: rgb(9 105 218 / .14);
  --stage-orb-2: rgb(99 102 241 / .12);
  --stage-orb-3: rgb(14 165 233 / .10);
  --stage-shimmer: linear-gradient(
    112deg,
    transparent 24%,
    rgb(255 255 255 / .55) 47%,
    rgb(255 255 255 / .82) 50%,
    rgb(255 255 255 / .55) 53%,
    transparent 76%
  );
  --stage-pill-bg: rgb(255 255 255 / .84);
  --stage-pill-border: #cbd5e1;
  --stage-pill-fg: #334155;
  --stage-sweep: linear-gradient(
    180deg,
    transparent 0%,
    rgb(255 255 255 / .35) 42%,
    rgb(255 255 255 / .78) 50%,
    rgb(9 105 218 / .10) 58%,
    transparent 100%
  );
}

:root[data-motion="off"] .media-gen-stage .latent-orb,
:root[data-motion="off"] .media-gen-stage .latent-shimmer,
:root[data-motion="off"] .media-gen-stage .stage-status-dot {
  animation: none !important;
}
</style>
