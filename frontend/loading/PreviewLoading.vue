<script setup>
import { t } from '../i18n.js';
/**
 * What the file preview shows while a file is read or rendered: a page-shaped placeholder with a soft shimmer, so the
 * window appears at once and the wait reads as progress. `progress` (0–1) adds a bar when the share read is known.
 * Motion follows the site's one switch (`MOTION_ENABLED` in App.vue), never the system's reduced-motion setting.
 */
defineProps({ label: { type: String, default: t('正在打开…') }, progress: { type: Number, default: 0 },
  cloud: { type: Boolean, default: false }, compact: { type: Boolean, default: false } });
</script>

<template>
  <div class="preview-loading" :class="{ 'is-cloud': cloud, 'is-compact': compact }" role="status" :aria-label="label">
    <div v-if="!compact" class="preview-loading-page" aria-hidden="true">
      <span class="is-title"></span><span></span><span></span><span class="is-short"></span>
      <span class="is-block"></span><span></span><span class="is-short"></span>
    </div>
    <p>
      <svg v-if="cloud" class="preview-loading-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18.5 17a4 4 0 0 0 0-8 6 6 0 0 0-11.4-1.7A4.8 4.8 0 0 0 7 17h1m5-6-3 5h4l-2 5" />
      </svg>
      <svg v-else-if="compact" class="preview-loading-icon is-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
        <path d="M12 4a8 8 0 1 1-8 8" />
      </svg>
      <span>{{ label }}</span>
    </p>
    <div v-if="progress > 0" class="preview-loading-bar" aria-hidden="true"><span :style="{ width: `${Math.round(progress * 100)}%` }"></span></div>
    <slot />
  </div>
</template>

<style scoped>
.preview-loading { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 14px; min-width: 0; padding: 24px;
  color: var(--ui-text-muted); font-size: 13px; animation: preview-loading-in .25s ease-out both; }
.preview-loading p { margin: 0; block-size: 2.8em; line-height: 1.4; display: flex; align-items: center; justify-content: center; gap: 6px; text-align: center; }
.preview-loading-icon { width: 16px; height: 16px; flex: none; }
.preview-loading-page { display: flex; flex-direction: column; gap: 9px; width: min(220px, 60vw); padding: 22px 20px; border: 1px solid var(--ui-border);
  border-radius: 10px; background: var(--ui-bg-elevated); box-shadow: 0 8px 28px rgb(0 0 0 / .12); }
.preview-loading-page span { position: relative; overflow: hidden; height: 7px; border-radius: 4px; background: var(--ui-bg-accented); }
.preview-loading-page span::after { position: absolute; inset: 0; content: "";
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--ui-primary) 22%, var(--ui-bg-accented)), transparent);
  transform: translateX(-100%); animation: preview-loading-shimmer 1.4s linear infinite; }
.preview-loading-page .is-title { width: 55%; height: 11px; margin-bottom: 4px; }
.preview-loading-page .is-short { width: 62%; }
.preview-loading-page .is-block { height: 46px; margin: 3px 0; }
.preview-loading.is-cloud { --preview-cloud: var(--ui-info, #60a5fa); color: var(--preview-cloud); }
.is-cloud .preview-loading-page { border-color: color-mix(in srgb, var(--preview-cloud) 65%, var(--ui-border));
  box-shadow: 0 8px 28px color-mix(in srgb, var(--preview-cloud) 24%, transparent); }
.is-cloud .preview-loading-page span::after, .is-cloud.is-compact::after {
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--preview-cloud) 48%, transparent), transparent);
  animation: preview-loading-shimmer .8s linear infinite; }
.preview-loading.is-compact { isolation: isolate; overflow: hidden; padding: 0 8px; border: 1px solid #ffffff26; border-radius: 999px;
  background: #181b23e8; color: #f3f5fa; font-size: 12px; animation: none; }
.preview-loading.is-compact.is-cloud { border-color: var(--preview-cloud); color: #c8e3ff; }
.is-compact.is-cloud::after { position: absolute; inset: 0; content: ""; z-index: -1; }
.is-spinner { animation: preview-loading-spin 1.4s linear infinite; }
.preview-loading-bar { width: min(220px, 60vw); height: 3px; overflow: hidden; border-radius: 2px; background: var(--ui-bg-accented); }
.preview-loading-bar span { display: block; height: 100%; border-radius: inherit; background: var(--ui-primary); transition: width .2s ease-out; }
@keyframes preview-loading-shimmer { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@keyframes preview-loading-spin { to { transform: rotate(1turn); } }
@keyframes preview-loading-in { from { opacity: 0; } to { opacity: 1; } }
</style>
