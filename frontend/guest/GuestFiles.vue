<script setup>
/**
 * The guest's file tab, only when the owner opened the project (API.md §3 G/files): the opened roots, a folder's
 * entries, and a text file's content. Paths are relative to a root; the computer decides what may be read.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { t } from "../i18n.js";
import { create_latest_guard } from "../latest-guard.js";

const props = defineProps({ visit: { type: Object, required: true } });
const roots = shallowRef([]);
const root = ref(null), path = ref("");
const entries = shallowRef([]);
const file = shallowRef(null), target_file = shallowRef(null);
const navigation = create_latest_guard();
onBeforeUnmount(() => navigation.invalidate_all());
const files_cache = new Map();
const loading = ref(false), ready = ref(false), failure = ref("");
const ERRORS = { guest_forbidden: t("房主没有开放项目文件。"), not_found: t("文件不存在或已被移动。") };

async function call(query, apply) {
  const ticket = navigation.next();
  const current = () => navigation.is_current(ticket) && !props.visit.ended();
  const endpoint = query.content ? "/files/content" : "/files";
  const key = JSON.stringify([endpoint, query.params]);
  const cached = files_cache.get(key);
  ready.value = Boolean(cached);
  if (cached) apply(cached);
  loading.value = true;
  failure.value = "";
  try {
    const data = await props.visit.request("GET", endpoint, { query: query.params });
    if (!current()) return;
    files_cache.set(key, data);
    apply(data);
    ready.value = true;
  } catch (error) {
    if (!current()) return;
    if (error.code === "guest_forbidden") files_cache.clear();
    if (error.code === "not_found") files_cache.delete(key);
    if (!cached || ERRORS[error.code]) failure.value = ERRORS[error.code] || t("读取失败，可以再试一次。");
  } finally { if (current()) loading.value = false; }
}
function list_roots() {
  root.value = null;
  path.value = "";
  file.value = target_file.value = null;
  return call({ params: {} }, (data) => { roots.value = data.roots || []; });
}
function open_dir(root_id, dir = "") {
  root.value = root_id;
  path.value = dir;
  entries.value = [];
  file.value = target_file.value = null;
  return call({ params: { root: root_id, path: dir } }, (data) => { entries.value = data.items || []; });
}
function open_file(item) {
  target_file.value = item;
  file.value = null;
  return call({ content: true, params: { root: root.value, path: item.path } }, (data) => { file.value = data; });
}
onMounted(list_roots);

const root_name = computed(() => roots.value.find((item) => item.id === root.value)?.name || "");
const crumbs = computed(() => path.value ? path.value.split("/").filter(Boolean).map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join("/") })) : []);
const sorted = computed(() => [...entries.value].sort((left, right) => (left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === "directory" ? -1 : 1)));
const size = (bytes) => bytes == null ? "" : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
</script>

<template>
  <div class="guest-files">
    <nav class="guest-crumbs">
      <button type="button" @click="list_roots">{{ t("开放目录") }}</button>
      <template v-if="root !== null"><span>/</span><button type="button" @click="open_dir(root)">{{ root_name }}</button></template>
      <template v-for="crumb in crumbs" :key="crumb.path"><span>/</span><button type="button" @click="open_dir(root, crumb.path)">{{ crumb.name }}</button></template>
      <template v-if="target_file"><span>/</span><b>{{ target_file.name }}</b><small v-if="target_file.size_bytes != null">{{ size(target_file.size_bytes) }}</small></template>
    </nav>
    <p v-if="failure" class="guest-empty" role="alert">{{ failure }}</p>
    <div v-else-if="loading && !ready" role="status" :aria-label="t('正在读取…')">
      <div v-if="target_file" class="guest-file-text grid gap-2">
        <USkeleton v-for="row in 3" :key="row" class="guest-skeleton h-3 w-2/3 bg-accented" />
      </div>
      <ul v-else>
        <li v-for="row in 3" :key="row" class="guest-file-skeleton">
          <USkeleton class="guest-skeleton size-3.5 bg-accented" />
          <USkeleton class="guest-skeleton h-3 w-32 bg-accented" />
        </li>
      </ul>
    </div>
    <template v-else-if="file">
      <pre v-if="file.encoding === 'utf-8'" class="guest-file-text">{{ file.content }}</pre>
      <p v-else class="guest-empty">{{ t("二进制文件（{size}），不在页面中预览。", { size: size(file.size_bytes) }) }}</p>
    </template>
    <ul v-else-if="root === null">
      <li v-for="item in roots" :key="item.id"><button type="button" @click="open_dir(item.id)"><UIcon name="i-lucide-folder" />{{ item.name }}</button></li>
    </ul>
    <ul v-else>
      <li v-if="!sorted.length" class="guest-empty">{{ t("空文件夹") }}</li>
      <li v-for="item in sorted" :key="item.path">
        <button type="button" @click="item.kind === 'directory' ? open_dir(root, item.path) : open_file(item)">
          <UIcon :name="item.kind === 'directory' ? 'i-lucide-folder' : 'i-lucide-file-text'" />{{ item.name }}<small>{{ size(item.size_bytes) }}</small>
        </button>
      </li>
    </ul>
    <p class="guest-fine">{{ t("只读：已跟踪与未忽略的文件，固定排除 .env、密钥、凭据、data/ 与 .git。") }}</p>
  </div>
</template>

<style scoped>
.guest-files { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; height: 100%; padding: 12px max(16px, calc((100% - 960px) / 2)); overflow-y: auto; scrollbar-gutter: stable both-edges; }
.guest-crumbs { display: flex; flex: none; align-items: center; gap: 4px; color: var(--ui-text-muted); font-size: 13px; white-space: nowrap; overflow: auto hidden; scrollbar-width: none; }
.guest-crumbs button { color: var(--ui-primary); }
.guest-crumbs b { color: var(--ui-text-highlighted); }
.guest-files ul { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.guest-files li button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 4px 8px; border-radius: 6px; color: var(--ui-text); font-size: 13px; text-align: left; }
.guest-file-skeleton { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px 8px; }
:global(html[data-motion="off"]) .guest-skeleton { animation: none; }
.guest-files li button:hover { background: var(--ui-bg-elevated); }
.guest-files li button > span { flex: none; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.guest-files li button small { margin-left: auto; color: var(--ui-text-dimmed); font-size: 11px; }
.guest-file-text { margin: 0; padding: 10px; border: 1px solid var(--ui-border-muted); border-radius: 6px; background: var(--ui-bg-elevated); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.guest-empty { color: var(--ui-text-muted); text-align: center; }
.guest-fine { margin: auto 0 0; color: var(--ui-text-dimmed); font-size: 11px; }
</style>
