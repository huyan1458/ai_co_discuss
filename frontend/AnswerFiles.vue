<script>
// Keep verified cards when switching away from a room unmounts its transcript.
const found_files = new Map();
// Each answer's result also outlives a reload: otherwise every answer naming a file it did not change showed a
// placeholder that vanished a moment later, moving the transcript twice (#16963).
const SAVED_LIMIT = 300;
const saved_scopes = new Map();
function saved(scope) {
  if (!saved_scopes.has(scope)) {
    try { saved_scopes.set(scope, new Map(JSON.parse(localStorage.getItem(scope) || "[]"))); }
    catch { saved_scopes.set(scope, new Map()); }
  }
  return saved_scopes.get(scope);
}
function save(scope, key, files) {
  const entries = saved(scope);
  entries.delete(key);
  entries.set(key, files);
  while (entries.size > SAVED_LIMIT) entries.delete(entries.keys().next().value);
  try { localStorage.setItem(scope, JSON.stringify([...entries])); } catch { /* storage full or blocked: this page only */ }
}
</script>
<script setup>
/**
 * The files an answer delivers, as cards under its text that open in the file preview. A file counts when the answer
 * names it (inline code or a link) and it changed on the computer after the answer's execution began, so a file made by
 * a script or in a folder outside Git shows too, and a file the answer only mentions does not. A file also attached to
 * the answer under the same name shows only as the attachment (user 2026-11-22): the attachment is the delivered copy.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import { file_preview, local_file_path } from "./file-preview.js";
import { answer_file_key, answer_stages, direct_stage_preview, legacy_stage_entry, merge_answer_files, open_tree_preview_tab, open_deploy, resolve_staged_entry, sites_state } from "./sites.js";
import { open_html_preview_tab } from "./inline-visual.js";
import { write_tab_loading } from "./loading/static-shell.js";

import { DELIVERED_GRACE_SECONDS, named_deliverable_paths } from "../runner/share_shared.mjs";
// Start reading well before the card scrolls into view, measured against the transcript that scrolls it: against the
// window the transcript clips the card, so reading began only once it showed and the cards popped in under the reader,
// moving the cards below (user 2026-11-21).
const READ_AHEAD = "800px 0px";

const props = defineProps({
  message: { type: Object, required: true },
  roomId: { type: String, required: true },
  /** When the answer's execution began, in seconds. */
  startedAt: Number,
  finishedAt: Number,
  deliveredFiles: Array,
  stagedOnly: Boolean,
  /** The answer's attachments; a file of the same name is not shown again. */
  attachments: { type: Array, default: () => [] },
});
const { view, bridge } = inject("discussion");

const directories = computed(() => {
  const models = view.value.launch?.room_models;
  return models?.room_id === props.roomId ? [models.project_directory, ...(models.extra_directories || [])].filter(Boolean) : [];
});
const scope = computed(() => `answer-files:v2:${view.value.file_cache_scope}`);
const legacy = computed(() => !props.stagedOnly && !Array.isArray(props.deliveredFiles) && props.finishedAt > 0);
const candidates = computed(() => legacy.value ? named_deliverable_paths(props.message.text) : []);
const lookup_key = computed(() => {
  const models = view.value.launch?.room_models;
  if (!candidates.value.length || models?.room_id !== props.roomId) return "";
  if (!directories.value.length && (models.loading || models.error)) return "";
  return JSON.stringify([message_key.value, directories.value]);
});
// The same answer without its directories: right after a room switch they are not read yet, so the cards found on the
// last visit show at once instead of popping in half a second later and moving the cards below (user 2026-11-24).
const message_key = computed(() => JSON.stringify([scope.value, props.roomId, props.message.id, props.startedAt, props.finishedAt, candidates.value]));
const files = ref([]);
const nearby = ref(false);
const shown_files = computed(() => {
  const attached = new Set(props.attachments.map((file) => String(file.file_name).toLowerCase()));
  const delivered = props.stagedOnly ? [] : (props.deliveredFiles ?? (legacy.value ? files.value : []));
  return merge_answer_files(delivered.filter(file => !attached.has(file.name.toLowerCase())),
    answer_stages(sites_state.rooms[props.roomId], props.message));
});
const anchor = ref(null);
let observer = null;

/** Where a named path may lie, as `{ path, root }` relative to the room's project directories. */
function locations(named) {
  const path = named.replaceAll("\\", "/").replace(/^\.\//, "");
  if (path.split("/").includes("..")) return [];
  if (!/^([a-z]:)?\//i.test(path)) return (directories.value.length ? directories.value : [""]).map((_, root) => ({ path, root }));
  return directories.value.flatMap((directory, root) => {
    const base = `${directory.replaceAll("\\", "/").replace(/\/$/, "")}/`;
    return path.toLowerCase().startsWith(base.toLowerCase()) ? [{ path: path.slice(base.length), root }] : [];
  });
}

/**
 * For each named path, its first location holding a file changed since the execution began, or null. One batch request:
 * a path that does not exist comes back null rather than failing, so an answer that also names files elsewhere (like
 * `control.md` for a skill's file) is still remembered and its cards show at once on the next visit (user 2026-11-26).
 */
async function delivered(named_list) {
  const places = named_list.map(locations);
  const items = places.flat();
  const stats = items.length ? (await bridge.manage_room_files(props.roomId, { op: "stat-batch", items })).items : [];
  if (stats?.length !== items.length) throw new Error("stat-batch");
  let index = 0;
  return places.map((list) => {
    const found = list.map((place) => ({ place, stat: stats[index++] }))
      .find(({ stat }) => stat?.kind === "file" && Date.parse(stat.modified_at) >= props.startedAt * 1000
        && Date.parse(stat.modified_at) <= (props.finishedAt + DELIVERED_GRACE_SECONDS) * 1000);
    if (!found) return null;
    const { place: { path, root }, stat } = found;
    return { path, root, name: path.split("/").at(-1), kind: "file", size: stat.size, modified_at: stat.modified_at };
  });
}

// A completed lookup is reused; a failed request must retry on the next visit.
watch([legacy, message_key, lookup_key, nearby], async ([old_execution, answer_key, key, visible], _, on_cleanup) => {
  if (!old_execution) { files.value = []; return; }
  const cache_scope = scope.value;
  const known = found_files.get(answer_key) ?? saved(cache_scope).get(answer_key);
  files.value = known ?? [];
  if (!key || known !== undefined || !visible) return;
  let active = true;
  on_cleanup(() => { active = false; });
  let results;
  try { results = await delivered(candidates.value); }
  catch { return; }
  if (!active) return;
  files.value = results.filter(Boolean);
  found_files.set(answer_key, files.value);
  save(cache_scope, answer_key, files.value);
}, { immediate: true });

// A page the answer delivered can go public as a website, after the owner confirms what it holds.
const deployable = (file) => Boolean(file.stage) || /\.html?$/i.test(file.name);
const size_label = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
const html_label = file => file.html_kind === "multi" ? t("多文件 HTML") : file.html_kind === "single" ? t("单文件 HTML") : "";
const deploy_file = (file) => open_deploy(bridge, { room_id: props.roomId, message_id: props.message.id, execution_id: props.message.execution_id || 0, member: props.message.author, file, stage: file.stage });
/** Obtain the actual file for either preview surface; historical stages have no safe path until resolved. */
async function preview_file(file, room_id) {
  if (file.path) return file;
  if (direct_stage_preview(bridge, file)) return { ...file, stage_only: true };
  if (legacy_stage_entry(file.stage)) {
    try {
      const result = await resolve_staged_entry(bridge, room_id, file.stage);
      if (room_id !== props.roomId) return null;
      if (result.reason === "outside_project") {
        bridge.notify("warning", t("原网页不在项目目录内，无法预览，但可点右侧火箭部署为网站"));
        return null;
      }
      if (result.previewable && result.entry) {
        return { ...file, ...result.entry, name: result.entry.path.split("/").at(-1) };
      }
    } catch (error) {
      if (room_id !== props.roomId) return null;
      const reason = error?.message || String(error);
      const missing = error?.code === "missing" || error?.status === 404;
      bridge.notify("error", missing ? t("{reason}。请重新登记后再试。", { reason }) : reason);
      return null;
    }
  }
  bridge.notify("warning", t("此待部署记录没有可预览的项目入口"));
  return null;
}

async function open_file(file) {
  const room_id = props.roomId;
  if (!file.path) file = await preview_file(file, room_id);
  if (!file || room_id !== props.roomId) return;
  file_preview.open?.(file.path || "", directories.value[file.root] || "", file.root, {
    ...file, room_id, message_id: props.message.id, execution_id: props.message.execution_id || 0, member: props.message.author,
  });
}
// "在本地打开" and "在文件夹中显示" only on the administrator's local page; `view` is read so the menu follows the settings.
const local_open = computed(() => Boolean(view.value.launch?.local_open) && bridge.can_open_local());
const display_path = file => local_open.value && directories.value[file.root] ? local_file_path(directories.value[file.root], file.path) : file.path;
/**
 * The card's "⋯" menu, as on a message attachment's card (user 2026-11-28, #16463, #16487): preview, download, and for a
 * page a new tab; on the administrator's local page also open locally and show in folder (user 2026-11-30, #17469).
 * Publishing a page keeps its own button beside the "⋯".
 */
const file_menu = (file) => [[
  { label: t("预览"), icon: "i-lucide-eye", onSelect: () => open_file(file) },
  ...(file.path ? [{ label: t("下载"), icon: "i-lucide-download", disabled: file.html_kind === "multi",
    description: file.html_kind === "multi" ? t("多文件网页含外部资源，请在“文件”页下载整个文件夹") : undefined,
    onSelect: () => download_file(file) }] : []),
  ...((file.path && deployable(file)) || legacy_stage_entry(file.stage) || direct_stage_preview(bridge, file) ? [{
    label: t("在新标签页打开"), icon: "i-lucide-square-arrow-out-up-right", onSelect: () => open_tab(file),
  }] : []),
], ...(local_open.value && file.path ? [[
  { label: t("在本地打开"), icon: "i-lucide-external-link", disabled: bridge.is_local_open_blocked(file.name), onSelect: () => open_local(file, "open") },
  { label: t("在文件夹中显示"), icon: "i-lucide-folder-open", onSelect: () => open_local(file, "reveal") },
]] : [])];

/** Open the file with this computer's program, or show it in its folder; only on the administrator's local page. */
async function open_local(file, action) {
  try { await bridge.open_project_local(props.roomId, { path: file.path, root: file.root, action }); }
  catch (error) { bridge.notify("error", error.message); }
}

/** Save the file to this device as the file page does (away from the computer, a large one through the cloud space). */
async function download_file(file) {
  if (file.html_kind === "multi") return;
  try { await bridge.download_project_entry(props.roomId, file); }
  catch (error) { bridge.notify("error", t('下载失败：{value1}', { value1: error.message })); }
}

/** Open the local ticket or the original bytes of a self-contained HTML file in a sandboxed new tab. */
async function open_tab(file) {
  const room_id = props.roomId;
  const target = window.open("", "_blank");
  try {
    write_tab_loading(target, { title: file.name, label: t('正在读取 {value1}…', { value1: file.name }) });
    if (!file.path) file = await preview_file(file, room_id);
    if (!file || room_id !== props.roomId) {
      target?.close();
      return;
    }
    if (file.stage_only) {
      await open_tree_preview_tab(bridge, target, room_id, file);
      return;
    }
    // On this computer the page opens from disk with the files beside it, without passing through the network.
    const local = await bridge.local_page_url(room_id, file.path, file.root, "", file.stage?.stage_id).catch(() => null);
    if (local) {
      if (target && !target.closed) {
        target.opener = null;
        target.location.replace(local);
      } else window.open(local, "_blank", "noopener");
      return;
    }
    const page = file.html_kind === "multi" ? { multi_file: true } : await bridge.read_room_page(room_id, file.path, file.root);
    if (page.multi_file) {
      await open_tree_preview_tab(bridge, target, room_id, file, { opened: page.preview_open });
      return;
    }
    open_html_preview_tab(file.name, page.text, null, false, target);
  } catch (error) {
    target?.close();
    bridge.notify("error", error.message);
  }
}

onMounted(() => {
  if (props.stagedOnly || Array.isArray(props.deliveredFiles)) return;
  observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    nearby.value = true;
  }, { root: anchor.value.closest(".channel-transcript"), rootMargin: READ_AHEAD });
  observer.observe(anchor.value);
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div ref="anchor" class="answer-files" :class="{ 'has-files': shown_files.length > 0 }">
    <div v-for="file in shown_files" :key="answer_file_key(file)" class="attachment-file answer-file">
      <button type="button" class="attachment-file-main" :title="display_path(file)" :aria-label="t('打开文件 {value1}', { value1: file.name })" @click="open_file(file)">
        <span class="answer-file-icon" v-html="bridge.attachment_file_icon(file.name)"></span>
        <span class="attachment-name">
          <span>{{ file.stage?.title || file.name }}</span>
          <small v-if="html_label(file)">{{ html_label(file) }} · {{ file.stage ? t('{count} 个文件 · {size}', { count: file.stage.file_count, size: size_label(file.stage.bytes) }) : display_path(file) }}</small>
          <small v-else>{{ t('项目文件 · {path}', { path: display_path(file) }) }}</small>
        </span>
      </button>
      <!-- Publishing a page keeps its own button; everything else is in the "⋯", at the right as on an attachment card. -->
      <div class="answer-file-actions">
        <UTooltip v-if="deployable(file)" :text="t('部署为网站')"><button type="button" class="attachment-download answer-file-deploy" :aria-label="t('把 {value1} 部署为网站', { value1: file.name })" @click="deploy_file(file)"><UIcon name="i-lucide-rocket" /></button></UTooltip>
        <UDropdownMenu :items="file_menu(file)" :content="{ side: 'bottom', align: 'start', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
          <button type="button" class="attachment-download attachment-more" aria-haspopup="menu" :aria-label="t('{name} 的更多操作', { name: file.name })" :title="t('{name} 的更多操作', { name: file.name })"><UIcon name="i-lucide-ellipsis" /></button>
        </UDropdownMenu>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* The attachment card's layout (markdown.css `.attachment-file`), drawn lighter: an attachment is a copy kept with the
   message, this is a link to a file in the project, so no fill, a fainter border and the project path (user 2026-11-22). */
.answer-files { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; max-width: 100%; }
.answer-files.has-files { margin-top: 10px; }
.answer-file-icon { display: contents; }
.answer-file { background: transparent; border-color: color-mix(in srgb, currentColor 14%, transparent); }
.answer-file:hover { background: color-mix(in srgb, currentColor 4%, transparent); }
.answer-file .attachment-name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.answer-file-actions { display: flex; flex: none; align-items: center; gap: 2px; }
/* The same size as an attachment card's "⋯" (markdown.css .attachment-download), so both sit at the same place. */
.answer-file .attachment-download { font-size: 18px; transition: color .12s, background-color .12s; }
.answer-file .attachment-download:focus-visible { outline: 2px solid #5865f2; outline-offset: 1px; }
/* Deploying publishes the page, so its button takes the deploy card's accent when pointed at. */
.answer-file .answer-file-deploy:hover { color: #6366f1; background: color-mix(in srgb, #6366f1 12%, transparent); }
</style>
