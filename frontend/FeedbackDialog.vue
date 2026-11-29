<script setup>
import { computed, inject, ref } from "vue";
import { feedback_client } from "./feedback.js";
import { t } from "./i18n.js";
/**
 * "反馈问题": free text, an optional contact and up to five images or videos, sent with the version, system and set-up
 * software to the developers. Opened from the changelog. What is typed stays until it is sent, so closing by mistake
 * loses nothing. Sending posts the text with the files declared, then puts each file; once the text is in, a failed
 * file is retried alone and the text is never posted again.
 */
const open = defineModel("open", { type: Boolean, default: false });
const { bridge } = inject("discussion");
// Limits the share site enforces (codiscuss_site services/share `/api/feedback`).
const TEXT_MAX = 4000;
const CONTACT_MAX = 200;
const FILES_MAX = 5;
const MIB = 1024 * 1024;
const FILE_MAX_BYTES = 50 * MIB;
const FILES_MAX_BYTES = 100 * MIB;
const text = ref("");
const contact = ref("");
const sending = ref(false);
/** Chosen files: `{key, file, url, video, status: "ready" | "uploading" | "done" | "failed", progress}`. */
const items = ref([]);
/** The posted report, `{id, upload_token, indexes}`, once the text is in; files then can no longer change. */
const submitted = ref(null);
const dragging = ref(false);
const picker = ref(null);
const client = computed(() => open.value ? feedback_client(bridge) : null);
const attached = computed(() => client.value ? [`v${client.value.version}`, client.value.os, client.value.software.join("、") || t("未读到已配置的软件")].filter(Boolean).join(" · ") : "");
const locked = computed(() => sending.value || Boolean(submitted.value));
const can_add = computed(() => !locked.value && items.value.length < FILES_MAX);
const can_send = computed(() => !sending.value && (submitted.value ? items.value.some((item) => item.status !== "done") : Boolean(text.value.trim())));
let next_key = 0;

/** Take images and videos within the limits; anything else is named in the corner and left out. */
function add_files(list) {
  if (!can_add.value) return;
  let total = items.value.reduce((sum, item) => sum + item.file.size, 0);
  for (const file of list) {
    if (!/^(image|video)\//.test(file.type)) { bridge.notify("warning", t("{name} 不是图片或视频，未添加", { name: file.name })); continue; }
    if (items.value.length >= FILES_MAX) { bridge.notify("warning", t("最多添加 {count} 个文件，{name} 未添加", { count: FILES_MAX, name: file.name })); break; }
    if (file.size > FILE_MAX_BYTES) { bridge.notify("warning", t("{name} 超过 50 MiB，未添加", { name: file.name })); continue; }
    if (total + file.size > FILES_MAX_BYTES) { bridge.notify("warning", t("附件合计超过 100 MiB，{name} 未添加", { name: file.name })); continue; }
    total += file.size;
    items.value.push({ key: ++next_key, file, url: URL.createObjectURL(file), video: file.type.startsWith("video/"), status: "ready", progress: 0 });
  }
}
function pick(event) {
  add_files([...event.target.files]);
  event.target.value = "";
}
function paste(event) {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  add_files(files);
}
function drop(event) {
  dragging.value = false;
  add_files([...(event.dataTransfer?.files || [])]);
}
function remove(item) {
  if (locked.value) return;
  URL.revokeObjectURL(item.url);
  items.value = items.value.filter((entry) => entry !== item);
}

/** Put one file; a failure names the file and leaves it marked for a retry of it alone. */
async function upload(item) {
  const { id, upload_token, indexes } = submitted.value;
  item.status = "uploading";
  item.progress = 0;
  try {
    await bridge.upload_feedback_file(id, indexes[items.value.indexOf(item)], item.file, upload_token, (share) => { item.progress = share; });
    item.status = "done";
  } catch (failure) {
    item.status = "failed";
    bridge.notify("error", t("{name} 上传失败：{value1}。点它可单独重传", { name: item.file.name, value1: failure.message }));
  }
}
/** Once every file is in, thank and start over. */
function finish() {
  if (items.value.some((item) => item.status !== "done")) return;
  bridge.notify("info", t("已发给开发者，谢谢反馈"));
  for (const item of items.value) URL.revokeObjectURL(item.url);
  items.value = [];
  submitted.value = null;
  text.value = "";
  contact.value = "";
  open.value = false;
}
async function submit() {
  if (!can_send.value) return;
  sending.value = true;
  try {
    if (!submitted.value) {
      const files = items.value.map(({ file }) => ({ name: file.name, content_type: file.type, bytes: file.size }));
      const report = { kind: "general", text: text.value.trim(), client: feedback_client(bridge),
        ...(contact.value.trim() ? { contact: contact.value.trim() } : {}), ...(files.length ? { files } : {}) };
      let result;
      try { result = await bridge.send_feedback(report); }
      catch (failure) { bridge.notify("error", t("发给开发者失败：{value1}", { value1: failure.message })); return; }
      submitted.value = { id: result.id, upload_token: result.upload_token, indexes: result.files?.map((file) => file.index) ?? files.map((_, index) => index) };
    }
    for (const item of items.value) if (item.status !== "done") await upload(item);
    finish();
  } finally { sending.value = false; }
}
async function retry(item) {
  if (sending.value || item.status !== "failed") return;
  sending.value = true;
  try { await upload(item); finish(); } finally { sending.value = false; }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('反馈问题')" :description="t('直接发给开发者，内容保存在官方服务，本机不留副本。')" :ui="{ content: 'glass-panel studio-modal feedback-modal', body: 'dialog-body feedback-body' }">
    <template #body>
      <form class="feedback-form" :class="{ 'is-dragging': dragging }" @submit.prevent="submit" @paste="paste"
        @dragover.prevent="dragging = can_add" @dragleave="dragging = false" @drop.prevent="drop">
        <UFormField :label="t('遇到的问题或建议')">
          <UTextarea v-model="text" :maxlength="TEXT_MAX" :rows="5" autoresize :maxrows="12" :disabled="locked" class="w-full" :placeholder="t('发生了什么、你期望怎样，越具体越好。可直接粘贴或拖入截图。')" />
        </UFormField>
        <div class="feedback-files" role="list" :aria-label="t('附件')">
          <div v-for="item in items" :key="item.key" role="listitem" class="feedback-file" :class="`is-${item.status}`" :title="item.file.name">
            <img v-if="!item.video" :src="item.url" :alt="item.file.name">
            <template v-else>
              <video :src="`${item.url}#t=0.1`" muted playsinline preload="metadata" :aria-label="item.file.name" />
              <UIcon name="i-lucide-play" class="feedback-file-play" aria-hidden="true" />
            </template>
            <span v-if="item.status === 'uploading'" class="feedback-file-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(item.progress * 100)">{{ Math.round(item.progress * 100) }}%</span>
            <button v-else-if="item.status === 'failed'" type="button" class="feedback-file-retry" :aria-label="t('重传 {name}', { name: item.file.name })" :title="t('重传 {name}', { name: item.file.name })" :disabled="sending" @click="retry(item)"><UIcon name="i-lucide-rotate-cw" /></button>
            <UIcon v-else-if="item.status === 'done'" name="i-lucide-check" class="feedback-file-done" :aria-label="t('已上传')" />
            <button v-if="!submitted" type="button" class="feedback-file-remove" :aria-label="t('移除 {name}', { name: item.file.name })" :disabled="sending" @click="remove(item)"><UIcon name="i-lucide-x" /></button>
          </div>
          <button type="button" class="feedback-file-add" :disabled="!can_add" :aria-label="t('添加图片或视频')" :title="items.length >= FILES_MAX ? t('最多 {count} 个文件', { count: FILES_MAX }) : t('添加图片或视频')" @click="picker.click()">
            <UIcon name="i-lucide-image-plus" />
          </button>
          <input ref="picker" type="file" accept="image/*,video/*" multiple hidden @change="pick">
        </div>
        <p class="feedback-note">{{ t('图片或视频最多 {count} 个，单个不超过 50 MiB，合计不超过 100 MiB', { count: FILES_MAX }) }}</p>
        <UFormField :label="t('联系方式（可选）')">
          <UInput v-model="contact" :maxlength="CONTACT_MAX" :disabled="locked" class="w-full" :placeholder="t('邮箱或其他方式，需要追问时联系你')" />
        </UFormField>
        <p class="feedback-note">{{ t('自动附带：{value1}', { value1: attached }) }}</p>
        <div class="feedback-actions">
          <UButton :label="t('取消')" variant="ghost" color="neutral" @click="open = false" />
          <UButton type="submit" :label="t('发送')" color="primary" :disabled="!can_send" />
        </div>
      </form>
    </template>
  </UModal>
</template>

<style scoped>
.feedback-form { display: grid; gap: 14px; border-radius: 8px; }
.feedback-form.is-dragging { outline: 2px dashed var(--ui-primary); outline-offset: 6px; }
.feedback-note { margin: -6px 0 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 1.5; word-break: break-word; }
.feedback-actions { display: flex; justify-content: flex-end; gap: 8px; }
/* One row of fixed tiles (five files and the add tile fit a phone), so adding, uploading or failing never moves the dialog. */
.feedback-files { display: flex; gap: 6px; overflow-x: auto; }
.feedback-file, .feedback-file-add { position: relative; flex: 0 0 46px; width: 46px; height: 46px; border-radius: 8px; overflow: hidden; }
.feedback-file { border: 1px solid var(--ui-border); background: var(--ui-bg-muted); }
.feedback-file > img, .feedback-file > video { width: 100%; height: 100%; object-fit: cover; display: block; }
.feedback-file.is-uploading > img, .feedback-file.is-uploading > video, .feedback-file.is-failed > img, .feedback-file.is-failed > video { opacity: .35; }
.feedback-file.is-failed { border-color: var(--ui-error); }
.feedback-file-play { position: absolute; left: 4px; bottom: 4px; width: 14px; height: 14px; color: #fff; filter: drop-shadow(0 0 2px rgb(0 0 0 / .7)); }
.feedback-file-progress { position: absolute; inset: 0; display: grid; place-items: center; color: var(--ui-text-highlighted); font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums; }
.feedback-file-retry { position: absolute; inset: 0; display: grid; place-items: center; border: 0; background: none; color: var(--ui-error); cursor: pointer; }
.feedback-file-done { position: absolute; right: 3px; bottom: 3px; width: 14px; height: 14px; padding: 1px; border-radius: 50%; background: var(--ui-success); color: #fff; }
.feedback-file-remove { position: absolute; top: 2px; right: 2px; display: grid; place-items: center; width: 16px; height: 16px; padding: 0; border: 0; border-radius: 50%; background: rgb(0 0 0 / .6); color: #fff; cursor: pointer; }
.feedback-file-remove :deep(svg), .feedback-file-retry :deep(svg) { width: 12px; height: 12px; }
.feedback-file-retry :deep(svg) { width: 18px; height: 18px; }
.feedback-file-add { display: grid; place-items: center; border: 1px dashed var(--ui-border-accented); background: none; color: var(--ui-text-muted); cursor: pointer; }
.feedback-file-add:hover:not(:disabled) { border-color: var(--ui-primary); color: var(--ui-primary); }
.feedback-file-add:disabled { opacity: .45; cursor: not-allowed; }
</style>
