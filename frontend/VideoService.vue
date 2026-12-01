<script setup>
import ImageService from "./ImageService.vue";

defineProps({ enabled: Boolean, disabled: Boolean, compact: Boolean });
const emit = defineEmits(["update:enabled"]);
</script>

<template>
  <ImageService video :enabled="enabled" :disabled="disabled" :compact="compact" @update:enabled="emit('update:enabled', $event)" />
</template>
