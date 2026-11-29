<script setup>
import { computed, inject, ref } from "vue";
import { feedback_client, send_feedback } from "./feedback.js";
import { t } from "./i18n.js";
/**
 * "反馈问题": free text and an optional contact, sent with the version, system and set-up software to the developers.
 * Opened from the changelog. What is typed stays until it is sent, so closing by mistake loses nothing.
 */
const open = defineModel("open", { type: Boolean, default: false });
const { bridge } = inject("discussion");
// Limits the share site enforces (codiscuss_site services/share `/api/feedback`).
const TEXT_MAX = 4000;
const CONTACT_MAX = 200;
const text = ref("");
const contact = ref("");
const sending = ref(false);
const client = computed(() => open.value ? feedback_client(bridge) : null);
const attached = computed(() => client.value ? [`v${client.value.version}`, client.value.os, client.value.software.join("、") || t("未读到已配置的软件")].filter(Boolean).join(" · ") : "");

async function submit() {
  if (sending.value || !text.value.trim()) return;
  sending.value = true;
  const report = { kind: "general", text: text.value.trim(), client: feedback_client(bridge), ...(contact.value.trim() ? { contact: contact.value.trim() } : {}) };
  try {
    if (await send_feedback(bridge, report)) {
      text.value = "";
      contact.value = "";
      open.value = false;
    }
  } finally { sending.value = false; }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('反馈问题')" :description="t('直接发给开发者，内容保存在官方服务，本机不留副本。')" :ui="{ content: 'glass-panel studio-modal feedback-modal', body: 'dialog-body feedback-body' }">
    <template #body>
      <form class="feedback-form" @submit.prevent="submit">
        <UFormField :label="t('遇到的问题或建议')">
          <UTextarea v-model="text" :maxlength="TEXT_MAX" :rows="5" autoresize :maxrows="12" class="w-full" :placeholder="t('发生了什么、你期望怎样，越具体越好。')" />
        </UFormField>
        <UFormField :label="t('联系方式（可选）')">
          <UInput v-model="contact" :maxlength="CONTACT_MAX" class="w-full" :placeholder="t('邮箱或其他方式，需要追问时联系你')" />
        </UFormField>
        <p class="feedback-attached">{{ t('自动附带：{value1}', { value1: attached }) }}</p>
        <div class="feedback-actions">
          <UButton :label="t('取消')" variant="ghost" color="neutral" @click="open = false" />
          <UButton type="submit" :label="t('发送')" color="primary" :loading="sending" :disabled="!text.trim()" />
        </div>
      </form>
    </template>
  </UModal>
</template>

<style scoped>
.feedback-form { display: grid; gap: 14px; }
.feedback-attached { margin: 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 1.5; word-break: break-word; }
.feedback-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
