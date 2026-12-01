<script setup>
import { computed } from "vue";

const props = defineProps({
  tier: { type: String, required: true },
  size: { type: String, default: "xs" },
});
const bridge = window.discuss_view;
const info = computed(() => bridge.speed_tier_badge(props.tier));
const ultra = computed(() => props.tier === "ultrafast");
</script>

<template>
  <span class="speed-badge" :class="[`is-${tier}`, `is-${size}`]" :title="info.title">
    <svg v-if="ultra" class="speed-badge-glyph is-double" viewBox="0 0 18 16" aria-hidden="true">
      <path d="M7.2 1.5 2 8.8h3.6L4.8 14.5l5-7.3H6.4Z" fill="currentColor" />
      <path d="M12.5 2.1 11.9 7.2h3.6l-5.6 7" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
    <svg v-else class="speed-badge-glyph" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M9.2 1.5 3.2 8.9h4.3L6.8 14.5l6-7.4H8.5Z" fill="currentColor" />
    </svg>
    <span translate="no" class="notranslate">{{ info.label }}</span>
  </span>
</template>

<style scoped>
.speed-badge {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 3px;
  border: 1px solid transparent;
  border-radius: 5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  vertical-align: middle;
}
.speed-badge.is-xs { height: 16px; padding: 0 5px; font-size: 10px; line-height: 1; }
.speed-badge.is-sm { height: 22px; padding: 0 7px; border-radius: 6px; font-size: 11px; line-height: 1; }
.speed-badge.is-priority {
  background: color-mix(in srgb, var(--ui-text) 10%, transparent);
  border-color: color-mix(in srgb, var(--ui-text) 16%, transparent);
  color: var(--ui-text-highlighted);
}
.speed-badge.is-ultrafast {
  background: var(--ui-bg-inverted);
  color: var(--ui-text-inverted);
}
.speed-badge-glyph { flex-shrink: 0; width: 11px; height: 11px; }
.speed-badge-glyph.is-double { width: 12.5px; height: 11px; }
.speed-badge.is-sm .speed-badge-glyph { width: 12px; height: 12px; }
.speed-badge.is-sm .speed-badge-glyph.is-double { width: 13.5px; height: 12px; }
</style>
