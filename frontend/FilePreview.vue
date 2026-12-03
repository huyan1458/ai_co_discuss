<script setup>
import { defineAsyncComponent, computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { speech_switches, take_speech_switches, use_read_aloud } from "./read-aloud.js";
import ExcerptEditCard from "./ExcerptEditCard.vue";
const ModelViewer = defineAsyncComponent(() => import("./ModelViewer.vue"));
import MediaViewer from "./MediaViewer.vue";
import { open_image_viewer } from "./image-viewer.js";
import { moves_sideways } from "./side-swipe.js";
import OfficeViewer from "./OfficeViewer.vue";
import PreviewLoading from "./loading/PreviewLoading.vue";
import ZipViewer from "./ZipViewer.vue";
import Papa from "papaparse";
import { gunzip } from "fflate";
import { ATTACHMENT_TEXT_LIMIT, HTML_SANDBOX, add_excerpt as put_excerpt, crumbs_of, document_kind_of, excerpt_range, file_preview, file_size, file_type, hold_selection, html_document, inner_scroll_follower, local_file_path, media_of, project_markdown_images, modified_time, read_attachment, read_preview_bytes, scrolled_out, subtitle_cues, text_kind_of, text_offset } from "./file-preview.js";
import { t } from './i18n.js';
import { bind_tree_preview, multi_page_notice, open_deploy, open_tree_preview_tab, sites_state } from "./sites.js";
import { expiry_of } from "./cloud-drive.js";
import { transfer } from "./transfers.js";
import { write_tab_loading } from "./loading/static-shell.js";
import { INLINE_VISUAL_SANDBOX, RELAY_FRAME, relay_frame_loaded, inline_visual_document, inline_visual_theme, observe_visual_theme, open_html_preview_tab, send_visual_theme } from "./inline-visual.js";

// The file preview window: several files open as tabs; it folds into a floating button that keeps every tab, its mode
// and scroll position, so the user can go to the messages or another room and come back. Mounted once for the workspace,
// so only closing (or reloading the site) clears it; each tab reads from the room it was opened in.
const { view, bridge, act } = inject("discussion");
// Each tab: { id, room_id, directory, root (its index among the room's project directories), path, data (the room-files answer), loading, error, source, scroll, request }.
const tabs = ref([]);
const active_id = ref("");
const open = ref(false);
const deploying_from_preview = ref(false);
const preview_visible = computed(() => open.value && (!deploying_from_preview.value || docked.value));
watch(() => sites_state.dialog, (dialog) => { if (!dialog) deploying_from_preview.value = false; });
// Like VS Code's word wrap toggle; narrow screens start wrapped so code is readable without sideways scrolling.
const narrow_query = window.matchMedia("(max-width: 640px)");
const wrap = ref(narrow_query.matches);
// Narrow screens move the file's own actions down to the breadcrumb row, leaving the tab strip to the tabs.
// A touch screen with a shorter side than this is a phone (web/index.html tells tablets apart the same way).
const TABLET_MIN_SIDE = 600;
const narrow = ref(narrow_query.matches);
const track_narrow = (event) => { narrow.value = event.matches; };
// Below this width the head's one row leaves the tabs no room (a tablet's split pane; user 2026-11-20, #6125): the file's
// actions move down beside the breadcrumbs, still in sight, and the tabs take the top row up to the window buttons.
const TIGHT_HEAD_PX = 560;
// Narrower still (a pane dragged to its narrowest), the second row has no room for them either: they fold into "...".
const FOLDED_HEAD_PX = 420;
const head_element = ref(null), head_width = ref(Infinity);
const head_watcher = new ResizeObserver(([entry]) => { head_width.value = entry.contentRect.width; });
const tight_head = computed(() => head_width.value < TIGHT_HEAD_PX);
const folded_actions = computed(() => narrow.value || head_width.value < FOLDED_HEAD_PX);
watch(head_element, (element, previous) => { if (previous) head_watcher.unobserve(previous); if (element) head_watcher.observe(element); });
// Text size of the preview and source, kept per device: phones and desktops want different sizes.
const FONT_SCALE_KEY = "ai-codiscuss-file-font-scale";
const FONT_SCALE_MIN = 0.5;
const FONT_SCALE_MAX = 2;
const FONT_SCALE_STEP = 0.1;
const font_scale = ref(read_font_scale());

function read_font_scale() {
  let saved = NaN;
  try { saved = Number(localStorage.getItem(FONT_SCALE_KEY)); } catch { /* Use the default size. */ }
  return saved >= FONT_SCALE_MIN && saved <= FONT_SCALE_MAX ? saved : 1;
}

/** Step the text size by `steps` (0 resets it) and remember it on this device. */
function change_font_scale(steps) {
  const next = steps ? Math.round((font_scale.value + steps * FONT_SCALE_STEP) * 10) / 10 : 1;
  font_scale.value = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, next));
  try { localStorage.setItem(FONT_SCALE_KEY, String(font_scale.value)); } catch { /* Keep it for this visit only. */ }
}

const name_of = (path) => path.split("/").pop() || t('文件预览');
// Files show only within the room folder they were opened in, or within their room when it is in no folder (user
// 2026-11-23): another folder's room shows its own tabs, and each scope keeps its own open tab and window state.
const room_folders = computed(() => new Map(view.value.rooms.map((room) => [room.id, room.folder_id || ""])));
const scope_of = (room_id) => { const folder = room_folders.value.get(room_id); return folder ? `folder:${folder}` : `room:${room_id}`; };
const current_scope = computed(() => scope_of(view.value.share_draft?.room_id || view.value.room?.id || ""));
const shown_tabs = computed(() => tabs.value.filter((item) => scope_of(item.room_id) === current_scope.value));
const scope_states = new Map();
watch(current_scope, (next, previous) => {
  const left = tabs.value.find((item) => item.id === active_id.value);
  if (left && open.value && scroller()) left.scroll = scroller().scrollTop;
  if (previous) { scope_states.set(previous, { active_id: active_id.value, open: open.value }); }
  const kept = scope_states.get(next);
  const active = shown_tabs.value.find((item) => item.id === kept?.active_id) || shown_tabs.value[shown_tabs.value.length - 1];
  active_id.value = active?.id || "";
  open.value = Boolean(active && kept?.open);
});
const tab = computed(() => shown_tabs.value.find(item => item.id === active_id.value) || null);
const active_path = computed(() => tab.value?.path || "");
// How a message names the open file: relative in the main project directory, in full in another one.
const reference_path = computed(() => !tab.value?.root ? active_path.value
  : `${tab.value.directory.replace(/[\\/]+$/, "")}/${active_path.value}`);
const preview = computed(() => tab.value?.data || (typeof tab.value?.page?.text === "string" ? tab.value.page : null));
const remote_multi = computed(() => tab.value?.page?.multi_file === true && !tab.value.page.tree_opening && !tab.value.page.url);
const source = computed({
  get: () => preview.value?.text != null && (remote_multi.value || Boolean(tab.value?.source)),
  set: (value) => { if (tab.value) tab.value.source = value; },
});
// A file opened from a zip names the archive and its folders, as text: they are not folders of the project.
const tab_name = item => item?.metadata?.stage_only ? item.metadata.name : name_of(item?.path || "");
const preview_crumbs = computed(() => tab.value?.metadata?.stage_only ? [{ name: tab_name(tab.value), path: "" }]
  : tab.value?.visual ? [{ name: t('交互式可视化'), path: "" }, { name: active_path.value, path: active_path.value }]
  : tab.value?.archive ? active_path.value.split("/").map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join("/") }))
  : tab.value?.attachment ? (preview_full_path.value ? [{ name: preview_full_path.value, path: "" }]
    : [{ name: t('消息附件'), path: "" }, { name: active_path.value, path: active_path.value }])
  : crumbs_of(tab.value?.directory || "", active_path.value, local_open.value));
const preview_name = computed(() => tab_name(tab.value));
const preview_type = computed(() => file_type(preview_name.value));
const format = computed(() => tab.value?.metadata?.stage_only ? "html" : /\.(md|markdown)$/i.test(active_path.value) ? "markdown" : /\.html?$/i.test(active_path.value) ? "html"
  : text_kind_of(active_path.value) || "text");
// Word, Excel and PowerPoint files open in the Office previews (`office_kind`); a Premiere project is unpacked to its XML;
// a zip is listed by ZipViewer.
const document_kind = computed(() => document_kind_of(active_path.value));
const office_kind = computed(() => (["prproj", "zip"].includes(document_kind.value) ? "" : document_kind.value));
// Word and Excel previews follow the same size steps as text; slides and PDF fit the window themselves.
const can_scale = computed(() => office_kind.value ? ["docx", "sheet"].includes(office_kind.value)
  : preview.value?.text != null && !(format.value === "html" && !showing_source.value));
// Rows of a CSV / TSV preview and cues of a subtitle preview; the source view keeps the whole text.
const MAX_TABLE_ROWS = 5000;
const table = computed(() => {
  if (format.value !== "table" || preview.value?.text == null) return { rows: [], cut: false };
  const parsed = Papa.parse(preview.value.text, { delimiter: /\.tsv$/i.test(active_path.value) ? "\t" : "", skipEmptyLines: true, preview: MAX_TABLE_ROWS + 1 });
  return { rows: parsed.data.slice(0, MAX_TABLE_ROWS), cut: parsed.data.length > MAX_TABLE_ROWS || Boolean(preview.value.truncated) };
});
const cues = computed(() => (format.value === "subtitle" && preview.value?.text != null ? subtitle_cues(preview.value.text, active_path.value) : []));
// Images, video and audio of a project open in the viewer and players instead of as text (an SVG keeps its source view).
// A file from a zip has no other viewer, so its images and media play here too.
const media_kind = computed(() => media_of(active_path.value));
const image_gallery = computed(() => {
  const group = tab.value?.gallery;
  if (!group) return null;
  const index = group.entries.findIndex(entry => entry.path === (tab.value.archive_entry || tab.value.path));
  return index < 0 ? null : { group, index, count: group.entries.length };
});
// Images a project Markdown file names by path show as message images do: each is read through the computer by the
// page's shared loader once it comes near, read again when the file is (`request`). An attachment has no folder, so
// its relative and web images stay as written, but local file URLs are not exposed.
const rendered = computed(() => {
  if (format.value !== "markdown" || !preview.value?.text) return "";
  const item = tab.value;
  const html = window.discuss_markdown.render_markdown(preview.value.text, [], { source_lines: true, local_file_images: Boolean(item && !item.attachment) });
  if (!item || item.attachment) return html;
  return project_markdown_images(html, item.path.split("/").slice(0, -1).join("/"), item.root || 0,
    (source) => bridge.project_media_route(item.room_id, source.root, source.path, item.request));
});
// Sent into the in-page preview so a selection can be quoted: once a selection settles it posts its text and boxes
// (in the frame's viewport) to this page, which offers "添加到对话"; it clears the selection when asked. The file's own
// scripts could post the same message; at worst that shows an offer the user still has to confirm.
const selection_bridge = () => `<script>(()=>{let timer=0,down=false;const post=(text,rects)=>parent.postMessage({codiscuss_selection:{text,rects}},"*");
const send=()=>{const s=getSelection(),r=s&&s.rangeCount&&!s.isCollapsed?s.getRangeAt(0):null;
post(r?s.toString():"",r?[...r.getClientRects()].filter(b=>b.width).slice(0,50).map(b=>[b.left,b.top,b.right,b.bottom]):[]);};
const later=()=>{clearTimeout(timer);post("",[]);if(!down)timer=setTimeout(send,${OFFER_SETTLE_MS});};
document.addEventListener("selectionchange",later);addEventListener("scroll",later,{passive:true});
addEventListener("pointerdown",e=>{down=e.pointerType!=="touch";},true);addEventListener("pointerup",()=>{down=false;later();},true);addEventListener("pointercancel",()=>{down=false;later();},true);
addEventListener("message",e=>{if(e.source===parent&&e.data&&e.data.codiscuss_clear){const s=getSelection();if(s)s.removeAllRanges();}});})();<\/script>`;
// A project's HTML file is shown as the computer bundles it (the files it refers to inlined); an attachment as it is.
const html_text = computed(() => tab.value?.page?.text ?? preview.value?.text ?? "");
// A project page this computer serves from disk (`load_page`): the frame loads it by address, not as written text.
const page_url = computed(() => (themed_html.value ? "" : tab.value?.page?.url) || "");
const themed_html = computed(() => Boolean(tab.value?.attachment || tab.value?.visual));
const html_preview = computed(() => themed_html.value
  ? inline_visual_document(html_text.value, Boolean(tab.value?.visual), { extra: tab.value?.visual ? "" : selection_bridge(), measure: false })
  : html_document(html_text.value, selection_bridge()));
const can_open_html = computed(() => format.value === "html" && (can_render.value || remote_multi.value || Boolean(page_url.value)) && !tab.value?.loading);

function deploy_preview() {
  const { room_id, path, root, metadata } = tab.value;
  const file = { ...metadata, path, root, html_kind: "multi" };
  remember_scroll();
  // The deploy dialog takes over a floating preview, but leaves the split pane mounted.
  deploying_from_preview.value = true;
  return open_deploy(bridge, { ...metadata, room_id, file, ...(metadata?.stage_only ? { stage: metadata.stage } : {}) });
}
// What the rendered HTML lacks: files it refers to that could not be included, or none at all for an attachment.
const html_notice = computed(() => {
  if (!["markdown", "html"].includes(format.value) || media_kind.value || !tab.value || tab.value.loading || tab.value.visual) return "";
  if (format.value === "markdown" && tab.value.attachment) return "";
  if (tab.value.attachment) return t('附件没有所在目录，相对路径引用的样式、脚本与图片不会载入');
  if (tab.value.page_error) return format.value === "markdown" ? t('引用的图片未能载入（{value1}）', { value1: tab.value.page_error })
    : t('网页预览失败（{value1}）', { value1: tab.value.page_error });
  const { missing = [], skipped = [] } = tab.value.page || {};
  const parts = [missing.length ? t('{value1} 个不存在或在项目目录外', { value1: missing.length }) : "", skipped.length ? t('{value1} 个无法打包或超出预览上限', { value1: skipped.length }) : ""].filter(Boolean);
  return parts.length ? t('引用的文件有 {value1}，未载入：{value2}', { value1: parts.join("、"), value2: [...missing, ...skipped].join("、") }) : "";
});

/** Show the HTML file in a new tab: a page of ours holding only the sandboxed file, so it never runs as this site. */
async function open_html_tab({ automatic = false } = {}) {
  const item = tab.value;
  if (item?.page?.tree || item?.page?.local || remote_multi.value) {
    const target = window.open("", "_blank");
    if (automatic && !target) return;
    try {
      const file = { ...item.metadata, path: item.path, root: item.root ?? 0 };
      write_tab_loading(target, { title: tab_name(item), label: t('正在打开…') });
      const session = item.page?.frame_ready ? item.page.session : null;
      const local = !session && !file.stage_only && await bridge.local_page_url(item.room_id, file.path, file.root, "", file.stage?.stage_id);
      if (local && target && !target.closed) {
        target.opener = null;
        target.location.replace(local);
      } else if (local) throw new Error(t('浏览器阻止了新标签页，请允许弹窗后重试'));
      else await open_tree_preview_tab(bridge, target, item.room_id, file, { session });
    } catch (error) { target?.close(); bridge.notify("error", error.message); }
    return;
  }
  const theme = themed_html.value ? inline_visual_theme(document.documentElement) : null;
  open_html_preview_tab(preview_name.value, html_text.value, theme, Boolean(tab.value?.visual));
}
const can_render = computed(() => !tab.value?.page?.cookie_blocked && !tab.value?.page?.tree_opening && (Boolean(page_url.value) || !remote_multi.value && preview.value?.text != null && (format.value !== "text" || Boolean(media_kind.value)) && !(format.value === "html" && preview.value.truncated && !tab.value?.page)));
// A large HTML file's first part arrives before the whole page: it waits behind the loading view rather than showing
// as source and then turning into the page (2026-11-26 user #12529).
const awaiting_page = computed(() => format.value === "html" && !source.value && Boolean(preview.value?.truncated) && Boolean(tab.value?.loading)
  && !tab.value?.page && !tab.value?.page_error);
const showing_source = computed(() => preview.value?.text != null && !tab.value?.page?.tree_opening && (!can_render.value || source.value) && !awaiting_page.value);
// Whether the HTML frame has drawn the current page; until then the loading view covers its blank white.
const frame_ready = ref(false);
watch(() => [html_preview.value, page_url.value], () => { frame_ready.value = Boolean(RELAY_FRAME); });
const html_frame_waiting = computed(() => !(tab.value?.page?.tree ? tab.value.page.frame_ready : frame_ready.value));
const file_loading_label = computed(() => tab.value?.loading_cloud ? t('正在通过云盘加速打开…')
  : tab.value?.attachment && !(tab.value.attachment.url || tab.value.resolved_url) ? t('正在读取附件…') : t('正在读取文件…'));
// Keep the same overlay mounted as one tab moves from reading to drawing.
const html_loading = computed(() => {
  const item = tab.value;
  if (item?.page?.tree_opening) return { label: t('正在载入页面引用的文件…') };
  if (format.value !== "html" || source.value) return null;
  if (page_url.value) return html_frame_waiting.value ? { label: t('正在打开…'), drawing: true } : null;
  if (!preview.value) return item?.loading ? { label: file_loading_label.value, cloud: Boolean(item.loading_cloud) } : null;
  if (item?.loading && !item.page) return { label: t('正在载入页面引用的文件…') };
  if (!can_render.value || frame_ready.value) return null;
  const cloud = Boolean(item?.loaded_via_cloud);
  return { label: cloud ? t('正在通过云盘加速打开…') : t('正在打开…'), drawing: true, cloud };
});
// A project's text file can be edited from its source view; the computer reads it again in full to edit.
// A file past the preview's first part is read whole when editing starts; the computer refuses one over its edit limit.
const can_edit = computed(() => showing_source.value && !themed_html.value && !tab.value?.edit);

/** Read the open file whole and turn its source view into an editor. */
async function start_edit() {
  const item = tab.value;
  if (!can_edit.value || item.starting_edit) return;
  item.starting_edit = true;
  try {
    const answer = await bridge.manage_room_files(item.room_id, { op: "read", root: item.root || 0, path: item.path });
    item.edit = { text: answer.text, version: answer.version, saving: false };
  } catch (error) { bridge.notify("error", t('无法编辑：{value1}', { value1: error.message })); }
  finally { item.starting_edit = false; }
}

/** Save the edited text; when an AI member changed the file meanwhile, nothing is written and the text stays in the editor. */
async function save_edit() {
  const item = tab.value, edit = item?.edit;
  if (!edit || edit.saving) return;
  edit.saving = true;
  try {
    const answer = await bridge.manage_room_files(item.room_id, { op: "save", root: item.root || 0, path: item.path, text: edit.text, version: edit.version });
    if (answer.conflict) { bridge.notify("warning", t('文件在你编辑期间被修改过，未保存；你的内容仍在编辑框里，可复制后点“放弃修改”重新读取')); return; }
    item.edit = null;
    item.cloud_revision = (item.cloud_revision || 0) + 1;
    item.cloud_copied_key = "";
    bridge.notify("info", t('已保存 {value1}', { value1: name_of(item.path) }));
    load(item);
  } catch (error) { bridge.notify("error", t('保存失败：{value1}', { value1: error.message })); }
  finally { if (item.edit) item.edit.saving = false; }
}

/** Leave the editor without saving and read the file again. */
function cancel_edit() {
  const item = tab.value;
  if (!item) return;
  item.edit = null;
  load(item);
}
// One gutter string keeps line numbers to a single DOM node even for the largest previews.
const lines = computed(() => preview.value?.text == null ? [] : preview.value.text.split("\n"));
const line_count = computed(() => lines.value.length);
const gutter = computed(() => Array.from({ length: line_count.value }, (_, index) => index + 1).join("\n"));
const encoding_label = computed(() => (preview.value?.encoding || "utf-8").toUpperCase());

// Read-aloud of a Markdown preview, as for a message card, in the file voice (the default voice when unset).
// Front matter (a leading `---` block) is shown but not read.
const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
// The selection offer waits until a selection has settled; most selections are for copying.
const OFFER_SETTLE_MS = 350;
// The offer pills and the comment box sit just above the selection (below it when there is no room).
const OFFER_WIDTH = 190;
const OFFER_HEIGHT = 28;
const COMMENT_WIDTH = 440;
const COMMENT_HEIGHT = 92;
const OFFER_GAP = 6;
const FOLLOW_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];
const editor_body = ref(null), markdown_scroll = ref(null), markdown_body = ref(null), code_scroll = ref(null), comment_input = ref(null), crumbs_nav = ref(null), code_text = ref(null), html_frame = ref(null);

/** The HTML frame's load: on the share site the first load is the empty relay page, which is sent the document first. */
function local_preview_message(event) {
  const item = tab.value;
  if (!item?.page?.local || !item.page.url || event.source !== html_frame.value?.contentWindow
      || event.origin !== new URL(item.page.url).origin || event.data?.type !== "codiscuss-preview-cookie-blocked") return;
  Object.assign(item.page, { url: "", cookie_blocked: true });
  item.page_error = t('浏览器阻止了分屏预览，请在新标签页打开');
  void open_html_tab({ automatic: true });
}

const redeemed_preview_urls = new Set();

function preview_frame_url() {
  const page = tab.value?.page;
  return page?.local && redeemed_preview_urls.has(page.url) ? page.view_url : page_url.value;
}

function html_frame_loaded() {
  const page = tab.value?.page;
  if (page?.local && page.url) {
    redeemed_preview_urls.add(page.url);
    if (redeemed_preview_urls.size > 32) redeemed_preview_urls.delete(redeemed_preview_urls.values().next().value);
  }
  frame_ready.value = true;
  if (relay_frame_loaded(html_frame.value, html_preview.value)) apply_attachment_theme();
}

function apply_attachment_theme() {
  const frame = html_frame.value;
  if (frame && themed_html.value) send_visual_theme(frame.contentWindow, inline_visual_theme(frame));
}

watch(() => themed_html.value ? html_frame.value : null, (frame, previous, on_cleanup) => {
  if (frame) on_cleanup(observe_visual_theme(apply_attachment_theme));
});
// A deep path shows its end, where the file's own folder is, instead of the root levels.
watch([() => open.value, active_path], async () => { await nextTick(); if (crumbs_nav.value) crumbs_nav.value.scrollLeft = crumbs_nav.value.scrollWidth; });
const speech_ready = ref(false);
// `offer`: a settled selection in the Markdown preview, with what quoting it would add; `commenting`: the offer being
// added to the chat, waiting for an optional comment.
const offer = ref(null);
const commenting = ref(null);
const comment = ref("");
// Number marks at the end of the shown file's passages still in the composer: [{ id, number, left, top }]; one of them
// reopened for editing: `{ excerpt, left, top }`.
const file_marks = ref([]);
const mark_editing = ref(null);
// The CSS highlight underlining the shown file's quoted passages.
const MARKED_HIGHLIGHT = "excerpt-marked";
const MARK_CARD_WIDTH = COMMENT_WIDTH;
const MARK_CARD_HEIGHT = COMMENT_HEIGHT;
let offer_timer = 0, pointer_down = false;
const speech_settings = () => bridge.local_request("tts-settings", {});
const reader = use_read_aloud({ bridge, container: () => markdown_scroll.value, hosts: ".project-markdown-preview",
  voice_for: async () => { try { return (await speech_settings()).file_voice || ""; } catch { return ""; } },
  title: () => view.value.room?.title || "" });
const can_read = computed(() => speech_ready.value && speech_switches.reading && format.value === "markdown" && !source.value && Boolean(preview.value?.text));
const download_block = computed(() => tab.value?.metadata?.html_kind === "multi" || tab.value?.page?.html_kind === "multi" || Boolean(tab.value?.page?.multi_file)
  ? t("多文件网页含外部资源，请在“文件”页下载整个文件夹") : "");

/** Read the entire archive only after a download is requested. */
async function download_current_file() {
  const item = tab.value;
  if (!item || download_block.value) return;
  try {
    if (!item.attachment) return await bridge.download_project_file(item.room_id, item.path, item.root ?? 0);
    const link = document.createElement("a");
    link.href = await bridge.attachment_preview_download_url(item.attachment, item.resolved_url || item.attachment.url);
    link.download = item.attachment.file_name;
    link.rel = "noopener";
    link.click();
  } catch (error) { bridge.notify("error", error.message); }
}

const cloud_download_item = computed(() => {
  const file = tab.value?.attachment;
  if (tab.value?.archive || !bridge.can_cloud_load_attachment?.(file)) return null;
  return { label: t("通过云盘下载"), icon: "i-lucide-cloud-download", onSelect: () => bridge.download_attachment_via_cloud(file) };
});

// "转存到云盘" in the head, beside "下载" (cloud on the left, download on the right; user #16858, #19724, #19727), for both
// message attachments and project files when the account has a cloud space. Attachment progress lives in web/app.js so it
// is polled every second; project files use the same background copy task and transfer list as ProjectFiles.vue.
const CLOUD_STATE_MS = 1000;
const CLOUD_POLL_MS = 1000;
const CLOUD_POLL_LIMIT_MS = 30 * 60 * 1000;
const cloud_tick = ref(0);
let cloud_timer = 0;
watch(open, (value) => {
  clearInterval(cloud_timer);
  if (value) cloud_timer = setInterval(() => { cloud_tick.value++; }, CLOUD_STATE_MS);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(cloud_timer));
const project_cloud_key = (item) => `${item?.cloud_revision || 0}:${item?.data?.modified_at || ""}`;
const cloud_block = computed(() => {
  const item = tab.value;
  if (!view.value.object_storage || view.value.share || !item || item.visual || item.archive) return null;
  if (item.attachment) {
    cloud_tick.value;
    return bridge.attachment_cloud_block(item.attachment);
  }
  if (item.cloud_copying) {
    const percent = Math.round((item.cloud_progress || 0) * 100);
    return percent > 0 ? t("正在转存到云盘 {percent}%", { percent }) : t("正在转存到云盘…");
  }
  if (item.cloud_copied_key && item.cloud_copied_key === project_cloud_key(item)) return t("已转存到云盘");
  return "";
});
const can_cloud_load_tab = computed(() => Boolean(
  tab.value?.attachment && !tab.value.archive
  && bridge.can_cloud_open_attachment?.(tab.value.attachment)
));
const attachment_preview_status = computed(() => {
  const item = tab.value, request = item?.request, streaming = media_kind.value || office_kind.value === "pdf";
  return status => {
    if (!item || item.request !== request || tab.value !== item) return;
    item.preview_status = status;
    if (status === "ready" || status === "failed") {
      finish_attachment_preview(item, status === "ready" ? (streaming ? "native" : "complete") : "failed");
    }
  };
});

const pending_cloud_hint = computed(() => {
  const item = tab.value;
  if (!preview_visible.value || !can_cloud_load_tab.value || !item || item.loading_cloud
    || item.error || item.refreshing_preview) return false;
  if (!source.value && item.media && !["ready", "failed"].includes(item.preview_status)) {
    return Boolean(item.media.range || (item.media.url && !item.media.url.startsWith("blob:")));
  }
  return false;
});
watch([active_id, () => tab.value?.request, pending_cloud_hint], ([, , pending], _previous, cleanup) => {
  if (!pending) return;
  const item = tab.value;
  const hint = bridge.attachment_first_hint(item.attachment, () => tab.value !== item || !pending_cloud_hint.value,
    { kind: office_kind.value || media_kind.value || "preview",
      cloud: item.loaded_via_cloud, started: item.loaded_via_cloud ? item.attachment_cloud_started : undefined });
  cleanup(() => hint(item.preview_status === "ready"));
}, { flush: "sync", immediate: true });

function load_tab_via_cloud() {
  if (!tab.value || !can_cloud_load_tab.value || tab.value.loading_cloud) return;
  load(tab.value, { via_cloud: true });
}

/** Cancel a tab's original read, including any PDF ranges the renderer still needs. */
function stop_attachment_read(item, resume = false) {
  if (!item?.attachment_read) return;
  item.attachment_read.abort();
  item.attachment_read = null;
  if (resume && (item.loading || item.media?.range || item.media?.relay_fallback)) {
    item.reload_cancelled_attachment = true;
    item.request++;
    item.loading = false;
  }
}

watch([tab, open], ([item, visible], [previous]) => {
  if (previous !== item || !visible) stop_attachment_read(previous, true);
  if (visible && item?.reload_cancelled_attachment) load(item);
}, { flush: "sync" });
// A temporary file's expiry (a message's large attachment), at the end of the head's tools so nothing before it moves.
const expiry = computed(() => {
  cloud_tick.value;
  return expiry_of(tab.value?.attachment?.expires_at);
});
async function follow_project_cloud_task(task_id, on_progress = () => {}) {
  const started = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, CLOUD_POLL_MS));
    const state = await bridge.project_cloud_status(task_id);
    if (state.status === "failed") throw new Error(state.error_text?.template ? t(state.error_text.template, state.error_text.params) : state.error || t('转存到云盘失败'));
    if (state.status === "completed") return state;
    on_progress(Math.min(0.99, Number(state.progress) || 0));
    if (Date.now() - started > CLOUD_POLL_LIMIT_MS) throw new Error(t('转存到云盘超时，请稍后在云空间里查看是否已完成'));
  }
}
async function save_current_to_cloud() {
  const item = tab.value;
  if (cloud_block.value || !item || item.visual || item.archive) return;
  if (item.attachment) {
    bridge.save_attachment_to_cloud(item.attachment);
    cloud_tick.value++;
    return;
  }
  const name = name_of(item.path);
  const started_key = project_cloud_key(item);
  item.cloud_copying = true;
  item.cloud_progress = 0;
  try {
    const outcome = await transfer(name, "copy", async ({ progress, task }) => {
      const { task_id } = await bridge.save_project_to_cloud(item.room_id, { path: item.path, root: item.root ?? 0, kind: "file" });
      task(task_id);
      return follow_project_cloud_task(task_id, (share) => { item.cloud_progress = share; progress(share); });
    }, { size: Number(item.data?.size) || 0 });
    if (outcome.ok) {
      if (project_cloud_key(item) === started_key) item.cloud_copied_key = started_key;
      bridge.notify("info", t('“{name}”已转存到云盘', { name }));
    } else if (!outcome.cancelled) {
      bridge.notify("error", outcome.error?.message || t('转存到云盘失败'));
    }
  } finally {
    item.cloud_copying = false;
  }
}

// "在本地打开" and "在文件夹中显示", on the administrator's local page only (user 2026-11-30, #17469). They stay in place for
// every tab, greyed out with the reason for an attachment, an answer's page or a file this computer will not start.
const local_open = computed(() => Boolean(view.value.launch?.local_open) && bridge.can_open_local());
const preview_full_path = computed(() => {
  const item = tab.value;
  if (!local_open.value || !item || item.archive || item.visual) return "";
  if (item.attachment) return media_kind.value === "model" ? "" : item.attachment.local_path || "";
  const directory = item.directory || "";
  if (!/^(?:[a-z]:[\\/]|[\\/])/i.test(directory)) return "";
  return local_file_path(directory, item.path);
});
function attachment_expired(file) {
  const expires = Date.parse(file?.expires_at || "");
  return Number.isFinite(expires) && expires <= Date.now();
}
const local_block = computed(() => {
  const item = tab.value;
  if (item?.attachment?.expires_at) cloud_tick.value;
  if (!item || item.visual || item.archive || item.attachment?.cloud_preview || item.attachment?.cleared_at || attachment_expired(item.attachment)) return t('只有本机文件可以在本地打开');
  if (item.local_open_pending) return t('正在打开…');
  return "";
});
const local_open_block = computed(() => local_block.value || (bridge.is_local_open_blocked(name_of(tab.value.path)) ? t('可执行文件不能直接打开，请在文件夹中查看') : ""));
async function open_local(action) {
  const item = tab.value;
  if (!local_open.value || local_block.value || attachment_expired(item?.attachment) || action === "open" && local_open_block.value) return;
  item.local_open_pending = true;
  try {
    if (item.attachment) {
      const answer = await bridge.open_attachment_local(item.room_id, item.attachment.id, action);
      if (answer.path) item.attachment.local_path = answer.path;
    } else await bridge.open_project_local(item.room_id, { path: item.path, root: item.root ?? 0, action });
  }
  catch (error) { bridge.notify("error", error.message); }
  finally { item.local_open_pending = false; }
}

// Desktop head keeps only the current format's primary controls (when applicable) plus fixed high-frequency file actions;
// secondary and view-preference controls live in the "..." menu so irrelevant icons never sit permanently greyed out (user 2026-11-30, #19231/#19249).
const has_primary_view_action = computed(() => Boolean(can_render.value || can_edit.value || can_open_html.value || (can_read.value && reader.state.reading)));
const desktop_more_menu = computed(() => {
  const keep_open = (action) => (event) => { event.preventDefault(); action(); };
  const groups = [];
  const view_items = [];
  if (can_scale.value) view_items.push(
    { label: t('缩小字号'), icon: "i-lucide-a-arrow-down", disabled: font_scale.value <= FONT_SCALE_MIN, onSelect: keep_open(() => change_font_scale(-1)) },
    { label: t('放大字号'), icon: "i-lucide-a-arrow-up", disabled: font_scale.value >= FONT_SCALE_MAX, onSelect: keep_open(() => change_font_scale(1)) },
    { label: t('恢复默认字号（当前 {value1}%）', { value1: Math.round(font_scale.value * 100) }), icon: "i-lucide-rotate-ccw", disabled: font_scale.value === 1, onSelect: keep_open(() => change_font_scale(0)) },
  );
  if (showing_source.value) view_items.push({ label: wrap.value ? t('关闭自动换行') : t('自动换行'), icon: "i-lucide-wrap-text", onSelect: keep_open(() => { wrap.value = !wrap.value; }) });
  if (can_read.value) view_items.push(reader.state.reading
    ? { label: t('停止朗读'), icon: "i-lucide-square", onSelect: () => reader.stop() }
    : { label: t('朗读'), icon: "i-lucide-volume-2", onSelect: () => read_file() });
  if (view_items.length) groups.push(view_items);
  if (local_open.value) groups.push([
    { label: t("在本地打开"), icon: "i-lucide-external-link", disabled: Boolean(local_open_block.value),
      description: local_open_block.value || undefined, onSelect: () => open_local("open") },
    { label: t("在文件夹中显示"), icon: "i-lucide-folder-open", disabled: Boolean(local_block.value),
      description: local_block.value || undefined, onSelect: () => open_local("reveal") },
  ]);
  const secondary = [];
  if (cloud_download_item.value) secondary.push(cloud_download_item.value);
  if (tab.value?.media?.preview) secondary.push({ label: t("查看原图"), icon: tab.value.loading_original ? "i-lucide-loader-circle" : "i-lucide-image", disabled: tab.value.loading_original, onSelect: show_original });
  if (secondary.length) groups.push(secondary);
  return groups;
});
const active_more_menu = computed(() => folded_actions.value ? file_menu.value : desktop_more_menu.value);

/** Phones fold the file's actions into the head's "..." menu; font steps keep it open so taps can repeat. */
const file_menu = computed(() => {
  const keep_open = (action) => (event) => { event.preventDefault(); action(); };
  const groups = [];
  if (can_scale.value) groups.push([
    { label: t('缩小字号'), icon: "i-lucide-a-arrow-down", disabled: font_scale.value <= FONT_SCALE_MIN, onSelect: keep_open(() => change_font_scale(-1)) },
    { label: t('放大字号'), icon: "i-lucide-a-arrow-up", disabled: font_scale.value >= FONT_SCALE_MAX, onSelect: keep_open(() => change_font_scale(1)) },
    { label: t('恢复默认字号（当前 {value1}%）', { value1: Math.round(font_scale.value * 100) }), icon: "i-lucide-rotate-ccw", disabled: font_scale.value === 1, onSelect: keep_open(() => change_font_scale(0)) },
  ]);
  const rest = [];
  if (tab.value?.media?.preview) rest.push({ label: t("查看原图"), icon: tab.value.loading_original ? "i-lucide-loader-circle" : "i-lucide-image", disabled: tab.value.loading_original, onSelect: show_original });
  if (cloud_block.value !== null) rest.push({ label: t("转存到云盘"), icon: "i-lucide-cloud-upload", disabled: Boolean(cloud_block.value),
    description: cloud_block.value || undefined, onSelect: save_current_to_cloud });
  if (expiry.value) rest.push({ label: expiry.value.text, icon: "i-lucide-clock", disabled: true });
  if (tab.value) rest.push({ label: t("下载"), icon: "i-lucide-download", disabled: Boolean(download_block.value),
    description: download_block.value || undefined, onSelect: download_current_file });
  if (cloud_download_item.value) rest.push(cloud_download_item.value);
  if (local_open.value) rest.push(
    { label: t("在本地打开"), icon: "i-lucide-external-link", disabled: Boolean(local_open_block.value),
      description: local_open_block.value || undefined, onSelect: () => open_local("open") },
    { label: t("在文件夹中显示"), icon: "i-lucide-folder-open", disabled: Boolean(local_block.value),
      description: local_block.value || undefined, onSelect: () => open_local("reveal") });
  if (showing_source.value) rest.push({ label: wrap.value ? t('关闭自动换行') : t('自动换行'), icon: "i-lucide-wrap-text", onSelect: () => { wrap.value = !wrap.value; } });
  if (can_edit.value) rest.push({ label: t('编辑'), icon: "i-lucide-pencil", disabled: tab.value.starting_edit, onSelect: () => start_edit() });
  if (can_read.value) rest.push(reader.state.reading ? { label: t('停止朗读'), icon: "i-lucide-square", onSelect: () => reader.stop() } : { label: t('朗读'), icon: "i-lucide-volume-2", onSelect: () => read_file() });
  if (can_open_html.value) rest.push({ label: t('在新标签页打开'), icon: "i-lucide-external-link", onSelect: () => open_html_tab() });
  if (can_render.value && preview.value?.text != null) rest.push(source.value ? { label: t('预览'), icon: "i-lucide-eye", onSelect: () => { source.value = false; } } : { label: t('源码'), icon: "i-lucide-code-xml", onSelect: () => { source.value = true; } });
  if (rest.length) groups.push(rest);
  // Kept out of the head so it is not mistaken for the active tab's own close button.
  if (narrow.value && shown_tabs.value.length > 1) groups.push([{ label: t('关闭全部文件'), icon: "i-lucide-x", onSelect: () => close_all() }]);
  return groups;
});

/**
 * Check whether this computer has a speech key, so the read-aloud entries show only when they can work. A failed read
 * (the relay dropping a request on a poor network) keeps what was known: it used to hide 朗读 and 听当前 until the file
 * was opened again (2026-11-16, iPhone: gone after switching to the source and back).
 */
function check_speech() {
  speech_settings().then((settings) => { take_speech_switches(settings); speech_ready.value = Boolean(settings.api_key_ref); }, () => {});
}

/** Read one tab's file, discarding answers to its earlier requests; a tab already shown keeps its text meanwhile. */
async function load(item, { via_cloud = false } = {}) {
  stop_attachment_read(item);
  item.reload_cancelled_attachment = false;
  const attachment_read = item.attachment && !via_cloud ? new AbortController() : null;
  item.attachment_read = attachment_read;
  const signal = attachment_read?.signal;
  const request = (item.request || 0) + 1;
  Object.assign(item, { refreshing_preview: !via_cloud && Boolean(item.data), loading_cloud: via_cloud,
    request, loading: true, error: "", resolved_url: "", loaded_via_cloud: false, preview_status: "",
    attachment_cloud_started: via_cloud ? Date.now() : undefined });
  if (via_cloud && item.attachment) {
    item.media = null;
    item.data = null;
  }
  const is_project_html = !item.attachment && (item.metadata?.stage_only || /\.html?$/i.test(item.path));
  if (is_project_html && (item.metadata?.stage_only || bridge.uses_direct_project_preview?.())) {
    await load_page(item, request);
    if (item.request === request) {
      item.error = item.page ? "" : item.page_error;
      if (item.metadata?.local_link && item.error) bridge.notify("warning", item.error);
      item.loading = false;
      item.loading_cloud = false;
    }
    return;
  }
  if (is_project_html) item.page_error = "";
  const page_read = is_project_html ? load_page(item, request) : null;
  try {
    // The tab is already open with its loading animation; an attachment's address (through the relay for the
    // computer's rooms) is fetched only now.
    if (item.archive_read && !item.attachment.url) {
      const bytes = await item.archive_read().catch(error => {
        throw new Error(t('无法解压 {value1}：{value2}', { value1: item.attachment.file_name, value2: error.message }));
      });
      if (request !== item.request) return;
      item.archive_url = item.attachment.url = URL.createObjectURL(archive_blob(bytes, item.path));
    }
    if (!item.archive && document_kind_of(item.path) === "zip") {
      const entries = await bridge.read_zip_directory(item.room_id, item.path, item.root ?? 0, item.attachment);
      if (request !== item.request) return;
      item.zip_entries = entries;
      if (entries) {
        item.data = { text: null, size: item.attachment?.size ?? item.metadata?.size };
        return;
      }
    }
    // A PDF attachment through the relay is read in pieces as its pages are shown, not whole first.
    const pdf_range = !via_cloud && item.attachment && !item.attachment.url && !item.archive && document_kind_of(item.path) === "pdf"
      ? bridge.attachment_range_reader(item.attachment, { signal }) : null;
    if (item.attachment && (!item.attachment.url || via_cloud) && !item.archive && !pdf_range) {
      const on_cloud = (enabled = true) => {
        if (request !== item.request || signal?.aborted) return;
        item.auto_cloud_attempted = true;
        item.loading_cloud = enabled;
        item.attachment_cloud_started = enabled ? Date.now() : undefined;
      };
      const on_cloud_transfer = finish => {
        if (request !== item.request || signal?.aborted) { finish("cancelled"); return; }
        item.auto_cloud_attempted = true;
        item.attachment_cloud_finish = finish;
        signal?.addEventListener("abort", () => finish("cancelled"), { once: true });
      };
      const url = via_cloud ? await bridge.attachment_url(item.attachment, { via_cloud: true })
        : await bridge.open_attachment_url(item.attachment, {
          signal, on_cloud, whole: !media_of(item.path) && !document_kind_of(item.path),
          ...(!item.auto_cloud_attempted && !item.refreshing_preview ? { on_cloud_transfer } : {}),
        });
      if (request !== item.request) return;
      item.resolved_url = url;
      item.loaded_via_cloud = via_cloud || bridge.attachment_url_is_external(url);
    }
    const url = item.attachment ? (item.resolved_url || item.attachment.url || "") : "";
    const original_fallback = via_cloud ? null : bridge.attachment_relay_fallback(item.attachment, url, { signal });
    const relay_fallback = original_fallback && (() => {
      if (item.request === request) finish_attachment_preview(item, "failed");
      return original_fallback();
    });
    // An Office attachment is read whole by its preview, never decoded as text.
    const binary = media_of(item.path) || document_kind_of(item.path);
    const svg = /\.svg$/i.test(item.path);
    const result = binary ? { text: null, reason: "", size: item.attachment?.size ?? item.metadata?.size, modified_at: item.attachment?.created_at || item.metadata?.modified_at }
      : item.attachment ? await read_attachment({ ...item.attachment, url }, /\.html?$/i.test(item.path), relay_fallback) : await bridge.read_room_files(item.room_id, item.path, 0, "", item.root || 0);
    if (item.request === request) {
      if (item.metadata?.local_link && result.kind === "directory") {
        bridge.notify("warning", t("只能预览普通文件"));
        close_tab(item.id);
        return;
      }
      const { page, ...data } = result;
      item.data = data;
      if (svg) load_svg_source(item, request, url, relay_fallback);
      if (page) item.page = page;
    }
    // The computer inlines what a project's HTML file refers to, so it renders as it would opened on that computer;
    // for Markdown it reads the images the file shows.
    await page_read;
    if (item.request === request && !item.attachment && (media_of(item.path) || document_kind_of(item.path))) await load_media(item, request);
    if (item.request === request && item.attachment && binary) item.media = { url, blob: false, relay_fallback, ...(pdf_range ? { range: pdf_range } : {}) };
    if (item.request === request && !binary) finish_attachment_preview(item, "complete");
    if (item.request === request && document_kind_of(item.path) === "prproj" && item.media) await unpack_project(item, request);
  } catch (error) {
    await page_read;
    if (item.request === request) {
      finish_attachment_preview(item, "failed");
      item.error = is_project_html ? (item.page ? "" : item.page_error || error.message) : error.message;
      if (item.metadata?.local_link && item.error) bridge.notify("warning", item.error);
    }
  } finally { if (item.request === request) { item.loading = false; item.loading_cloud = false; } }
}

function finish_attachment_preview(item, result) {
  item.attachment_cloud_finish?.(result);
  item.attachment_cloud_finish = null;
}


/** Resolve the HTML preview beside the source read so neither waits for the other. */
/** SVG is shown as an image by default, with the same source view as other text files. */
async function load_svg_source(item, request, url, fallback) {
  try {
    const result = item.attachment ? await read_attachment({ ...item.attachment, url }, false, fallback)
      : await bridge.read_room_files(item.room_id, item.path, 0, "", item.root || 0);
    if (item.request === request && typeof result.text === "string") item.data = { ...item.data, ...result };
  } catch { /* The image can still be opened without a text preview. */ }
}

function archive_blob(bytes, path) {
  return new Blob([bytes], /\.svg$/i.test(path) ? { type: "image/svg+xml" } : undefined);
}

async function load_page(item, request) {
  item.close_tree_preview?.();
  item.close_tree_preview = null;
  try {
    // On this computer a project page loads straight from disk on its own origin, with the selection bridge, instead
    // of being read whole and put together first (2026-11-26 user #12553: a 17 MB page kept the preview waiting).
    const stage_id = item.metadata?.stage?.stage_id;
    const local = /\.html?$/i.test(item.path) ? await bridge.local_page_info(item.room_id, item.path, item.root || 0, selection_bridge(), stage_id).catch(() => null) : null;
    if (local) {
      if (item.request === request) Object.assign(item, { page: { ...local, local: true, text: null, missing: [], skipped: [] }, page_error: "" });
      return;
    }
    if (item.request !== request) return;
    const { preview_open, ...page } = item.metadata?.html_kind === "multi"
      ? { multi_file: true } : await bridge.read_room_page(item.room_id, item.path, item.root || 0);
    if (item.request !== request) return;
    if (!page.multi_file) { Object.assign(item, { page, page_error: "" }); return; }
    Object.assign(item, { page: { ...page, tree_opening: true }, page_error: "" });
    try {
      const session = await bridge.open_project_preview(item.room_id, item.path, item.root || 0, stage_id, preview_open);
      if (item.request !== request) return;
      Object.assign(item, { page: { ...page, tree: true, session, url: session.url, frame_ready: false }, page_error: "" });
    } catch (error) { if (item.request === request) Object.assign(item, { page, page_error: error.message }); }
  } catch (error) { if (item.request === request) Object.assign(item, { page: null, page_error: error.message }); }
}

/** Give each mounted shell its own handshake, without treating a hidden tab as a failed session. */
function mount_tree_preview(item, frame) {
  const page = item.page;
  const failed = message => {
    if (item.page !== page) return;
    item.close_tree_preview = null;
    const { tree, session, url, frame_ready, ...fallback } = page;
    Object.assign(item, { page: fallback, page_error: message });
  };
  if (Date.now() >= page.session.expires_at) {
    failed(multi_page_notice());
    return undefined;
  }
  page.frame_ready = false;
  const close = bind_tree_preview(page.session, () => frame.contentWindow, {
    ready: () => { if (item.page === page) page.frame_ready = true; },
    failed,
  });
  item.close_tree_preview = close;
  return () => {
    close();
    if (item.close_tree_preview === close) item.close_tree_preview = null;
    page.frame_ready = false;
  };
}

watch([html_frame, active_id, preview_visible, source], ([frame, , visible, show_source], _previous, on_cleanup) => {
  const item = tab.value;
  if (frame && visible && !show_source && item?.page?.tree) {
    const cleanup = mount_tree_preview(item, frame);
    if (cleanup) on_cleanup(cleanup);
  }
}, { flush: "post" });

/** Give a media tab its playable address: a stream of the computer's website, or the whole file through the relay. */
async function show_original() {
  const item = tab.value;
  if (!item?.media?.preview || item.loading_original) return;
  item.loading_original = true;
  try { await load_media(item, ++item.request, true); }
  finally { item.loading_original = false; }
}

async function load_media(item, request, original = false) {
  if (!original) release_media(item);
  Object.assign(item, { media_error: "", media_progress: 0 });
  try {
    const media = await bridge.read_room_media(item.room_id, item.path, item.root || 0, (loaded, total) => {
      if (item.request === request) item.media_progress = total ? loaded / total : 0;
    }, original);
    if (item.request !== request) { if (media.blob) URL.revokeObjectURL(media.url); return; }
    if (original) release_media(item);
    item.media = media;
    if (item.data) item.data.size = media.size;
  } catch (error) { if (item.request === request) item.media_error = error.message; }
}

/** A Premiere project is gzip-compressed XML: show that XML as the tab's text. */
async function unpack_project(item, request) {
  try {
    const compressed = new Uint8Array(await read_preview_bytes(item.media.url, response => response.arrayBuffer(), item.media.relay_fallback));
    const bytes = await new Promise((resolve, reject) => gunzip(compressed, (error, data) => error ? reject(error) : resolve(data)));
    const truncated = bytes.length > ATTACHMENT_TEXT_LIMIT;
    const text = new TextDecoder("utf-8").decode(truncated ? bytes.subarray(0, ATTACHMENT_TEXT_LIMIT) : bytes);
    if (item.request === request) item.data = { ...item.data, text, truncated, limit: ATTACHMENT_TEXT_LIMIT, encoding: "utf-8", reason: "" };
  } catch (error) {
    if (item.request === request) item.data = { ...item.data, text: null, reason: t('Premiere 工程无法解压：{value1}', { value1: error.message }) };
  }
}

/** Free the Blob a relayed media file (or a file unpacked from a zip) was read into, when its tab reloads or closes. */
function release_media(item) {
  if (item.media?.blob) URL.revokeObjectURL(item.media.url);
  item.media = null;
  if (item.archive_url) { URL.revokeObjectURL(item.archive_url); item.archive_url = item.attachment.url = ""; }
}

/** Size each image of the rendered Markdown once it has its file: wide ones fill the line, tall ones fit the window. */
function show_markdown_images() {
  for (const image of markdown_body.value?.querySelectorAll("[data-markdown-image] img") || []) {
    const size = () => image.closest("[data-markdown-image]")?.classList.toggle("is-tall", image.naturalHeight > image.naturalWidth);
    if (image.complete && image.naturalWidth) size();
    else image.addEventListener("load", size);
  }
}

/** Open a Markdown image in the image viewer, loaded or not, stepping through the file's other images. */
function open_markdown_image(event) {
  const box = event.target.closest?.("[data-markdown-image]");
  if (!box) return;
  event.stopPropagation();
  // An image still loading in its box opens too: the viewer reads it through the same shared read (#22434).
  const images = [...markdown_body.value.querySelectorAll("[data-markdown-image] img")].filter((image) => image.getAttribute("src") || image.dataset.relaySrc);
  const index = images.indexOf(box.querySelector("img"));
  if (index < 0) return;
  const files = images.map((image) => ({ file_name: image.alt, url: image.getAttribute("src") ? image.src : "", route: image.dataset.relaySrc }));
  open_image_viewer(files, index, (file) => file.url ? Promise.resolve(file.url) : bridge.project_media_url(file.route));
}

const image_entries = entries => entries.filter(entry => entry.kind === "file" && media_of(entry.path) === "image");
const folder_of = path => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const archive_tab_id = (parent, path) => `${parent.id}\nzip\n${path}`;
const project_tab_id = (room, root, path) => `${room}\n${root}\n${path}`;
const GALLERY_LOOKAHEAD = 2;
const GALLERY_PREVIEW_LIMIT = 2 * 1024 * 1024;
watch([tab, open, () => tab.value?.gallery], ([item, visible]) => {
  if (visible && item?.gallery && !item.archive) extend_gallery(item);
});

function archive_tab(parent, entry, gallery) {
  const { room_id, directory, root } = parent;
  return { id: archive_tab_id(parent, entry.path), room_id, directory, root, path: `${parent.path}/${entry.path}`,
    archive: parent.path, archive_entry: entry.path, archive_read: entry.read, gallery,
    attachment: { room_id, id: parent.attachment?.id || "", message_id: parent.attachment?.message_id,
      file_name: name_of(entry.path), size: entry.size, created_at: entry.modified_at } };
}

function show_entry(next, replace = null) {
  let item = tabs.value.find(existing => existing.id === next.id);
  const existing = Boolean(item);
  if (!item) {
    const index = replace ? tabs.value.indexOf(replace) : tabs.value.length;
    if (replace) { replace.request++; stop_attachment_read(replace); release_media(replace); }
    tabs.value[index] = { ...next, data: null, loading: false, error: "", source: false, scroll: 0, request: 0 };
    item = tabs.value[index];
  } else {
    if (next.gallery && (next.gallery.entries.length || !item.gallery)) item.gallery = next.gallery;
    if (!replace && !next.archive) item.metadata = next.metadata;
  }
  active_id.value = item.id;
  open.value = true;
  check_speech();
  if (!replace || !existing || (!item.data && !item.loading)) load(item);
  return item;
}

/** Open a file in a ZIP, retaining the selected folder's image order and the matching entry readers. */
function open_archive_entry(entry, images) {
  const item = tab.value;
  if (!item) return;
  remember_scroll();
  const parent = { id: item.id, room_id: item.room_id, directory: item.directory, root: item.root, path: item.path,
    attachment: item.attachment };
  const gallery = images ? reactive({ parent, entries: images }) : null;
  show_entry(archive_tab(parent, entry, gallery));
}

/** Open a project path; a file-list click already has a first page, while answer cards read that directory here. */
function open_file(path, directory, root = 0, metadata = null, listing = null) {
  remember_scroll();
  const room_id = metadata?.room_id || view.value.room?.id;
  if (!room_id) return;
  const id = metadata?.stage_only ? `${room_id}\nstage\n${metadata.stage.stage_id}` : project_tab_id(room_id, root, path);
  const folder = folder_of(path);
  const listed = listing?.path === folder ? listing : null;
  const gallery = media_of(path) === "image" && !metadata?.stage_only
    ? reactive({ folder, entries: image_entries(listed?.entries || []), next: listed ? listed.next_offset : 0, reading: false }) : null;
  show_entry({ id, room_id, directory, root, path, metadata, gallery });
}

/** Keep two images ahead. A direct file open may need to pass earlier directory pages to locate itself. */
async function extend_gallery(item) {
  const gallery = item.gallery;
  if (!gallery || gallery.reading) return;
  gallery.reading = true;
  try {
    while (open.value && Number.isInteger(gallery.next) && tab.value?.gallery === gallery) {
      const index = gallery.entries.findIndex(entry => entry.path === tab.value.path);
      if (index >= 0 && gallery.entries.length - index > GALLERY_LOOKAHEAD) break;
      const offset = gallery.next;
      const page = await bridge.read_room_files(item.room_id, gallery.folder, offset, "", item.root);
      if (page?.kind !== "directory") { gallery.next = null; break; }
      const seen = new Set(gallery.entries.map(entry => entry.path));
      gallery.entries.push(...image_entries(page.entries).filter(entry => !seen.has(entry.path)));
      gallery.next = page.next_offset > offset ? page.next_offset : null;
    }
  } catch { /* The opened file and any already available images still work. */ }
  finally { gallery.reading = false; }
}

function select_image(index) {
  const item = tab.value, gallery = item?.gallery, entry = gallery?.entries[index];
  if (!entry) return;
  const next = item.archive ? archive_tab(gallery.parent, entry, gallery)
    : { id: project_tab_id(item.room_id, item.root, entry.path), room_id: item.room_id, root: item.root, directory: item.directory,
      path: entry.path, metadata: entry, gallery };
  show_entry(next, item);
}

async function preview_neighbor(index, signal) {
  const item = tab.value, entry = item?.gallery?.entries[index];
  if (!entry || signal.aborted) return "";
  if (!item.archive && /\.(png|jpe?g|webp)$/i.test(entry.path)) {
    const thumbnail = await bridge.read_room_thumbnail(item.room_id, entry.path, item.root, `${entry.size}:${entry.modified_at}`).catch(() => "");
    if (signal.aborted) return "";
    if (thumbnail) return { url: thumbnail, thumbnail: true };
  }
  if (signal.aborted || (!(entry.size <= GALLERY_PREVIEW_LIMIT) && (item.archive || !bridge.opened_on_this_computer()))) return "";
  const media = item.archive ? { url: URL.createObjectURL(archive_blob(await entry.read(), entry.path)), blob: true }
    : await bridge.read_room_media(item.room_id, entry.path, item.root);
  if (media.blob) {
    const release = () => URL.revokeObjectURL(media.url);
    if (signal.aborted) release();
    else signal.addEventListener("abort", release, { once: true });
  }
  return signal.aborted ? "" : media.url;
}

/** Open a message attachment (`{ room_id, id, file_name, url, created_at }`) in its own tab, read as text. */
function open_attachment(attachment, show_source) {
  remember_scroll();
  const id = `${attachment.room_id}\nattachment\n${attachment.id}`;
  let item = tabs.value.find(entry => entry.id === id);
  if (!item) {
    tabs.value.push({ id, room_id: attachment.room_id, directory: "", root: 0, path: attachment.file_name, attachment, data: null, loading: false, error: "", source: false, scroll: 0, request: 0 });
    item = tabs.value[tabs.value.length - 1];
  }
  if (typeof show_source === "boolean") item.source = show_source;
  item.auto_cloud_attempted = false;
  active_id.value = id;
  open.value = true;
  check_speech();
  load(item);
}

/** Open the source already present in a member's answer, with no file read or write. */
function open_visual(visual) {
  remember_scroll();
  const id = `${visual.room_id}\nvisual\n${visual.id}`;
  const data = { text: visual.source, encoding: "utf-8", size: new Blob([visual.source]).size, modified_at: visual.created_at };
  const item = tabs.value.find(entry => entry.id === id);
  if (item) Object.assign(item, { data, source: false });
  else tabs.value.push({ id, room_id: visual.room_id, path: visual.name, visual, data, source: false, scroll: 0, request: 0 });
  active_id.value = id;
  open.value = true;
}

/** The element that scrolls the active tab's content. */
const scroller = () => markdown_scroll.value || code_scroll.value;
function remember_scroll() { if (tab.value && open.value && scroller()) tab.value.scroll = scroller().scrollTop; }

function activate(id) {
  if (id === active_id.value) return;
  remember_scroll();
  active_id.value = id;
}

function close_tab(id) {
  const index = tabs.value.findIndex(item => item.id === id);
  if (index < 0) return;
  const shown_index = shown_tabs.value.findIndex(item => item.id === id);
  stop_attachment_read(tabs.value[index]);
  tabs.value[index].close_tree_preview?.();
  tabs.value[index].request++;
  release_media(tabs.value[index]);
  tabs.value.splice(index, 1);
  if (id !== active_id.value) return;
  const rest = shown_tabs.value;
  active_id.value = rest[Math.min(shown_index, rest.length - 1)]?.id || "";
  if (!rest.length) open.value = false;
}

// The panel follows revisions and withdrawals of the answer it opened.
watch(() => view.value.messages, (messages) => {
  for (const item of tabs.value.filter(tab => tab.visual)) {
    const message = messages.find(record => record.room_id === item.room_id && record.id === item.visual.message_id);
    if (!message) continue;
    const text = message.visual_blocks?.[item.visual.ordinal - 1];
    if (message.withdrawn || text === undefined) close_tab(item.id);
    else if (text !== item.data.text) item.data = { ...item.data, text, size: new Blob([text]).size };
  }
});

// A destroyed room's files must not stay on screen: once it leaves the list after dissolving, its tabs close.
const destroyed_rooms = new Set();
watch(() => view.value.destroying, (ids) => { for (const id of ids || []) destroyed_rooms.add(id); });
// They close once the room has dissolved, not while the effect still plays on them.
watch(() => [view.value.rooms, view.value.dissolving], () => {
  const live = new Set(view.value.rooms.map((room) => room.id)), dissolving = new Set(view.value.dissolving || []);
  const gone = tabs.value.filter((item) => destroyed_rooms.has(item.room_id) && !live.has(item.room_id) && !dissolving.has(item.room_id));
  for (const item of gone) close_tab(item.id);
  // The preview was hidden by the destroy effect; once only other rooms' files are left in it, it shows again.
  if (gone.length) for (const element of document.querySelectorAll("[data-preview-room]")) element.style.visibility = "";
});

/** Fold the window into the floating button; every tab stays as it is. */
function minimize() {
  remember_scroll();
  open.value = false;
}

// Folding and unfolding move the window between its place and the floating button, which sits at the top-right of the
// screen (below the room header, clear of the navigation) and can be dragged to either side.
// Phones also fold it by pulling it down.
const FOLD_MS = 240;
const FLOAT_GAP = 12;
const FLOAT_FALLBACK_TOP = 80;
// A pull folds once it passes this share of the window height, or moves down this fast (px/ms) past a short distance.
const PULL_FOLD_SHARE = 0.25;
const PULL_FOLD_SPEED = 0.6;
const PULL_FOLD_MIN = 40;
// A pull starts only past this downward distance, so a tap's small drift stays a tap (blocking its touchmove cancels the click).
const PULL_START = 10;
// While pulled, the window shrinks by up to this much.
const PULL_SHRINK = 0.15;
const frame = ref(null);

// On a wide window the preview is a split pane on the right, beside the messages; narrower ones keep the centered window.
const DOCK_WIDTH_KEY = "ai-codiscuss-file-dock-width";
// Whether the user last chose the floating window over the split pane, on this device.
const FLOATING_KEY = "ai-codiscuss-file-preview-floating";
const DOCK_MIN_WINDOW = 1024;
const DOCK_MIN = 400;
const DOCK_CHAT_MIN = 420;
const DOCK_STEP = 24;
// The width the user dragged the pane to on this device; 0 until then, which splits the room evenly.
const dock_preferred = ref(read_dock_width());
// The width right of the room list that the messages and the pane share; 0 when the window is too narrow to split.
const dock_room = ref(0);
const dock_max = computed(() => dock_room.value - DOCK_CHAT_MIN);
const can_dock = computed(() => !view.value.share_draft && dock_max.value >= DOCK_MIN);
const device_ratio = ref(window.devicePixelRatio || 1);
const snap_pixel = (value) => Math.round(value * device_ratio.value) / device_ratio.value;
const clamp_dock = (width) => snap_pixel(Math.min(dock_max.value, Math.max(DOCK_MIN, width)));
const dock_width = computed(() => can_dock.value ? clamp_dock(dock_preferred.value || dock_room.value / 2) : 0);
const dock_chosen = ref(read_dock_choice());
const docked = computed(() => open.value && can_dock.value && dock_chosen.value);
let dock_drag = null;

function read_dock_choice() {
  try { return localStorage.getItem(FLOATING_KEY) !== "1"; } catch { return true; }
}

function read_dock_width() {
  try { return Number(localStorage.getItem(DOCK_WIDTH_KEY)) || 0; } catch { return 0; }
}
function save_dock_width() {
  try { localStorage.setItem(DOCK_WIDTH_KEY, String(dock_width.value)); } catch { /* Kept for this visit only. */ }
}
/**
 * Split only on a computer or a tablet held sideways. A tablet is always laid out 1440px wide, so the window's width
 * alone would also split it upright.
 */
function splits_here() {
  if (window.innerWidth < DOCK_MIN_WINDOW) return false;
  if (!window.matchMedia("(pointer: coarse)").matches) return true;
  return Math.min(screen.width, screen.height) >= TABLET_MIN_SIDE && window.matchMedia("(orientation: landscape)").matches;
}
function measure_dock() {
  device_ratio.value = window.devicePixelRatio || 1;
  const left = document.querySelector(".channel-main")?.getBoundingClientRect().left || 0;
  dock_room.value = splits_here() ? window.innerWidth - left : 0;
}
/** Tell the workspace how much room the pane takes; what is laid out by the window's width follows the change. */
function publish_dock(width) {
  file_preview.dock_width = width;
  if (width) document.documentElement.style.setProperty("--file-dock-width", `${width}px`);
  else document.documentElement.style.removeProperty("--file-dock-width");
  window.dispatchEvent(new Event("resize"));
}
watch(open, (value) => { if (value) measure_dock(); }, { flush: "sync" });
watch(() => docked.value ? dock_width.value : 0, publish_dock, { flush: "post" });
function dock_press(event) {
  if (event.button !== 0) return;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  dock_drag = { x: event.clientX, width: dock_width.value };
}
function dock_move(event) {
  if (dock_drag) dock_preferred.value = clamp_dock(dock_drag.width + dock_drag.x - event.clientX);
}
function dock_release() {
  if (dock_drag) save_dock_width();
  dock_drag = null;
}
function dock_key(event) {
  const widths = { ArrowLeft: dock_width.value + DOCK_STEP, ArrowRight: dock_width.value - DOCK_STEP, Home: dock_max.value, End: DOCK_MIN };
  if (!(event.key in widths)) return;
  event.preventDefault();
  dock_preferred.value = clamp_dock(widths[event.key]);
  save_dock_width();
}
// Beside the messages the pane stays open while the user works in them: only its own buttons fold or close it.
const modal_content = {
  onInteractOutside: (event) => event.preventDefault(),
  onEscapeKeyDown: (event) => { if (docked.value) event.preventDefault(); },
};

const float_place = ref({ left: 0, right: 0, top: FLOAT_FALLBACK_TOP });
const motion_disabled = () => document.documentElement.dataset.motion === "off";
let pull = null, folding = false;

// The floating button can be dragged anywhere (mouse or finger) and sticks to the nearer side of the content column when
// let go: its left edge or its right edge (the right rail's left edge, user 2026-11-22). A press that moves less than this stays a tap.
const FLOAT_HEIGHT = 40;
const FLOAT_WIDTH = 44;
const FLOAT_DRAG_MIN = 6;
const float_side = ref("right");
// While dragged, the button follows the pointer at `{ left, top }`.
const float_drag_place = ref(null);
let float_top = null, float_drag = null, float_dragged = false, content_observer = null;

/** Keep a dragged floating button fully on screen. */
function clamp_float_top(top) {
  return Math.min(Math.max(top, 0), Math.max(0, window.innerHeight - FLOAT_HEIGHT));
}

/** Put the floating button on its side of the content column, at the top or where it was dragged to. */
function place_float() {
  const content = document.querySelector(".channel-content")?.getBoundingClientRect();
  const right = document.querySelector(".channel-main")?.getBoundingClientRect().right ?? window.innerWidth;
  // Measured with the page unscrolled: a phone's keyboard (open while commenting) scrolls the page up, and a top taken
  // then would leave the button above the screen once the keyboard closes.
  float_place.value = content ? { left: content.left, right, top: clamp_float_top(content.top + window.scrollY + FLOAT_GAP) }
    : { left: 0, right, top: FLOAT_FALLBACK_TOP };
  if (float_side.value === "right") float_place.value.left = float_place.value.right - FLOAT_WIDTH;
  if (float_top !== null) float_place.value.top = clamp_float_top(float_top);
}

const float_style = computed(() => {
  if (float_drag_place.value) return { left: `${float_drag_place.value.left}px`, top: `${float_drag_place.value.top}px` };
  const top = `${snap_pixel(float_place.value.top)}px`;
  return float_side.value === "right" ? { right: `${window.innerWidth - snap_pixel(float_place.value.right)}px`, top } : { left: `${snap_pixel(float_place.value.left)}px`, top };
});

/** Start following a press on the floating button; the pointer is captured only once it becomes a drag, so a tap still clicks. */
function float_press(event) {
  if (event.button !== 0) return;
  const rect = event.currentTarget.getBoundingClientRect();
  float_drag = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, width: rect.width, moved: false };
}

/** Move the floating button with the pointer once the press has moved far enough to be a drag. */
function float_move(event) {
  if (!float_drag) return;
  const dx = event.clientX - float_drag.x, dy = event.clientY - float_drag.y;
  if (!float_drag.moved) {
    if (Math.hypot(dx, dy) < FLOAT_DRAG_MIN) return;
    float_drag.moved = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }
  const left = Math.min(Math.max(float_drag.left + dx, 0), Math.max(0, window.innerWidth - float_drag.width));
  float_drag_place.value = { left, top: clamp_float_top(float_drag.top + dy) };
}

/** End a press; a drag sticks to the nearer side, and the click that follows must not open or close the files. */
function float_release() {
  float_dragged = Boolean(float_drag?.moved);
  if (float_dragged && float_drag_place.value) {
    const { left, top } = float_drag_place.value;
    const middle = (document.querySelector(".channel-content")?.getBoundingClientRect().left ?? 0) / 2 + float_place.value.right / 2;
    float_side.value = left + float_drag.width / 2 < middle ? "left" : "right";
    float_top = top;
    place_float();
  }
  float_drag = null;
  float_drag_place.value = null;
}

/** Swallow the click ending a drag. */
function float_click(event) {
  if (!float_dragged) return;
  float_dragged = false;
  event.stopPropagation();
  event.preventDefault();
}

let frame_revision = 0;

function clear_frame_styles(element) {
  if (element) Object.assign(element.style, { transition: "", transform: "", transformOrigin: "", willChange: "", opacity: "", borderRadius: "" });
}

/** Invalidate callbacks when a close or an unmount interrupts the frame's motion. */
function cancel_frame_motion(element = frame.value) {
  frame_revision++;
  folding = false;
  clear_frame_styles(element);
}

watch(open, (value) => { if (!value) cancel_frame_motion(); }, { flush: "sync" });
watch(frame, (_current, previous) => { if (previous) cancel_frame_motion(previous); }, { flush: "sync" });

/** Style the window frame; `transition` false applies it at once (following a finger). */
function set_frame(transform, { opacity = "", radius = "", transition = true, timing = `${FOLD_MS}ms ease` } = {}) {
  const element = frame.value;
  if (!element) return;
  frame_revision++;
  Object.assign(element.style, { transformOrigin: "0 0", transition: transition ? `transform ${timing}, opacity ${timing}, border-radius ${timing}` : "none",
    transform, opacity, borderRadius: radius, willChange: "transform" });
}

/** Keep the layer through the last animated frame and only clear styles owned by this motion. */
function settle_frame(transform = "", options = {}, after) {
  const element = frame.value;
  if (!element) return;
  set_frame(transform, { ...options, transition: !motion_disabled() });
  const revision = frame_revision;
  Promise.allSettled(element.getAnimations().map(animation => animation.finished)).then(() => {
    if (frame_revision !== revision) return;
    if (frame.value !== element) { cancel_frame_motion(element); return; }
    clear_frame_styles(element);
    if (after) after();
  });
}

/** The transform that lays the window over the floating button. */
function float_transform(rect) {
  const scale = Math.max(0.05, 44 / rect.width);
  return `translate(${snap_pixel(float_place.value.left) - rect.left}px, ${snap_pixel(float_place.value.top) - rect.top}px) scale(${scale})`;
}

/** Shrink the window into the floating button, then fold it and run `after` (e.g. focusing the composer). */
function fold(after) {
  if (folding) return;
  remember_scroll();
  place_float();
  const element = frame.value;
  const finish = () => { folding = false; minimize(); if (typeof after === "function") after(); };
  if (!element || motion_disabled() || docked.value) { finish(); return; }
  folding = true;
  const current = getComputedStyle(element);
  const pose = { transform: current.transform, opacity: current.opacity, radius: current.borderTopLeftRadius };
  set_frame("none", { transition: false });
  const rect = element.getBoundingClientRect();
  set_frame(pose.transform, { opacity: pose.opacity, radius: pose.radius, transition: false });
  element.getBoundingClientRect();
  settle_frame(float_transform(rect), { opacity: "0", radius: "14px" }, finish);
}

/** Open the window again, growing it out of the floating button. */
async function unfold() {
  place_float();
  open.value = true;
  await nextTick();
  // The reading's highlight is drawn and followed again once the window has its full size and its scroll back.
  if (motion_disabled() || docked.value) { requestAnimationFrame(() => reader.refresh()); return; }
  requestAnimationFrame(() => {
    const element = frame.value;
    if (!element || folding) return;
    set_frame(float_transform(element.getBoundingClientRect()), { opacity: "0", radius: "14px", transition: false });
    element.getBoundingClientRect();
    settle_frame("", {}, () => reader.refresh());
  });
}

/**
 * Switch between the split pane and the floating window. The file stays mounted, so nothing is read or laid out again:
 * the window takes its new place at once and is drawn moving there from the old one.
 */
async function toggle_dock() {
  if (folding) return;
  const element = frame.value, from = element?.getBoundingClientRect();
  dock_chosen.value = !dock_chosen.value;
  try { localStorage.setItem(FLOATING_KEY, dock_chosen.value ? "0" : "1"); } catch { /* Kept for this visit only. */ }
  if (!element || motion_disabled()) return;
  await nextTick();
  if (frame.value !== element) return;
  set_frame("none", { transition: false });
  const to = element.getBoundingClientRect();
  set_frame(`translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`, { transition: false });
  element.getBoundingClientRect();
  settle_frame();
}

/**
 * A downward pull on a touch screen: from the tab strip or breadcrumbs, or from the text once it is scrolled to the top.
 * Not while text is selected, so moving selection handles never folds the window.
 */
function pull_start(event) {
  pull = null;
  if (folding || docked.value || event.touches.length !== 1 || !window.matchMedia("(pointer: coarse)").matches || commenting.value) return;
  if (event.target.closest?.("input, textarea, .file-selection-offer, .file-listen-dock")) return;
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed) return;
  const content = scroller();
  const from_bar = Boolean(event.target.closest?.(".project-editor-head"));
  if (!from_bar && !(content?.contains(event.target) && content.scrollTop <= 0)) return;
  const touch = event.touches[0];
  pull = { x: touch.clientX, y: touch.clientY, time: event.timeStamp, distance: 0, speed: 0, active: false, height: frame.value?.offsetHeight || window.innerHeight };
}

function pull_move(event) {
  if (!pull) return;
  const touch = event.touches[0], dx = touch.clientX - pull.x, dy = touch.clientY - pull.y;
  if (!pull.active) {
    // Upward or sideways first: scrolling or tab strip swiping, not a pull.
    if (dy <= 0 || Math.abs(dx) > dy) { if (Math.abs(dx) + Math.abs(dy) > 4) pull = null; return; }
    if (dy < PULL_START) return;
    pull.active = true;
  }
  if (event.cancelable) event.preventDefault();
  const elapsed = Math.max(1, event.timeStamp - pull.time);
  pull.speed = (dy - pull.distance) / elapsed;
  pull.time = event.timeStamp;
  pull.distance = Math.max(0, dy);
  const scale = 1 - Math.min(1, pull.distance / pull.height) * PULL_SHRINK;
  const transform = `translate(${(frame.value?.offsetWidth || 0) * (1 - scale) / 2}px, ${pull.distance}px) scale(${scale})`;
  set_frame(transform, { radius: "14px", transition: false });
}

/** Fold when pulled far or fast enough; otherwise spring back. */
function pull_end(cancelled = false) {
  const done = pull;
  pull = null;
  if (!done?.active) return;
  if (!cancelled && (done.distance > done.height * PULL_FOLD_SHARE || (done.speed > PULL_FOLD_SPEED && done.distance > PULL_FOLD_MIN))) fold();
  else settle_frame();
}

const PREVIEW_SWIPE_LOCK = 10;
const SYSTEM_BACK_EDGE = 24;
const PREVIEW_BACK_EDGE = 76;
const BACK_SWIPE_SHARE = 0.3;
const BACK_FLICK_SPEED = 0.5;
const BACK_FLICK_MIN = 40;
const BACK_FLICK_MAX_AGE = 80;
const FOLD_CORNER_RADIUS = 140;
const FOLD_CORNER_SCALE = 0.48;
const FOLD_CORNER_MIN_X = 6;
const FOLD_CORNER_MAX_SLOPE = 5;
// A critical spring (44/s) settles to within 2% in about 136 ms.
const FOLD_SNAP_RATE = 44;
const FOLD_SNAP_LIMIT = 6;
const fold_corner = ref(null);
let preview_gesture = null;

/** Leave the outermost edge, selection and embedded controls to their owners. */
function preview_touch_start(event) {
  if (event.touches.length !== 1) { cancel_touch(); return; }
  if (!open.value || docked.value || folding || commenting.value || !window.matchMedia("(pointer: coarse)").matches) return;
  const touch = event.touches[0];
  if (touch.clientX < SYSTEM_BACK_EDGE || document.getSelection()?.isCollapsed === false) return;
  pull_start(event);
  if (media_kind.value || event.target.closest?.(".project-editor-head, .file-selection-offer, .file-listen-dock")
      || moves_sideways(event.target, frame.value)) return;
  const rect = frame.value.getBoundingClientRect();
  preview_gesture = { x: touch.clientX, y: touch.clientY, dx: 0, speed: 0, time: event.timeStamp, mode: "", rect };
}

/** Keep the hit area and the visible target within the visual viewport, clear of browser chrome. */
function fold_target(touch) {
  const viewport = window.visualViewport;
  const right = viewport ? viewport.offsetLeft + viewport.width : window.innerWidth;
  const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
  const distance = Math.hypot(Math.max(0, right - touch.clientX), Math.max(0, bottom - touch.clientY));
  return { right, bottom, right_inset: window.innerWidth - right, bottom_inset: window.innerHeight - bottom, active: distance <= FOLD_CORNER_RADIUS };
}

/** A tall screen needs a steeper diagonal, but a near-vertical scroll still belongs to the browser. */
function aims_at_corner(gesture, target, dx, dy) {
  const slope = (target.bottom - gesture.y) / Math.max(FOLD_CORNER_MIN_X, target.right - gesture.x);
  const steepest = Math.min(FOLD_CORNER_MAX_SLOPE, Math.max(1.8, slope + 0.5));
  return dx >= FOLD_CORNER_MIN_X && dy >= dx * 0.25 && dy <= dx * steepest;
}

/** Blend the two-axis drag pose into the card tucked just above the highlighted corner. */
function draw_corner_drag(gesture) {
  gesture.snap_frame = 0;
  if (preview_gesture !== gesture) return;
  const { touch, target, from, to, since } = gesture.snap;
  const elapsed = (performance.now() - since) * FOLD_SNAP_RATE / 1000;
  const settled = from === to || elapsed >= FOLD_SNAP_LIMIT || motion_disabled();
  const blend = settled ? to : to + (from - to) * (1 + elapsed) * Math.exp(-elapsed);
  gesture.snap.blend = blend;
  const { rect, x, y } = gesture;
  const free_scale = 1 - 0.28 * Math.min(1, Math.hypot(touch.clientX - x, touch.clientY - y) / (rect.height / 2));
  const free_left = touch.clientX - (x - rect.left) * free_scale;
  const free_top = touch.clientY - (y - rect.top) * free_scale;
  const scale = free_scale + (FOLD_CORNER_SCALE - free_scale) * blend;
  const left = free_left + (target.right - rect.width * FOLD_CORNER_SCALE - free_left) * blend;
  const top = free_top + (target.bottom - rect.height * FOLD_CORNER_SCALE - FOLD_CORNER_RADIUS / 2 - free_top) * blend;
  fold_corner.value = { ...target, blend };
  set_frame(`translate(${left - rect.left}px, ${top - rect.top}px) scale(${scale})`, { radius: "18px", transition: false });
  if (!settled) gesture.snap_frame = requestAnimationFrame(() => draw_corner_drag(gesture));
}

/** Keep following the current touch throughout the spring, including when it reverses mid-snap. */
function show_corner_drag(gesture, touch, target) {
  const to = Number(target.active), old = gesture.snap;
  gesture.snap = old?.to === to
    ? { ...old, touch, target }
    : { touch, target, to, from: old?.blend ?? 0, since: performance.now() };
  if (gesture.snap_frame) cancelAnimationFrame(gesture.snap_frame);
  draw_corner_drag(gesture);
}

/** Claim only an edge-right swipe or a diagonal drag. Once it turns toward the corner, Back is disarmed. */
function preview_touch_move(event) {
  if (event.touches.length !== 1) { cancel_touch(); return; }
  const gesture = preview_gesture, touch = event.touches[0];
  if (!gesture) { pull_move(event); return; }
  const dx = touch.clientX - gesture.x, dy = touch.clientY - gesture.y;
  if (!gesture.mode && Math.abs(dx) + Math.abs(dy) < PREVIEW_SWIPE_LOCK) return;
  const target = fold_target(touch);
  const diagonal = aims_at_corner(gesture, target, dx, dy);
  if (diagonal || (target.active && dx > 0 && dy >= PREVIEW_SWIPE_LOCK && gesture.mode === "back")) {
    gesture.mode = "corner";
  } else if (!gesture.mode && gesture.x <= PREVIEW_BACK_EDGE && dx > Math.abs(dy) * 1.5) {
    gesture.mode = "back";
  }
  if (!gesture.mode || !event.cancelable) {
    cancel_preview_drag(gesture.mode && gesture.dx !== 0);
    if (!gesture.mode) pull_move(event);
    return;
  }
  event.preventDefault();
  pull = null;
  gesture.speed = (dx - gesture.dx) / Math.max(1, event.timeStamp - gesture.time);
  gesture.dx = dx;
  gesture.time = event.timeStamp;
  if (gesture.mode === "corner") { show_corner_drag(gesture, touch, target); return; }
  set_frame(`translateX(${Math.max(0, dx)}px)`, { transition: false });
}

// Unit mass, critically damped (22/s); sample the step response up to 2% remaining displacement.
const PREVIEW_RETURN_RATE = 22;
const PREVIEW_RETURN_STEPS = 16;
const PREVIEW_RETURN_LIMIT = 6;
const preview_return = `${PREVIEW_RETURN_LIMIT / PREVIEW_RETURN_RATE}s linear(${Array.from({ length: PREVIEW_RETURN_STEPS + 1 }, (_, index) => {
  const time = PREVIEW_RETURN_LIMIT * index / PREVIEW_RETURN_STEPS;
  return index === PREVIEW_RETURN_STEPS ? 1 : 1 - (1 + time) * Math.exp(-time);
}).join(", ")})`;

/** Release commits only the action shown during the drag. Touch cancellation never commits. */
function preview_touch_end(event) {
  const gesture = preview_gesture, target = fold_corner.value;
  preview_gesture = null;
  fold_corner.value = null;
  if (!gesture?.mode) { pull_end(); return; }
  const touch = event.changedTouches[0];
  if (gesture.mode === "corner" && target?.active && touch && fold_target(touch).active) { fold(); return; }
  const dx = touch ? touch.clientX - gesture.x : gesture.dx;
  const fresh_flick = event.timeStamp - gesture.time < BACK_FLICK_MAX_AGE && gesture.speed > BACK_FLICK_SPEED && dx > BACK_FLICK_MIN;
  const horizontal = !touch || dx > Math.abs(touch.clientY - gesture.y) * 1.5;
  if (gesture.mode === "back" && horizontal && (dx > gesture.rect.width * BACK_SWIPE_SHARE || fresh_flick)) {
    settle_frame(`translateX(${window.innerWidth}px)`, { opacity: "0" }, back_to_folder);
  } else settle_frame("", { timing: preview_return });
}

function cancel_preview_drag(active = Boolean(preview_gesture?.mode)) {
  preview_gesture = null;
  fold_corner.value = null;
  if (active && !folding) settle_frame("", { timing: preview_return });
}

function cancel_touch() {
  cancel_preview_drag();
  pull_end(true);
}

/** Close the file shown and show its folder in the room's file list; the window folds away with any other files. */
async function back_to_folder() {
  const item = tab.value;
  minimize();
  if (!item) return;
  close_tab(item.id);
  if (item.attachment || item.visual || !await to_tab_room(item.room_id)) return;
  file_preview.reveal_root = item.root || 0;
  file_preview.reveal_name = item.directory || "";
  file_preview.reveal_path = item.path.split("/").slice(0, -1).join("/");
  act("tab", "files");
}

function close_all() {
  const closing = new Set(shown_tabs.value);
  for (const item of closing) {
    stop_attachment_read(item);
    item.close_tree_preview?.();
    item.request++;
    release_media(item);
  }
  tabs.value = tabs.value.filter((item) => !closing.has(item));
  active_id.value = "";
  open.value = false;
}

/** Report whether the file's room is open, switching to it when needed. */
async function to_tab_room(room_id = tab.value?.room_id) {
  if (!room_id) return false;
  if (view.value.room?.id === room_id) return true;
  const switched = await act("room", room_id);
  await nextTick();
  return switched && view.value.room?.id === room_id;
}

/** Jump the file list (of the file's room) to a folder named in the breadcrumb, folding the window away. */
async function reveal_folder(path) {
  const { room_id, root, directory } = tab.value;
  if (!await to_tab_room(room_id)) return;
  if (!docked.value) fold();
  file_preview.reveal_root = root || 0;
  file_preview.reveal_name = directory || "";
  file_preview.reveal_path = path;
  act("tab", "files");
}

// Back on a tab (or in the window again), it is where it was left; a new tab starts at the top.
watch([preview_visible, active_id, () => Boolean(preview.value)], async () => {
  if (!preview_visible.value || !tab.value) return;
  await nextTick();
  if (scroller()) scroller().scrollTop = tab.value.scroll;
});

/** Read the whole file from its first line after the front matter. */
// The file a reading started from: it goes on while another file or the source is shown, and its highlight comes back
// when that file's preview is shown again (user 2026-11-17: switching files stopped the reading).
let reading_file = "";
function read_file() {
  reading_file = active_id.value;
  const front = FRONT_MATTER.exec(preview.value?.text || "")?.[0] || "";
  reader.read_document(markdown_body.value, { skip: (front.match(/[\p{L}\p{N}]/gu) || []).length, heading: preview_name.value });
}

/** Hide the offer while a selection is changing and check again once it settles. */
function schedule_offer() {
  offer.value = null;
  window.clearTimeout(offer_timer);
  if (!pointer_down) offer_timer = window.setTimeout(track_selection, OFFER_SETTLE_MS);
}
// Pressing the offer or the comment box must not hide it before its click lands.
const on_offer = (event) => Boolean(event.target.closest?.(".file-selection-offer"));
// Only a mouse or pen holds the offer until release; iOS sends no release after a long-press selection (see ChannelDiscussion).
const press = (event) => { if (on_offer(event) || event.target.closest?.(".excerpt-mark")) return; pointer_down = event.pointerType !== "touch"; if (mark_editing.value) close_mark(); };
const release = (event) => { if (on_offer(event)) return; pointer_down = false; schedule_offer(); };

/** The source lines a selection covers, from the first and last text it really includes; zero when unknown. */
function selected_lines(range) {
  const root = range.commonAncestorContainer;
  const nodes = [];
  if (root.nodeType === Node.TEXT_NODE) nodes.push(root);
  else for (const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); walker.nextNode();) nodes.push(walker.currentNode);
  const chosen = nodes.filter((node) => {
    if (!range.intersectsNode(node)) return false;
    const from = node === range.startContainer ? range.startOffset : 0, to = node === range.endContainer ? range.endOffset : node.length;
    return Boolean(node.data.slice(from, to).trim());
  });
  const block = (node) => node?.parentElement?.closest("[data-source-lines]")?.dataset.sourceLines.split("-").map(Number);
  const first = block(chosen[0]), last = block(chosen[chosen.length - 1]);
  return first && last ? { start: first[0], end: Math.max(first[0], last[1]) } : { start: 0, end: 0 };
}

/** Place `{ left, top }` in the text area for a box of this size above the first box, or below the last when there is no room. */
function place_rects(rects, width, height) {
  const box = editor_body.value.getBoundingClientRect();
  const first = rects[0], last = rects[rects.length - 1] || first;
  const above = first.top - box.top - height - OFFER_GAP;
  const left = above >= 0 ? first.left - box.left : last.right - box.left - width / 2;
  return { left: Math.max(8, Math.min(left, box.width - width - 8)), top: above >= 0 ? above : last.bottom - box.top + OFFER_GAP };
}

/** Place a box above the range's start, or below its end when there is no room. */
function place_by(range, width, height) {
  const rects = [...range.getClientRects()];
  return place_rects(rects.length ? rects : [range.getBoundingClientRect()], width, height);
}

const offer_text = (text) => text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
const touch_screen = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * Where a point of a selection in the source view lies in the file's text, or -1 when it is not on a line: wrapped,
 * from its row's line and the offset within the line; unwrapped, from the offset in the single text block.
 */
function source_index(container, offset) {
  const element = container.nodeType === Node.TEXT_NODE ? container.parentElement : container;
  if (code_text.value?.contains(container)) return text_offset(code_text.value, container, offset);
  const row = element?.closest?.(".project-code-row");
  if (!row || !code_scroll.value?.contains(row)) return -1;
  const line = Number(row.dataset.line) - 1;
  const span = element.closest(".project-code-line");
  const at = span ? Math.min(text_offset(span, container, offset), lines.value[line].length) : 0;
  return lines.value.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0) + at;
}

/**
 * A selection in the source view as `{ text, start, end }` taken from the file itself, so line numbers never get in;
 * `from`–`to` are its characters in the file, for its mark in the source view (`in_source`).
 */
function source_selection(range) {
  const from = source_index(range.startContainer, range.startOffset), to = source_index(range.endContainer, range.endOffset);
  if (from < 0 || to <= from) return null;
  const all = preview.value.text, line_of = (index) => all.slice(0, index).split("\n").length;
  const text = all.slice(from, to);
  const start = line_of(from + (text.length - text.trimStart().length));
  return { text: offer_text(text), start, end: Math.max(start, line_of(from + text.trimEnd().length)), from, to, in_source: true };
}

/** Offer quoting (and reading from) a selection made in the Markdown preview or the source view: above it, or in the bottom dock on touch screens. */
function track_selection() {
  if (tab.value?.visual) return;
  if (commenting.value) return;
  const selection = document.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  if (!range || !editor_body.value) return;
  if (showing_source.value) {
    const quoted = code_scroll.value?.contains(range.startContainer) ? source_selection(range) : null;
    if (quoted?.text) offer.value = { range: range.cloneRange(), ...quoted, touch: touch_screen(), ...place_by(range, OFFER_WIDTH, OFFER_HEIGHT) };
    return;
  }
  const body = markdown_body.value;
  if (source.value || !body?.contains(range.startContainer)) return;
  const text = offer_text(range.toString());
  if (!text) return;
  const all = body.textContent;
  let to = body.contains(range.endContainer) ? text_offset(body, range.endContainer, range.endOffset) : all.length;
  let from = text_offset(body, range.startContainer, range.startOffset);
  // A triple-click ends at the next block, taking the blank between blocks, which has no box to mark: trim it off.
  while (to > from && /\s/.test(all[to - 1])) to--;
  while (from < to && /\s/.test(all[from])) from++;
  offer.value = { range: range.cloneRange(), text, from, to, ...selected_lines(range), touch: touch_screen(),
    ...place_by(range, OFFER_WIDTH, OFFER_HEIGHT) };
}

// Longest selection, and most boxes, a message from the HTML preview may carry.
const FRAME_TEXT_MAX = 20000;
const FRAME_RECTS_MAX = 50;

/** A selection settled (or cleared) in the HTML preview: offer quoting it, placed by its boxes moved into this page. */
function frame_selection(event) {
  const frame = html_frame.value;
  const data = event.data?.codiscuss_selection;
  if (!frame || event.source !== frame.contentWindow || !data || commenting.value) return;
  offer.value = null;
  const text = typeof data.text === "string" ? offer_text(data.text.slice(0, FRAME_TEXT_MAX)) : "";
  const boxes = Array.isArray(data.rects) ? data.rects.slice(0, FRAME_RECTS_MAX).filter((box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)) : [];
  if (!text || !boxes.length || source.value || !editor_body.value) return;
  const origin = frame.getBoundingClientRect();
  const rects = boxes.map(([left, top, right, bottom]) => ({ left: origin.left + left, top: origin.top + top, right: origin.left + right, bottom: origin.top + bottom }));
  offer.value = { rects, text, start: 0, end: 0, touch: touch_screen(), ...place_rects(rects, OFFER_WIDTH, OFFER_HEIGHT) };
}

/** Clear the selection in this page and ask the HTML preview to clear its own. */
function clear_selection() {
  document.getSelection()?.removeAllRanges();
  html_frame.value?.contentWindow?.postMessage({ codiscuss_clear: true }, "*");
}

/** Where character `index` of the file sits in the wrapped source view (one row per line), as `[node, offset]`. */
function wrapped_point(index) {
  let line = 0, left = index;
  while (line < lines.value.length - 1 && left > lines.value[line].length) { left -= lines.value[line].length + 1; line++; }
  const span = code_scroll.value?.querySelector(`.project-code-row[data-line="${line + 1}"] .project-code-line`);
  if (!span) return null;
  return span.firstChild ? [span.firstChild, Math.min(left, span.firstChild.length)] : [span, 0];
}

/** The shown text of an excerpt of this file, in the view it was quoted from (preview or source); null when not shown. */
function passage_range(excerpt) {
  if (excerpt.message_id || excerpt.path !== reference_path.value || showing_source.value !== Boolean(excerpt.in_source)) return null;
  if (!excerpt.in_source) return excerpt_range(markdown_body.value, excerpt.from, excerpt.to);
  if (code_text.value) return excerpt_range(code_text.value, excerpt.from, excerpt.to);
  const start = wrapped_point(excerpt.from), end = wrapped_point(excerpt.to);
  if (!start || !end) return null;
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  return range;
}

/**
 * Underline each excerpt of the shown file and re-measure where it ends, for its number mark. The underline is a CSS
 * highlight, so the file's own text and the selection stay untouched.
 */
function place_file_marks() {
  const host = showing_source.value ? code_scroll.value : markdown_scroll.value;
  const shown = !open.value || !host ? [] : file_preview.excerpts.flatMap((excerpt, index) => {
    const range = passage_range(excerpt);
    if (!range) return [];
    const tail = document.createRange();
    tail.setStart(range.endContainer, Math.max(0, range.endOffset - 1));
    tail.setEnd(range.endContainer, range.endOffset);
    const rects = tail.getClientRects(), rect = rects[rects.length - 1];
    if (!rect) return [];
    const origin = host.getBoundingClientRect();
    return [{ id: excerpt.id, number: index + 1, range, hidden: scrolled_out(range.endContainer, host, rect.right), left: rect.right - origin.left + host.scrollLeft, top: rect.top - origin.top + host.scrollTop }];
  });
  file_marks.value = shown.filter((item) => !item.hidden).map(({ range, hidden, ...mark }) => mark);
  if (!globalThis.CSS?.highlights || typeof Highlight !== "function") return;
  if (shown.length) CSS.highlights.set(MARKED_HIGHLIGHT, new Highlight(...shown.map((item) => item.range)));
  else CSS.highlights.delete(MARKED_HIGHLIGHT);
}
/** A wide table or code block scrolls sideways inside the preview: its marks follow it. */
const follow_inner_scroll = inner_scroll_follower(() => { if (file_preview.excerpts.length) place_file_marks(); });

/** A click inside an underlined passage opens its edit card, as its number mark does. */
function open_mark_at(event) {
  if (!document.getSelection()?.isCollapsed || event.target.closest?.(".excerpt-mark")) return;
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  const fallback = !caret && document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const point = caret ? [caret.offsetNode, caret.offset] : fallback ? [fallback.startContainer, fallback.startOffset] : null;
  if (!point) return;
  const hit = file_preview.excerpts.find((excerpt) => passage_range(excerpt)?.isPointInRange(...point));
  if (hit) open_mark(hit.id);
}

/** Open a quoted passage's edit card from its number mark, highlighting the passage again. */
function open_mark(excerpt_id) {
  cancel_comment();
  const excerpt = file_preview.excerpts.find((item) => item.id === excerpt_id);
  const range = excerpt && passage_range(excerpt);
  if (!range) return;
  hold_selection(range);
  // Docked at the bottom on touch screens, as adding a note is.
  mark_editing.value = { excerpt, touch: window.matchMedia("(pointer: coarse)").matches, ...place_by(range, MARK_CARD_WIDTH, MARK_CARD_HEIGHT) };
}
function close_mark() {
  mark_editing.value = null;
  hold_selection(null);
}
function save_mark(comment) {
  mark_editing.value.excerpt.comment = comment;
  close_mark();
}
function remove_mark() {
  const { id } = mark_editing.value.excerpt;
  file_preview.excerpts = file_preview.excerpts.filter((item) => item.id !== id);
  close_mark();
}

/** Start reading where the selection begins and go on to the end of the file. */
function listen_from_selection() {
  const { range } = offer.value;
  offer.value = null;
  document.getSelection()?.removeAllRanges();
  reading_file = active_id.value;
  reader.read_document(markdown_body.value, { selection: range, heading: preview_name.value });
}

/** Ask for an optional comment on the selection before it goes to the chat. */
async function start_comment() {
  // A selection in the HTML preview stays shown there by the frame itself.
  const { range, rects } = offer.value;
  commenting.value = { ...offer.value, ...(range ? place_by(range, COMMENT_WIDTH, COMMENT_HEIGHT) : place_rects(rects, COMMENT_WIDTH, COMMENT_HEIGHT)) };
  if (range) hold_selection(range);
  offer.value = null;
  comment.value = "";
  document.getSelection()?.removeAllRanges();
  await nextTick();
  comment_input.value?.focus();
}

function cancel_comment() { commenting.value = null; hold_selection(null); }

/** Put the selection (and comment) in the composer of the room shown now as an excerpt, fold the window and go to the messages. */
async function add_excerpt() {
  const { text, start, end, from, to, in_source = false } = commenting.value;
  const attachment = tab.value?.attachment;
  // A file from a zip is named with the archive's path, the only way to find it again.
  const excerpt = { path: reference_path.value, name: tab.value?.archive ? active_path.value : preview_name.value, start, end, text, from, to, in_source, comment: comment.value.trim(),
    ...(attachment?.id ? { attachment_id: attachment.id, attachment_message_id: Number(attachment.message_id) || 0 } : {}) };
  cancel_comment();
  clear_selection();
  if (!view.value.room) await to_tab_room();
  if (!view.value.room) return;
  act("tab", "discussion");
  if (docked.value) put_excerpt(excerpt);
  else fold(() => put_excerpt(excerpt));
}

function comment_keydown(event) {
  if (event.isComposing) return;
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel_comment(); }
  else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); add_excerpt(); }
}

/** Any manual scroll (wheel, touch drag, scroll keys, scrollbar) turns following off; only its button turns it back on. */
function stop_following(event) {
  if (!reader.state.following) return;
  if (event.type === "keydown" && !FOLLOW_KEYS.includes(event.key)) return;
  if (event.type === "pointerdown" && event.target !== event.currentTarget) return;
  reader.state.following = false;
}

// Folding or closing the window, switching tabs or to source, or the text changing ends any quoting; all but folding
// also end the reading (closing every file clears the active tab), which goes on while folded.
watch([open, active_id, source, rendered], () => { offer.value = null; cancel_comment(); close_mark(); });
watch([open, active_id, source, rendered, font_scale, wrap, showing_source, () => file_preview.excerpts.map((excerpt) => excerpt.id).join()], () => nextTick(place_file_marks), { flush: "post" });
// The reading stops only when every file is closed or its own file's text changes while shown; back on its file's
// preview, its highlight is bound to the text rendered again.
watch([active_id, source, rendered], async ([id, shown_source], [last_id, last_source]) => {
  if (!reader.state.message_id) return;
  if (!id) return reader.stop();
  if (id === reading_file && id === last_id && shown_source === last_source) return reader.stop();
  await nextTick();
  if (id === reading_file && !shown_source && markdown_body.value) reader.rebind_document(markdown_body.value);
});
// Back on a readable preview without a confirmed speech key (an earlier read failed): ask again.
watch([active_id, source], () => { if (!speech_ready.value && !source.value && format.value === "markdown") check_speech(); });
// Unfolded, the text is laid out anew; the reading's highlight moves onto it.
watch(markdown_body, (root) => { if (root) { reader.rebind_document(root); nextTick(place_file_marks); } });
watch([rendered, markdown_body], () => nextTick(show_markdown_images), { flush: "post" });
watch(code_scroll, (root) => { if (root) nextTick(place_file_marks); });
onMounted(() => {
  file_preview.open = open_file;
  file_preview.open_visual = open_visual;
  window.addEventListener("message", frame_selection);
  window.addEventListener("message", local_preview_message);
  bridge.set_text_preview(open_attachment);
  bridge.set_image_viewer((files, index) => open_image_viewer(files, index, bridge.open_attachment_url, (file) => bridge.attachment_thumbnail_url(file),
    { block: (file) => bridge.attachment_cloud_block(file), save: (file) => bridge.save_attachment_to_cloud(file),
      can_load: bridge.can_cloud_open_attachment, first_hint: bridge.attachment_first_hint, is_external: bridge.attachment_url_is_external,
      load: (file) => bridge.attachment_url(file, { via_cloud: true }),
      download: bridge.attachment_preview_download_url,
      local_open: (file, action) => bridge.open_attachment_local(file.room_id, file.id, action),
      can_open_local: (file) => local_open.value && Boolean(file.room_id && file.id && !file.cloud_preview && !file.cleared_at && !attachment_expired(file)),
      local_open_blocked: (file) => bridge.is_local_open_blocked(file.file_name),
      notify: (level, message) => bridge.notify(level, message) }));
  place_float();
  measure_dock();
  window.addEventListener("resize", measure_dock);
  window.addEventListener("resize", place_float);
  // The right rail opening, closing or being resized moves the middle column's right edge without resizing the window.
  const main = document.querySelector(".channel-main");
  if (main) { content_observer = new ResizeObserver(() => place_float()); content_observer.observe(main); }
  narrow_query.addEventListener("change", track_narrow);
  window.addEventListener("resize", place_file_marks);
  document.addEventListener("selectionchange", schedule_offer);
  document.addEventListener("pointerdown", press);
  document.addEventListener("pointerup", release);
  // A touch long-press that starts a selection ends in pointercancel, not pointerup.
  document.addEventListener("pointercancel", release);
});
onBeforeUnmount(() => {
  cancel_frame_motion();
  if (file_preview.open === open_file) file_preview.open = null;
  if (file_preview.open_visual === open_visual) file_preview.open_visual = null;
  window.removeEventListener("message", frame_selection);
  window.removeEventListener("message", local_preview_message);
  for (const item of tabs.value) item.close_tree_preview?.();
  bridge.set_text_preview(null);
  bridge.set_image_viewer(null);
  window.removeEventListener("resize", measure_dock);
  publish_dock(0);
  window.removeEventListener("resize", place_float);
  content_observer?.disconnect();
  narrow_query.removeEventListener("change", track_narrow);
  head_watcher.disconnect();
  window.removeEventListener("resize", place_file_marks);
  globalThis.CSS?.highlights?.delete(MARKED_HIGHLIGHT);
  hold_selection(null);
  for (const item of tabs.value) { stop_attachment_read(item); item.request++; }
  document.removeEventListener("selectionchange", schedule_offer);
  document.removeEventListener("pointerdown", press);
  document.removeEventListener("pointerup", release);
  document.removeEventListener("pointercancel", release);
  window.clearTimeout(offer_timer);
  reader.dispose();
});
</script>

<template>
  <UModal :open="preview_visible" :title="preview_name" :description="active_path" :content="modal_content" :modal="!can_dock" :overlay="!can_dock" :transition="!can_dock"
    :ui="{ content: `project-editor${can_dock ? ' is-switchable' : ''}${docked ? ' is-docked' : ''}` }" @update:open="value => value ? (open = true) : fold()">
    <template #content>
     <div ref="frame" class="project-editor-frame" :class="{ 'is-docked': docked }" :style="{ '--file-device-pixel': `${1 / device_ratio}px` }" :data-preview-room="tab?.room_id" @touchstart.passive="preview_touch_start" @touchmove="preview_touch_move"
       @touchend="preview_touch_end" @touchcancel="cancel_touch">
      <Teleport to="body">
        <div v-if="fold_corner" class="file-fold-corner" :class="{ 'is-active': fold_corner.active }"
          :style="{ width: FOLD_CORNER_RADIUS + 'px', height: FOLD_CORNER_RADIUS + 'px',
            right: fold_corner.right_inset + 'px', bottom: fold_corner.bottom_inset + 'px',
            '--fold-snap': fold_corner.blend }" aria-hidden="true">
          <UIcon :name="fold_corner.active ? 'i-lucide-check' : 'i-lucide-arrow-down-right'" />
          <span>{{ fold_corner.active ? t('松手最小化') : t('拖到此处最小化') }}</span>
        </div>
      </Teleport>
      <div v-if="docked" class="file-dock-resizer" role="separator" tabindex="0" aria-orientation="vertical" :aria-label="t('调整文件预览宽度')" :aria-valuemin="DOCK_MIN" :aria-valuemax="dock_max" :aria-valuenow="dock_width"
        :title="t('拖动调整文件预览宽度，也可使用左右方向键')" @pointerdown="dock_press" @pointermove="dock_move" @pointerup="dock_release" @pointercancel="dock_release" @keydown="dock_key"></div>
      <div ref="head_element" class="project-editor-head" :class="{ 'is-tight': tight_head && !folded_actions }">
        <div class="project-editor-tablist" role="tablist" :aria-label="t('已打开的文件')">
          <div v-for="item in shown_tabs" :key="item.id" class="project-editor-tab" :class="{ 'is-active': item.id === active_id }" :title="item.path">
            <button type="button" role="tab" class="project-editor-tab-name" :aria-selected="item.id === active_id" @click="activate(item.id)">
              <UIcon :name="file_type(tab_name(item))[1]" class="project-file-icon" :class="file_type(tab_name(item))[2]" /><span>{{ tab_name(item) }}</span>
            </button>
            <button type="button" class="project-editor-tab-close" :aria-label="t('关闭 {value1}', { value1: tab_name(item) })" :title="t('关闭')" @click="close_tab(item.id)"><UIcon name="i-lucide-x" /></button>
          </div>
        </div>
        <div v-if="!folded_actions" class="project-editor-file-actions">
          <span v-if="can_edit" class="project-editor-tool">
            <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="sm" :title="t('编辑')" :aria-label="t('编辑此文件')" :loading="tab?.starting_edit" :disabled="tab?.starting_edit" @click="start_edit" />
          </span>
          <span v-if="can_open_html" class="project-editor-tool">
            <UButton icon="i-lucide-external-link" color="neutral" variant="ghost" size="sm" :title="t('在新标签页打开')" :aria-label="t('在新标签页打开')" @click="open_html_tab" />
          </span>
          <span v-if="can_read && reader.state.reading" class="project-editor-tool">
            <UButton icon="i-lucide-square" color="neutral" variant="soft" size="sm" :title="t('停止朗读')" :aria-label="t('停止朗读')" @click="reader.stop()" />
          </span>
          <div v-if="can_render && preview?.text != null" class="project-editor-modes" role="group" :aria-label="t('显示方式')">
            <button type="button" :aria-pressed="!source" :title="t('预览')" @click="source = false"><UIcon name="i-lucide-eye" class="project-mode-icon" /><span>{{ t('预览') }}</span></button>
            <button type="button" :aria-pressed="source" :title="t('源码')" @click="source = true"><UIcon name="i-lucide-code-xml" class="project-mode-icon" /><span>{{ t('源码') }}</span></button>
          </div>
          <span v-if="has_primary_view_action" class="project-editor-sep" aria-hidden="true"></span>
          <span v-if="expiry" class="project-editor-expiry" :class="`is-${expiry.tone}`" :title="tab.attachment.expires_at"><UIcon name="i-lucide-clock" />{{ expiry.text }}</span>
          <span v-if="cloud_block !== null" class="project-editor-tool" :title="cloud_block || undefined">
            <UButton icon="i-lucide-cloud-upload" color="neutral" variant="ghost" size="sm" :title="cloud_block ? undefined : t('转存到云盘')" :aria-label="t('转存到云盘')" :disabled="Boolean(cloud_block)" @click="save_current_to_cloud" />
          </span>
          <span class="project-editor-tool" :title="download_block || undefined">
            <UButton icon="i-lucide-download" color="neutral" variant="ghost" size="sm" :title="download_block ? undefined : t('下载')" :aria-label="t('下载')" :aria-description="download_block || undefined" :disabled="!tab || Boolean(download_block)" @click="download_current_file" />
          </span>
        </div>
        <div class="project-editor-window-actions">
          <span class="project-editor-tool" :title="active_more_menu.length ? t('更多操作') : t('当前预览方式不支持此操作')">
            <UDropdownMenu :items="active_more_menu" :disabled="!active_more_menu.length" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }"><UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" size="sm" :aria-label="t('更多操作')" :title="active_more_menu.length ? t('更多操作') : t('当前预览方式不支持此操作')" :disabled="!active_more_menu.length" :loading="folded_actions ? (tab?.starting_edit || tab?.loading_original) : Boolean(tab?.loading_original)" /></UDropdownMenu>
          </span>
          <span v-if="!narrow" class="project-editor-sep" aria-hidden="true"></span>
          <UButton v-if="can_dock" :icon="docked ? 'i-lucide-picture-in-picture-2' : 'i-lucide-panel-right'" color="neutral" variant="ghost" size="sm" :title="docked ? t('切换为悬浮窗口') : t('切换为右侧分屏')" :aria-label="docked ? t('切换为悬浮窗口') : t('切换为右侧分屏')" @click="toggle_dock" />
          <UButton :icon="narrow ? 'i-lucide-chevron-down' : 'i-lucide-minus'" color="neutral" variant="ghost" size="sm" :title="t('收起到屏幕边缘（手机上也可下拉收起）')" :aria-label="t('收起预览')" @click="fold" />
          <UButton v-if="!narrow" icon="i-lucide-x" color="neutral" variant="ghost" size="sm" :title="shown_tabs.length > 1 ? t('关闭全部文件') : t('关闭预览')" :aria-label="shown_tabs.length > 1 ? t('关闭全部文件') : t('关闭预览')" @click="close_all" />
        </div>
        <nav ref="crumbs_nav" class="project-editor-breadcrumbs" :title="preview_full_path || undefined" :aria-label="t('文件位置')">
          <template v-for="(part, index) in preview_crumbs" :key="part.path">
            <UIcon v-if="index" name="i-lucide-chevron-right" class="project-crumb-separator" />
            <span v-if="index < preview_crumbs.length - 1 && themed_html">{{ part.name }}</span>
            <button v-else-if="index < preview_crumbs.length - 1" type="button" :title="t('在列表中打开此文件夹')" @click="reveal_folder(part.path)">{{ part.name }}</button>
            <span v-else :class="{ 'project-crumb-file': !(tab?.attachment && preview_full_path) }"><UIcon :name="preview_type[1]" class="project-file-icon" :class="preview_type[2]" />{{ part.name }}</span>
          </template>
        </nav>
      </div>
      <div v-if="tab?.edit" class="project-editor-banner is-editing">
        <UIcon name="i-lucide-pencil" /><span class="project-editor-banner-text">{{ t('正在编辑') }}</span>
        <UButton :label="t('保存')" size="xs" :loading="tab.edit.saving" @click="save_edit" />
        <UButton :label="t('放弃修改')" color="neutral" variant="ghost" size="xs" :disabled="tab.edit.saving" @click="cancel_edit" />
      </div>
      <div v-else-if="remote_multi" class="project-editor-banner project-resource-notice">
        <UIcon name="i-lucide-info" />
        <span class="project-editor-banner-text">{{ tab?.page_error || multi_page_notice() }}<template v-if="preview?.truncated">
          <br>{{ t('文件较大，仅显示前 {value1}（共 {value2}）', { value1: file_size(preview.limit), value2: file_size(preview.size) }) }}
        </template></span>
        <div class="project-page-banner-actions">
          <UButton class="project-page-deploy" icon="i-lucide-rocket" :label="t('部署为网站')" variant="soft" size="xs" @click="deploy_preview" />
        </div>
      </div>
      <div v-else-if="tab?.page?.cookie_blocked" class="project-editor-banner project-resource-notice">
        <UIcon name="i-lucide-info" />
        <span class="project-editor-banner-text">{{ tab.page_error }}</span>
        <div class="project-page-banner-actions"><UButton :label="t('在新标签页打开')" variant="soft" size="xs" @click="open_html_tab" /></div>
      </div>
      <p v-else-if="html_notice && (!source || (format === 'html' && tab?.page_error))" class="project-editor-banner project-resource-notice" :title="html_notice">
        <UIcon name="i-lucide-info" /><span class="project-editor-banner-text">{{ html_notice }}</span>
      </p>
      <p v-else-if="preview?.truncated && !awaiting_page && !(format === 'html' && tab?.page && !source) && !(media_kind && !source) && !office_kind" class="project-editor-banner"><UIcon name="i-lucide-info" />{{ t('文件较大，仅显示前 {value1}（共 {value2}）', { value1: file_size(preview.limit), value2: file_size(preview.size) }) }}<template v-if="format === 'html' && !tab?.page && !source">{{ t('，HTML 不渲染不完整的内容') }}</template></p>

      <div ref="editor_body" class="project-editor-body" :style="{ '--file-font-scale': font_scale }">
        <PreviewLoading v-if="html_loading" :key="tab.id" class="project-html-loading" :cloud="html_loading.cloud" :label="html_loading.label" />
        <iframe v-if="page_url && !source && !tab?.page?.tree_opening" ref="html_frame" class="project-html-preview" :class="{ 'is-drawing': html_frame_waiting }"
          :key="page_url" allow="fullscreen" referrerpolicy="no-referrer" :src="preview_frame_url()" :title="t('HTML 文件预览')" @load="html_frame_loaded"></iframe>
        <MediaViewer v-else-if="media_kind === 'image' && !source" key="image-preview" kind="image" :url="tab.media?.url || ''" :name="preview_name"
          :request="tab.request" :read-error="tab.media_error || tab.error" :progress="tab.media_progress" :retry-read="() => load(tab)"
          :save-original="tab.media?.preview ? download_current_file : null" :cloud-load="can_cloud_load_tab ? load_tab_via_cloud : null"
          :cloud-loading="Boolean(tab.loading_cloud || tab.loaded_via_cloud)" :active="preview_visible"
          :gallery="image_gallery" :gallery-preview="preview_neighbor" :gallery-select="select_image" @status="attachment_preview_status" />
        <template v-else-if="html_loading && !html_loading.drawing"></template>
        <PreviewLoading v-else-if="tab?.loading && !preview" :cloud="Boolean(tab?.loading_cloud)" :label="file_loading_label" />
        <div v-else-if="tab?.error && !preview" class="project-editor-state">
          <UIcon name="i-lucide-circle-alert" />
          <p>{{ tab.error }}</p>
          <div class="project-editor-state-actions">
            <UButton :label="t('重试')" color="neutral" variant="outline" class="pb-action" size="sm" @click="load(tab)" />
            <UButton v-if="can_cloud_load_tab" :label="t('通过云盘打开')" color="neutral" variant="outline" class="pb-action" size="sm" @click="load_tab_via_cloud" />
          </div>
        </div>
        <template v-else-if="media_kind && !source">
          <div v-if="tab.media_error" class="project-editor-state"><UIcon name="i-lucide-circle-alert" /><p>{{ tab.media_error }}</p><UButton :label="t('重试')" color="neutral" variant="outline" class="pb-action" size="sm" @click="load(tab)" /></div>
          <ModelViewer v-else-if="media_kind === 'model' && tab.media" :key="tab.media.url" :url="tab.media.url" />
          <MediaViewer v-else-if="tab.media" :key="tab.id + ':' + tab.request" :kind="media_kind" :url="tab.media.url" :name="preview_name" :save-original="tab.media.preview ? download_current_file : null"
            :cloud-load="can_cloud_load_tab ? load_tab_via_cloud : null" :cloud-loading="Boolean(tab.loaded_via_cloud)" @status="attachment_preview_status" />
          <PreviewLoading v-else :label="tab.media_progress ? t('正在经电脑读取… {value1}%', { value1: Math.round(tab.media_progress * 100) }) : t('正在打开…')" :progress="tab.media_progress || 0" />
        </template>
        <template v-else-if="office_kind">
          <div v-if="tab.media_error" class="project-editor-state"><UIcon name="i-lucide-circle-alert" /><p>{{ tab.media_error }}</p><UButton :label="t('重试')" color="neutral" variant="outline" class="pb-action" size="sm" @click="load(tab)" /></div>
          <OfficeViewer v-else-if="tab.media" :key="tab.id + ':' + tab.request" :kind="office_kind" :url="tab.media.url" :range="tab.media.range || null" :relay-fallback="tab.media.relay_fallback || null" :cloud-load="can_cloud_load_tab ? load_tab_via_cloud : null" :cloud-loading="Boolean(tab.loaded_via_cloud)" :retry="tab.attachment && !tab.archive ? () => load(tab) : null" :scale="font_scale" @status="attachment_preview_status" />
          <PreviewLoading v-else :label="tab.media_progress ? t('正在经电脑读取… {value1}%', { value1: Math.round(tab.media_progress * 100) }) : t('正在打开…')" :progress="tab.media_progress || 0" />
        </template>
        <template v-else-if="document_kind === 'zip'">
          <div v-if="tab.media_error" class="project-editor-state"><UIcon name="i-lucide-circle-alert" /><p>{{ tab.media_error }}</p><UButton :label="t('重试')" color="neutral" variant="outline" class="pb-action" size="sm" @click="load(tab)" /></div>
          <ZipViewer v-else-if="tab.zip_entries || tab.media" :entries="tab.zip_entries" :url="tab.media?.url" :name="preview_name" @open="open_archive_entry" />
          <PreviewLoading v-else :label="tab.media_progress ? t('正在经电脑读取… {value1}%', { value1: Math.round(tab.media_progress * 100) }) : t('正在打开…')" :progress="tab.media_progress || 0" />
        </template>
        <div v-else-if="preview?.text === null" class="project-editor-state"><UIcon :name="preview_type[1]" /><p>{{ preview.reason || t('这个格式只能下载后用本机软件打开') }}</p></div>
        <textarea v-else-if="tab?.edit" v-model="tab.edit.text" class="project-code-editor" spellcheck="false" :aria-label="t('文件内容')" @keydown.ctrl.s.prevent="save_edit" @keydown.meta.s.prevent="save_edit"></textarea>
        <div v-else-if="showing_source && wrap" ref="code_scroll" class="project-code is-wrapped" tabindex="0" @scroll.passive="schedule_offer" @click="open_mark_at" :aria-label="t('文件内容')" :style="{ '--digits': String(line_count).length }">
          <div v-for="(line, index) in lines" :key="index" class="project-code-row" :data-line="index + 1"><span class="project-code-number" aria-hidden="true">{{ index + 1 }}</span><span class="project-code-line">{{ line }}</span></div>
          <button v-for="mark in file_marks" :key="mark.id" type="button" class="excerpt-mark" :style="{ left: `${mark.left}px`, top: `${mark.top}px` }" :title="t('注释 {value1}：点击修改批注', { value1: mark.number })" :aria-label="t('修改注释 {value1} 的批注', { value1: mark.number })" @click="open_mark(mark.id)">{{ mark.number }}</button>
        </div>
        <div v-else-if="showing_source" ref="code_scroll" v-keep-reading class="project-code" tabindex="0" @scroll.passive="schedule_offer" @click="open_mark_at" :aria-label="t('文件内容')">
          <pre class="project-code-gutter" aria-hidden="true">{{ gutter }}</pre>
          <pre class="project-code-text"><code ref="code_text">{{ preview.text }}</code></pre>
          <button v-for="mark in file_marks" :key="mark.id" type="button" class="excerpt-mark" :style="{ left: `${mark.left}px`, top: `${mark.top}px` }" :title="t('注释 {value1}：点击修改批注', { value1: mark.number })" :aria-label="t('修改注释 {value1} 的批注', { value1: mark.number })" @click="open_mark(mark.id)">{{ mark.number }}</button>
        </div>
        <div v-else-if="preview && format === 'table'" class="project-table-scroll" tabindex="0" :aria-label="t('表格内容')">
          <p v-if="table.cut" class="project-table-note">{{ t('只显示前 {value1} 行，完整内容见源码。', { value1: table.rows.length }) }}</p>
          <table class="project-table"><tbody>
            <tr v-for="(row, index) in table.rows" :key="index" :class="{ 'is-head': index === 0 }"><td class="project-table-number">{{ index + 1 }}</td><td v-for="(cell, column) in row" :key="column">{{ cell }}</td></tr>
          </tbody></table>
        </div>
        <div v-else-if="preview && format === 'subtitle'" class="project-table-scroll" tabindex="0" :aria-label="t('字幕时间轴')">
          <p v-if="!cues.length" class="project-table-note">{{ t('没有识别出字幕条目，请切换到源码查看。') }}</p>
          <table v-else class="project-table is-subtitle"><thead><tr><th>#</th><th>{{ t('开始') }}</th><th>{{ t('结束') }}</th><th>{{ t('内容') }}</th></tr></thead><tbody>
            <tr v-for="(cue, index) in cues" :key="index"><td class="project-table-number">{{ index + 1 }}</td><td>{{ cue.start }}</td><td>{{ cue.end }}</td><td class="is-text">{{ cue.text }}</td></tr>
          </tbody></table>
        </div>
        <iframe v-else-if="preview && format === 'html' && can_render" ref="html_frame" class="project-html-preview"
          :class="{ 'is-themed-attachment': themed_html, 'is-drawing': !frame_ready }"
          :key="RELAY_FRAME ? html_preview : tab.id" :sandbox="tab.visual ? INLINE_VISUAL_SANDBOX : HTML_SANDBOX" referrerpolicy="no-referrer" :src="RELAY_FRAME || undefined" :srcdoc="RELAY_FRAME ? undefined : html_preview" :title="t('HTML 文件预览')" @load="html_frame_loaded"></iframe>
        <div v-else-if="preview" ref="markdown_scroll" v-keep-reading class="project-markdown-scroll" tabindex="0" @scroll.passive="schedule_offer" @scroll.capture.passive="follow_inner_scroll" @click="open_mark_at"
          @wheel.passive="stop_following" @touchmove.passive="stop_following" @keydown="stop_following" @pointerdown="stop_following"><div ref="markdown_body" class="markdown-body project-markdown-preview" @click="open_markdown_image" v-html="rendered"></div>
          <button v-for="mark in file_marks" :key="mark.id" type="button" class="excerpt-mark" :style="{ left: `${mark.left}px`, top: `${mark.top}px` }" :title="t('注释 {value1}：点击修改批注', { value1: mark.number })" :aria-label="t('修改注释 {value1} 的批注', { value1: mark.number })" @click="open_mark(mark.id)">{{ mark.number }}</button></div>
        <ExcerptEditCard v-if="mark_editing" :key="mark_editing.excerpt.id" class="file-selection-offer file-comment" :class="{ 'is-docked': mark_editing.touch }" :comment="mark_editing.excerpt.comment" :style="mark_editing.touch ? {} : { left: `${mark_editing.left}px`, top: `${mark_editing.top}px` }"
          @save="save_mark" @cancel="close_mark" @remove="remove_mark" />

        <div v-if="offer && !offer.touch" class="file-selection-offer file-offer-marks" :style="{ left: `${offer.left}px`, top: `${offer.top}px` }">
          <button type="button" class="channel-listen-mark" :title="t('把选中的文字作为注释添加到对话')" @mousedown.prevent @click="start_comment"><UIcon name="i-lucide-message-square-quote" />{{ t('添加到对话') }}</button>
          <button v-if="can_read" type="button" class="channel-listen-mark" :title="t('从选中处开始朗读')" :aria-label="t('从选中处开始朗读')" @mousedown.prevent @click="listen_from_selection"><UIcon name="i-lucide-headphones" />{{ t('听当前') }}</button>
        </div>
        <form v-if="commenting" v-float-box class="file-selection-offer selection-comment file-comment" :class="{ 'is-docked': commenting.touch }"
          :style="commenting.touch ? {} : { left: `${commenting.left}px`, top: `${commenting.top}px` }" @submit.prevent="add_excerpt">
          <textarea ref="comment_input" v-model="comment" rows="1" :placeholder="t('添加批注（可选）')" :aria-label="t('注释的批注（可选）')" enterkeyhint="send" @keydown="comment_keydown"></textarea>
          <div class="selection-comment-actions">
            <button type="button" class="selection-comment-cancel" :aria-label="t('取消添加')" :title="t('取消')" @click="cancel_comment"><UIcon name="i-lucide-x" /></button>
            <button type="submit" class="selection-comment-send channel-primary-button channel-round-button channel-send" :aria-label="t('添加到对话')" :title="t('添加到对话（Enter）')"><UIcon name="i-lucide-arrow-up" /></button>
          </div>
        </form>
        <div v-if="(offer?.touch && !commenting) || reader.state.message_id" class="file-listen-dock">
          <button v-if="offer?.touch" type="button" class="channel-listen-pill file-selection-offer" @mousedown.prevent @click="start_comment"><UIcon name="i-lucide-message-square-quote" />{{ t('添加到对话') }}</button>
          <button v-if="offer?.touch && can_read" type="button" class="channel-listen-pill file-selection-offer" :aria-label="t('从选中处开始朗读')" @mousedown.prevent @click="listen_from_selection"><UIcon name="i-lucide-headphones" />{{ t('听当前') }}</button>
          <span v-if="reader.state.message_id && reader.state.loading" class="channel-listen-pill" role="status"><UIcon name="i-lucide-loader-circle" class="animate-spin" />{{ t('加载中') }}</span>
          <button v-else-if="reader.state.message_id" type="button" class="channel-listen-pill" :class="{ 'is-on': reader.state.following }" :aria-pressed="reader.state.following"
            :title="reader.state.following ? t('手动滚动即取消跟随') : t('页面跟随朗读位置滚动')" @click="reader.state.following ? (reader.state.following = false) : reader.follow()"><UIcon name="i-lucide-locate-fixed" />{{ reader.state.following ? t('跟随中') : t('跟随') }}</button>
          <button v-if="reader.state.reading" type="button" class="channel-listen-pill" :aria-label="t('停止朗读')" @click="reader.stop()"><UIcon name="i-lucide-square" />{{ t('停止') }}</button>
        </div>
      </div>

      <footer class="project-editor-status">
        <span v-if="preview?.modified_at" class="project-editor-modified" :title="preview.modified_at">{{ t('修改于 {value1}', { value1: modified_time(preview.modified_at) }) }}</span>
        <span class="project-editor-status-spacer"></span>
        <template v-if="preview?.text != null">
          <span>{{ t('{value1} 行', { value1: line_count }) }}</span><span class="project-editor-encoding">{{ encoding_label }}</span>
        </template>
        <span v-if="preview">{{ file_size(preview.size) }}</span>
        <span v-if="image_gallery?.count > 1">{{ image_gallery.index + 1 }}/{{ image_gallery.count }}</span>
        <span>{{ tab?.media?.preview ? t('缩小图') : preview_type[0] }}</span>
      </footer>
     </div>
    </template>
  </UModal>

  <!-- Folded: a floating button on a screen edge, over every channel and room, until the files are closed. -->
  <Teleport to="body">
    <div v-if="shown_tabs.length && !open" class="file-float" :data-preview-room="tab?.room_id" :class="{ 'is-right': float_side === 'right' && !float_drag_place, 'is-dragging': float_drag_place }" :style="float_style"
      @pointerdown="float_press" @pointermove="float_move" @pointerup="float_release" @pointercancel="float_release" @click.capture="float_click">
      <button type="button" class="file-float-open" :title="shown_tabs.length > 1 ? t('回到文件预览（{value1} 个文件）', { value1: shown_tabs.length }) : t('回到文件预览：{value1}', { value1: preview_name })" @click="unfold">
        <UIcon :name="preview_type[1]" class="project-file-icon" :class="preview_type[2]" /><span class="file-float-name">{{ preview_name }}</span>
        <span v-if="shown_tabs.length > 1" class="file-float-count">{{ shown_tabs.length }}</span>
      </button>
      <button type="button" class="file-float-close" :aria-label="t('关闭全部文件预览')" :title="t('关闭')" @click="close_all"><UIcon name="i-lucide-x" /></button>
    </div>
  </Teleport>
</template>

<style scoped>
/* Preview: a VS Code editor group — tab strip, breadcrumbs, gutter + text, status bar. */
/* Centered by margins, not the modal's -50% translate, which lands on half pixels and blurs the text. */
:global(.project-editor) { display: flex; flex-direction: column; width: min(1120px, calc(100vw - 48px)); max-width: none; height: calc(100dvh - 64px); max-height: none; overflow: visible;
  inset: 0; margin: auto; --tw-translate-x: 0 !important; --tw-translate-y: 0 !important;
  padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
/* The window itself, moved and scaled as a whole when it folds into the floating button or is pulled down. */
.project-editor-frame { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: hidden; border: 1px solid var(--ui-border-accented); border-radius: 10px;
  background: var(--ui-bg); box-shadow: 0 24px 80px #0000008c; }
@media (min-width: 641px) {
  .project-editor-frame:not(.is-docked) { position: relative; --file-centered-left: max(24px, calc(50vw - 560px));
    left: calc(round(nearest, var(--file-centered-left), var(--file-device-pixel)) - var(--file-centered-left));
    top: calc(round(nearest, 32px, var(--file-device-pixel)) - 32px); }
}
/* Split pane: the full height of the window's right side, joined to the messages by a line that can be dragged. */
:global(.project-editor.is-docked) { inset: 0 0 0 auto; width: var(--file-dock-width); height: 100dvh; margin: 0; }
.project-editor-frame.is-docked { position: relative; border-width: 0 0 0 1px; border-color: var(--ui-border); border-radius: 0; box-shadow: none; }
.file-dock-resizer { position: absolute; inset: 0 auto 0 0; z-index: 6; width: 6px; cursor: col-resize; touch-action: none; transition: background .12s; }
.file-dock-resizer:hover, .file-dock-resizer:active, .file-dock-resizer:focus-visible { outline: none; background: var(--ui-primary); }
/* Head: tabs, the file's actions and the window's on one row, breadcrumbs under them; narrow screens fold the file's
   actions into a "..." menu beside the window buttons. */
.project-editor-head { display: grid; flex-shrink: 0; grid-template-columns: minmax(0, 1fr) auto auto; grid-template-rows: 38px 26px;
  grid-template-areas: "tabs file window" "crumbs crumbs crumbs"; }
.project-editor-head > :is(.project-editor-tablist, .project-editor-file-actions, .project-editor-window-actions) { background: var(--ui-bg-elevated); border-bottom: 1px solid var(--ui-border); }
.project-editor-head.is-tight { grid-template-rows: 38px minmax(30px, auto); grid-template-areas: "tabs tabs window" "crumbs file file"; }
.project-editor-head.is-tight > .project-editor-file-actions { justify-content: flex-end; padding-right: 6px; border-left: 0; background: transparent; border-bottom: 0; }
.project-editor-tablist { grid-area: tabs; display: flex; min-width: 0; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: none; }
.project-editor-tab { position: relative; display: flex; align-items: center; flex-shrink: 0; max-width: 240px; font-size: 13px; color: var(--ui-text-muted); border-right: 1px solid var(--ui-border); }
.project-editor-tab.is-active { background: var(--ui-bg); color: var(--ui-text-highlighted); }
.project-editor-tab.is-active::before { content: ""; position: absolute; inset: 0 0 auto; height: 2px; background: var(--ui-primary); }
.project-editor-tab.is-active::after { content: ""; position: absolute; inset: auto 0 -1px; height: 1px; background: var(--ui-bg); }
.project-editor-tab-name { display: flex; align-items: center; gap: 8px; min-width: 0; height: 100%; padding: 0 4px 0 14px; cursor: pointer; }
.project-editor-tab-name > span:last-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.project-editor-tab-close { display: grid; place-items: center; width: 20px; height: 20px; margin-right: 8px; border-radius: 4px; color: var(--ui-text-dimmed); cursor: pointer; opacity: 0; }
.project-editor-tab-close > span { width: 14px; height: 14px; }
.project-editor-tab:is(.is-active, :hover, :focus-within) .project-editor-tab-close { opacity: 1; }
.project-editor-tab-close:hover { background: var(--ui-bg-accented); color: var(--ui-text); }
.project-editor-file-actions, .project-editor-window-actions { display: flex; align-items: center; gap: 4px; }
.project-editor-tool { display: inline-flex; flex-shrink: 0; }
.project-editor-sep { width: 1px; height: 16px; margin: 0 2px; background: var(--ui-border); flex-shrink: 0; }
.project-editor-file-actions { grid-area: file; padding-left: 6px; border-left: 1px solid var(--ui-border); }
.project-editor-file-actions:empty { display: none; }
.project-editor-window-actions { grid-area: window; padding: 0 6px; }
.project-editor-file-actions:empty + .project-editor-window-actions { border-left: 1px solid var(--ui-border); }
.project-editor-modes { display: flex; padding: 2px; border-radius: 6px; background: var(--ui-bg-accented); }
.project-editor-expiry { display: inline-flex; flex-shrink: 0; gap: 4px; align-items: center; margin-right: 4px; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.project-editor-expiry.is-today { color: var(--ui-warning); }
.project-editor-modes button { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border-radius: 4px; font-size: 12px; color: var(--ui-text-muted); cursor: pointer; }
.project-mode-icon { flex-shrink: 0; width: 14px; height: 14px; }
.project-editor-modes button:hover { color: var(--ui-text); }
.project-editor-modes button:disabled { opacity: .45; cursor: default; }
.project-editor-modes button[aria-pressed="true"] { background: var(--ui-bg); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px #0000003d; }
.project-editor-breadcrumbs { grid-area: crumbs; display: flex; flex-wrap: nowrap; align-items: center; gap: 2px; min-width: 0; padding: 0 14px; overflow-x: auto; scrollbar-width: none; font-size: 12px; color: var(--ui-text-muted); }
.project-editor-breadcrumbs > * { flex-shrink: 0; }
.project-editor-breadcrumbs button { padding: 1px 4px; border-radius: 4px; white-space: nowrap; cursor: pointer; }
.project-editor-breadcrumbs button:hover { background: var(--ui-bg-accented); color: var(--ui-text); }
.project-editor-breadcrumbs > span:not(.project-crumb-separator) { display: inline-flex; align-items: center; gap: 5px; padding: 1px 4px; white-space: nowrap; color: var(--ui-text); }
.project-editor-breadcrumbs .project-file-icon { width: 14px; height: 14px; }
.project-editor-banner { display: flex; align-items: center; gap: 8px; flex-shrink: 0; margin: 0; padding: 6px 14px; font-size: 12px; color: var(--ui-text-muted);
  background: color-mix(in srgb, var(--ui-primary) 9%, transparent); border-block: 1px solid color-mix(in srgb, var(--ui-primary) 22%, transparent); }
.project-editor-banner > span { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-primary); }
.project-editor-banner > .project-editor-banner-text { flex: 1; width: auto; height: auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: inherit; }
.project-editor-body { position: relative; flex: 1; min-height: 0; display: flex; border-top: 1px solid var(--ui-border); }
.project-editor-state { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; font-size: 13px; color: var(--ui-text-muted); }
.project-editor-state > span:first-child { width: 28px; height: 28px; color: var(--ui-text-dimmed); }
.project-editor-state p { margin: 0; max-width: 480px; }
.project-editor-state-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
.project-code { position: relative; display: flex; flex: 1; align-items: flex-start; min-width: 0; overflow: auto; tab-size: 4;
  font: calc(13px * var(--file-font-scale, 1))/20px ui-monospace, "Cascadia Code", Consolas, monospace;
  line-height: round(calc(20px * var(--file-font-scale, 1)), 1px); }
.project-code:focus-visible, .project-markdown-scroll:focus-visible { outline: none; }
.project-code pre { margin: 0; padding: 10px 0 24px; white-space: pre; font: inherit; }
.project-code-gutter { position: sticky; left: 0; z-index: 1; flex-shrink: 0; min-width: 52px; padding-inline: 16px 14px !important; text-align: right; color: var(--ui-text-dimmed); background: var(--ui-bg); user-select: none; }
.project-code-text { flex: 1; padding-right: 32px !important; color: var(--ui-text); }
.project-code-editor { display: block; width: 100%; height: 100%; padding: 12px 16px; border: 0; outline: none; resize: none; background: transparent; color: var(--ui-text);
  font: calc(13px * var(--file-font-scale, 1)) / 21px ui-monospace, Consolas, monospace;
  line-height: round(calc(20.8px * var(--file-font-scale, 1)), 1px); tab-size: 4; white-space: pre; overflow: auto; }
.project-resource-notice > .project-editor-banner-text { white-space: normal; overflow-wrap: anywhere; }
.project-page-banner-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex-shrink: 0; }
.project-page-deploy { flex-shrink: 0; }
.project-editor-banner.is-editing { gap: 8px; }
/* Wrapped: one row per source line keeps each number level with the first visual row of its line. */
.project-code.is-wrapped { display: block; padding: 10px 0 24px; }
.project-code-row { display: flex; }
.project-code-number { flex-shrink: 0; box-sizing: content-box; width: calc(var(--digits) * 1ch); min-width: 2ch; padding: 0 14px 0 16px; text-align: right; color: var(--ui-text-dimmed); user-select: none; }
.project-code-line { flex: 1; min-width: 0; padding-right: 20px; color: var(--ui-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.project-markdown-scroll { position: relative; flex: 1; min-width: 0; overflow: auto; }
/* Positioned and isolated so the read-aloud highlight layer sits under the text, as in a message card. */
.project-markdown-preview { position: relative; isolation: isolate; max-width: 860px; margin: 0 auto; padding: 28px 40px 48px; overflow-wrap: anywhere;
  font-size: calc(15px * var(--file-font-scale, 1)); line-height: 27px; line-height: round(calc(27px * var(--file-font-scale, 1)), 1px); }
/* Selection offers and read-aloud controls stay inside the dialog: under the selection with a pointer, in a bottom dock otherwise. */
.file-offer-marks { position: absolute; z-index: 4; display: flex; gap: 6px; }
.file-offer-marks .channel-listen-mark { position: static; }
/* The shared comment box (channel.css), placed inside the dialog instead of on the page. */
.file-comment { position: absolute; z-index: 4; max-width: calc(100% - 16px); }
.file-comment.is-docked { inset: auto 0 0; max-width: none; padding-bottom: calc(var(--keyboard-inset, 0px) + 12px); }
.file-listen-dock { position: absolute; inset: auto 0 12px; z-index: 3; display: flex; justify-content: center; gap: 8px; pointer-events: none; }
.project-html-loading { position: absolute; inset: 0; pointer-events: none; }
.project-html-preview { display: block; flex: 1; width: 100%; min-width: 0; border: 0; background: white; }
/* Keep the rendering viewport at its final size without showing its blank first paint. */
.project-html-preview.is-drawing { visibility: hidden; }
.project-html-preview.is-themed-attachment { box-sizing: border-box; padding: 16px 20px; background: var(--ui-bg-elevated); }
.project-editor-status { display: flex; align-items: center; gap: 16px; flex-shrink: 0; height: 26px; padding: 0 14px; font-size: 11.5px; color: var(--ui-text-muted);
  background: var(--ui-bg-elevated); border-top: 1px solid var(--ui-border); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; }
.project-editor-status-spacer { flex: 1; }

/* Folded window: stuck to the screen's right edge by default, below the room header, like a mini-program's floating window. */
/* The corner a swipe can fold the window into; drawn above the window, never taking a touch. */
.file-fold-corner { position: fixed; z-index: 80; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 35px max(12px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(32px, env(safe-area-inset-left));
  border-top-left-radius: 100%; color: light-dark(#505050, #bcbcbc);
  background: color-mix(in srgb, light-dark(#d0d0d0, #3b3b3b) calc(var(--fold-snap) * 100%), light-dark(#e8e8e8, #242424));
  font-size: 12px; pointer-events: none; transform-origin: 100% 100%;
  transform: scale(calc(1 + .14 * var(--fold-snap))); }
.file-fold-corner > span:first-child { width: 24px; height: 24px; color: light-dark(#262626, #f2f2f2); }
.file-fold-corner > span:last-child { text-align: center; }
.file-fold-corner.is-active { color: light-dark(#262626, #f2f2f2); font-weight: 700; }
/* No z-index: dialogs mount on body after it, so their overlay dims and blurs it like the rest of the page. */
.file-float { position: fixed; display: flex; align-items: center; height: 40px; padding: 0 4px 0 12px; border: 1px solid var(--ui-border-accented);
  border-left: 0; border-radius: 0 999px 999px 0; background: var(--ui-bg-elevated); box-shadow: 0 6px 20px #0006; animation: file-float-in .2s ease-out;
  touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
@keyframes file-float-in { from { opacity: 0; transform: translateX(-12px); } }
.file-float.is-right { border-left: 1px solid var(--ui-border-accented); border-right: 0; border-radius: 999px 0 0 999px; animation-name: file-float-in-right; }
.file-float.is-dragging { border: 1px solid var(--ui-border-accented); border-radius: 999px; animation: none; cursor: grabbing; }
@keyframes file-float-in-right { from { opacity: 0; transform: translateX(12px); } }
.file-float-open { display: flex; align-items: center; gap: 7px; height: 100%; max-width: 200px; font-size: 13px; color: var(--ui-text-highlighted); cursor: pointer; }
.file-float-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.file-float-count { flex-shrink: 0; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--ui-primary); color: var(--ui-bg); font-size: 11px; line-height: 18px; text-align: center; }
.file-float-close { display: grid; place-items: center; width: 26px; height: 26px; margin-left: 2px; border-radius: 50%; color: var(--ui-text-dimmed); cursor: pointer; }
.file-float-close > span { width: 14px; height: 14px; }
.file-float-close:hover { background: var(--ui-bg-accented); color: var(--ui-text); }

@media (max-width: 640px) {
  :global(.project-editor) { width: 100vw; height: 100dvh; }
  .project-editor-frame { border: 0; border-radius: 0; }
  .project-editor-tab-name { padding-left: 10px; }
  /* The tabs get the whole first row (user 2026-11-20, #6131): the "..." menu and fold button sit at the right of the
     breadcrumbs, which seldom fill their row. The file's actions live in that menu. */
  .project-editor-head { grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: 42px 40px; grid-template-areas: "tabs tabs" "crumbs window"; }
  .project-editor-head > .project-editor-window-actions { background: transparent; border-bottom: 0; }
  .project-editor-window-actions { gap: 4px; padding: 0 4px; border-left: 0 !important; }
  /* 40px touch targets; the file name is already on its tab, so the breadcrumbs end at its folder. */
  .project-editor-window-actions > button, .project-editor-window-actions > .project-editor-tool > button { justify-content: center; width: 40px; height: 40px; padding: 0; }
  /* Each folder fills the row's height, so it is a full touch target rather than its text line. */
  .project-editor-breadcrumbs { gap: 0; padding: 0 6px; font-size: 13px; }
  .project-editor-breadcrumbs button { height: 40px; padding: 0 8px; }
  .project-crumb-file, .project-editor-breadcrumbs > .project-crumb-separator:nth-last-child(2) { display: none !important; }
  .project-markdown-preview { padding: 18px 16px 32px; }
  .project-code { font-size: calc(12px * var(--file-font-scale, 1)); line-height: 18px; line-height: round(calc(18px * var(--file-font-scale, 1)), 1px); }
  .project-code-gutter { min-width: 40px; padding-inline: 10px !important; }
  .project-code-number { padding: 0 10px; }
  .project-editor-modified, .project-editor-encoding { display: none; }
  .file-float-name { display: none; }
  .file-float-close { display: none; }
  .file-float { padding-right: 10px; }
}
/* Phone tabs: one open file shows its whole name; of several, the open one gets most of the row and the
   others a short name each. Only the open tab has a close button (a phone has no hover): tap a tab, then its ×. */
@media (max-width: 640px) {
  .project-editor-tab { max-width: 60%; }
  .project-editor-tab:only-child { max-width: 100%; }
  .project-editor-tab:not(.is-active) { max-width: 100px; }
  .project-editor-tab:not(.is-active) .project-editor-tab-close { display: none; }
  .project-editor-tab:not(.is-active) .project-editor-tab-name { padding-right: 12px; }
  .project-editor-tab.is-active .project-editor-tab-close { width: 32px; height: 32px; margin-right: 4px; opacity: 1; }
}
/* Tablet toolbar uses touch-sized buttons. */
@media (min-width: 641px) and (min-height: 501px) and (pointer: coarse) {
  .project-editor-head { grid-template-rows: 44px 30px; }
  .project-editor-head.is-tight { grid-template-rows: 44px 44px; }
  .project-editor-head :is(.project-editor-file-actions, .project-editor-window-actions) > :is(button, .project-editor-tool) { justify-content: center; }
  .project-editor-head :is(.project-editor-file-actions, .project-editor-window-actions) > button,
  .project-editor-tool > button { width: 40px; height: 40px; padding: 0; }
  .project-editor-modes button { height: 36px; padding: 0 12px; }
  .project-editor-tab-close { width: 28px; height: 28px; opacity: 1; }
}
</style>

<style>
/* Where the preview can switch, one window serves both places, so the floating window dims the page itself and the dimming
   fades as it moves into the split pane. It also keeps clicks off the page behind the floating window. */
.project-editor.is-switchable::before { content: ""; position: absolute; inset: -200vmax; z-index: -1; background: #000000a6; transition: opacity .24s ease; }
.project-editor.is-switchable.is-docked::before { opacity: 0; pointer-events: none; }
/* The portal's paint order must not let the mounted dock cover deployment controls. */
body:has(.project-editor.is-docked) .share-dialog:has(.site-dialog-wait, .site-dialog-line, .site-dialog-error) { z-index: 1; }
/* Shared by the file list and the preview. */
.project-file-icon { flex-shrink: 0; width: 16px; height: 16px; }
.project-crumb-separator { flex-shrink: 0; width: 13px; height: 13px; color: var(--ui-text-dimmed); }
.project-file-icon.is-folder { color: #dcb67a; }
.project-file-icon.is-blue { color: #519aba; }
.project-file-icon.is-orange { color: #e37933; }
.project-file-icon.is-yellow { color: #cbcb41; }
.project-file-icon.is-green { color: #8dc149; }
.project-file-icon.is-purple { color: #a074c4; }
.project-file-icon.is-red { color: #cc3e44; }
.project-file-icon.is-muted { color: var(--ui-text-muted); }
.project-table-scroll { height: 100%; overflow: auto; }
.project-table-note { margin: 0; padding: 6px 12px; color: var(--ui-text-muted); font-size: 12px; }
.project-table { border-collapse: collapse; font-size: calc(13px * var(--file-font-scale, 1)); }
.project-table td, .project-table th { padding: 3px 10px; border: 1px solid var(--ui-border); white-space: nowrap; text-align: left; vertical-align: top; }
.project-table tr.is-head td, .project-table th { position: sticky; top: 0; z-index: 1; font-weight: 600; background: var(--ui-bg-elevated); }
.project-table .project-table-number { color: var(--ui-text-dimmed); text-align: right; user-select: none; }
.project-table.is-subtitle .is-text { white-space: pre-wrap; min-width: 240px; }
/* Reading a document, not a chat message: roomier lines and headings set apart from the text (2026-11-17, #4335). */
.project-markdown-preview :is(h1, h2, h3, h4, h5, h6) { margin: 1.8em 0 .7em; line-height: 24px; line-height: round(1.35em, 1px); color: var(--ui-text-highlighted); letter-spacing: .01em; }
.project-markdown-preview > :is(h1, h2, h3):first-child { margin-top: 0; }
.project-markdown-preview h1 { font-size: 1.75em; font-weight: 700; padding-bottom: .35em; border-bottom: 1px solid var(--markdown-line); }
.project-markdown-preview h2 { font-size: 1.4em; padding-bottom: .3em; border-bottom: 1px solid color-mix(in srgb, var(--markdown-line) 60%, transparent); }
.project-markdown-preview h3 { font-size: 1.18em; }
.project-markdown-preview p { margin: 0 0 1em; }
/* Images show as message images do (markdown.css `.attachment-image`), but across the full width: a tall one keeps its
   height within the window; one still loading keeps a wide box with the spinner. */
.project-markdown-preview .attachment-image[data-markdown-image] { width: 100%; margin: 1.2em auto; }
.project-markdown-preview .attachment-image[data-markdown-image] img { width: 100%; max-width: 100%; max-height: none; }
.project-markdown-preview .attachment-image[data-markdown-image].is-tall { width: fit-content; max-width: 100%; }
.project-markdown-preview .attachment-image[data-markdown-image].is-tall img { width: auto; max-height: 80vh; }
.project-markdown-preview .attachment-image[data-markdown-image]:has(img[data-relay-src]:not([src])) { width: 100%; aspect-ratio: 16 / 9; }
.project-markdown-preview li { margin: .4em 0; }
.project-markdown-preview code { font-family: "Cascadia Code", ui-monospace, Consolas, "Microsoft YaHei", monospace; font-size: .86em; }
.project-markdown-preview pre { line-height: 25px; line-height: round(1.65em, 1px); }
</style>
