<script setup>
import { format_date } from "../timezone.js";
/**
 * Storage view in the management panel: total `.codiscuss` usage against the 10 GiB limit,
 * separate speech-model directories, per-room & per-member draft breakdown, and finished temp cleanup.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import { t } from "../i18n.js";
import { format_storage_bytes, normalize_storage_snapshot, storage_ratio, storage_tone } from "../storage-format.js";
import AttachmentCleaner from "../AttachmentCleaner.vue";
import SecretKeyInput from "../SecretKeyInput.vue";
import { cloud_delete_notices, connection_test_notice, delete_cloud_files, object_storage_fields, object_storage_key_saved, object_storage_provider,
  object_storage_providers, object_storage_values, s3_connection_payload, setting_change_warning } from "../object-storage-fields.js";

const { state, notify, refreshed, reload, storage_raw: raw, storage_loading: loading, storage_error: error, load_storage, accept_storage } = inject("panel");
const repair_open = ref(false);
const preview = ref(null);
const repairing = ref(false);
const analyzing = ref(false);
const groups = computed(() => ({
  local: t("房间记录与附件"), drafts: t("成员草稿"), launches: t("运行日志与任务文件"),
  "panel-window": t("管理面板窗口缓存"), pi: t("模型 API 运行环境"), other: t("其他"),
}));

/** Send an inventory request to the platform steward for this panel's account. */
async function analyze_storage() {
  if (analyzing.value) return;
  analyzing.value = true;
  try {
    await call("storage/steward", {});
    notify("info", t("已发送占用分析请求，请到 MOSS 对话查看。"));
  } catch (failure) { notify("error", failure.message); }
  finally { analyzing.value = false; }
}

let repair_seq = 0;
/** Open the deep-repair dialog at once and estimate the removable logs inside it. */
async function open_repair() {
  const seq = ++repair_seq;
  preview.value = null;
  repair_open.value = true;
  try {
    const result = await call("storage/repair", {});
    if (seq === repair_seq && repair_open.value) preview.value = result;
  } catch (failure) {
    if (seq === repair_seq) repair_open.value = false;
    notify("error", failure.message);
  }
}

/** Delete finished execution logs once the dialog is confirmed. */
async function apply_repair() {
  if (repairing.value || !preview.value?.freed_bytes) return;
  repairing.value = true;
  try {
    const result = await call("storage/repair", { logs: true, confirm: true });
    repair_open.value = false;
    notify(result.failed ? "warning" : "info", t("已释放 {size}，跳过 {count} 项", { size: format_storage_bytes(result.freed_bytes), count: result.failed }));
    await load_storage();
  } catch (failure) { notify("error", failure.message); }
  finally { repairing.value = false; }
}
const cleaning = ref(new Set());
const expanded = ref(new Set());
// The room whose attachments are open for clearing; one at a time, as each lists every file of its room.
const attachment_room = ref("");
function attachments_cleared(result) {
  notify("info", t("已释放 {size}", { size: format_storage_bytes(result.freed_bytes) }));
  load_storage();
}

const snapshot = computed(() => normalize_storage_snapshot(raw.value));
const total_tone = computed(() => {
  const s = snapshot.value;
  if (!s) return "normal";
  if (s.truncated || s.total_bytes > s.limits.home_limit_bytes) return "error";
  if (s.warning || s.total_bytes >= s.limits.home_warn_bytes) return "warning";
  return "normal";
});
const draft_tone = computed(() => {
  const s = snapshot.value;
  return s ? storage_tone(s.draft_bytes, s.limits.draft_bytes, s.limits.warn_ratio) : "normal";
});
const disk_low = computed(() => Boolean(snapshot.value?.disk && snapshot.value.disk.available_bytes < snapshot.value.disk.reserve_bytes));

/** Clean confirmed finished execution scratch directories globally or for one room. */
async function clean_temp(room = null) {
  const key = room ? (room.room_id || room.key) : "__all__";
  if (cleaning.value.has(key)) return;
  const next = new Set(cleaning.value);
  next.add(key);
  cleaning.value = next;
  try {
    const payload = room ? { ...(room.room_id ? { room_id: room.room_id } : {}), ...(room.key ? { room_key: room.key } : {}) } : {};
    const result = await call("storage/clean", payload);
    const freed = Number(result?.freed_bytes ?? result?.removed_bytes ?? 0) || 0;
    const skipped = Number(result?.skipped ?? result?.failed ?? 0) || 0;
    if (result?.storage) {
      accept_storage(result.storage);
    } else {
      await load_storage();
    }
    reload().catch(() => {});
    notify(skipped ? "warning" : "info", t("已释放 {size}，跳过 {count} 项", { size: format_storage_bytes(freed), count: skipped }));
  } catch (failure) {
    notify("error", failure.message);
  } finally {
    const after = new Set(cleaning.value);
    after.delete(key);
    cleaning.value = after;
  }
}

function toggle_room(key) {
  const next = new Set(expanded.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expanded.value = next;
}

function room_tone(room) {
  const limit = snapshot.value?.limits.room_draft_bytes;
  return storage_tone(room.bytes, limit, snapshot.value?.limits.warn_ratio);
}

function tag_class(tone) {
  return tone === "error" ? "is-red" : tone === "warning" ? "is-amber" : "is-green";
}

// The attachment cache (user 2026-11-28, #16893): the copies of cloud space attachments members read, downloaded to this
// computer and kept apart from the 10 GiB data. The snapshot carries `attachment_cache: { bytes, files, limit_bytes }`;
// clearing skips the files in use and leaves the cloud space's originals alone.
const cache = computed(() => raw.value?.attachment_cache || null);
const cache_confirming = ref(false);
const cache_clearing = ref(false);
const cache_block = computed(() => !cache.value ? t("接入程序还没有提供附件缓存的统计，更新后可用") : !cache.value.bytes ? t("附件缓存是空的") : "");
async function clear_cache() {
  cache_confirming.value = false;
  if (cache_clearing.value) return;
  cache_clearing.value = true;
  try {
    const result = await call("storage/cache/clear", {});
    if (result?.storage) accept_storage(result.storage);
    else await load_storage();
    const skipped = Number(result?.skipped) || 0;
    notify(skipped ? "warning" : "info", t("已释放 {size}，跳过 {count} 项", { size: format_storage_bytes(Number(result?.freed_bytes) || 0), count: skipped }));
  } catch (failure) { notify("error", failure.message); }
  finally { cache_clearing.value = false; }
}

const attachment_mib = ref(null);
async function save_limit() {
  try {
    await call("storage/attachment-limit", { limit_mib: attachment_mib.value });
    notify("info", t("已保存"));
  } catch (failure) { notify("error", failure.message); }
}
onMounted(async () => {
  try { attachment_mib.value = (await call("storage/attachment-limit")).limit_mib; }
  catch (failure) { notify("error", failure.message); }
});

// Object storage for files over the limit, per account like API keys: the key goes into the account's key store (for a
// hosted account marked as provided by the owner) and the configuration keeps only its reference.
const object_account = ref("");
const object_storage = ref(null);
const object_url = ref("");
const object_busy = ref("");
const object_paths = computed(() => object_account.value
  ? { config: `accounts/${encodeURIComponent(object_account.value)}/object-storage`, keys: `accounts/${encodeURIComponent(object_account.value)}/keys` }
  : { config: "storage/object", keys: "owner/keys" });
// The storage kind being edited: the saved one until another is picked, which saves nothing until its keys are saved.
const object_providers = computed(() => object_storage_providers());
const object_provider = ref("resource_center");
const object_s3 = ref({ region: "", bucket: "", access_key: "", secret_key: "" });
// A stored key belongs to the kind and address it was saved for; another address needs its own.
const object_key_saved = computed(() => object_storage_key_saved(object_storage.value, object_provider.value, object_url.value));
function saved_connection(result) {
  return {
    provider: object_storage_provider(result), url: result?.base_url || "",
    s3: { region: result?.region || "", bucket: result?.bucket || "", access_key: "", secret_key: "" },
  };
}
function connection_draft() {
  return { provider: object_provider.value, url: object_url.value, s3: { ...object_s3.value } };
}
function show_object_storage(result, { connection = saved_connection(object_storage.value), fields = {} } = {}) {
  const next = saved_connection(result);
  if (JSON.stringify(connection_draft()) === JSON.stringify(connection)) {
    object_provider.value = next.provider;
    object_url.value = next.url;
    object_s3.value = next.s3;
  }
  const previous = object_storage_values(object_fields.value, object_storage.value);
  const values = object_storage_values(object_fields.value, result);
  for (const key of Object.keys(values)) {
    const baseline = Object.hasOwn(fields, key) ? fields[key] : previous[key];
    if (Object.hasOwn(object_values.value, key) && object_values.value[key] !== baseline) values[key] = object_values.value[key];
  }
  object_values.value = values;
  object_storage.value = result;
}
/** Switch the form to another storage kind, showing what is saved for that kind or empty fields. */
function choose_object_provider(provider) {
  if (provider === object_provider.value) return;
  const saved = object_storage.value && object_storage_provider(object_storage.value) === provider ? object_storage.value : {};
  object_provider.value = provider;
  object_url.value = saved.base_url || "";
  object_s3.value = { region: saved.region || "", bucket: saved.bucket || "", access_key: "", secret_key: "" };
}
/** Save the S3 address, region, bucket and, when entered, a new key pair; both keys left empty keep the saved pair. */
async function save_object_s3() {
  const connection = connection_draft();
  const result = await object_action("s3", () => call(object_paths.value.config,
    s3_connection_payload({ ...connection.s3, base_url: connection.url }, object_storage.value)));
  if (result) { show_object_storage(result, { connection }); notify("info", t("已保存")); }
}
let object_read = 0;
async function load_object_storage() {
  const revision = ++object_read;
  const cached = Boolean(object_storage.value);
  try {
    const result = await call(object_paths.value.config);
    if (revision === object_read) show_object_storage(result);
  } catch (failure) { if (revision === object_read && !cached) notify("error", failure.message); }
}
function switch_object_account() {
  object_storage.value = null;
  object_provider.value = "resource_center";
  object_url.value = "";
  object_s3.value = saved_connection(null).s3;
  object_values.value = {};
  object_busy.value = "";
  cloud_open.value = false;
  load_object_storage();
}
/** Save a newly entered key for the address shown, then bind the configuration to it; SecretKeyInput reports failures. */
async function save_object_key(api_key) {
  const { config, keys } = object_paths.value;
  const connection = connection_draft();
  const base_url = connection.url.trim();
  if (!base_url) throw new Error(t("请先填写资源中心地址"));
  const revision = ++object_read;
  object_busy.value = "key";
  try {
    const { api_key_ref } = await call(keys, { base_url, api_key });
    const result = await call(config, { provider: "resource_center", base_url, api_key_ref });
    if (revision === object_read) { show_object_storage(result, { connection }); notify("info", t("已保存")); }
  } finally { if (revision === object_read) object_busy.value = ""; }
}
// The cloud space's number settings (retention days, quota, threshold), each saved on its own when its field is left.
const object_fields = computed(() => object_storage_fields(attachment_mib.value || 50));
const object_values = ref({});
async function save_object_field(field) {
  const value = object_values.value[field.key];
  if (!Number.isInteger(value) || value < field.min || value > field.max) { notify("error", field.invalid); return; }
  if (value === object_storage.value?.[field.key]) return;
  const warning = setting_change_warning(field, value, object_storage.value?.[field.key]);
  if (warning && !window.confirm(warning)) { object_values.value = { ...object_values.value, [field.key]: object_storage.value[field.key] }; return; }
  const result = await object_action(field.key, () => call(object_paths.value.config, { [field.key]: value }));
  if (result) { show_object_storage(result, { fields: { [field.key]: value } }); notify("info", t("已保存")); }
}
// The account's cloud space files, opened from the section; reread whenever it opens or the account changes.
const cloud_open = ref(false);
const cloud_paths = computed(() => ({ list: `${object_paths.value.config}/files`, remove: `${object_paths.value.config}/files/delete` }));
const delete_cloud = (ids) => delete_cloud_files(ids, (id) => call(cloud_paths.value.remove, { id }));
// Share links of a cloud space file, made by the chosen account's own site and passed on by this panel (CloudShares.vue).
const share_route = (file) => `${object_paths.value.config}/files/${encodeURIComponent(file.id)}/shares`;
const cloud_shares = {
  list: (file) => call(share_route(file)),
  create: (file, days) => call(share_route(file), { days }),
  revoke: (file, share) => call(`${share_route(file)}/${encodeURIComponent(share.id)}/revoke`, {}),
};
/** Save one cloud space file: the account's site signs a short link straight to the storage, passed on by this panel. */
async function download_cloud(file) {
  const { url } = await call(`${object_paths.value.config}/files/link`, { id: file.id });
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = file.file_name || "";
  anchor.rel = "noopener";
  anchor.click();
}
function cloud_deleted(result) {
  for (const message of cloud_delete_notices(result, format_storage_bytes)) notify("info", message);
  if (result.error) notify("error", result.error);
}
async function object_action(action, request) {
  if (object_busy.value) return;
  const revision = ++object_read;
  object_busy.value = action;
  try {
    const result = await request();
    if (revision === object_read) return result;
  }
  catch (failure) { if (revision === object_read) notify("error", failure.message); }
  finally { if (revision === object_read) object_busy.value = ""; }
}
// A hosted account can use the owner's own cloud space, signed for it by this computer, instead of a key of its own.
const object_admin_mode = computed(() => Boolean(object_account.value) && object_storage.value?.mode === "admin");
async function save_object_mode(admin) {
  const connection = connection_draft();
  const result = await object_action("mode", () => call(object_paths.value.config, { mode: admin ? "admin" : "own" }));
  if (result) { show_object_storage(result, { connection }); notify("info", t("已保存")); }
}
// The test checks what is saved, so it waits while another kind is picked but not yet saved.
const object_testable = computed(() => Boolean(object_storage.value?.configured)
  && (object_admin_mode.value || object_storage_provider(object_storage.value) === object_provider.value));
async function test_object_storage() {
  const result = await object_action("test", () => call(`${object_paths.value.config}/test`, {}));
  if (result) { const { level, message } = connection_test_notice(result); notify(level, message); }
}
async function clear_object_storage() {
  if (!window.confirm(t("清除后超过上限的文件将无法上传，临时文件和云盘文件也无法下载。确认清除？"))) return;
  const connection = connection_draft();
  const result = await object_action("clear", () => call(`${object_paths.value.config}/clear`, {}));
  if (result) { show_object_storage(result, { connection }); notify("info", t("已清除")); }
}
onMounted(load_object_storage);
watch(object_account, switch_object_account, { flush: "sync" });
// A removed hosted account falls back to the owner.
watch(() => state.value.accounts, (accounts) => {
  if (object_account.value && !accounts.some(item => item.name === object_account.value)) object_account.value = "";
});
onMounted(() => { if (!raw.value && !loading.value) load_storage(); });
watch(refreshed, () => load_storage());
</script>

<template>
  <section>
    <h3 class="panel-section-title">
      <UIcon name="i-lucide-hard-drive" />{{ t("共议数据") }}
      <span class="panel-section-action storage-head-actions">
        <button type="button" class="panel-button is-outline is-small" :disabled="analyzing" @click="analyze_storage">
          <UIcon name="i-lucide-sparkles" />{{ t("让 MOSS 分析占用") }}
        </button>
        <button type="button" class="panel-button is-plain is-small" :disabled="loading" @click="load_storage">
          <UIcon name="i-lucide-refresh-cw" :class="{ 'animate-spin': loading }" />{{ t("刷新") }}
        </button>
      </span>
    </h3>

    <form class="panel-row" @submit.prevent="attachment_mib !== null && save_limit()">
      <label>{{ t("单个附件上限（MiB）") }} <input v-model.number="attachment_mib" type="number" required min="1" max="90" step="1" :disabled="attachment_mib === null"></label>
      <button class="panel-button" type="submit" :disabled="attachment_mib === null" :title="attachment_mib === null ? t('读取中…') : undefined">{{ t("保存") }}</button>
    </form>
    <h3 class="panel-section-title">
      <UIcon name="i-lucide-cloud-upload" />{{ t("云空间（对象存储）") }}
      <span class="panel-tag" :class="object_storage?.configured ? 'is-green' : 'is-gray'">{{ !object_storage ? t("读取中…") : object_storage.configured ? t("已配置") : t("未配置") }}</span>
      <span v-if="state.hosting && state.accounts.length" class="panel-tag" :class="[object_storage?.managed ? 'is-blue' : 'is-gray', { invisible: !object_account || !object_storage?.configured }]">{{ object_storage?.managed ? t("管理员提供") : t("账号自行填写") }}</span>
    </h3>
    <p class="panel-guide">{{ t("每个账号一份云空间，可建在资源中心的对象存储上，也可接任意兼容 S3 的存储（如自建的 Garage）：大于门槛的附件（最大 2 GiB）存到这里，房间里发的大文件和成员交付的大文件都能从这里取走，也可以在房间网页文件页的“云空间”里直接上传，不建文件夹。可设自动删除，也可在“管理云空间”里手动删除。未配置时只能发送上限以内的附件。存储桶须允许网页所在地址跨域上传。每个账号各用自己的 Key，与 API 密钥一起保存。") }}</p>
    <div v-if="state.hosting && state.accounts.length" class="panel-chips storage-object-accounts" role="group" :aria-label="t('配置哪个账号的对象存储')">
      <button type="button" class="panel-chip" :class="{ 'is-active': !object_account }" @click="object_account = ''">{{ t("管理员") }}</button>
      <button v-for="account in state.accounts" :key="account.name" type="button" class="panel-chip" :class="{ 'is-active': object_account === account.name }" @click="object_account = account.name">{{ account.name }}</button>
    </div>
    <fieldset class="panel-row storage-object-form" :disabled="!object_storage" :aria-busy="!object_storage">
      <label v-if="state.hosting && state.accounts.length" class="panel-field storage-object-mode" :class="{ invisible: !object_account }">
        <span><input type="checkbox" :checked="object_admin_mode" :disabled="!object_account || Boolean(object_busy)" @change="save_object_mode($event.target.checked)"> {{ t("使用管理员的云空间") }}</span>
        <small>{{ t("打开后该账号不保存 Key：上传、下载和删除都由你这台电脑代为签发，只能操作该账号自己的目录，空间上限在这里强制执行；需要你的本机服务一直运行。") }}</small>
      </label>
      <div class="panel-field" :class="{ invisible: object_admin_mode }">{{ t("存储类型") }}
        <div class="panel-chips" role="group" :aria-label="t('存储类型')">
          <button v-for="item in object_providers" :key="item.value" type="button" class="panel-chip" :class="{ 'is-active': object_provider === item.value }" :aria-pressed="object_provider === item.value" :disabled="object_admin_mode || Boolean(object_busy)" @click="choose_object_provider(item.value)">{{ item.label }}</button>
        </div>
      </div>
      <label class="panel-field" :class="{ invisible: object_admin_mode }">{{ object_provider === "s3" ? t("服务地址") : t("资源中心地址") }}<input v-model.trim="object_url" class="panel-input" type="url" :placeholder="object_provider === 's3' ? 'https://example.com:9443' : 'https://…'" spellcheck="false" :disabled="object_admin_mode"></label>
      <div class="storage-object-pair" :class="{ invisible: object_admin_mode }">
        <label class="panel-field">{{ t("区域") }}<input v-model.trim="object_s3.region" class="panel-input" type="text" placeholder="us-east-1" spellcheck="false" :disabled="object_admin_mode || object_provider !== 's3'"></label>
        <label class="panel-field">{{ t("存储桶") }}<input v-model.trim="object_s3.bucket" class="panel-input" type="text" spellcheck="false" :disabled="object_admin_mode || object_provider !== 's3'"></label>
        <small>{{ object_provider === "s3" ? t("区域按服务端设置填写，没有要求时留空（默认 us-east-1）。") : t("资源中心不需要区域和存储桶。") }}</small>
      </div>
      <div class="panel-field" :class="{ invisible: object_admin_mode }">{{ object_provider === "s3" ? t("Access Key 与 Secret Key") : t("Key") }}
        <!-- Same input size as the resource center's key field, so switching the kind keeps the rows below in place. -->
        <form v-if="object_provider === 's3'" class="storage-object-keys" @submit.prevent="save_object_s3">
          <UInput v-model.trim="object_s3.access_key" type="text" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" :aria-label="t('Access Key')" :placeholder="object_key_saved ? t('已保存，留空不改') : 'Access Key'" :disabled="object_admin_mode" size="sm" class="w-full" />
          <UInput v-model="object_s3.secret_key" type="password" autocomplete="new-password" spellcheck="false" data-1p-ignore data-lpignore="true" :aria-label="t('Secret Key')" :placeholder="object_key_saved ? t('已保存，留空不改') : 'Secret Key'" :disabled="object_admin_mode" size="sm" class="w-full" />
          <UButton type="submit" :label="t('保存')" :loading="object_busy === 's3'" :disabled="object_admin_mode || Boolean(object_busy)" color="neutral" variant="soft" size="sm" />
        </form>
        <SecretKeyInput v-else :key="`${object_account}\u0000${object_storage?.api_key_ref || ''}\u0000${object_key_saved}`" :save="save_object_key" :saved="object_key_saved" :disabled="!object_storage || object_admin_mode || !object_url.trim() || (Boolean(object_busy) && object_busy !== 'key')" :label="t('对象存储 Key')" :placeholder="t('填写 Key，失焦或回车保存')" size="sm" @error="(failure) => notify('error', failure.message)" />
        <small v-if="state.hosting && state.accounts.length" :class="{ invisible: !object_account }">{{ t("对方界面不显示 Key，但对方账号里的 AI 成员能读到本账号的密钥文件；请给每个账号单独的 Key。") }}</small>
      </div>
      <label v-for="field in object_fields" :key="field.key" class="panel-field">{{ field.label }}
        <input v-model.number="object_values[field.key]" class="panel-input storage-object-number" type="number" :min="field.min" :max="field.max" step="1" :disabled="Boolean(object_busy)" @change="save_object_field(field)">
        <small>{{ field.help }}</small></label>
      <div class="storage-object-actions">
        <button class="panel-button is-outline" type="button" :disabled="!object_testable || Boolean(object_busy)" :title="!object_storage?.configured ? t('未配置') : !object_testable ? t('先保存所选存储类型的连接，再测试') : undefined" @click="test_object_storage">
          <UIcon name="i-lucide-loader" :class="object_busy === 'test' ? 'animate-spin' : 'invisible'" />{{ t("测试连接") }}
        </button>
        <button class="panel-button is-outline" type="button" :disabled="!object_storage?.configured" :title="!object_storage?.configured ? t('未配置') : undefined" @click="cloud_open = !cloud_open">{{ cloud_open ? t("收起云空间") : t("管理云空间") }}</button>
        <button class="panel-button is-outline storage-danger" type="button" :disabled="!object_storage?.configured || Boolean(object_busy)" :title="!object_storage?.configured ? t('未配置') : undefined" @click="clear_object_storage">{{ t("清除") }}</button>
      </div>
      <AttachmentCleaner v-if="cloud_open && object_storage?.configured" :key="object_account" cloud :load="() => call(cloud_paths.list)" :clear="delete_cloud" :download="download_cloud" :shares="cloud_shares"
        @cleared="cloud_deleted" @failed="(message) => notify('error', message)" />
    </fieldset>
    <div v-if="!snapshot && loading" class="panel-rows" role="status" :aria-label="t('正在统计存储占用…')">
      <div class="panel-row">
        <USkeleton class="panel-tile" />
        <div class="panel-main"><USkeleton class="panel-skeleton-title" /><USkeleton class="panel-skeleton-sub" /></div>
      </div>
    </div>

    <div v-else-if="!snapshot && error" class="panel-empty" role="alert">
      <UIcon name="i-lucide-triangle-alert" />
      <span>{{ t("读取存储占用失败：{reason}", { reason: error }) }}</span>
      <button type="button" class="panel-button is-outline is-small" @click="load_storage">{{ t("重试") }}</button>
    </div>

    <template v-else-if="snapshot">
      <p class="panel-guide">{{ t("存储上限通过定期采样检查（有执行时每 2 秒查磁盘余量、每 30 秒扫描占用），并非文件系统写入层硬拦截，无法保证磁盘绝不写满。") }}</p>
      <p v-if="snapshot.truncated || snapshot.total_bytes > snapshot.limits.home_limit_bytes || disk_low" class="panel-note is-red storage-banner" role="alert">
        <UIcon name="i-lucide-octagon-alert" />
        <span>{{ snapshot.block_reason || t("存储占用已超过上限或磁盘剩余空间低于安全线，新的派活已暂停。请先清理下方临时文件或释放磁盘空间；房间记录与附件需手动销毁旧房间。") }}</span>
      </p>
      <p v-else-if="snapshot.warning" class="panel-note is-amber storage-banner" role="status">
        <UIcon name="i-lucide-triangle-alert" />
        <span>{{ snapshot.warning_reason || t("本机 .codiscuss 数据已占 {used}，接近 {limit} 上限（预警线 {warn}）。建议清理临时文件。", { used: format_storage_bytes(snapshot.total_bytes), limit: format_storage_bytes(snapshot.limits.home_limit_bytes), warn: format_storage_bytes(snapshot.limits.home_warn_bytes) }) }}</span>
      </p>
      <p v-if="snapshot.unreadable > 0" class="panel-note is-amber storage-banner" role="status">
        <UIcon name="i-lucide-shield-alert" />
        <span>{{ t("有 {count} 处目录或文件因权限无法读取（例如沙箱创建的目录），未计入配额。深度修理也会保留这些目录；如需删除，请以管理员身份手动操作。", { count: snapshot.unreadable }) }}</span>
      </p>

      <div class="panel-rows">
        <div class="panel-row storage-total-row">
          <div class="panel-tile"><UIcon name="i-lucide-database" /></div>
          <div class="panel-main">
            <div class="panel-title">
              {{ t("本机 .codiscuss 数据") }}
              <span class="panel-tag" :class="tag_class(total_tone)">
                {{ t("{used} / {limit}", { used: format_storage_bytes(snapshot.total_bytes), limit: format_storage_bytes(snapshot.limits.home_limit_bytes) }) }}
              </span>
              <span v-if="snapshot.unreadable > 0" class="panel-tag is-amber">{{ t("{count} 处不可读", { count: snapshot.unreadable }) }}</span>
              <span v-if="snapshot.truncated" class="panel-tag is-red">{{ t("超过 {limit} 文件上限", { limit: snapshot.limits.max_scan_files }) }}</span>
            </div>
            <div class="storage-bar" :class="`is-${total_tone}`" aria-hidden="true">
              <i :style="{ width: `${Math.round(storage_ratio(snapshot.total_bytes, snapshot.limits.home_limit_bytes) * 100)}%` }"></i>
            </div>
            <span class="panel-sub">
              {{ t("草稿合计 {draft} / {draft_limit} · 房间记录与附件 {local}（不含语音模型）", { draft: format_storage_bytes(snapshot.draft_bytes), draft_limit: format_storage_bytes(snapshot.limits.draft_bytes), local: format_storage_bytes(snapshot.local_bytes) }) }}
              <template v-if="snapshot.disk">
                · {{ t("所在磁盘剩余 {free}（安全线 {reserve}）", { free: format_storage_bytes(snapshot.disk.available_bytes), reserve: format_storage_bytes(snapshot.disk.reserve_bytes) }) }}
              </template>
            </span>
          </div>
          <div class="panel-side">
            <button type="button" class="panel-button is-outline is-small" :disabled="cleaning.has('__all__')" :title="t('清除朗读缓存后，用云端语音重听旧内容会重新合成并计费。')" @click="clean_temp()">
              <UIcon :name="cleaning.has('__all__') ? 'i-lucide-loader' : 'i-lucide-trash-2'" :class="{ 'animate-spin': cleaning.has('__all__') }" />
              {{ cleaning.has('__all__') ? t("清理中…") : t("安全清理") }}
            </button>
            <button type="button" class="panel-button is-outline is-small storage-danger" @click="open_repair()">
              <UIcon name="i-lucide-wrench" />{{ t("深度修理") }}
            </button>
          </div>
        </div>
        <ul v-if="raw?.groups" class="storage-member-list">
          <li v-for="(label, key) in groups" :key="key">
            {{ label }} <small v-if="key !== 'other'">{{ key }}/</small>
            <span class="storage-member-size">{{ format_storage_bytes(raw.groups[key]) }}</span>
          </li>
        </ul>
        <div class="panel-row">
          <div class="panel-tile"><UIcon name="i-lucide-folder-archive" /></div>
          <div class="panel-main">
            <div class="panel-title">
              {{ t("全机草稿区") }}
              <span class="panel-tag" :class="tag_class(draft_tone)">
                {{ t("{used} / {limit}", { used: format_storage_bytes(snapshot.draft_bytes), limit: format_storage_bytes(snapshot.limits.draft_bytes) }) }}
              </span>
            </div>
            <div class="storage-bar" :class="`is-${draft_tone}`" aria-hidden="true">
              <i :style="{ width: `${Math.round(storage_ratio(snapshot.draft_bytes, snapshot.limits.draft_bytes) * 100)}%` }"></i>
            </div>
            <span class="panel-sub">
              {{ snapshot.scratch_bytes > 0
                ? t("其中可回收执行临时文件 {size}；单房间上限 {room_limit}。历史草稿和成品不会自动删除。", { size: format_storage_bytes(snapshot.scratch_bytes), room_limit: format_storage_bytes(snapshot.limits.room_draft_bytes) })
                : t("单房间草稿上限 {room_limit}；历史草稿和成品不会自动删除。", { room_limit: format_storage_bytes(snapshot.limits.room_draft_bytes) }) }}
            </span>
          </div>
        </div>

        <div class="panel-row">
          <div class="panel-tile"><UIcon name="i-lucide-file-archive" /></div>
          <div class="panel-main">
            <div class="panel-title">
              {{ t("房间记录与附件（local/）") }}
              <span class="panel-tag is-gray">{{ format_storage_bytes(snapshot.local_bytes) }}</span>
            </div>
            <span class="panel-sub">{{ t("保存房间消息、事件与附件原件，计入 10 GiB 数据上限；程序不会自动删除。可在下方按房间清理附件原件，或销毁旧房间。") }}</span>
          </div>
        </div>

        <div class="panel-row">
          <div class="panel-tile"><UIcon name="i-lucide-hard-drive-download" /></div>
          <div class="panel-main">
            <div class="panel-title">
              {{ t("附件缓存（attachment-cache/）") }}
              <span class="panel-tag is-gray">{{ cache ? t("{used} / {limit}", { used: format_storage_bytes(cache.bytes), limit: format_storage_bytes(cache.limit_bytes) }) : "—" }}</span>
            </div>
            <span class="panel-sub">{{ t("成员读取云空间附件时下载到本机的副本，单独计算、不计入 10 GiB 数据上限；超过上限时按最久未用自动清理。") }}</span>
          </div>
          <div class="panel-side">
            <span :title="cache_block || undefined">
              <button type="button" class="panel-button is-outline is-small" :disabled="Boolean(cache_block) || cache_clearing" @click="cache_confirming = true">
                <UIcon :name="cache_clearing ? 'i-lucide-loader' : 'i-lucide-trash-2'" :class="{ 'animate-spin': cache_clearing }" />
                {{ cache_clearing ? t("清理中…") : t("清空") }}
              </button>
            </span>
          </div>
        </div>
      </div>

      <template v-if="raw?.attachment_rooms?.length">
        <h3 class="panel-section-title"><UIcon name="i-lucide-images" />{{ t("房间附件") }}</h3>
        <div class="panel-rows">
          <template v-for="item in raw.attachment_rooms" :key="item.room_id">
            <div class="panel-row">
              <div class="panel-tile"><UIcon name="i-lucide-paperclip" /></div>
              <div class="panel-main">
                <div class="panel-title">
                  <span>{{ item.title || item.room_id }}</span>
                  <span class="panel-tag is-gray">{{ format_storage_bytes(item.bytes) }}</span>
                </div>
                <span class="panel-sub">{{ t("{count} 个附件 · 最近 {date}", { count: item.count, date: format_date(item.latest_at) }) }}</span>
              </div>
              <div class="panel-side">
                <button type="button" class="panel-button is-outline is-small" @click="attachment_room = attachment_room === item.room_id ? '' : item.room_id">
                  {{ attachment_room === item.room_id ? t("收起") : t("管理附件") }}
                </button>
              </div>
            </div>
            <div v-if="attachment_room === item.room_id" class="panel-row-extra storage-attachments">
              <AttachmentCleaner :load="() => call('storage/attachments', { room_id: item.room_id })"
                :clear="(ids) => call('storage/attachments/clear', { room_id: item.room_id, ids })"
                @cleared="attachments_cleared" @failed="(message) => notify('error', message)" />
            </div>
          </template>
        </div>
      </template>

      <h3 class="panel-section-title"><UIcon name="i-lucide-audio-lines" />{{ t("语音模型（不计入 10 GiB 上限）") }}</h3>
      <div class="panel-rows">
        <div class="panel-row">
          <div class="panel-tile"><UIcon name="i-lucide-mic" /></div>
          <div class="panel-main">
            <div class="panel-title">
              {{ t("本机语音模型") }}
              <span class="panel-tag is-gray">{{ format_storage_bytes(snapshot.models.total_bytes) }}</span>
            </div>
            <span class="panel-sub">{{ t("朗读与语音识别模型单独统计，不计入 10 GiB 共议数据上限。") }}</span>
          </div>
        </div>
        <div v-for="model in snapshot.models.entries" :key="model.path || model.name" class="panel-row storage-sub-row">
          <div class="panel-main">
            <div class="panel-title storage-sub-title">
              <span>{{ model.name || t("语音模型") }}</span>
              <span class="panel-tag is-gray">{{ format_storage_bytes(model.bytes) }}</span>
            </div>
            <span v-if="model.path" class="panel-sub">{{ model.path }}</span>
          </div>
        </div>
      </div>

      <h3 class="panel-section-title"><UIcon name="i-lucide-messages-square" />{{ t("按房间与成员拆分") }}</h3>
      <div v-if="!snapshot.rooms.length" class="panel-empty">
        <UIcon name="i-lucide-folder-open" />
        <span>{{ t("当前没有房间草稿占用") }}</span>
      </div>
      <div v-else class="panel-rows">
        <template v-for="room in snapshot.rooms" :key="room.key || room.room_id">
          <div class="panel-row storage-draft-room">
            <div class="panel-tile"><UIcon name="i-lucide-message-square" /></div>
            <div class="panel-main">
              <div class="panel-title">
                <span>{{ room.title || room.room_id || room.key }}</span><span v-if="room.unreadable" class="panel-tag is-amber">{{ t("{count} 处不可读", { count: room.unreadable }) }}</span>
                <span class="panel-tag" :class="tag_class(room_tone(room))">
                  {{ t("{used} / {limit}", { used: format_storage_bytes(room.bytes), limit: format_storage_bytes(snapshot.limits.room_draft_bytes) }) }}
                </span>
                <span v-if="room.scratch_bytes > 0" class="panel-tag is-blue">
                  {{ t("临时 {size}", { size: format_storage_bytes(room.scratch_bytes) }) }}
                </span>
              </div>
              <div class="storage-bar" :class="`is-${room_tone(room)}`" aria-hidden="true">
                <i :style="{ width: `${Math.round(storage_ratio(room.bytes, snapshot.limits.room_draft_bytes) * 100)}%` }"></i>
              </div>
              <span class="panel-sub">
                {{ room.room_id && room.title ? t("房间编号 {id} · 草稿目录 {key}", { id: room.room_id, key: room.key }) : t("草稿目录 {key}", { key: room.key }) }}
              </span>
            </div>
            <div class="panel-side">
              <button v-if="room.members.length" type="button" class="panel-button is-plain is-small" @click="toggle_room(room.key || room.room_id)">
                <UIcon :name="expanded.has(room.key || room.room_id) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                {{ expanded.has(room.key || room.room_id) ? t("收起成员") : t("成员（{count}）", { count: room.members.length }) }}
              </button>
              <button type="button" class="panel-button is-outline is-small" :disabled="!room.scratch_bytes || cleaning.has(room.room_id || room.key)" :title="!room.scratch_bytes ? t('没有可清理的已结束执行临时文件') : undefined" @click="clean_temp(room)">
                <UIcon :name="cleaning.has(room.room_id || room.key) ? 'i-lucide-loader' : 'i-lucide-trash-2'" :class="{ 'animate-spin': cleaning.has(room.room_id || room.key) }" />
                {{ t("清理临时文件") }}
              </button>
            </div>
          </div>
          <div v-if="room.members.length && expanded.has(room.key || room.room_id)" class="panel-row-extra storage-members">
            <ul class="storage-member-list">
              <li v-for="member in room.members" :key="member.key">
                <span class="storage-member-name">{{ member.label || member.key }}</span>
                <span class="storage-member-size">{{ format_storage_bytes(member.bytes) }}</span>
                <small v-if="member.scratch_bytes > 0" class="storage-member-temp">{{ t("含临时 {size}", { size: format_storage_bytes(member.scratch_bytes) }) }}</small>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </template>
  </section>
  <UModal :open="cache_confirming" :title="t('清空附件缓存')" @update:open="(open) => { if (!open) cache_confirming = false; }">
    <template #body>
      <p style="margin: 0; color: #4b5563; font-size: 14px; line-height: 1.7">{{ t("只清掉本机下载的副本，云空间里的原件不受影响。正在使用的文件会跳过；成员下次需要时会重新下载。") }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="cache_confirming = false">{{ t("取消") }}</button>
        <button type="button" class="panel-button is-primary" @click="clear_cache">{{ t("清空") }}</button>
      </div>
    </template>
  </UModal>
  <UModal :open="repair_open" :title="t('深度修理')" @update:open="(open) => { if (!open && !repairing) repair_open = false; }">
    <template #body>
      <p style="margin: 0; color: #4b5563; font-size: 14px; line-height: 1.7">{{ t("删除已结束执行的日志（含最近 24 小时），之后无法排查这些执行。此操作无法撤销。") }}</p>
      <div class="storage-repair-size">
        <span>{{ t("预计释放") }}</span>
        <strong>{{ preview ? format_storage_bytes(preview.freed_bytes) : t("预估中…") }}</strong>
      </div>
      <ul v-if="snapshot?.unreadable || raw?.groups?.['panel-window']" class="storage-repair-kept">
        <li v-if="snapshot?.unreadable">{{ t("{count} 处不可读目录：无法核实大小、内容和当前使用者，会保留。", { count: snapshot.unreadable }) }}</li>
        <li v-if="raw?.groups?.['panel-window']">{{ t("管理面板窗口缓存 {size}：无法确认所有窗口进程已退出，会保留登录和窗口数据。", { size: format_storage_bytes(raw.groups['panel-window']) }) }}</li>
      </ul>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" :disabled="repairing" @click="repair_open = false">{{ t("取消") }}</button>
        <button type="button" class="panel-button is-primary storage-repair-confirm" :disabled="!preview?.freed_bytes || repairing" @click="apply_repair">
          {{ repairing ? t("删除中…") : t("删除日志") }}
        </button>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.storage-danger { color: var(--panel-red); }
.storage-repair-size { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-top: 14px; padding: 10px 12px; border-radius: 12px; background: var(--panel-tint); font-size: 14px; }
.storage-repair-size strong { font-variant-numeric: tabular-nums; }
.storage-repair-kept { margin: 12px 0 0; padding-left: 18px; color: var(--panel-muted); font-size: 13px; line-height: 1.6; }
.panel-button.storage-repair-confirm { background: var(--panel-red); }
.panel-button.storage-repair-confirm:hover:not(:disabled) { background: #dc2626; }
.storage-head-actions { display: flex; align-items: center; gap: 6px; }
.storage-banner { margin-bottom: 12px; }
.storage-object-form { flex-direction: column; align-items: stretch; gap: 12px; min-width: 0; max-width: 520px; margin: 0; padding-inline: 0; border: 0; }
.storage-object-accounts { margin-bottom: 8px; }
.storage-object-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.storage-object-number { max-width: 140px; }
.storage-object-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 4px 12px; }
.storage-object-pair > small { grid-column: 1 / -1; color: var(--panel-muted); font-size: 12px; line-height: 1.5; }
.storage-object-pair input:disabled { opacity: .5; cursor: not-allowed; }
/* The S3 note wraps to two lines on a phone; the resource center's keeps the same height so the rows below stay put. */
@media (max-width: 640px) { .storage-object-pair > small { min-height: 3em; } }
.storage-object-keys { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; margin: 0; }
.storage-object-mode > span { display: inline-flex; gap: 6px; align-items: center; }
@media (max-width: 640px) {
  .storage-draft-room { flex-wrap: wrap; }
  .storage-draft-room > .panel-side { width: 100%; justify-content: flex-end; }
}
.storage-bar { height: 5px; width: 100%; max-width: 360px; margin: 2px 0; overflow: hidden; border-radius: 999px; background: var(--panel-tint); }
.storage-bar > i { display: block; height: 100%; border-radius: inherit; background: var(--panel-blue); transition: width .2s ease; }
.storage-bar.is-warning > i { background: var(--panel-amber); }
.storage-bar.is-error > i { background: var(--panel-red); }
.storage-warn-text { color: var(--panel-amber); }
.storage-sub-row { min-height: 54px; padding: 10px 0 10px 54px; }
.storage-sub-title { font-size: 14px; font-weight: 500; }
.storage-members { padding-top: 2px; }
.storage-attachments { display: block; padding: 4px 0 12px 54px; }
.storage-member-list { display: flex; flex: 1; flex-direction: column; gap: 6px; margin: 0; padding: 8px 12px; list-style: none; border-radius: 12px; background: var(--panel-tint); font-size: 13px; }
.storage-member-list li { display: flex; align-items: center; gap: 8px; }
.storage-member-name { color: var(--panel-text); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.storage-member-size { margin-left: auto; color: var(--panel-muted); font-variant-numeric: tabular-nums; }
.storage-member-temp { color: var(--panel-blue); font-size: 12px; }
@media (max-width: 600px) {
  .storage-total-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
  .storage-total-row > .panel-side { grid-column: 2; }
}
</style>
