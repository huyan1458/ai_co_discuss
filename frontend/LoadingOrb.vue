<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import { mount_loading_orb } from "./loading-orb-engine.js";

const props = defineProps({
  state: { type: String, default: "working" },
  size: { type: Number, default: 64 },
  label: { type: String, default: "" },
  inline: Boolean,
  ariaLabel: { type: String, default: "" },
});

const canvas = ref(null);
let orb;
onMounted(() => { orb = mount_loading_orb(canvas.value, props); });
watch(() => [props.state, props.size], () => { orb?.update(props); });
onBeforeUnmount(() => { orb?.destroy(); });
</script>

<template>
  <div class="loading-orb" :class="{ 'is-inline': inline, 'is-small': size === 20 }"
    role="status" :aria-label="ariaLabel || label || t('加载中…')">
    <canvas ref="canvas" aria-hidden="true"></canvas>
    <span v-if="label">{{ label }}</span>
  </div>
</template>

<style scoped>
.loading-orb {
  --loading-orb-size: 64px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 0;
  text-align: center;
}
.loading-orb.is-small { --loading-orb-size: 20px; }
.loading-orb.is-inline { display: inline-flex; flex-direction: row; gap: 6px; text-align: start; vertical-align: middle; }
.loading-orb canvas { display: block; flex: none; width: var(--loading-orb-size); height: var(--loading-orb-size); }
</style>
