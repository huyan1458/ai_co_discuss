<script setup>
import { inject, ref, watch } from "vue";
import { injectDialogRootContext } from "reka-ui";
import { t } from "./i18n.js";
import { can_clear_window, clear_window, memory_editor_room } from "./moss-room-settings.js";

const open = defineModel("open", { type: Boolean, default: false });
const { view, bridge, act } = inject("discussion");
// A narrow screen opens the rail in a drawer; release it when navigating out.
const drawer = injectDialogRootContext(null);
const final_step = ref(false);
const sending = ref(false);
watch(open, () => { final_step.value = false; });
watch(() => view.value.room?.id, () => { open.value = false; });

function edit_memory() {
  memory_editor_room.value = view.value.room.id;
  open.value = false;
  drawer?.onOpenChange(false);
  act("tab", "overview");
}

async function confirm() {
  if (!final_step.value || sending.value || !can_clear_window(view.value)) return;
  sending.value = true;
  try {
    await clear_window(bridge, view.value.room);
    drawer?.onOpenChange(false);
    open.value = false;
  } catch (error) { bridge.notify("error", error.message); }
  finally { sending.value = false; }
}
</script>

<template>
  <UModal :open="open" :title="final_step ? t('再次确认清空') : t('清空对话')" :dismissible="!sending" :close="!sending"
    :content="{ onInteractOutside: event => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }"
    @update:open="value => { if (!sending) open = value; }">
    <template #body>
      <div class="clear-body">
        <template v-if="!final_step">
          <ul>
            <li>{{ t("清空当前窗口的消息，开始新的 AI 会话。") }}</li>
            <li>{{ t("旧记录移入“房间 → 旧对话”，可以查阅或彻底删除。") }}</li>
            <li>{{ t("保留窗口设置、目录和记忆文档。") }}</li>
          </ul>
          <div class="memory-note">
            <strong>{{ t("先更新记忆文档（MEMORY.md）") }}</strong>
            <p>{{ t("新会话不会记得未写入记忆文档的聊天内容。请先补上希望 MOSS 记住的事。") }}</p>
            <UButton :label="t('查看或编辑记忆')" icon="i-lucide-notebook-pen" size="sm" color="neutral" variant="outline" @click="edit_memory" />
          </div>
        </template>
        <p v-else>{{ t("请确认记忆文档已更新。清空后，当前窗口的消息将移入旧对话，MOSS 会开始新会话。") }}</p>
        <div class="clear-buttons">
          <UButton color="neutral" variant="ghost" :disabled="sending" :label="final_step ? t('返回') : t('取消')" @click="final_step ? final_step = false : open = false" />
          <UButton v-if="final_step" color="error" :loading="sending" :disabled="!can_clear_window(view) || sending" :label="t('确认清空')" @click="confirm" />
          <UButton v-else color="neutral" variant="outline" :label="t('清空对话')" :disabled="!can_clear_window(view)" @click="final_step = true" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.clear-body { display: grid; gap: 16px; }
.clear-body ul { list-style: disc; padding-inline-start: 1.3em; line-height: 1.8; }
.memory-note { border-inline-start: 3px solid var(--ui-warning); padding: 10px 14px; background: var(--ui-bg-elevated); border-radius: 4px; }
.memory-note p { margin: 4px 0 10px; }
.clear-buttons { display: flex; justify-content: flex-end; gap: 8px; }
</style>
