<script setup>
/**
 * 系统提示词 in Settings: moved to the experience page (预览, 成员, 内置 tabs; designed in room 06ca7288ddcb #25638).
 * This row stays for two releases so people who look here find where it went; it closes Settings and opens 预览.
 */
import { t } from "./i18n.js";

function open_experience() { document.dispatchEvent(new CustomEvent("discuss:experience", { detail: { tab: "preview" } })); }
</script>

<template>
  <section class="channel-reading-setting">
    <button type="button" class="prompts-header" @click="open_experience">
      <h3>{{ t('系统提示词') }}</h3>
      <span>{{ t('已移到经验') }} ›</span>
    </button>
  </section>
</template>

<style scoped>
.prompts-header { display: flex; width: 100%; align-items: baseline; gap: 8px; padding: 0; border: 0; background: none; color: inherit; cursor: pointer; text-align: left; }
.prompts-header h3 { flex-shrink: 0; margin: 0; white-space: nowrap; }
.prompts-header span { margin-left: auto; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.prompts-header:lang(en) :is(h3, span) { flex-shrink: 1; white-space: normal; }
.prompts-header:lang(en) span { text-align: end; }
</style>
