<script setup>
/**
 * The upload state over an image thumbnail, in the composer and on the sending card alike: the image dims under a ring
 * that fills with the percent, and everything fades away once the file is in. A slow upload switched to the cloud space
 * says so here instead of in a toast (user 2026-12-03, #24721), in the image viewer's cloud style: the ring turns blue
 * under a quick sweep, and a cloud badge stays in the corner.
 */
import { t } from "../i18n.js";
import UploadPercent from "../UploadPercent.vue";

defineProps({
  /** The draft file's id. */
  id: { type: String, required: true },
  /** Still to go up though no percent is known yet (waiting its turn, or an upload that reports none). */
  pending: Boolean,
  /** The site has the file. */
  done: Boolean,
});
const RADIUS = 19;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
// The turning arc shown while no percent is known.
const WAITING_SHARE = 0.25;
</script>

<template>
  <UploadPercent :id="id" v-slot="{ percent, via_cloud }">
    <Transition name="upload-ring">
      <span v-if="!done && (percent === null ? pending : percent < 100)" class="upload-ring" :class="{ 'is-waiting': percent === null, 'is-cloud': via_cloud }" role="progressbar" aria-valuemin="0" aria-valuemax="100"
        :aria-valuenow="percent ?? undefined" :aria-label="via_cloud ? t('正在通过云盘加速上传 {percent}%', { percent: percent ?? 0 }) : percent === null ? t('正在上传') : t('上传中 {percent}%', { percent })">
        <span class="upload-ring-dial">
          <svg viewBox="0 0 44 44" aria-hidden="true">
            <circle class="upload-ring-track" cx="22" cy="22" :r="RADIUS" />
            <circle class="upload-ring-value" cx="22" cy="22" :r="RADIUS" :stroke-dasharray="CIRCUMFERENCE" :stroke-dashoffset="CIRCUMFERENCE * (1 - (percent === null ? WAITING_SHARE : percent / 100))" />
          </svg>
          <span v-if="percent !== null" class="upload-ring-number">{{ percent }}%</span>
        </span>
      </span>
    </Transition>
    <span v-if="via_cloud" class="upload-cloud-badge" :title="t('已通过云盘加速上传')" :aria-label="t('已通过云盘加速上传')">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18.5 17a4 4 0 0 0 0-8 6 6 0 0 0-11.4-1.7A4.8 4.8 0 0 0 7 17h1m5-6-3 5h4l-2 5" />
      </svg>
    </span>
  </UploadPercent>
</template>

<style scoped>
.upload-ring { position: absolute; inset: 0; z-index: 1; display: grid; place-items: center; border-radius: inherit; color: #fff; background: rgb(0 0 0 / 48%); pointer-events: none; container-type: size; }
/* The disc keeps the number readable over a screenshot full of text. */
.upload-ring-dial { position: relative; display: grid; place-items: center; width: min(44px, 76cqmin); aspect-ratio: 1; border-radius: 50%; background: rgb(0 0 0 / 55%); }
.upload-ring-dial svg { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
.upload-ring-dial circle { fill: none; stroke-width: 3; }
.upload-ring-track { stroke: rgb(255 255 255 / 30%); }
.upload-ring-value { stroke: #fff; stroke-linecap: round; transition: stroke-dashoffset .2s linear; }
.upload-ring-number { position: relative; font-size: 12px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; }
/* The cloud style of the image viewer's loading (PreviewLoading): info blue and a quick sweep. */
.upload-ring.is-cloud { --upload-cloud: var(--ui-info, #60a5fa); overflow: hidden; }
.upload-ring.is-cloud::before { position: absolute; inset: 0; content: "";
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--upload-cloud) 45%, transparent), transparent);
  transform: translateX(-100%); animation: upload-cloud-sweep .8s linear infinite; }
.is-cloud .upload-ring-dial { box-shadow: 0 0 0 1px var(--upload-cloud), 0 0 10px color-mix(in srgb, var(--upload-cloud) 60%, transparent); }
.is-cloud .upload-ring-value { stroke: var(--upload-cloud); }
.upload-cloud-badge { position: absolute; left: 3px; bottom: 3px; z-index: 2; display: grid; place-items: center; width: 18px; height: 18px;
  border: 1px solid var(--ui-info, #60a5fa); border-radius: 50%; color: #c8e3ff; background: #181b23e8; pointer-events: auto;
  animation: upload-cloud-in .25s ease-out both; }
.upload-cloud-badge svg { width: 11px; height: 11px; }
@keyframes upload-cloud-sweep { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@keyframes upload-cloud-in { from { opacity: 0; transform: scale(.6); } to { opacity: 1; transform: none; } }
.is-waiting svg { animation: upload-ring-turn 1s linear infinite; }
@keyframes upload-ring-turn { from { transform: rotate(-90deg); } to { transform: rotate(270deg); } }
/* A thumbnail too short for the number keeps the ring alone. */
@container (max-height: 39px) { .upload-ring-number { display: none; } }
.upload-ring-leave-active { transition: opacity .18s ease-out; }
.upload-ring-leave-to { opacity: 0; }
</style>
