<script setup>
import { inject, onBeforeUnmount, ref } from "vue";
import { t } from "./i18n.js";

const props = defineProps({ room_id: String, execution_id: Number, chat_id: Number });
const emit = defineEmits(["opening"]);
const { bridge } = inject("discussion");
const text = ref(null);
const state = ref("");
let request = null;

async function toggle(event) {
  request?.abort();
  request = null;
  text.value = null;
  state.value = "";
  if (!event.target.open) return;
  const current = request = new AbortController();
  state.value = "loading";
  try {
    const result = await bridge.read_execution_details(props.room_id, props.execution_id, {
      chat_id: props.chat_id, wakeup_text: true, signal: current.signal,
    });
    if (!current.signal.aborted) {
      text.value = result.wakeup_text ?? null;
      state.value = text.value === null ? "missing" : "ready";
    }
  } catch {
    if (!current.signal.aborted) state.value = "error";
  }
}

async function copy() {
  try {
    await bridge.copy_text(text.value);
    bridge.notify("info", t("已复制"));
  } catch {
    bridge.notify("error", t("复制失败，请手动选中复制"));
  }
}

onBeforeUnmount(() => { request?.abort(); });
</script>

<template>
  <details class="term-wakeup-text" @toggle="toggle">
    <summary @click="!$event.currentTarget.parentElement.open && emit('opening')">{{ t("唤醒文本") }}</summary>
    <div v-if="state === 'loading'">{{ t("正在读取唤醒文本") }}</div>
    <div v-else-if="state === 'missing'">{{ t("这一轮没有记录唤醒文本") }}</div>
    <div v-else-if="state === 'error'">{{ t("未能读取唤醒文本，请收起后重试") }}</div>
    <template v-else-if="state === 'ready'">
      <button type="button" @click="copy">{{ t("复制") }}</button>
      <pre tabindex="0" :aria-label="t('唤醒文本')">{{ text }}</pre>
    </template>
  </details>
</template>

<style scoped>
.term-wakeup-text { padding-inline: 10px; color: var(--term-dim); }
.term-wakeup-text > summary { cursor: pointer; width: fit-content; }
.term-wakeup-text > button { color: var(--term-accent); margin-block: 4px; }
.term-wakeup-text pre { max-height: 12rem; overflow: auto; overscroll-behavior: contain; white-space: pre-wrap; overflow-wrap: anywhere; padding: 6px; background: var(--term-band); color: var(--term-text); }
</style>
