<script setup>
/**
 * The file preview's viewer for one image, video or audio file: Viewer.js (MIT) for images, zoomed, rotated, dragged and
 * saved in place; the Video.js 10 (Apache-2.0) players with Chinese labels for video and audio. `url` is a
 * stream address of the computer's own website or a Blob URL read through the relay; a format the browser cannot
 * decode says so and keeps the download.
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { IMAGE_ZOOM, Viewer, image_strip, image_toolbar } from "./image-viewer.js";
import PreviewLoading from "./loading/PreviewLoading.vue";
import "./media-players.js";


const props = defineProps({
  kind: { type: String, required: true },
  url: { type: String, required: true },
  name: { type: String, default: "" },
  saveOriginal: Function,
  cloudLoad: Function,
  cloudLoading: Boolean,
  gallery: Object,
  galleryPreview: Function,
  gallerySelect: Function,
  active: Boolean,
  request: Number,
  readError: String,
  progress: Number,
  retryRead: Function,
});
const emit = defineEmits(["status"]);
const image = ref(null), image_host = ref(null), failed = ref(false);
const loading = ref(true);
const attempt = ref(0);
let viewer = null, strip = null;

/** Show the current image inline in the preview body, replacing the viewer of a previous one. */
function mount_viewer() {
  viewer?.destroy();
  viewer = null;
  if (props.kind !== "image" || !props.url || !image.value) return;
  viewer = new Viewer(image.value, { inline: true, navbar: false, title: false, button: false, backdrop: false,
    transition: false, toolbar: image_toolbar(() => ({ url: props.url, name: props.name, save: props.saveOriginal })), toggleOnDblclick: true, ...IMAGE_ZOOM, viewed: () => { loading.value = false; strip?.ready(); } });
}

/** Recreate the failed media element so the browser reads and decodes it again. */
function retry() {
  if (props.readError) return props.retryRead?.();
  failed.value = false;
  loading.value = true;
  attempt.value++;
  nextTick(mount_viewer);
}

onMounted(() => {
  if (image_host.value) {
    strip = image_strip(image_host.value, {
      viewer: () => viewer, gallery: () => props.gallery, select: index => props.gallerySelect?.(index),
      preview: (index, signal) => props.galleryPreview?.(index, signal),
      keyboard: () => props.active && !document.querySelector(".viewer-fixed:not(.viewer-hide)"),
    });
  }
  mount_viewer();
});
watch(() => [props.gallery?.group, props.gallery?.index, props.gallery?.count], () => strip?.sync());
watch(() => failed.value || props.readError ? "failed" : loading.value ? "loading" : "ready", status => {
  if (status === "failed") strip?.ready();
  emit("status", status);
}, { immediate: true });
watch(() => [props.kind, props.url, props.request], () => {
  failed.value = false;
  loading.value = true;
  nextTick(mount_viewer);
});
onBeforeUnmount(() => { strip?.destroy(); viewer?.destroy(); });
</script>

<template>
  <div class="media-viewer" :class="`is-${kind}`">
    <p v-if="failed || readError" class="media-viewer-error">{{ readError || (kind === 'image' ? t('图片读取失败，请重试或下载后打开。') : t('浏览器无法播放这个文件的格式（例如 AVI、WMV 或特殊编码的 MOV），请下载后用本机软件打开。')) }}<UButton :label="t('重试')" color="neutral" variant="link" size="xs" @click="retry" /><UButton v-if="cloudLoad" :label="t('通过云盘打开')" color="neutral" variant="link" size="xs" @click="cloudLoad" /></p>
    <Transition name="media-ready"><PreviewLoading v-if="loading && !failed && !readError" class="media-viewer-loading" :cloud="cloudLoading" :progress="progress || 0" :label="cloudLoading ? t('正在通过云盘加速打开…') : progress ? t('正在经电脑读取… {value1}%', { value1: Math.round(progress * 100) }) : kind === 'image' ? t('正在载入图片…') : t('正在载入媒体…')" /></Transition>
    <div v-if="kind === 'image'" ref="image_host" class="media-viewer-image"><img v-if="url" :key="attempt" ref="image" :src="url" :alt="name" @error="failed = true"></div>
    <div v-else-if="failed" class="media-viewer-player"></div>
    <div v-else-if="kind === 'video'" :key="attempt" class="media-viewer-player">
      <video-player><video-skin class="media-viewer-video"><video :src="url" preload="metadata" playsinline @loadedmetadata="loading = false" @error="failed = true"></video></video-skin></video-player>
    </div>
    <div v-else :key="attempt" class="media-viewer-player">
      <audio-player><audio-skin class="media-viewer-audio"><audio :src="url" preload="metadata" @loadedmetadata="loading = false" @error="failed = true"></audio></audio-skin></audio-player>
    </div>
  </div>
</template>

<style scoped>
/* The preview body lays its child out in a row: without flex and width the players shrink to their content. */
.media-viewer { display: flex; flex: 1; flex-direction: column; gap: 8px; width: 100%; min-width: 0; height: 100%; min-height: 0; padding: 12px; }
.media-viewer-error { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.media-viewer { position: relative; }
.media-viewer-loading { position: absolute; inset: 0; z-index: 2; background: var(--ui-bg); pointer-events: none; }
.media-ready-leave-active { transition: opacity .2s ease; }
.media-ready-leave-to { opacity: 0; }
.media-viewer-image { position: relative; flex: 1; min-height: 240px; }
.media-viewer-image > img { display: none; }
.media-viewer-player { display: grid; flex: 1; place-items: center; min-height: 0; }
.media-viewer-video { display: block; width: 100%; max-height: 100%; aspect-ratio: 16 / 9; }
.media-viewer-audio { display: block; width: min(640px, 100%); }
.media-viewer.is-audio .media-viewer-player { align-content: center; }
</style>
