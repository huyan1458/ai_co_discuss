<script setup>
/**
 * The 经验 page (`.dev/plans/主持人经验与复盘/`, layout per 神 #23389): one row of scope filters with 添加经验 at the top
 * right, like 工作流; the host's suggestions only while there are any, each with labelled parts; then the rules as rows
 * grouped by scope, each with its own switch and menu, edited in place.
 */
import { computed, inject, nextTick, onMounted, ref, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { use_workflow_library } from "./workflow-library.js";
import { t } from "./i18n.js";

const emit = defineEmits(["source"]);
const props = defineProps({ target: String, correcting: Boolean, restore: Object });
const { view, bridge } = inject("discussion");
const page = ref(null), history = ref(null);
const review_open = ref(false), history_open = ref(Boolean(props.restore?.history)), review_busy = ref(null);
const at = ref("08:00"), time_edited = ref(false);
const confirmed = computed(() => view.value.launch.host_experience || { entries: [], suggestions: [] });
// The open editor: `{ id, scope, text }`, id empty for a new rule. Only one at a time.
const draft = ref(null), pending = ref({});
const edits = ref({});
const changes = ref({});
const filter = ref(props.restore?.filter || "all");
const expanded = ref({});
const removing = ref(null);
// Only a failed first read with nothing cached says to connect the local service; the list itself comes from it.
const unreachable = ref(false);
const loading = computed(() => !unreachable.value && !view.value.launch.host_experience);
const available = computed(() => Boolean(view.value.launch.host_experience));
const unavailable_reason = computed(() => loading.value ? t("正在读取…") : t("连接本机服务后管理经验"));
// The rule texts show four lines folded; longer ones get 展开.
const FOLDED_LINES = 4;

// The saved state with the changes still on their way laid over it, so a click shows its result at once.
const data = computed(() => {
  // Room intents stay under the answer that raised them; only finished suggestions wait here.
  const entries = confirmed.value.entries.slice(), suggestions = confirmed.value.suggestions.filter(item => (item.stage || "product") !== "intent");
  for (const [key, input] of Object.entries(changes.value)) {
    const si = suggestions.findIndex(item => item.id === key);
    const suggestion = si >= 0 ? suggestions[si] : null;
    if (suggestion) suggestions.splice(si, 1);
    const index = entries.findIndex(item => item.id === (suggestion?.target || key));
    const old = entries[index];
    if (input.action === "remove" && old) entries.splice(index, 1);
    else if (["enable", "disable"].includes(input.action) && old) entries[index] = { ...old, enabled: input.action === "enable" };
    else if (input.action === "accept" && suggestion?.kind === "workflow") continue;
    else if (input.action === "accept" && suggestion?.remove && old) entries.splice(index, 1);
    else if (["accept", "add", "edit"].includes(input.action)) {
      const row = { id: key, enabled: true, updated_at: new Date().toISOString(), source: { kind: "user" }, ...old,
        text: input.text ?? suggestion?.text, scope: input.scope ?? suggestion?.scope ?? old?.scope };
      if (old) entries[index] = row;
      else entries.push(row);
    }
  }
  return { entries, suggestions };
});
// Scopes are "global" or a project folder; folders compare without case or slash direction, as the runner does.
const scope_key = scope => scope === "global" ? "global" : String(scope || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const projects = computed(() => (view.value.launch.projects || []).filter(project => project.path));
function label(scope) {
  if (scope === "global") return t("全局");
  const project = projects.value.find(item => scope_key(item.path) === scope_key(scope));
  return project?.name || String(scope).split(/[\\/]/).filter(Boolean).pop() || scope;
}
// 全局 first, then each project that has rules; empty groups are not listed.
const groups = computed(() => {
  const map = new Map([["global", { key: "global", scope: "global", rows: [] }]]);
  for (const row of data.value.entries) {
    const key = scope_key(row.scope);
    if (!map.has(key)) map.set(key, { key, scope: row.scope, rows: [] });
    map.get(key).rows.push(row);
  }
  return [...map.values()].filter(group => group.key === "global" || group.rows.length);
});
const filters = computed(() => [{ key: "all", label: t("全部"), count: data.value.entries.length },
  ...groups.value.map(group => ({ key: group.key, label: label(group.scope), title: group.scope === "global" ? "" : group.scope, count: group.rows.length }))]);
const current_filter = computed(() => filters.value.some(item => item.key === filter.value) ? filter.value : "all");
const shown_groups = computed(() => groups.value.filter(group => group.rows.length && (current_filter.value === "all" || group.key === current_filter.value)));
// The editor's choices: 全局 and every saved project, plus the rule's own scope if its project is no longer saved.
const scope_options = computed(() => {
  const list = [{ label: t("全局"), value: "global" }, ...projects.value.map(project => ({ label: project.name || project.path, value: project.path }))];
  const own = draft.value?.scope;
  if (own && !list.some(item => scope_key(item.value) === scope_key(own))) list.push({ label: label(own), value: own });
  return list;
});

const room_name = room_id => bridge.room_title?.(room_id) || room_id;
function source_label(source) {
  if (source?.kind === "moss") return t("MOSS 排查");
  if (source?.kind !== "host") return t("你写的");
  return t("主持人复盘 · 来自「{room}」#{id}", { room: room_name(source.room_id), id: source.message_id });
}
function usage_label(row) {
  if (!row.uses) return "";
  const date = row.last_used_at ? new Date(row.last_used_at).toLocaleDateString(undefined, { month: "2-digit", day: "2-digit" }) : "";
  return date ? t("用过 {count} 次，最近 {date}", { count: row.uses, date }) : t("用过 {count} 次", { count: row.uses });
}
const long_text = text => String(text || "").split("\n").length > FOLDED_LINES || String(text || "").length > 240;
function row_menu(row) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(row) },
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => { removing.value = row; } }]];
}

// Coming from a dispatch card, a room's intent line, MOSS's review or the review history: show every scope, scroll the
// rule or suggestion to the middle and mark it briefly; 这条不对 opens it for editing.
const highlighted = ref("");
async function focus_id(id) {
  if (!id) return;
  filter.value = "all";
  history_open.value = false;
  await nextTick();
  const element = document.getElementById("experience-" + id);
  if (!element) return;
  element.scrollIntoView({ block: "center" });
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
}
const focus_target = () => focus_id(props.target);
// Marks a rule in place for two seconds without scrolling or changing the filter (after applying a suggestion here).
function mark(id) {
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
}
watch(() => props.target, focus_target);

// MOSS's daily reviews: the conclusion it recorded, and the suggestions it pushed that day (claimed by the program).
const daily = item => item.source?.kind === "moss";
const reports = computed(() => (confirmed.value.reviews || []).filter(row => row.source?.kind === "moss" && row.source?.cited === "scheduled"));
const report_of = item => item.review_id == null ? null : reports.value.find(row => row.source.message_id === item.review_id);
const report_items = row => [...(confirmed.value.suggestions || []), ...(confirmed.value.history || [])]
  .filter(item => item.review_id === row.source.message_id && (item.stage || "product") !== "intent");
const report_date = row => String(row?.created_at || "").slice(5, 10);
// The newest report shows as one line under the header until it is opened; opened it stays for this visit.
const report_open = ref(false), report_shown = ref(null);
const unread_report = computed(() => {
  const row = reports.value.at(-1);
  return row && !(confirmed.value.seen_reviews || []).includes(row.source.message_id) ? row : null;
});
const shown_report = computed(() => report_open.value ? report_shown.value : unread_report.value);
function report_counts(row) {
  const items = report_items(row);
  return { rules: items.filter(item => (item.kind || "rule") === "rule").length, drafts: items.filter(item => item.kind === "workflow").length };
}
async function open_report(row) {
  report_shown.value = row;
  report_open.value = true;
  try { await bridge.manage_experience({ action: "seen", reviews: [row.source.message_id] }); }
  catch (error) { bridge.notify("error", error.message); }
}
const STATUS_LABELS = { pending: "待确认", refining: "深化中", accepted: "已采纳", edited: "改后采纳", dismissed: "已忽略", expired: "已过期" };
const status_label = item => t(STATUS_LABELS[item.status || "pending"] || "待确认");
function open_item(item) {
  if (item.decided_at) { if (item.entry_id) focus_id(item.entry_id); return; }
  focus_id(item.id);
}

// The waiting suggestions, grouped by where they came from: each MOSS review under its own header (its report), then the
// ones raised in rooms. A new MOSS report with nothing to confirm still shows its header until it is read.
const opened = ref({});
const groups_waiting = computed(() => {
  const items = data.value.suggestions, list = [];
  for (const row of reports.value) {
    const rows = items.filter(item => daily(item) && item.review_id === row.source.message_id);
    if (rows.length || row === unread_report.value || (report_open.value && report_shown.value === row)) list.push({ key: `review:${row.source.message_id}`, report: row, rows });
  }
  list.reverse();
  const loose = items.filter(item => daily(item) && !report_of(item));
  if (loose.length) list.push({ key: "moss", report: null, moss: true, rows: loose });
  const rooms = items.filter(item => !daily(item));
  if (rooms.length) list.push({ key: "rooms", report: null, rows: rooms });
  return list;
});
const first_line = text => String(text || "").split("\n").find(line => line.trim()) || "";
const kind_of = item => item.remove ? t("删除") : item.previous ? t("修改") : t("新增");

// Changed characters between the old and new wording, by longest common subsequence; none when most of it changed,
// where marks everywhere would only get in the way.
const MAX_DIFF = 0.6;
function diff_parts(before, after) {
  const a = [...String(before || "")], b = [...String(after || "")];
  if (!a.length || a.length * b.length > 2_000_000) return null;
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const kept = table[0][0];
  if (1 - kept / Math.max(a.length, b.length) > MAX_DIFF) return null;
  const added = [], removed = [];
  const push = (list, text, changed) => { const last = list.at(-1); if (last && last.changed === changed) last.text += text; else list.push({ text, changed }); };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push(added, b[j], false); push(removed, a[i], false); i++; j++; }
    else if (j < b.length && (i >= a.length || table[i][j + 1] >= table[i + 1][j])) { push(added, b[j], true); j++; }
    else { push(removed, a[i], true); i++; }
  }
  return { added: tidy(added), removed: tidy(removed) };
}
// Two changes only a character or two apart read as one; a change of punctuation or spaces alone is not marked.
const TRIVIAL = /^[\s\p{P}]*$/u;
function tidy(parts) {
  const merged = [];
  for (const part of parts) {
    const last = merged.at(-1), before = merged.at(-2);
    if (part.changed && last && !last.changed && before?.changed && [...last.text].length <= 2) {
      merged.pop();
      before.text += last.text + part.text;
    } else if (last && last.changed === part.changed) last.text += part.text;
    else merged.push({ ...part });
  }
  return merged.map(part => part.changed && TRIVIAL.test(part.text) ? { ...part, changed: false } : part);
}
const diffs = computed(() => Object.fromEntries(data.value.suggestions.filter(item => item.previous && !item.remove)
  .map(item => [item.id, diff_parts(item.previous, item.text)])));
function more_menu(item) {
  const list = [];
  if (!item.remove && item.kind !== "workflow") list.push({ label: daily(item) ? t("改后应用") : t("改后采纳"), icon: "i-lucide-pencil", onSelect: () => { opened.value[item.id] = true; edits.value[item.id] = item.text; } });
  if (daily(item)) list.push({ label: t("和 MOSS 继续聊"), icon: "i-lucide-message-circle", onSelect: () => refine([item]) });
  list.push({ label: daily(item) ? t("忽略") : t("拒绝"), icon: "i-lucide-x", onSelect: () => change(daily(item) ? "dismiss" : "reject", item.id) });
  return [list];
}
const workflows = use_workflow_library();
function open_draft(item) {
  if (item.workflow) workflows.select({ id: item.workflow, scope: "global" });
  else bridge.notify("warning", t("这条建议没有附上工作流草稿。"));
}
const review_label = computed(() => review.value.enabled ? t("每日排查 · {time}", { time: review.value.at }) : t("每日排查 · 未开启"));

// Daily-review suggestions can be chosen together and applied, dismissed or sent back to MOSS at once.
const selected = ref([]);
const sources_open = ref({});
const selected_items = computed(() => data.value.suggestions.filter(item => selected.value.includes(item.id) && item.status !== "refining"));
function toggle(item, on) {
  selected.value = on ? [...new Set([...selected.value, item.id])] : selected.value.filter(id => id !== item.id);
}
async function batch(action) {
  // Workflow drafts are saved on the 工作流 page, so applying several at once applies only the rules among them.
  const ids = selected_items.value.filter(item => action !== "accept" || item.kind !== "workflow").map(item => item.id);
  if (!ids.length) return;
  for (const id of ids) changes.value[id] = { action };
  try {
    await bridge.manage_experience({ action, ids });
    selected.value = [];
  } catch (error) { bridge.notify("error", error.message); }
  finally { for (const id of ids) delete changes.value[id]; }
}
async function refine(items) {
  try {
    await bridge.refine_with_moss(items);
    selected.value = selected.value.filter(id => !items.some(item => item.id === id));
  } catch (error) { bridge.notify("error", error.message); }
}
let refreshing;
function refresh() {
  refreshing ??= bridge.manage_experience()
    .then(() => { unreachable.value = false; })
    .catch((error) => { unreachable.value = true; if (!available.value) bridge.notify("error", error.message); })
    .finally(() => { refreshing = null; });
  return refreshing;
}
function follow_source(source, from_history = false) {
  emit("source", source, { filter: filter.value, scroll: page.value.scrollTop, history: from_history,
    history_scroll: history.value?.closest('[data-slot="body"]')?.scrollTop || 0 });
}
onMounted(async () => {
  if (props.restore) {
    page.value.scrollTop = props.restore.scroll;
    const restore_history = (element) => {
      const body = element?.closest('[data-slot="body"]');
      if (body) body.scrollTop = props.restore.history_scroll;
    };
    if (history.value) restore_history(history.value);
    else watch(history, restore_history, { once: true, flush: "post" });
  }
  focus_target();
  await refresh();
  const target = confirmed.value.entries.find(row => row.id === props.target);
  const suggestion = confirmed.value.suggestions.some(item => item.id === props.target);
  if (props.target && !target && !suggestion) bridge.notify("info", t("这条经验已删除。"));
  else if (props.correcting && target) start(target);
  else focus_target();
});

// Suggestions shown here count as seen, so the sidebar dot lights again only for new ones.
const review = computed(() => confirmed.value.review || { configured: false, enabled: false, at: "08:00" });
function open_review() { time_edited.value = false; at.value = review.value.at; review_open.value = true; refresh(); }
function open_history() { history_open.value = true; refresh(); }
watch(() => review.value.at, (time) => { if (!time_edited.value) at.value = time; });
async function save_review(enabled) {
  review_busy.value = enabled;
  try {
    await bridge.manage_experience({ action: "review", mode: enabled ? "on" : "off", at: at.value });
    time_edited.value = false;
    at.value = review.value.at;
  }
  catch (error) { bridge.notify("error", error.message); }
  finally { review_busy.value = null; }
}
const unseen = computed(() => data.value.suggestions.filter(item => !item.seen).map(item => item.id));
watch(() => unseen.value.join(","), async ids => {
  if (!ids) return;
  try { await bridge.manage_experience({ action: "seen", ids: ids.split(",") }); }
  catch (error) { bridge.notify("error", error.message); }
}, { immediate: true });

async function change(action, id, fields = {}) {
  const key = id || "new";
  if (pending.value[key]) return;
  pending.value[key] = true;
  changes.value[key] = { action, ...fields };
  const original = draft.value;
  if (action === "add" || action === "edit") draft.value = null;
  try {
    const snapshot = await bridge.manage_experience({ action, id, ...fields });
    delete edits.value[key];
    // The rule that came into force from a suggestion is marked briefly in the list below.
    const settled = action === "accept" && snapshot?.history?.find(row => row.id === id);
    if (settled?.entry_id) mark(settled.entry_id);
  } catch (error) {
    if ((action === "add" || action === "edit") && !draft.value) draft.value = original;
    bridge.notify("error", error.message);
  } finally { delete changes.value[key]; delete pending.value[key]; }
}
function confirm_remove() {
  const row = removing.value;
  removing.value = null;
  if (row) change("remove", row.id);
}
async function start(row) {
  if (draft.value && draft.value.text.trim() && draft.value.id !== row?.id) {
    bridge.notify("warning", t("请先保存或取消正在编辑的经验。"));
    return;
  }
  const scope = row?.scope || (current_filter.value === "all" ? "global" : groups.value.find(group => group.key === current_filter.value)?.scope || "global");
  draft.value = { id: row?.id || "", scope, text: row?.text || "" };
  await nextTick();
  const field = document.querySelector(".experience-editor textarea");
  field?.scrollIntoView({ block: "nearest" });
  field?.focus();
}
function save() {
  const { id, scope, text } = draft.value;
  return change(id ? "edit" : "add", id || undefined, { scope, text });
}
</script>

<template>
  <section ref="page" class="experience-page" :class="{ 'has-batch': selected_items.length }" :aria-label="t('经验')">
    <header class="experience-head">
      <div class="experience-filters" role="group" :aria-label="t('筛选经验')">
        <button v-for="item in filters" :key="item.key" type="button" class="experience-filter" :title="item.title || undefined" :aria-pressed="current_filter === item.key" @click="filter = item.key">{{ item.label }}<small>{{ item.count }}</small></button>
      </div>
      <div class="experience-head-actions">
      <UButton size="sm" color="neutral" variant="ghost" :label="t('复盘记录')" :disabled="!available" :title="!available ? unavailable_reason : undefined" @click="open_history" />
      <UButton size="sm" color="neutral" variant="ghost" :label="review_label" :disabled="!available" :title="!available ? unavailable_reason : undefined" @click="open_review" />
      <UButton icon="i-lucide-plus" :label="t('添加经验')" size="sm" class="channel-primary-button" :disabled="!available" :title="!available ? unavailable_reason : undefined" @click="start()" />
      </div>
    </header>

    <p v-if="!available" class="experience-empty">{{ unavailable_reason }}</p>
    <template v-else>
      <section v-if="groups_waiting.length" class="experience-section experience-waiting" :aria-label="t('待你确认')">
        <h2 class="experience-waiting-heading">{{ t("待你确认") }}<span v-if="data.suggestions.length" class="experience-count">{{ data.suggestions.length }}</span></h2>
        <div v-for="group in groups_waiting" :key="group.key" class="experience-group experience-waiting-group">
          <header class="experience-waiting-head" :class="{ 'is-moss': group.report || group.moss }">
            <UIcon :name="group.report || group.moss ? 'i-lucide-sparkles' : 'i-lucide-messages-square'" class="experience-waiting-icon" />
            <div class="experience-waiting-title">
              <strong>{{ group.report ? t("{date} MOSS 复盘", { date: report_date(group.report) }) : group.moss ? t("MOSS 复盘") : t("来自房间") }}</strong>
              <span v-if="group.report && !(report_open && report_shown === group.report)" class="experience-waiting-summary">{{ first_line(group.report.text) }}</span>
            </div>
            <div v-if="group.report" class="experience-waiting-tools">
              <UButton size="xs" color="neutral" variant="ghost" :label="report_open && report_shown === group.report ? t('收起报告') : t('报告')" @click="report_open && report_shown === group.report ? (report_open = false) : open_report(group.report)" />
              <UButton size="xs" color="neutral" variant="ghost" :label="t('MOSS 记录')" @click="follow_source(group.report.source)" />
            </div>
            <p v-if="group.report && report_open && report_shown === group.report" class="experience-text experience-report-text">{{ group.report.text }}</p>
          </header>
          <p v-if="!group.rows.length" class="experience-waiting-none">{{ t("这次没有需要你确认的建议。") }}</p>
          <article v-for="item in group.rows" :id="'experience-' + item.id" :key="item.id" class="experience-pending"
            :class="{ 'is-highlighted': highlighted === item.id, 'is-refining': item.status === 'refining', 'is-open': opened[item.id], 'is-selected': selected.includes(item.id) }" tabindex="-1">
            <div class="experience-pending-check">
              <UCheckbox v-if="daily(item)" :model-value="selected.includes(item.id)" :disabled="item.status === 'refining'" :aria-label="t('选择这条建议')" @update:model-value="toggle(item, $event)" />
            </div>
            <span class="experience-kind" :class="item.kind === 'workflow' ? 'is-workflow' : 'is-rule'" :title="item.kind === 'workflow' ? t('工作流') : t('经验')">
              <UIcon :name="item.kind === 'workflow' ? 'i-lucide-workflow' : 'i-lucide-lightbulb'" />
            </span>
            <div class="experience-pending-main">
              <button type="button" class="experience-pending-text" :aria-expanded="Boolean(opened[item.id])" @click="opened[item.id] = !opened[item.id]">
                <template v-if="diffs[item.id]"><span v-for="(part, index) in diffs[item.id].added" :key="index" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template>
                <template v-else>{{ item.text }}</template>
              </button>
              <div class="experience-tags">
                <span v-if="item.status === 'refining'" class="experience-tag is-busy"><UIcon name="i-lucide-loader" class="animate-spin" />{{ t("MOSS 正在修改") }}</span>
                <span v-else-if="item.refined_at" class="experience-tag is-accent">{{ t("MOSS 已更新") }}</span>
                <span class="experience-tag">{{ item.kind === "workflow" ? t("工作流") : label(item.scope) }}</span>
                <span v-if="item.kind !== 'workflow'" class="experience-tag">{{ kind_of(item) }}</span>
                <button v-for="from in item.sources || [item.source]" :key="from.room_id + ':' + from.message_id" type="button" class="experience-tag is-link"
                  :title="from.excerpt || undefined" @click="follow_source(from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
              </div>
              <div v-if="opened[item.id]" class="experience-pending-detail">
                <template v-if="item.previous">
                  <small>{{ item.remove ? t("将删除") : t("原来") }}</small>
                  <p class="experience-previous"><template v-if="diffs[item.id]"><span v-for="(part, index) in diffs[item.id].removed" :key="index" :class="{ 'experience-removed': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.previous }}</template></p>
                </template>
                <template v-if="item.source?.excerpt">
                  <small>{{ item.source.cited === "dispatch" ? t("派活记录") : t("你当时说") }} · {{ t("{room} #{id}", { room: room_name(item.source.room_id), id: item.source.message_id }) }}</small>
                  <p class="experience-quote">{{ item.source.excerpt }}</p>
                </template>
                <textarea v-if="edits[item.id] !== undefined" v-model="edits[item.id]" class="experience-field" maxlength="4000" rows="3" :aria-label="t('经验正文')" />
                <div class="experience-actions">
                  <template v-if="edits[item.id] !== undefined">
                    <UButton size="xs" variant="soft" :disabled="pending[item.id]" :label="daily(item) ? t('保存并应用') : t('保存并采纳')" @click="change('accept', item.id, { text: edits[item.id] })" />
                    <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" @click="delete edits[item.id]" />
                  </template>
                  <template v-else-if="item.status !== 'refining'">
                    <UButton v-if="!item.remove && item.kind !== 'workflow'" size="xs" color="neutral" variant="outline" :label="daily(item) ? t('改后应用') : t('改后采纳')" @click="edits[item.id] = item.text" />
                    <UButton v-if="daily(item)" size="xs" color="neutral" variant="outline" :label="t('和 MOSS 继续聊')" @click="refine([item])" />
                    <UButton size="xs" color="neutral" variant="outline" :label="daily(item) ? t('忽略') : t('拒绝')" :disabled="pending[item.id]" @click="change(daily(item) ? 'dismiss' : 'reject', item.id)" />
                  </template>
                </div>
              </div>
            </div>
            <div class="experience-pending-tools">
              <UButton v-if="item.status === 'refining'" size="xs" color="neutral" variant="ghost" :label="t('撤回')" @click="change('unrefine', item.id)" />
              <template v-else>
                <UButton v-if="item.kind === 'workflow'" size="xs" variant="soft" class="experience-main-action" :label="t('查看草稿')" @click="open_draft(item)" />
                <UButton v-else size="xs" variant="soft" class="experience-main-action" :disabled="pending[item.id]" :label="daily(item) ? t('应用') : t('采纳')" @click="change('accept', item.id, { text: item.text })" />
                <UDropdownMenu :disabled="Boolean(opened[item.id])" :items="more_menu(item)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :class="{ 'experience-placeholder': opened[item.id] }" :tabindex="opened[item.id] ? -1 : undefined" :aria-hidden="opened[item.id] ? 'true' : undefined" :aria-label="t('更多操作')" :title="t('更多操作')" />
                </UDropdownMenu>
              </template>
            </div>
          </article>
        </div>
      </section>

      <form v-if="draft && !draft.id" class="experience-group experience-editor experience-new" @submit.prevent="save">
        <label>{{ t("适用范围") }}<USelect v-model="draft.scope" :items="scope_options" size="sm" class="experience-scope" :style="{ width: 'min(100%, 320px)', justifySelf: 'start' }" /></label>
        <label>{{ t("经验正文") }}<textarea v-model="draft.text" class="experience-field" rows="3" maxlength="4000" required /></label>
        <div class="experience-actions"><UButton type="submit" size="sm" class="channel-primary-button" :label="t('保存')" :disabled="!draft.text.trim() || pending.new" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" /></div>
      </form>

      <p v-if="!data.entries.length && !draft" class="experience-empty">{{ t("还没有经验。主持人复盘后会在这里提出建议，也可以点右上角“添加经验”自己写。") }}</p>
      <p v-else-if="!shown_groups.length && data.entries.length" class="experience-empty">{{ t("这个范围还没有经验。") }}</p>
      <section v-for="group in shown_groups" :key="group.key" class="experience-section">
        <h2 v-if="current_filter === 'all'" class="experience-group-title" :title="group.scope === 'global' ? undefined : group.scope">{{ label(group.scope) }}</h2>
        <ul class="experience-group">
          <li v-for="row in group.rows" :id="'experience-' + row.id" :key="row.id" class="experience-row" :class="{ 'is-off': !row.enabled, 'is-highlighted': highlighted === row.id }" tabindex="-1">
            <form v-if="draft && draft.id === row.id" class="experience-editor" @submit.prevent="save">
              <label>{{ t("适用范围") }}<USelect v-model="draft.scope" :items="scope_options" size="sm" class="experience-scope" :style="{ width: 'min(100%, 320px)', justifySelf: 'start' }" /></label>
              <label>{{ t("经验正文") }}<textarea v-model="draft.text" class="experience-field" rows="4" maxlength="4000" required /></label>
              <div class="experience-actions"><UButton type="submit" size="sm" class="channel-primary-button" :label="t('保存')" :disabled="!draft.text.trim() || pending[row.id]" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" /></div>
            </form>
            <template v-else>
              <div class="experience-row-main">
                <p class="experience-text" :class="{ 'is-folded': long_text(row.text) && !expanded[row.id] }">{{ row.text }}</p>
                <button v-if="long_text(row.text)" type="button" class="experience-link" @click="expanded[row.id] = !expanded[row.id]">{{ expanded[row.id] ? t("收起") : t("展开") }}</button>
                <p class="experience-meta">
                  <button v-if="row.source?.kind === 'host' || row.source?.kind === 'moss'" type="button" class="experience-link" @click="follow_source(row.source)">{{ source_label(row.source) }}</button>
                  <span v-else>{{ source_label(row.source) }}</span>
                  <span v-if="row.user_modified && ['host', 'moss'].includes(row.source?.kind)"> · {{ t("你改过") }}</span>
                  <span> · {{ String(row.updated_at || "").slice(0, 10) }}</span>
                  <span v-if="usage_label(row)"> · {{ usage_label(row) }}</span>
                </p>
              </div>
              <div class="experience-row-tools">
                <USwitch :model-value="row.enabled" size="sm" :disabled="pending[row.id]" :aria-label="row.enabled ? t('停用这条经验') : t('启用这条经验')" @update:model-value="change($event ? 'enable' : 'disable', row.id)" />
                <UDropdownMenu :items="row_menu(row)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[row.id]" :aria-label="t('更多操作')" :title="t('更多操作')" />
                </UDropdownMenu>
              </div>
            </template>
          </li>
        </ul>
      </section>
      <div v-if="selected_items.length" class="experience-batch" role="toolbar" :aria-label="t('批量操作')">
        <span>{{ t("已选 {count} 条", { count: selected_items.length }) }}</span>
        <UButton size="sm" class="channel-primary-button" :label="t('应用 {count} 条', { count: selected_items.length })" @click="batch('accept')" />
        <UButton size="sm" color="neutral" variant="ghost" :label="t('交给 MOSS')" @click="refine(selected_items)" />
        <UButton size="sm" color="neutral" variant="ghost" :label="t('忽略')" @click="batch('dismiss')" />
        <UButton size="sm" icon="i-lucide-x" color="neutral" variant="ghost" :aria-label="t('取消选择')" @click="selected = []" />
      </div>
    </template>
    <USlideover v-model:open="review_open" :title="t('每日排查')">
      <template #body>
        <div class="experience-editor">
          <p>{{ t("每天由 MOSS 复盘你介入较多的房间，建议放到这里待你确认。") }}</p>
          <USwitch :label="t('每日排查')" :model-value="review_busy ?? review.enabled" :disabled="!review.configured || review_busy !== null" @update:model-value="save_review" />
          <label>{{ t("时间") }} <input v-model="at" class="experience-field" type="time" required :disabled="!review.configured || review_busy !== null" @input="time_edited = true" /></label>
          <UButton size="sm" :label="t('保存')" :disabled="!review.enabled || review_busy !== null || !at || at === review.at" @click="save_review(true)" />
          <p v-if="!review.configured">{{ t("请先配置 MOSS。") }}</p>
        </div>
      </template>
    </USlideover>
    <USlideover v-model:open="history_open" :title="t('复盘记录')">
      <template #body>
        <div ref="history">
          <p v-if="!confirmed.reviews?.length">{{ t("暂无复盘记录") }}</p>
          <article v-for="row in [...(confirmed.reviews || [])].reverse()" :key="row.source.room_id + ':' + row.source.message_id" class="experience-row experience-history-row">
            <p class="experience-text">{{ row.text }}</p>
            <button type="button" class="experience-link" @click="follow_source(row.source, true)">{{ row.source.kind === "moss" ? t("MOSS 排查") : t("主持人复盘") }} · {{ t("来自「{room}」#{id}", { room: room_name(row.source.room_id), id: row.source.message_id }) }} · {{ row.created_at.slice(0, 10) }}</button>
            <ul v-if="row.source.cited === 'scheduled' && report_items(row).length" class="experience-sources">
              <li v-for="item in report_items(row)" :key="item.id">
                <button type="button" class="experience-history-item" @click="open_item(item)">
                  <UIcon :name="item.kind === 'workflow' ? 'i-lucide-workflow' : 'i-lucide-lightbulb'" :class="item.kind === 'workflow' ? 'is-workflow' : 'is-rule'" />
                  <span class="experience-history-text">{{ item.text }}</span>
                  <span class="experience-tag" :class="`is-${item.status || 'pending'}`">{{ status_label(item) }}</span>
                  <UIcon name="i-lucide-chevron-right" class="experience-history-arrow" />
                </button>
              </li>
            </ul>
          </article>
        </div>
      </template>
    </USlideover>
    <ConfirmDialog :open="Boolean(removing)" :title="t('删除这条经验')" :confirm-label="t('删除')" danger
      :description="removing?.id === 'host' ? t('这是原主持人提示词全文，删除后无法恢复。') : [...String(removing?.text || '')].slice(0, 60).join('')"
      @update:open="value => { if (!value) removing = null; }" @confirm="confirm_remove" />
  </section>
</template>

<style scoped>
/* The page scrolls itself like 工作流; rules are paragraphs, so the column stays at 880px to keep lines readable. */
.experience-page { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-content: start; min-height: 0; overflow-y: auto; padding: 24px max(28px, calc((100% - 880px) / 2)) 40px; overflow-wrap: anywhere; }
.experience-head { display: flex; align-items: center; justify-content: space-between; gap: 10px 16px; }
.experience-filters { flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.experience-head-actions { flex-shrink: 0; display: flex; gap: 4px; }
.experience-filter { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; max-width: 220px; height: 30px; padding: 0 12px; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 999px; color: var(--ui-text-toned); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; transition: background .12s, border-color .12s, color .12s; }
.experience-filter > small { color: var(--ui-text-dimmed); font-size: 11px; }
@media (hover: hover) { .experience-filter:hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); } }
.experience-filter[aria-pressed="true"] { border-color: transparent; background: var(--channel-ghost-active, color-mix(in srgb, var(--ui-text) 12%, transparent)); color: var(--ui-text-highlighted); font-weight: 600; }
.experience-empty { margin: 0; padding: 48px 0; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
.experience-section { display: grid; gap: 8px; }
.experience-group-title { margin: 0; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; }
.experience-group { margin: 0; padding: 0; list-style: none; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.experience-row { display: flex; align-items: flex-start; gap: 12px; padding: 12px 16px; border-left: 3px solid transparent; transition: border-color .3s; }
.experience-row + .experience-row { border-top: 1px solid var(--ui-border-muted); }
.experience-row.is-highlighted { border-left-color: var(--channel-accent); }
.experience-row.is-off .experience-text { opacity: .5; }
.experience-row-main { flex: 1; min-width: 0; display: grid; gap: 4px; justify-items: start; }
.experience-row-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.experience-text { margin: 0; white-space: pre-wrap; color: var(--ui-text); font-size: 14px; line-height: 1.6; }
.experience-text.is-folded { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.experience-meta { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.experience-link { color: var(--ui-text-muted); font-size: 12px; text-decoration: underline; text-underline-offset: 2px; }
@media (hover: hover) { .experience-link:hover { color: var(--ui-text-highlighted); } }
.experience-sources { display: grid; gap: 4px; margin: 0; padding: 0 0 0 4px; list-style: none; }
.experience-history-row { display: grid; gap: 6px; }
.experience-report-text { flex-basis: 100%; margin: 4px 0 0; }
/* 待你确认 (#23659): one container per source like the rule groups below; each suggestion one line until opened. */
.experience-waiting { gap: 16px; margin-bottom: 8px; }
.experience-waiting-heading { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.experience-count { padding: 0 8px; border-radius: 999px; background: color-mix(in srgb, var(--channel-accent) 16%, transparent); color: var(--channel-accent); font-size: 12px; line-height: 18px; }
.experience-history-item { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 2px 6px; border-radius: 6px; text-align: left; }
@media (hover: hover) { .experience-history-item:hover { background: color-mix(in srgb, var(--ui-text) 6%, transparent); } }
.experience-history-text { flex: 1; min-width: 0; overflow: hidden; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.experience-history-item .is-rule { color: var(--channel-accent); }
.experience-history-item .is-workflow { color: var(--ui-success); }
.experience-history-arrow { color: var(--ui-text-muted); }
.experience-tag.is-accepted, .experience-tag.is-edited { color: var(--ui-success); }
.experience-waiting-group { border-radius: 12px; }
.experience-waiting-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 10px 16px; }
.experience-waiting-head.is-moss { background: color-mix(in srgb, var(--channel-accent) 7%, transparent); }
.experience-waiting-icon { flex-shrink: 0; color: var(--ui-text-muted); }
.experience-waiting-head.is-moss .experience-waiting-icon { color: var(--channel-accent); }
.experience-waiting-title { flex: 1; display: grid; gap: 2px; min-width: 0; }
.experience-waiting-title strong { flex-shrink: 0; font-size: 13px; font-weight: 600; }
.experience-waiting-summary { display: -webkit-box; min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.experience-waiting-tools { display: flex; gap: 2px; }
.experience-waiting-none { margin: 0; padding: 12px 16px; border-top: 1px solid var(--ui-border-muted); color: var(--ui-text-muted); font-size: 13px; }
.experience-pending { display: grid; grid-template-columns: 20px 24px minmax(0, 1fr) auto; align-items: start; gap: 10px; padding: 12px 16px; border-top: 1px solid var(--ui-border-muted); border-left: 3px solid transparent; transition: border-color .3s; }
.experience-pending.is-highlighted { border-left-color: var(--channel-accent); }
.experience-pending-check { padding-top: 2px; opacity: .45; transition: opacity .12s; }
.experience-pending:hover .experience-pending-check, .experience-pending.is-selected .experience-pending-check { opacity: 1; }
@media (hover: none) { .experience-pending-check { opacity: 1; } }
.experience-kind { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; font-size: 14px; }
.experience-kind.is-rule { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--channel-accent); }
.experience-kind.is-workflow { background: color-mix(in srgb, var(--ui-success) 14%, transparent); color: var(--ui-success); }
.experience-pending-main { display: grid; gap: 6px; min-width: 0; }
.experience-pending-text { color: var(--ui-text); font-size: 14px; line-height: 1.6; text-align: left; white-space: pre-wrap; }
.experience-pending.is-refining .experience-pending-text { opacity: .55; }
.experience-added { border-radius: 3px; background: color-mix(in srgb, var(--channel-accent) 24%, transparent); }
.experience-removed { border-radius: 3px; background: color-mix(in srgb, var(--ui-error) 14%, transparent); text-decoration: line-through; }
.experience-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.experience-tag { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.experience-tag.is-link { cursor: pointer; }
@media (hover: hover) { .experience-tag.is-link:hover { color: var(--ui-text-highlighted); } }
.experience-tag.is-busy, .experience-tag.is-accent { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--channel-accent); }
.experience-pending-detail { display: grid; gap: 4px; padding-top: 4px; }
.experience-pending-detail > small { color: var(--ui-text-dimmed); font-size: 11px; }
.experience-pending-detail > p { margin: 0 0 6px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; }
.experience-pending-tools { display: flex; align-items: center; gap: 2px; }
.experience-placeholder { visibility: hidden; }
/* Shown only while suggestions are chosen: a floating bar at the bottom of the view; the page gains as much room below,
   so the last suggestion is never hidden under it. */
.experience-batch { position: sticky; bottom: 12px; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; justify-self: center; padding: 8px 10px 8px 16px; border: 1px solid var(--ui-border-muted); border-radius: 999px; background: var(--ui-bg); box-shadow: 0 6px 20px #0004; }
.experience-batch > span { margin-right: 4px; color: var(--ui-text-toned); font-size: 13px; }
.experience-page.has-batch { padding-bottom: 96px; }
.experience-quote { padding-left: 8px; border-left: 2px solid var(--ui-border-accented); color: var(--ui-text-toned); }
.experience-previous { color: var(--ui-text-muted); }
.experience-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.experience-editor { flex: 1; display: grid; gap: 10px; }
.experience-new { padding: 12px 16px; }
.experience-editor label { display: grid; gap: 4px; color: var(--ui-text-muted); font-size: 12px; }
.experience-field { width: 100%; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text); font-size: 14px; line-height: 1.6; resize: vertical; }
.experience-field:focus { outline: 2px solid var(--channel-accent); outline-offset: -1px; }
@media (max-width: 640px) {
  .experience-head { flex-wrap: wrap; }
  .experience-head-actions { width: 100%; justify-content: flex-end; }
  .experience-filters { flex-basis: 100%; }
  .experience-page { padding: 16px 14px 32px; }
  .experience-pending { grid-template-columns: 20px 24px minmax(0, 1fr); }
  .experience-pending-tools { grid-column: 3; }
  .experience-batch { border-radius: 14px; }
  .experience-main-action { min-height: 30px; padding-inline: 12px; }
}
</style>
