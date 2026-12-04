<script setup>
/**
 * The Experience page (神 #24489): MOSS's daily-review card on top, then what waits for the owner, then three tabs over
 * the same knowledge: the rules with their sources, what the host reads (MOSS's organized text) and the review log.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker from "./LimitPicker.vue";
import ExperiencePreview from "./ExperiencePreview.vue";
import ExperienceMembers from "./ExperienceMembers.vue";
import ExperienceBuiltin from "./ExperienceBuiltin.vue";
import { effective_host_model_rules, host_model_rule_id } from "../runner/adapters/profiles.mjs";
import { load_prompts, prompts, save_host_rule } from "./system-prompts-store.js";
import { use_workflow_library } from "./workflow-library.js";
import { experience_status, experience_with_admission } from "./experience-status.js";
import { moss_avatar } from "./moss.js";
import { t } from "./i18n.js";
import { calendar_day, display_timezone, format_clock_time, format_datetime, local_midnight } from "./timezone.js";

const emit = defineEmits(["source"]);
const props = defineProps({ target: String, correcting: Boolean, restore: Object });
const { view, bridge } = inject("discussion");
const page = ref(null);
const review_open = ref(false), review_busy = ref(null);
const at = ref("08:00"), time_edited = ref(false);
const confirmed = computed(() => view.value.launch.host_experience || { entries: [], suggestions: [] });
// The open editor: `{ id, text }`, id empty for a new rule. Only one at a time.
const draft = ref(null), pending = ref({});
const edits = ref({});
const changes = ref({});
const expanded = ref({});
const removing = ref(null);
const separation = ref({});
// Only a failed first read with nothing cached says to connect the local service; the list itself comes from it.
const unreachable = ref(false);
const loading = computed(() => !unreachable.value && !view.value.launch.host_experience);
const available = computed(() => Boolean(view.value.launch.host_experience));
const unavailable_reason = computed(() => loading.value ? t("正在读取…") : t("连接本机服务后管理经验"));
// The rule texts show four lines folded; longer ones get 展开.
const FOLDED_LINES = 4;

const admissions = computed(() => confirmed.value.admissions || []);
const waiting_statuses = new Set(["checking", "awaiting_confirmation", "conflict", "failed"]);
const data = computed(() => {
  const entries = confirmed.value.entries;
  const linked = new Map(confirmed.value.suggestions.filter(item => item.admission_id).map(item => [item.admission_id, item]));
  const legacy = confirmed.value.suggestions.filter(item => !item.admission_id && item.stage !== "intent" && !changes.value[item.id]);
  const waiting = admissions.value.filter(job => waiting_statuses.has(job.status)).map(job => {
    const item = linked.get(job.id);
    return { ...item, id: job.id, admission: job, status: job.status, text: job.proposal?.after ?? job.text,
      previous: job.proposal?.before ?? (job.proposal?.after != null && job.proposal.after !== job.text ? job.text : null),
      source: item?.source || job.sources?.[0], kind: "rule" };
  });
  return { entries, suggestions: [...waiting, ...legacy] };
});
const enabled_count = computed(() => data.value.entries.filter(item => item.enabled).length);

// Three views of the same knowledge; the choice is remembered in this browser, and a return from another page restores it.
// Five views: what an AI reads (预览), the host's rules, the members' notes, the built-in rules, and the review log.
// Values remembered before the five tabs map onto them: 经验 → 主持人, 主持人读到的 → 预览, 复盘记录 → 记录.
const TAB_KEY = "codiscuss.experience_tab", TABS = ["overview", "host", "members", "builtin", "preview", "workflows", "log"];
const OLD_TABS = { rules: "host", organized: "preview" };
const tab_name = value => TABS.includes(OLD_TABS[value] || value) ? OLD_TABS[value] || value : "";
const tab = ref(tab_name(props.restore?.tab) || remembered_tab());
function remembered_tab() {
  try { return tab_name(localStorage.getItem(TAB_KEY)) || "overview"; } catch { return "overview"; }
}
const TAB_LABELS = { overview: () => t("总览"), preview: () => t("预览"), host: () => t("主持人"), members: () => t("成员"), builtin: () => t("内置"),
  workflows: () => t("工作流建议"), log: () => t("记录") };
// The second line under each page name: what is in it (shown on top of the page when the nav is a top row).
const TAB_NOTES = {
  overview: () => t("要你处理的，和最近的变化"),
  host: () => t("调度策略 · {count} 条", { count: enabled_count.value }),
  members: () => t("给各平台成员的 · {count} 段", { count: [prompts.value?.program, ...Object.values(prompts.value?.platforms || {})].filter(Boolean).length }),
  builtin: () => t("程序自带，可改可重置"),
  preview: () => t("某个 AI 读到的当前配置"),
  workflows: () => t("该新建或该改的工作流"),
  log: () => t("每次复盘和每次改动"),
};
// The waiting suggestions: all on 总览, only workflow ones on 工作流建议.
const shown_groups = computed(() => tab.value !== "workflows" ? groups_waiting.value
  : groups_waiting.value.map(group => ({ ...group, rows: group.rows.filter(item => item.kind === "workflow") })).filter(group => group.rows.length));
const waiting_rules = computed(() => data.value.suggestions.filter(item => item.kind !== "workflow").length);
const waiting_workflows = computed(() => data.value.suggestions.filter(item => item.kind === "workflow").length);
const nav_count = name => name === "overview" ? data.value.suggestions.length : name === "workflows" ? waiting_workflows.value : 0;
// Workflow suggestions already decided, newest first.
const workflow_history = computed(() => [...(confirmed.value.history || [])].filter(item => item.kind === "workflow" && item.decided_at)
  .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at))).slice(0, 30));
// A jump from the preview (or another tab) to where a part is edited: which tab, what to show, what to start adding.
const jump = ref({ key: 0, focus: "", add: "" });
function go(target) {
  jump.value = { key: jump.value.key + 1, focus: target.focus || "", add: target.add === true ? "" : target.add || "" };
  tab.value = target.tab;
  if (target.tab === "host" && target.add === true) start();
  if (target.tab === "host" && target.focus) nextTick(() => focus_id(target.focus));
}
// Host rules of the owner's own for one model (内置 → 另写一条); they show in the 主持人 tab under 按模型.
const model_rules = computed(() => effective_host_model_rules(prompts.value?.host_model_rules).filter(rule => rule.custom));
const rule_draft = ref(null);
function write_model_rule(model) {
  const id = host_model_rule_id(model);
  rule_draft.value = { id, model, text: prompts.value?.host_model_rules?.[id]?.text || "" };
  tab.value = "host";
  nextTick(() => document.getElementById("experience-" + id)?.scrollIntoView({ block: "center" }));
}
async function save_model_rule() {
  const { id, text } = rule_draft.value;
  rule_draft.value = null;
  if (text.trim()) await save_host_rule(bridge, id, prompts.value?.host_model_rules?.[id] ? { text: text.trim() } : { create: true, text: text.trim() });
}
function model_rule_menu(rule) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => { rule_draft.value = { id: rule.id, model: rule.model, text: rule.text }; } },
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => save_host_rule(bridge, rule.id, null) }]];
}
// "n 次派活引用": opened in place, read from the computer once per rule.
const citations = ref({});
async function toggle_citations(row) {
  if (citations.value[row.id]) { delete citations.value[row.id]; return; }
  citations.value[row.id] = { rows: null };
  try { citations.value[row.id] = { rows: await bridge.read_experience_dispatches(row.id) }; }
  catch (error) { delete citations.value[row.id]; bridge.notify("error", error.message); }
}
const preview_hosts = ref([]);
// The nav is a left column while the content keeps at least NARROW_CONTENT px beside it, else a top row (any screen).
const NARROW_CONTENT = 800, NAV_SPACE = 220 + 24 + 56;
const narrow = ref(false);
let page_observer;
onMounted(() => {
  page_observer = new ResizeObserver(([item]) => { narrow.value = item.contentRect.width + 56 - NAV_SPACE < NARROW_CONTENT; });
  if (page.value) page_observer.observe(page.value);
});
onBeforeUnmount(() => page_observer?.disconnect());
watch([tab, narrow], async () => {
  await nextTick();
  page.value?.querySelector('.experience-nav-item[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
});
load_prompts(bridge);
watch(tab, value => { try { localStorage.setItem(TAB_KEY, value); } catch { /* storage blocked: it lasts this visit */ } });

// The rules grouped by where they came from, decided by the program: the owner's own, learned in reviews, settled.
const learned = row => [row.source, ...(row.sources || [])].some(source => ["host", "moss"].includes(source?.kind));
const raised_by = row => !learned(row) ? "" : [row.source, ...(row.sources || [])].find(source => ["host", "moss"].includes(source?.kind)).kind;
const entry_groups = computed(() => {
  const rows = data.value.entries;
  return [
    { key: "mine", title: t("你写的 {count}", { count: rows.filter(row => !row.distilled && !learned(row)).length }), rows: rows.filter(row => !row.distilled && !learned(row)) },
    // Learned rules by who raised them, going by the first source: MOSS's reviews, or a host summarizing in a room.
    { key: "moss", title: t("MOSS 总结 {count}", { count: rows.filter(row => !row.distilled && raised_by(row) === "moss").length }), rows: rows.filter(row => !row.distilled && raised_by(row) === "moss") },
    { key: "room", title: t("房间总结 {count}", { count: rows.filter(row => !row.distilled && raised_by(row) === "host").length }), rows: rows.filter(row => !row.distilled && raised_by(row) === "host") },
    { key: "settled", title: t("已沉淀 {count}", { count: rows.filter(row => row.distilled).length }), rows: rows.filter(row => row.distilled) },
  ];
});
// A rule written as several "- " lines shows as a list instead of one block of dashes.
function bullet_lines(text) {
  const lines = String(text || "").split("\n").map(line => line.trim()).filter(Boolean);
  return lines.length > 1 && lines.every(line => /^[-*•]\s*/.test(line)) ? lines.map(line => line.replace(/^[-*•]\s*/, "")) : null;
}

// MOSS's daily review at the top: whether it is set up and on, when it ran last and what it found.
const moss_busy = computed(() => admissions.value.some(job => job.status === "checking"));
const moss_picture = computed(() => moss_avatar({}, moss_busy.value));
const moss_state = computed(() => !review.value.configured ? "unconfigured" : review.value.enabled ? "on" : "off");
const last_report = computed(() => reports.value.at(-1) || null);
// The latest scheduled run when it did not end in a report: handed to MOSS but not written back yet, skipped or failed.
const last_attempt = computed(() => {
  const result = review.value.last_result;
  return result && result.status !== "recorded" ? result : null;
});
// Short enough for one phone line; the full time is in the tooltip.
function attempt_text(result) {
  const date = short_date(result.at || result.scheduled_for);
  if (result.status === "sent") return t("{date} 已交给 MOSS · 等结果", { date });
  const reason = result.reason === "delivery_error" ? t("没送到 MOSS") : result.reason === "missing_receipt" ? t("MOSS 没回应") : t("电脑没开");
  return t("{date} 没跑成 · {reason}", { date, reason });
}
// Dates in the display time zone, without the year when it is this year.
const year_field = value => calendar_day(value).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? {} : { year: "numeric" };
const short_date = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit" }) : "";
const short_time = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
// The first sentence of a report, for one line under the status title.
const first_sentence = text => (first_line(text).match(/^.*?[。！？.!?](?=\s|$)|^.*$/) || [""])[0];
function setup_moss() { document.dispatchEvent(new Event("discuss:steward-setup")); }
const organized_at = computed(() => short_time(confirmed.value.organized?.updated_at));
const organized_count = computed(() => Object.values(confirmed.value.organized?.sections || {}).flat().length || enabled_count.value);
const log_open = ref({});

const room_name = room_id => bridge.room_title?.(room_id) || room_id;
function source_label(source) {
  if (source?.kind === "moss") return t("MOSS 排查");
  if (source?.kind !== "host") return t("你写的");
  return t("主持人复盘 · 来自「{room}」#{id}", { room: room_name(source.room_id), id: source.message_id });
}
const usage_label = row => row.uses ? t("{count} 次派活引用", { count: row.uses }) : "";
const long_text = text => String(text || "").split("\n").length > FOLDED_LINES || String(text || "").length > 240;
function row_menu(row) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(row) },
    { label: t("期限"), icon: "i-lucide-calendar-clock", onSelect: () => start_expiry(row) },
    ...(review.value.configured ? [{ label: t("和 MOSS 聊这条"), icon: "i-lucide-message-circle", onSelect: () => bridge.chat_with_moss(row.text) }] : []),
    ...(!row.distilled ? [{ label: t("沉淀"), icon: "i-lucide-gem", onSelect: () => change("distill", row.id) }] : []),
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => { removing.value = row; } }]];
}
const entry_sources = row => row.distilled ? [] : (row.sources || [row.source]).filter(source => source?.room_id && source.message_id);
const active_draft = row => admissions.value.some(job => job.target === row.id && waiting_statuses.has(job.status));
const organized = computed(() => confirmed.value.organized?.stale ? null : confirmed.value.organized);
// The organized text ends sentences with entry ids like [e3] for the host to cite; here they become small numbered tags
// (the rule's place in the list) that open that rule.
function organized_html(text) {
  const order = new Map(data.value.entries.map((row, index) => [row.id, { number: index + 1, text: first_line(row.text) }]));
  return bridge.render_room_markdown(text).replace(/\s*\[([A-Za-z0-9_-]+)\]/g, (whole, id) => {
    const entry = order.get(id);
    if (!entry) return whole;
    const title = entry.text.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
    return ` <button type="button" class="experience-anchor" data-entry="${id}" title="${title}">${entry.number}</button>`;
  });
}
function organized_click(event) {
  const id = event.target.closest?.("[data-entry]")?.dataset.entry;
  if (id) focus_id(id);
}
// Where a review led: how many of its suggestions ended in each state.
function log_result(row) {
  const items = report_items(row);
  if (!items.length) return row.source.cited === "scheduled" ? t("没有建议") : "";
  const counts = {};
  for (const item of items) counts[experience_status(item.status)] = (counts[experience_status(item.status)] || 0) + 1;
  return Object.entries(counts).map(([label, count]) => count > 1 ? t("{label} {count}", { label, count }) : label).join(" · ");
}

// Coming from a dispatch card, a room's intent line, MOSS's review or the review history: scroll the
// rule or suggestion to the middle and mark it briefly; 这条不对 opens it for editing.
const highlighted = ref("");
async function focus_id(id) {
  if (!id) return;
  if (!data.value.suggestions.some(item => item.id === id)) tab.value = "host";
  await nextTick();
  const element = document.getElementById("experience-" + id);
  if (!element) return;
  element.scrollIntoView({ block: "center" });
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
}
const focus_target = () => focus_id(props.target);
// Marks a rule in place for two seconds without scrolling (after applying a suggestion here).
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
  .filter(item => item.review_id === row.source.message_id && (item.stage || "product") !== "intent")
  .map(item => experience_with_admission(item, admissions.value));
const report_date = row => short_date(row?.created_at);
/** The review window and sample totals the program recorded, shown in the display time zone. */
const report_scope = row => {
  const { from, to, samples } = row?.source || {};
  if (!from || !to) return "";
  const range = t("{from} 至 {to}", { from: short_time(from), to: short_time(to) });
  return samples ? t("{range} · 任务链 {chains} · 派活 {messages}", { range, chains: samples.chains, messages: samples.messages }) : range;
};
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
function open_item(item) {
  if (item.decided_at) { if (item.entry_id) focus_id(item.entry_id); return; }
  focus_id(item.id);
}

// The waiting suggestions, grouped by where they came from: each MOSS review under its own header (its report), then the
// ones raised in rooms. A new MOSS report with nothing to confirm still shows its header until it is read.
const opened = ref({});
const admission_open = item => opened.value[item.id] ?? item.status === "conflict";
const groups_waiting = computed(() => {
  const items = data.value.suggestions, list = [];
  for (const row of reports.value) {
    const rows = items.filter(item => daily(item) && item.review_id === row.source.message_id);
    if (rows.length || row === unread_report.value || (report_open.value && report_shown.value === row)) list.push({ key: `review:${row.source.message_id}`, report: row, rows });
  }
  list.reverse();
  const loose = items.filter(item => daily(item) && !report_of(item));
  if (loose.length) list.push({ key: "moss", report: null, moss: true, rows: loose });
  const personal = items.filter(item => item.admission?.origin === "owner");
  if (personal.length) list.push({ key: "owner", report: null, owner: true, rows: personal });
  // Room suggestions by the room summary they came from (or by room for single ideas), newest first.
  const rooms = new Map();
  for (const item of items.filter(row => !daily(row) && row.admission?.origin !== "owner")) {
    const summary = item.summary_message_id ?? item.admission?.summary_message_id;
    const room = item.source?.room_id ?? item.room_id ?? "";
    const key = summary != null ? `summary:${summary}` : `room:${room}`;
    if (!rooms.has(key)) rooms.set(key, { key, report: null, room, summary, at: item.created_at || item.admission?.created_at || "", rows: [] });
    rooms.get(key).rows.push(item);
  }
  list.push(...[...rooms.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))));
  return list;
});
const first_line = text => String(text || "").split("\n").find(line => line.trim()) || "";
const kind_of = item => item.remove ? t("删除") : item.previous ? t("修改") : t("新增");
const admission_operation = operation => ({
  add: t("新增"), edit: t("修改"), enable: t("启用"), disable: t("停用"), remove: t("删除"),
  distill: t("沉淀"), "revoke-source": t("撤掉这处依据"), room_strategy: t("房间策略"), workflow: t("工作流"),
})[operation];
// Short-term rules end on a date the user chose; shown as days left in the user's time zone.
// 期限 on a rule: a date ends the rule after that day (display time zone); clearing it makes the rule long-term.
// Applied at once without a MOSS check: it changes when the rule stops, not what it says.
const expiry_draft = ref(null);
function start_expiry(row) {
  expiry_draft.value = { id: row.id, day: row.expires_at ? calendar_day(Date.parse(row.expires_at) - 1) : calendar_day(Date.now() + 7 * 86400000) };
}
async function save_expiry(id, day) {
  expiry_draft.value = null;
  let expires_at = null;
  if (day) {
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    expires_at = new Date(local_midnight(next)).toISOString();
  }
  try { await bridge.manage_experience({ action: "expiry", id, expires_at }); }
  catch (error) { bridge.notify("error", error.message); }
}
const expiry_soon = value => value && Date.parse(value) - Date.now() <= 86400000;
function expiry_label(value) {
  if (!value) return "";
  const days = Math.ceil((new Date(value) - Date.now()) / 86400000);
  return days > 0 ? t("还剩 {count} 天", { count: days }) : t("今天到期");
}
function decide(job, action, choice) {
  const fields = { attempt: job.attempt, entries_revision: job.entries_revision };
  if (choice) fields.choice = choice;
  if (choice === "separate") fields.text = separation.value[job.id]?.trim();
  return change(action, job.id, fields);
}
function admission_failure(failure) {
  if (failure === "not_configured") return t("请先配置 MOSS。");
  if (failure === "timeout") return t("等待 MOSS 检查超时。");
  if (failure === "delivery") return t("未能送达 MOSS，请检查软件登录或额度后重试。");
  return t("MOSS 没有完成这次检查。");
}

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

// Daily-review suggestions can be chosen together and applied, dismissed or sent back to MOSS at once.
const selected = ref([]);
const sources_open = ref({});
const selected_items = computed(() => data.value.suggestions.filter(item => !item.admission && selected.value.includes(item.id) && item.status !== "refining"));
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
function follow_source(source) {
  emit("source", source, { scroll: page.value.scrollTop, tab: tab.value });
}
onMounted(async () => {
  if (props.restore) page.value.scrollTop = props.restore.scroll;
  focus_target();
  await refresh();
  const target = confirmed.value.entries.find(row => row.id === props.target);
  const suggestion = data.value.suggestions.some(item => item.id === props.target);
  if (props.target && !target && !suggestion) bridge.notify("info", t("这条经验已删除。"));
  else if (props.correcting && target) start(target);
  else focus_target();
});

// Suggestions shown here count as seen, so the sidebar dot lights again only for new ones.
const review = computed(() => confirmed.value.review || { configured: false, enabled: false, at: "08:00" });
// What MOSS looks at and what it may suggest. Each change shows at once and saves alone; a failure puts back only that field.
const REVIEW_LENSES = [
  { key: "friction", label: t("介入多的"), hint: t("停止、撤回、改派、👎多的房间") },
  { key: "smooth", label: t("做得好的"), hint: t("一次派活就完成、你点了 👍 或直接采纳的房间") },
  { key: "costly", label: t("花得多的"), hint: t("额度或耗时最高的任务") },
  { key: "used_rules", label: t("用过经验的"), hint: t("派活时引用过经验的房间，看经验见效没有") },
];
const REVIEW_KINDS = [
  { key: "rule", label: t("经验"), hint: t("提出给主持人的经验") },
  { key: "workflow", label: t("工作流"), hint: t("重复三次以上的做法，起草成工作流") },
];
const ROOM_LISTS = [
  { field: "pinned_rooms", label: t("指定的房间"), hint: t("下次复盘一定看，看过就清掉") },
  { field: "exclude_rooms", label: t("不看的房间"), hint: t("复盘时跳过这些房间") },
];
const review_patch = ref({}), run_pending = ref(false);
const review_view = computed(() => ({ kinds: { rule: true, workflow: true }, lenses: ["friction", "smooth"], exclude_rooms: [], pinned_rooms: [],
  ...Object.fromEntries(["kinds", "lenses", "exclude_rooms", "pinned_rooms"].filter(key => review.value[key]).map(key => [key, review.value[key]])), ...review_patch.value }));
const review_rooms = computed(() => (view.value.rooms || []).filter(room => !room.system_kind && !room.archived));
async function save_review_fields(fields) {
  review_patch.value = { ...review_patch.value, ...fields };
  try { await bridge.manage_experience({ action: "review", mode: "set", ...fields }); }
  catch (error) { bridge.notify("error", error.message); }
  finally {
    review_patch.value = Object.fromEntries(Object.entries(review_patch.value).filter(([key, value]) => fields[key] !== value));
  }
}
const save_review_field = (field, value) => save_review_fields({ [field]: value });
const toggle_lens = (key, on) => save_review_field("lenses", on ? [...review_view.value.lenses, key] : review_view.value.lenses.filter(item => item !== key));
const toggle_kind = (key, on) => save_review_field("kinds", { ...review_view.value.kinds, [key]: on });
// A room is either skipped or pinned for the next review, never both: choosing one takes it out of the other in the same write.
function toggle_room(field, id, on) {
  const other = field === "exclude_rooms" ? "pinned_rooms" : "exclude_rooms";
  const fields = { [field]: on ? [...review_view.value[field], id] : review_view.value[field].filter(item => item !== id) };
  if (on && review_view.value[other].includes(id)) fields[other] = review_view.value[other].filter(item => item !== id);
  save_review_fields(fields);
}
const room_lists = ref({});
async function run_review() {
  run_pending.value = true;
  try { await bridge.manage_experience({ action: "review", mode: "run" }); bridge.notify("info", t("已交给 MOSS，复盘完成后结果会出现在这里。")); }
  catch (error) { bridge.notify("error", error.message); }
  finally { setTimeout(() => { run_pending.value = false; }, 3000); }
}
// The time wheel edits "HH:MM" directly, the same wheel as a discussion's time limit.
function pick_time(time) { if (time === at.value) return; at.value = time; time_edited.value = true; }
// The time row is a big clock that opens the wheel in place; closing it saves once (nothing is saved while turning).
const time_open = ref(false), time_picker = ref(null);
function toggle_time() {
  if (!time_open.value) { time_open.value = true; return; }
  time_picker.value?.settle();
  time_open.value = false;
  if (time_edited.value && at.value !== review_at.value) save_review(true);
}
watch(review_open, open => { if (!open && time_open.value) toggle_time(); });
// The schedule is saved with the display time zone; showing it via next_run keeps it right after the display zone changes.
const review_at = computed(() => review.value.next_run ? format_clock_time(review.value.next_run, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : review.value.at);
function open_review() { time_edited.value = false; at.value = review_at.value; review_open.value = true; refresh(); }
watch(review_at, (time) => { if (!time_edited.value) at.value = time; });
async function save_review(enabled) {
  review_busy.value = enabled;
  try {
    await bridge.manage_experience({ action: "review", mode: enabled ? "on" : "off", at: at.value, timezone: display_timezone() });
    time_edited.value = false;
    at.value = review_at.value;
  }
  catch (error) {
    // Only this setting goes back; the reason shows in the corner.
    time_edited.value = false;
    at.value = review_at.value;
    bridge.notify("error", error.message);
  }
  finally { review_busy.value = null; }
}
const unseen = computed(() => confirmed.value.suggestions.filter(item => item.stage !== "intent" && !item.seen).map(item => item.id));
watch(() => unseen.value.join(","), async ids => {
  if (!ids) return;
  try { await bridge.manage_experience({ action: "seen", ids: ids.split(",") }); }
  catch (error) { bridge.notify("error", error.message); }
}, { immediate: true });

async function change(action, id, fields = {}) {
  const key = id || "new";
  if (pending.value[key]) return;
  pending.value[key] = true;
  if (!admissions.value.some(job => job.id === id)) changes.value[key] = { action, ...fields };
  const original = draft.value;
  if (action === "add" || action === "edit") draft.value = null;
  try {
    const snapshot = await bridge.manage_experience({ action, id, ...fields });
    delete edits.value[key];
    if (action === "resolve") delete separation.value[key];
    // The rule that came into force from a suggestion is marked briefly in the list below.
    const settled = snapshot?.admissions?.find(row => row.id === id && ["effective", "unreviewed"].includes(row.status));
    if (settled) mark(settled.proposal?.merge_into || settled.entry_id);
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
  draft.value = { id: row?.id || "", text: row?.text || "" };
  await nextTick();
  const field = document.querySelector(".experience-editor textarea");
  field?.scrollIntoView({ block: "nearest" });
  field?.focus();
}
function save() {
  const { id, text } = draft.value;
  return change(id ? "edit" : "add", id || undefined, { text });
}
</script>

<template>
  <section ref="page" class="experience-page" :class="{ 'has-batch': selected_items.length, 'is-narrow': narrow }" :aria-label="t('经验')">
    <p v-if="!available" class="experience-empty">{{ unavailable_reason }}</p>
    <template v-else>
      <!-- Left column (top row when narrow): one page per kind of thing, like the MOSS window's list. -->
      <nav class="experience-nav" :aria-label="t('经验视图')">
        <template v-for="name in TABS" :key="name">
          <h3 v-if="name === 'host'" class="experience-nav-group">{{ t("提示词") }}</h3>
          <button type="button" class="experience-nav-item" :class="{ 'is-gap': name === 'workflows' }" :aria-current="tab === name ? 'page' : undefined" @click="tab = name">
            <span class="experience-nav-name">{{ TAB_LABELS[name]() }}<span v-if="nav_count(name)" class="experience-count">{{ nav_count(name) }}</span></span>
            <small class="experience-nav-note">{{ TAB_NOTES[name]() }}</small>
          </button>
        </template>
      </nav>
      <div class="experience-main">
      <header class="experience-head">
        <div class="experience-head-text"><h2>{{ TAB_LABELS[tab]() }}</h2><p>{{ TAB_NOTES[tab]() }}</p></div>
        <div id="experience-head-action" class="experience-head-action">
          <UButton v-if="tab === 'host'" icon="i-lucide-plus" :label="t('添加')" size="sm" class="channel-primary-button" @click="start()" />
        </div>
      </header>
      <!-- ① MOSS's daily review: set up or not, on or off, when it ran last and what it found. -->
      <section v-if="tab === 'overview'" class="experience-card experience-status" :class="`is-${moss_state}`" :aria-label="t('每日复盘')">
        <button type="button" class="experience-moss" :title="moss_picture.title" @click="moss_state === 'unconfigured' ? setup_moss() : bridge.open_steward()">
          <img :src="moss_picture.src" alt="" class="experience-moss-avatar" />
          <i class="experience-moss-dot" :class="moss_state === 'unconfigured' ? 'is-off' : moss_busy ? 'is-busy' : last_attempt && last_attempt.status !== 'sent' ? 'is-warning' : 'is-idle'" />
        </button>
        <div class="experience-status-text">
          <button type="button" class="experience-status-title" @click="moss_state === 'unconfigured' ? setup_moss() : bridge.open_steward()">
            {{ moss_state === "unconfigured" ? t("还没有配置 MOSS") : moss_state === "off" ? t("MOSS · 每日复盘未开启") : t("MOSS · 每日复盘") }}
          </button>
          <p class="experience-status-detail" :class="{ 'is-split': moss_state === 'on' && (last_attempt || last_report) }">
            <template v-if="moss_state === 'unconfigured'">{{ t("配置后，新经验会先由它检查再生效，它也可以每天替你复盘。") }}</template>
            <template v-else-if="moss_state === 'off'">{{ t("开启后，MOSS 每天复盘你介入较多的房间，建议放到这里。") }}</template>
            <template v-else-if="last_attempt">
              <span class="experience-status-when">{{ t("每天 {time}", { time: review_at }) }}</span><span class="experience-status-sep"> · </span>
              <span class="experience-status-last" :class="{ 'is-warning': last_attempt.status !== 'sent' }" :title="short_time(last_attempt.at || last_attempt.scheduled_for)">{{ attempt_text(last_attempt) }}</span>
            </template>
            <template v-else-if="last_report">
              <span class="experience-status-when">{{ t("每天 {time}", { time: review_at }) }}</span><span class="experience-status-sep"> · </span>
              <button type="button" class="experience-status-last" @click="follow_source(last_report.source)">{{ t("上次 {when} · {result}", { when: short_time(last_report.created_at), result: first_sentence(last_report.text) }) }}</button>
            </template>
            <template v-else>{{ t("每天 {time} · 还没有复盘过", { time: review_at }) }}</template>
          </p>
        </div>
        <div class="experience-status-tools">
          <UButton v-if="moss_state === 'unconfigured'" size="sm" variant="soft" :label="t('配置 MOSS')" @click="setup_moss" />
          <template v-else>
            <UButton v-if="moss_state === 'off'" size="sm" variant="soft" :label="t('开启')" @click="open_review" />
            <UButton size="sm" :variant="moss_state === 'off' ? 'ghost' : 'soft'" :color="moss_state === 'off' ? 'neutral' : undefined" class="experience-chat"
              :class="{ 'is-secondary': moss_state === 'off' }" :label="t('和 MOSS 聊')" @click="bridge.open_steward()" />
            <UButton v-if="moss_state === 'on'" icon="i-lucide-message-circle" size="sm" variant="soft" class="experience-chat-icon"
              :aria-label="t('和 MOSS 聊')" :title="t('和 MOSS 聊')" @click="bridge.open_steward()" />
            <UButton icon="i-lucide-settings" size="sm" color="neutral" variant="ghost" :aria-label="t('每日复盘设置')" :title="t('每日复盘设置')" @click="open_review" />
          </template>
        </div>
      </section>

      <!-- ② What waits for the owner; absent when nothing does. -->
      <p v-if="(tab === 'overview' || tab === 'workflows') && !shown_groups.length" class="experience-meta experience-none">{{ tab !== "workflows" ? t("没有要你处理的。") : workflow_history.length ? t("还没有待确认的工作流建议。") : t("还没有工作流建议。") }}</p>
      <section v-if="(tab === 'overview' || tab === 'workflows') && shown_groups.length" class="experience-section experience-waiting" :aria-label="t('待你确认')">
        <h2 class="experience-waiting-heading">{{ t("待你确认") }}<span class="experience-count">{{ shown_groups.reduce((sum, group) => sum + group.rows.length, 0) }}</span></h2>
        <div v-for="group in shown_groups" :key="group.key" class="experience-group experience-waiting-group">
          <header class="experience-waiting-head" :class="{ 'is-moss': group.report || group.moss }">
            <UIcon :name="group.report || group.moss ? 'i-lucide-sparkles' : group.owner ? 'i-lucide-pencil-line' : 'i-lucide-messages-square'" class="experience-waiting-icon" />
            <button v-if="group.report" type="button" class="experience-waiting-title is-toggle" :aria-expanded="report_open && report_shown === group.report"
              @click="report_open && report_shown === group.report ? (report_open = false) : open_report(group.report)">
              <strong>{{ t("MOSS 复盘 · {time}", { time: short_time(group.report.created_at) }) }}<UIcon name="i-lucide-chevron-down" class="experience-waiting-chevron" :class="{ 'is-up': report_open && report_shown === group.report }" /><span v-if="report_scope(group.report)" class="experience-waiting-scope">{{ report_scope(group.report) }}</span></strong>
              <span v-if="!(report_open && report_shown === group.report)" class="experience-waiting-summary">{{ first_line(group.report.text) }}</span>
            </button>
            <div v-else class="experience-waiting-title">
              <strong>{{ group.moss ? t("MOSS 复盘") : group.owner ? t("你提交的") : group.summary != null ? t("房间总结 · {room} · {time}", { room: room_name(group.room), time: short_time(group.at) }) : t("来自房间 · {room}", { room: room_name(group.room) }) }}</strong>
            </div>
            <UButton v-if="group.report" icon="i-lucide-external-link" size="xs" color="neutral" variant="ghost" class="experience-waiting-source"
              :aria-label="t('MOSS 记录')" :title="t('MOSS 记录')" @click="follow_source(group.report.source)" />
            <p v-if="group.report && report_open && report_shown === group.report" class="experience-text experience-report-text">{{ group.report.text }}</p>
          </header>
          <p v-if="!group.rows.length" class="experience-waiting-none">{{ t("这次没有需要你确认的建议。") }}</p>
          <template v-for="item in group.rows" :key="item.id">
          <article v-if="item.admission" :id="'experience-' + item.id" class="experience-pending experience-admission"
            :class="{ 'is-highlighted': highlighted === item.id, 'is-checking': item.status === 'checking' }" tabindex="-1">
            <span class="experience-kind is-rule"><UIcon name="i-lucide-lightbulb" /></span>
            <div class="experience-pending-main">
              <p v-if="['checking', 'failed'].includes(item.status)" class="experience-admission-line">{{ item.text }}</p>
              <button v-else type="button" class="experience-admission-line" :aria-expanded="admission_open(item)"
                @click="opened[item.id] = !admission_open(item)">
                <template v-if="diffs[item.id]"><span v-for="(part, index) in diffs[item.id].added" :key="index" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template>
                <template v-else>{{ item.text }}</template>
                <UIcon v-if="item.status !== 'conflict'" name="i-lucide-chevron-down" class="experience-admission-chevron" :class="{ 'is-up': admission_open(item) }" />
              </button>
              <div class="experience-admission-foot">
                <div class="experience-tags">
                  <span class="experience-tag" :class="{ 'is-busy': item.status === 'checking', 'is-warning': item.status === 'conflict', 'is-error': item.status === 'failed' && review.configured !== false }" role="status"
                    :title="item.status === 'failed' ? (review.configured === false ? t('没有配置 MOSS，未经检查') : admission_failure(item.admission.failure)) : undefined">
                    <UIcon v-if="item.status === 'checking'" name="i-lucide-loader" class="animate-spin" />
                    {{ item.status === "checking" ? t("检查中") : item.status === "conflict" ? t("有冲突") : item.status === "failed" ? (review.configured === false ? t("未检查") : item.admission.failure === "timeout" ? t("检查超时") : item.admission.failure === "delivery" ? t("没送到 MOSS") : t("检查失败")) : item.admission.proposal?.merge_into ? t("并入已有的一条") : item.status === "awaiting_confirmation" ? admission_operation(item.admission.operation) : experience_status(item.status) }}
                  </span>
                  <span class="experience-tag">{{ item.kind === "workflow" || item.admission.operation === "workflow" ? t("工作流") : t("提示词") }}</span>
                  <span v-if="item.admission.operation === 'room_strategy' && (item.admission.room_id || item.room_id)" class="experience-tag">{{ room_name(item.admission.room_id || item.room_id) }}</span>
                  <span v-if="(item.admission.evidence_count ?? item.evidence_count) === 1" class="experience-tag" :title="t('你在房间里要求总结，只有一处你的原话作依据')">{{ t("1 处依据") }}</span>
                  <span v-if="item.admission.expires_at || item.expires_at" class="experience-tag">{{ t("到 {date}", { date: short_date(item.admission.expires_at || item.expires_at) }) }}</span>
                </div>
                <div class="experience-pending-tools">
                <UButton v-if="item.status === 'checking'" icon="i-lucide-external-link" size="xs" color="neutral" variant="ghost" :aria-label="t('打开 MOSS')" :title="t('打开 MOSS')" @click="bridge.open_steward()" />
                <UButton v-else-if="item.status === 'awaiting_confirmation'" size="xs" variant="soft" :label="t('生效')" :loading="pending[item.id]" @click="decide(item.admission, 'confirm')" />
                <UButton v-else-if="item.status === 'conflict'" size="xs" :variant="admission_open(item) ? 'ghost' : 'soft'" :color="admission_open(item) ? 'neutral' : undefined"
                  :label="admission_open(item) ? t('收起') : t('处理')" @click="opened[item.id] = !admission_open(item)" />
                <template v-else-if="item.status === 'failed'">
                  <UButton v-if="item.admission.can_direct_enable && review.configured === false" size="xs" variant="soft" :disabled="pending[item.id]" :label="t('启用')" :title="t('没有配置 MOSS，未经检查直接启用')" @click="change('direct-enable', item.id)" />
                  <UButton v-if="review.configured !== false" size="xs" variant="soft" :disabled="pending[item.id]" :label="t('重试')" @click="change('retry', item.id)" />
                </template>
                <UDropdownMenu v-if="['awaiting_confirmation', 'failed', 'conflict'].includes(item.status)" :items="[[
                  ...(review.configured ? [{ label: t('和 MOSS 聊这条'), icon: 'i-lucide-message-circle', onSelect: () => bridge.chat_with_moss(item.text) }] : []),
                  { label: t('不要了'), icon: 'i-lucide-x', onSelect: () => change('reject', item.id) }]]" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[item.id]" :aria-label="t('更多操作')" :title="t('更多操作')" />
                </UDropdownMenu>
              </div>
              </div>
              <div v-if="!['checking', 'failed'].includes(item.status) && admission_open(item)" class="experience-pending-detail">
                <template v-if="item.status === 'awaiting_confirmation'">
                  <small>{{ item.admission.proposal?.before == null && item.previous ? t("提交原文") : t("原来") }}</small>
                  <p class="experience-previous"><template v-if="diffs[item.id]"><span v-for="(part, index) in diffs[item.id].removed" :key="index" :class="{ 'experience-removed': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.previous ?? t("没有旧条目") }}</template></p>
                  <small>{{ t("生效后") }}</small>
                  <p v-if="item.admission.proposal?.after != null"><template v-if="diffs[item.id]"><span v-for="(part, index) in diffs[item.id].added" :key="index" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.admission.proposal.after }}</template></p>
                  <p v-else>{{ t("这条经验将被移除。") }}</p>
                  <template v-for="removed in item.admission.proposal?.removed || []" :key="removed.id">
                    <template v-if="removed.id !== item.admission.target"><small>{{ t("将删除") }}</small><p class="experience-previous">{{ removed.text }}</p></template>
                  </template>
                  <details v-if="item.admission.proposal?.organized_text" class="experience-draft-text">
                    <summary>{{ t("查看整理稿全文") }}</summary>
                    <div class="markdown-body experience-organized" @click="organized_click" v-html="organized_html(item.admission.proposal.organized_text)" />
                  </details>
                </template>
                <template v-else-if="item.status === 'conflict'">
                  <template v-for="conflict in item.admission.conflicts || []" :key="conflict.id">
                    <small>{{ t("已有的一条") }}</small><p class="experience-previous">{{ conflict.text }}</p>
                    <small>{{ t("冲突在哪") }}</small><p>{{ conflict.scenario }}</p>
                  </template>
                  <div class="experience-actions">
                    <UButton size="xs" color="neutral" variant="outline" :disabled="pending[item.id]" :label="t('都保留')" :title="t('两条都留，写清各管什么')" @click="separation[item.id] = item.admission.text" />
                    <UButton size="xs" color="neutral" variant="outline" :disabled="pending[item.id]" :label="t('替换')" :title="t('用新的替换旧的')" @click="decide(item.admission, 'resolve', 'replace')" />
                    <UButton size="xs" color="neutral" variant="ghost" :disabled="pending[item.id]" :label="t('放弃')" :title="t('不要新的')" @click="decide(item.admission, 'resolve', 'discard')" />
                  </div>
                  <form v-if="separation[item.id] !== undefined" class="experience-editor" @submit.prevent="decide(item.admission, 'resolve', 'separate')">
                    <label>{{ t("写清新旧条目各在什么情况下适用") }}<textarea v-model="separation[item.id]" class="experience-field" rows="3" maxlength="4000" required /></label>
                    <div class="experience-actions">
                      <UButton size="xs" variant="soft" type="submit" :disabled="pending[item.id] || !separation[item.id]?.trim() || separation[item.id].trim() === item.admission.text" :label="t('提交检查')" />
                      <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" @click="delete separation[item.id]" />
                    </div>
                  </form>
                </template>
                <ul v-if="item.admission.sources?.length" class="experience-sources">
                  <li v-for="from in item.admission.sources" :key="from.room_id + ':' + from.message_id">
                    <button type="button" class="experience-link" @click="follow_source(from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
                  </li>
                </ul>
              </div>
            </div>
          </article>
          <article v-else :id="'experience-' + item.id" class="experience-pending"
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
                <span v-if="item.kind === 'workflow'" class="experience-tag">{{ t("工作流") }}</span>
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
                    <UButton v-if="!item.remove && item.kind !== 'workflow'" size="xs" color="neutral" variant="outline" :label="t('修改')" @click="edits[item.id] = item.text" />
                    <UButton v-if="daily(item)" size="xs" color="neutral" variant="outline" :label="t('聊聊')" :title="t('和 MOSS 继续聊')" @click="refine([item])" />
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
          </template>
        </div>
      </section>

      <!-- ③ The pages; the waiting suggestions above show on 总览 (all) and 工作流建议 (workflows only). -->
      <button v-if="tab === 'host' && waiting_rules" type="button" class="experience-link experience-waiting-jump" @click="tab = 'overview'">{{ t("{count} 条待确认", { count: waiting_rules }) }} ›</button>
      <ExperiencePreview v-if="tab === 'preview'" head-target="#experience-head-action" :entries="data.entries" :revision="String(confirmed.revision ?? '')" :render-strategy="organized_html"
        @go="go" @entry="id => go({ tab: 'host', focus: id })" @options="list => { preview_hosts = list.filter(item => item.role === 'host' && item.in_use).map(item => item.model); }" />
      <ExperienceMembers v-else-if="tab === 'members'" :key="'members' + jump.key" :focus="jump.focus" :add="jump.add" head-target="#experience-head-action" />
      <ExperienceBuiltin v-else-if="tab === 'builtin'" :key="'builtin' + jump.key" :focus="jump.focus" :in-use="preview_hosts" @write="write_model_rule" />

      <!-- ④-A The rules, grouped by where they came from. -->
      <template v-else-if="tab === 'host'">
        <section v-for="group in entry_groups.filter(group => group.key === 'mine' || group.rows.length)" :key="group.key" class="experience-section">
          <h2 class="experience-group-title">{{ group.title }}</h2>
          <form v-if="group.key === 'mine' && draft && !draft.id" class="experience-group experience-editor experience-new" @submit.prevent="save">
            <label>{{ t("经验正文") }}<textarea v-model="draft.text" class="experience-field" rows="3" maxlength="4000" required /></label>
            <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!draft.text.trim() || pending.new" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" /></div>
          </form>
          <div v-if="group.key === 'mine' && !data.entries.length && !draft" class="experience-group experience-empty-card is-first">
            <strong>{{ t("还没有经验") }}</strong>
            <p>{{ t("写下你希望主持人一直记住的做法，或者等 MOSS 复盘后提出来。") }}</p>
            <UButton icon="i-lucide-plus" size="sm" variant="soft" :label="t('添加')" @click="start()" />
          </div>
          <ul v-if="group.rows.length" class="experience-group">
            <li v-for="row in group.rows" :id="'experience-' + row.id" :key="row.id" class="experience-row" :class="{ 'is-off': !row.enabled, 'is-highlighted': highlighted === row.id }" tabindex="-1">
              <form v-if="draft && draft.id === row.id" class="experience-editor" @submit.prevent="save">
                <label>{{ t("经验正文") }}<textarea v-model="draft.text" class="experience-field" rows="4" maxlength="4000" required /></label>
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!draft.text.trim() || pending[row.id]" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" /></div>
              </form>
              <template v-else>
                <div class="experience-row-main">
                  <ul v-if="bullet_lines(row.text)" class="experience-bullets" :class="{ 'is-folded': bullet_lines(row.text).length > FOLDED_LINES && !expanded[row.id] }">
                    <li v-for="(line, index) in bullet_lines(row.text)" :key="index">{{ line }}</li>
                  </ul>
                  <p v-else class="experience-text" :class="{ 'is-folded': long_text(row.text) && !expanded[row.id] }">{{ row.text }}</p>
                  <button v-if="(bullet_lines(row.text)?.length || 0) > FOLDED_LINES || (!bullet_lines(row.text) && long_text(row.text))" type="button" class="experience-link" @click="expanded[row.id] = !expanded[row.id]">{{ expanded[row.id] ? t("收起") : t("展开") }}</button>
                  <p class="experience-meta">
                    <button v-if="entry_sources(row).length" type="button" class="experience-link" :aria-expanded="Boolean(sources_open[row.id])" @click="sources_open[row.id] = !sources_open[row.id]">{{ t('出处 {count} 处', { count: entry_sources(row).length }) }}</button>
                    <span v-else-if="!row.distilled && learned(row)">{{ source_label(row.source) }}</span>
                    <span>{{ entry_sources(row).length || (!row.distilled && learned(row)) ? " · " : "" }}{{ short_date(row.updated_at) }}</span>
                    <template v-if="usage_label(row)"> · <button type="button" class="experience-link" :aria-expanded="Boolean(citations[row.id])" @click="toggle_citations(row)">{{ usage_label(row) }}</button></template>
                    <span v-if="row.expires_at" class="experience-tag" :class="{ 'is-warning': expiry_soon(row.expires_at) }" :title="short_time(row.expires_at)">{{ expiry_label(row.expires_at) }}</span>
                    <span v-if="row.unreviewed" class="experience-tag">{{ t("未经整理") }}</span>
                    <span v-if="row.user_modified && learned(row)" class="experience-tag">{{ t("你改过") }}</span>
                  </p>
                  <form v-if="expiry_draft?.id === row.id" class="experience-expiry" @submit.prevent="save_expiry(row.id, expiry_draft.day)">
                    <input v-model="expiry_draft.day" type="date" class="experience-field" :min="calendar_day(Date.now())" :aria-label="t('期限')" required />
                    <UButton type="submit" size="xs" variant="soft" :label="t('保存')" />
                    <UButton v-if="row.expires_at" size="xs" color="neutral" variant="ghost" :label="t('改成长期')" @click="save_expiry(row.id, '')" />
                    <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" @click="expiry_draft = null" />
                  </form>
                  <ul v-if="citations[row.id]" class="experience-sources">
                    <li v-if="!citations[row.id].rows" class="experience-meta">{{ t("读取中…") }}</li>
                    <li v-for="item in citations[row.id].rows || []" :key="item.room_id + ':' + item.message_id">
                      <button type="button" class="experience-link" @click="follow_source(item)">{{ t("{room} #{id}", { room: item.room_title || room_name(item.room_id), id: item.message_id }) }} · {{ short_time(item.created_at) }}</button>
                    </li>
                  </ul>
                  <ul v-if="sources_open[row.id] && entry_sources(row).length" class="experience-sources">
                    <li v-for="from in entry_sources(row)" :key="from.room_id + ':' + from.message_id" class="experience-source-row">
                      <button type="button" class="experience-link" @click="follow_source(from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
                      <span v-if="from.excerpt" class="experience-source-excerpt">{{ from.excerpt }}</span>
                      <UButton size="xs" color="neutral" variant="ghost" :label="t('撤掉')" :title="t('撤掉这处依据')" :disabled="pending[row.id] || active_draft(row)" @click="change('revoke-source', row.id, { room_id: from.room_id, message_id: from.message_id })" />
                    </li>
                  </ul>
                </div>
                <div class="experience-row-tools">
                  <USwitch :model-value="row.enabled" size="sm" :disabled="pending[row.id] || active_draft(row)" :title="active_draft(row) ? t('这条经验已有待入库的修改。') : undefined" :aria-label="row.enabled ? t('停用这条经验') : t('启用这条经验')" @update:model-value="change($event ? 'enable' : 'disable', row.id)" />
                  <UDropdownMenu :items="row_menu(row)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                    <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[row.id] || active_draft(row)" :aria-label="t('更多操作')" :title="active_draft(row) ? t('这条经验已有待入库的修改。') : t('更多操作')" />
                  </UDropdownMenu>
                </div>
              </template>
            </li>
          </ul>
        </section>
        <section v-if="model_rules.length || (rule_draft && !model_rules.some(rule => rule.id === rule_draft.id))" class="experience-section">
          <h2 class="experience-group-title">{{ t("按模型") }}</h2>
          <ul class="experience-group">
            <li v-if="rule_draft && !model_rules.some(rule => rule.id === rule_draft.id)" :id="'experience-' + rule_draft.id" class="experience-row">
              <form class="experience-editor" @submit.prevent="save_model_rule">
                <label>{{ t("{model} 主持时", { model: rule_draft.model }) }}<textarea v-model="rule_draft.text" class="experience-field" rows="3" maxlength="4000" required /></label>
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!rule_draft.text.trim()" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="rule_draft = null" /></div>
              </form>
            </li>
            <li v-for="rule in model_rules" :id="'experience-' + rule.id" :key="rule.id" class="experience-row" :class="{ 'is-off': !rule.enabled, 'is-highlighted': highlighted === rule.id }" tabindex="-1">
              <form v-if="rule_draft?.id === rule.id" class="experience-editor" @submit.prevent="save_model_rule">
                <textarea v-model="rule_draft.text" class="experience-field" rows="3" maxlength="4000" required :aria-label="rule.model" />
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!rule_draft.text.trim()" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="rule_draft = null" /></div>
              </form>
              <template v-else>
                <div class="experience-row-main">
                  <p class="experience-text">{{ rule.text }}</p>
                  <p class="experience-tags"><span class="experience-tag">{{ t("{model} 主持时", { model: rule.model }) }}</span></p>
                </div>
                <div class="experience-row-tools">
                  <USwitch :model-value="rule.enabled" size="sm" :aria-label="rule.model" @update:model-value="save_host_rule(bridge, rule.id, { enabled: $event })" />
                  <UDropdownMenu :items="model_rule_menu(rule)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                    <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('更多操作')" :title="t('更多操作')" />
                  </UDropdownMenu>
                </div>
              </template>
            </li>
          </ul>
        </section>
      </template>

      <!-- ④-C The review log: each row opens where it happened. -->
      <section v-else-if="tab === 'log' || tab === 'overview'" class="experience-section">
        <div v-if="tab === 'overview'" class="experience-group-head"><h2 class="experience-group-title">{{ t("最近") }}</h2><button type="button" class="experience-link" @click="tab = 'log'">{{ t("全部") }} ›</button></div>
        <p v-if="!confirmed.reviews?.length" class="experience-group experience-empty-card">{{ t("还没有复盘记录。") }}</p>
        <ul v-else class="experience-group">
          <li v-for="row in [...(confirmed.reviews || [])].reverse().slice(0, tab === 'overview' ? 5 : undefined)" :key="row.source.room_id + ':' + row.source.message_id" class="experience-log-row">
            <div class="experience-log-line">
              <button type="button" class="experience-log-main" @click="follow_source(row.source)">
                <span class="experience-log-text">{{ first_line(row.text) }}</span>
                <span class="experience-tags">
                  <span class="experience-tag">{{ row.source.kind === "moss" ? t("MOSS 每日复盘") : row.source.kind === "host" ? room_name(row.source.room_id) : t("你") }}</span>
                  <span class="experience-tag">{{ short_time(row.created_at) }}</span>
                  <span v-if="report_scope(row)" class="experience-tag">{{ report_scope(row) }}</span>
                  <span v-if="log_result(row)" class="experience-tag is-result">{{ log_result(row) }}</span>
                </span>
              </button>
              <UButton v-if="row.source.cited === 'scheduled' && report_items(row).length" size="xs" color="neutral" variant="ghost"
                :icon="log_open[row.source.message_id] ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" :aria-label="t('展开')" @click="log_open[row.source.message_id] = !log_open[row.source.message_id]" />
              <UIcon v-else name="i-lucide-chevron-right" class="experience-history-arrow" />
            </div>
            <ul v-if="log_open[row.source.message_id]" class="experience-sources">
              <li v-for="item in report_items(row)" :key="item.id">
                <button type="button" class="experience-history-item" @click="open_item(item)">
                  <UIcon :name="item.kind === 'workflow' ? 'i-lucide-workflow' : 'i-lucide-lightbulb'" :class="item.kind === 'workflow' ? 'is-workflow' : 'is-rule'" />
                  <span class="experience-history-text">{{ item.text }}</span>
                  <span class="experience-tag" :class="`is-${item.status || 'pending'}`">{{ experience_status(item.status) }}</span>
                </button>
              </li>
            </ul>
          </li>
        </ul>
      </section>

      <section v-if="tab === 'workflows' && workflow_history.length" class="experience-section">
        <h2 class="experience-group-title">{{ t("已处理") }}</h2>
        <ul class="experience-group">
          <li v-for="item in workflow_history" :key="item.id" class="experience-log-row">
            <div class="experience-log-line">
              <span class="experience-log-main">
                <span class="experience-log-text">{{ item.text }}</span>
                <span class="experience-tags"><span class="experience-tag" :class="`is-${item.status}`">{{ experience_status(item.status) }}</span><span class="experience-tag">{{ short_date(item.decided_at) }}</span></span>
              </span>
            </div>
          </li>
        </ul>
      </section>

      <div v-if="selected_items.length" class="experience-batch" role="toolbar" :aria-label="t('批量操作')">
        <span>{{ t("已选 {count} 条", { count: selected_items.length }) }}</span>
        <UButton size="sm" variant="soft" :label="t('应用 {count} 条', { count: selected_items.length })" @click="batch('accept')" />
        <UButton size="sm" color="neutral" variant="ghost" :label="t('交给 MOSS')" @click="refine(selected_items)" />
        <UButton size="sm" color="neutral" variant="ghost" :label="t('忽略')" @click="batch('dismiss')" />
        <UButton size="sm" icon="i-lucide-x" color="neutral" variant="ghost" :aria-label="t('取消选择')" @click="selected = []" />
      </div>
      </div>
    </template>
    <USlideover v-model:open="review_open" :title="t('每日复盘')">
      <template #body>
        <div class="review-settings" :class="{ 'is-off': !review.configured || !(review_busy ?? review.enabled), 'is-unconfigured': !review.configured }">
          <div class="review-group">
            <div v-if="review.configured" class="review-row">
              <span>{{ t("每日复盘") }}</span>
              <USwitch :model-value="review_busy ?? review.enabled" :disabled="review_busy !== null" :aria-label="t('每日复盘')" @update:model-value="save_review" />
            </div>
            <div v-else class="review-row">
              <span>{{ t("先配置 MOSS") }}</span>
              <UButton size="sm" variant="soft" :label="t('配置')" @click="setup_moss" />
            </div>
          </div>
          <h3 class="review-group-title review-dim">{{ t("何时") }}</h3>
          <div class="review-group review-dim">
            <div class="review-row">
              <span>{{ t("时间") }}</span>
              <button type="button" class="review-time" :class="{ 'is-open': time_open }" :aria-expanded="time_open" @click="toggle_time">{{ at || review_at }}</button>
            </div>
            <div v-if="time_open" class="review-wheel">
              <LimitPicker ref="time_picker" inline :clock="at || '08:00'" :clock-label="t('时间')" @update:clock="pick_time" />
            </div>
          </div>
          <p class="review-foot review-dim">{{ display_timezone() }}<template v-if="last_report"> · {{ t("上次 {when}", { when: short_time(last_report.created_at) }) }}</template></p>
          <h3 class="review-group-title review-ready">{{ t("看什么") }}</h3>
          <div class="review-group review-ready">
            <div v-for="lens in REVIEW_LENSES" :key="lens.key" class="review-row" :title="lens.hint">
              <span>{{ lens.label }}</span>
              <USwitch :model-value="review_view.lenses.includes(lens.key)" :aria-label="lens.label"
                :disabled="review_view.lenses.length === 1 && review_view.lenses.includes(lens.key)" @update:model-value="toggle_lens(lens.key, $event)" />
            </div>
            <template v-for="list in ROOM_LISTS" :key="list.field">
              <div class="review-row">
                <span>{{ list.label }}</span>
                <button type="button" class="review-value" :aria-expanded="Boolean(room_lists[list.field])" :title="list.hint" @click="room_lists[list.field] = !room_lists[list.field]">
                  {{ t("{count} 个", { count: review_view[list.field].length }) }}<UIcon name="i-lucide-chevron-right" :class="{ 'is-open': room_lists[list.field] }" />
                </button>
              </div>
              <ul v-if="room_lists[list.field]" class="review-rooms">
                <li v-if="!review_rooms.length" class="experience-meta">{{ t("还没有房间。") }}</li>
                <li v-for="room in review_rooms" :key="room.id">
                  <UCheckbox :model-value="review_view[list.field].includes(room.id)" :label="room.title || room.id" @update:model-value="toggle_room(list.field, room.id, $event)" />
                </li>
              </ul>
            </template>
          </div>
          <h3 class="review-group-title review-ready">{{ t("提什么") }}</h3>
          <div class="review-group review-ready">
            <div v-for="kind in REVIEW_KINDS" :key="kind.key" class="review-row" :title="kind.hint">
              <span>{{ kind.label }}</span>
              <USwitch :model-value="review_view.kinds[kind.key]" :aria-label="kind.label"
                :disabled="review_view.kinds[kind.key] && Object.values(review_view.kinds).filter(Boolean).length === 1" @update:model-value="toggle_kind(kind.key, $event)" />
            </div>
          </div>
          <div class="review-group review-ready">
            <button type="button" class="review-row review-run" :disabled="run_pending" :title="t('现在跑一次，不占今天的定时')" @click="run_review">{{ run_pending ? t("已交给 MOSS") : t("立即复盘") }}</button>
          </div>
        </div>
      </template>
    </USlideover>
    <ConfirmDialog :open="Boolean(removing)" :title="t('删除这条经验')" :confirm-label="t('删除')" danger
      :description="removing?.id === 'host' ? t('这是原主持人提示词全文，删除后无法恢复。') : [...String(removing?.text || '')].slice(0, 60).join('')"
      @update:open="value => { if (!value) removing = null; }" @confirm="confirm_remove" />
  </section>
</template>

<style>
/* Not scoped: the page's tab components (成员, 内置, 预览) share these experience-/review- classes. */
/* The page scrolls itself like 工作流; rules are paragraphs, so the column stays at 880px to keep lines readable. */
.experience-page { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-content: start; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; padding: 24px max(28px, calc((100% - 880px) / 2)) 40px; overflow-wrap: anywhere; }
/* 神 #24489: four regions, 14px apart, each a 12px-rounded container. */
.experience-page { gap: 14px; }
.experience-page:has(> .experience-nav) { grid-template-columns: 220px minmax(0, 880px); justify-content: center; column-gap: 24px; padding-inline: 28px; }
.experience-page.is-narrow:has(> .experience-nav) { grid-template-columns: minmax(0, 880px); }
.experience-main { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-content: start; min-width: 0; }
.experience-nav { position: sticky; top: 0; align-self: start; display: grid; gap: 2px; }
.experience-nav-group { margin: 12px 10px 2px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 400; }
.experience-nav-item { display: grid; gap: 2px; min-height: 52px; padding: 8px 10px; border-radius: 9px; text-align: left; }
.experience-nav-item.is-gap { margin-top: 10px; }
@media (hover: hover) { .experience-nav-item:hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.experience-nav-item[aria-current="page"] { background: color-mix(in srgb, var(--ui-text) 10%, transparent); }
.experience-nav-item[aria-current="page"] .experience-nav-name { font-weight: 600; color: var(--ui-text-highlighted); }
.experience-nav-name { display: flex; align-items: center; gap: 6px; color: var(--ui-text); font-size: 14px; }
.experience-nav-note { overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.experience-page.is-narrow .experience-nav { position: static; display: flex; flex-shrink: 0; min-height: 38px; gap: 4px; margin: 0 -4px; padding: 0 4px 2px; overflow-x: auto; scrollbar-width: none; }
.experience-page.is-narrow .experience-nav-group, .experience-page.is-narrow .experience-nav-note { display: none; }
.experience-page.is-narrow .experience-nav-item { flex-shrink: 0; min-height: 34px; padding: 6px 12px; white-space: nowrap; }
.experience-page.is-narrow .experience-nav-item.is-gap { margin: 0 0 0 10px; }
.experience-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; }
.experience-head-text { min-width: 0; }
.experience-head-text h2 { margin: 0; color: var(--ui-text-highlighted); font-size: 16px; font-weight: 600; }
.experience-head-text p { margin: 0; overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.experience-head-action { display: flex; flex-shrink: 0; align-items: center; gap: 8px; }
.experience-none { padding: 4px 2px; }
.experience-waiting-jump { justify-self: start; }
.experience-head-action .experience-preview-target { min-width: 240px; max-width: none; }
.experience-select-menu { width: max-content; min-width: var(--reka-select-trigger-width); max-width: calc(100vw - 32px); }
.experience-select-menu .experience-select-label { white-space: normal; }
@media (max-width: 640px) {
  .experience-page:has(> .experience-nav) { padding-inline: 14px; }
  .experience-head-action .experience-preview-target { min-width: 0; max-width: 62vw; }
}
.experience-card { border: 1px solid var(--ui-border-muted); border-radius: 12px; }
.experience-status { display: flex; align-items: center; gap: 12px; padding: 12px 14px; background: color-mix(in srgb, var(--channel-accent) 7%, transparent); }
.experience-status.is-unconfigured { background: color-mix(in srgb, var(--ui-text) 5%, transparent); }
.experience-moss { position: relative; flex-shrink: 0; width: 36px; height: 36px; }
.experience-moss-avatar { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; }
.experience-moss-dot { position: absolute; right: -1px; bottom: -1px; width: 10px; height: 10px; border: 2px solid var(--ui-bg); border-radius: 50%; background: var(--ui-success); }
.experience-moss-dot.is-off { background: var(--ui-text-dimmed); }
.experience-moss-dot.is-busy { background: var(--channel-accent); animation: experience-breathe 1.6s ease-in-out infinite; }
.review-settings { display: grid; gap: 8px; }
.review-group { overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.review-group + .review-group-title { margin-top: 8px; }
.review-group-title { margin: 8px 14px 0; color: var(--ui-text-dimmed); font-size: 12px; font-weight: 400; }
.review-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 0 14px; font-size: 14px; }
.review-row + .review-row { border-top: 1px solid var(--ui-border-muted); }
.review-time { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; }
.review-time.is-open { color: var(--channel-accent); }
.review-wheel { padding: 0 14px 10px; border-top: 1px solid var(--ui-border-muted); }
.review-foot { margin: 0 14px; color: var(--ui-text-dimmed); font-size: 12px; }
.review-settings.is-off .review-dim, .review-settings.is-unconfigured .review-ready { opacity: .4; pointer-events: none; }
.review-value { display: inline-flex; align-items: center; gap: 4px; color: var(--ui-text-muted); font-size: 14px; }
.review-value .is-open { transform: rotate(90deg); }
.review-rooms { display: grid; gap: 6px; max-height: 240px; margin: 0; padding: 10px 14px; overflow-y: auto; border-top: 1px solid var(--ui-border-muted); list-style: none; }
.review-run { justify-content: center; width: 100%; color: var(--channel-accent); font-weight: 600; }
.review-run:disabled { color: var(--ui-text-muted); }
.experience-moss-dot.is-warning { background: var(--ui-warning); }
@keyframes experience-breathe { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .experience-moss-dot.is-busy { animation: none; } }
.experience-status-text { flex: 1; display: grid; gap: 2px; min-width: 0; justify-items: start; }
.experience-status-title { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; text-align: left; }
.experience-status-detail { display: -webkit-box; max-width: 100%; margin: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
/* Two lines at most, and always room for two on a phone, so the card and the tabs below keep their place whatever it says. */
.experience-chat-icon { display: none; }
@media (max-width: 640px) {
  .experience-status-detail { height: 3em; }
  .experience-status-detail.is-split { display: block; }
  .experience-status-detail.is-split > * { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .experience-status-detail > .experience-status-sep { display: none; }
  .experience-status-tools .experience-chat { display: none; }
  .experience-chat-icon { display: inline-flex; }
}
.experience-empty-card.is-first { display: grid; justify-items: center; gap: 6px; padding: 36px 20px; text-align: center; }
.experience-empty-card.is-first strong { color: var(--ui-text-highlighted); font-size: 14px; }
.experience-empty-card.is-first p { margin: 0 0 8px; }
.experience-panel .experience-organized :is(h1, h2, h3, h4, h5, h6), .experience-preview-part .experience-organized :is(h1, h2, h3, h4, h5, h6) { margin: 14px 0 4px; font-size: 13px; font-weight: 600; }
.experience-panel .experience-organized > :first-child, .experience-preview-part .experience-organized > :first-child { margin-top: 0; }
.experience-organized .experience-anchor { display: inline-flex; min-width: 18px; height: 16px; padding: 0 4px; justify-content: center; align-items: center; border-radius: 4px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-muted); font-size: 11px; line-height: 1; vertical-align: 1px; }
@media (hover: hover) { .experience-organized .experience-anchor:hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--ui-text) 14%, transparent); } }
.experience-status-last { color: inherit; text-align: left; }
.experience-status-last.is-warning { color: var(--ui-warning); }
@media (hover: hover) { .experience-status-title:hover, .experience-status-last:hover { text-decoration: underline; text-underline-offset: 2px; } }
.experience-status-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.experience-expiry { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.experience-expiry .experience-field { width: auto; padding: 2px 8px; font-size: 13px; }
.experience-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 34px; }
.experience-toolbar-note { color: var(--ui-text-dimmed); font-size: 12px; }
.experience-tab-count { margin-left: 4px; color: var(--ui-text-dimmed); font-size: 12px; }
.experience-preview-target { min-width: 0; max-width: 60%; }
.experience-group.experience-preview-part { display: grid; gap: 6px; padding: 12px 14px; }
.experience-preview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.experience-organized.is-folded { display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
.experience-fixed-head { justify-content: space-between; width: 100%; color: var(--ui-text-muted); font-size: 13px; text-align: left; }
.experience-fixed-chevron { flex-shrink: 0; transition: transform .15s; }
.experience-fixed-chevron.is-up { transform: rotate(180deg); }
.experience-fixed-note { text-align: left; }
.experience-tabs { display: flex; gap: 2px; padding: 2px; border-radius: 9px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); }
.experience-tabs > button { flex: 1; height: 30px; overflow: hidden; border-radius: 7px; color: var(--ui-text-muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.experience-tabs > button { min-inline-size: max-content; }
.experience-tabs > button:nth-child(2) { min-inline-size: 5em; }
.experience-tabs > button[aria-selected="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); box-shadow: 0 1px 3px rgb(0 0 0 / .2); }
.experience-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
.experience-empty-card { padding: 20px 14px; color: var(--ui-text-muted); font-size: 13px; text-align: center; }
.experience-bullets { display: grid; gap: 2px; margin: 0; padding-left: 18px; list-style: disc; color: var(--ui-text); font-size: 14px; line-height: 1.6; }
.experience-bullets.is-folded > li:nth-child(n + 5) { display: none; }
.experience-panel { display: grid; gap: 8px; padding: 14px; }
.experience-panel-title { margin: 0; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.experience-panel .experience-organized { line-height: 1.7; }
.experience-log-row { display: grid; gap: 6px; padding: 10px 14px; }
.experience-log-row + .experience-log-row { border-top: 1px solid var(--ui-border-muted); }
.experience-log-line { display: flex; align-items: center; gap: 8px; }
.experience-log-main { flex: 1; display: grid; gap: 4px; min-width: 0; text-align: left; }
.experience-log-text { overflow: hidden; font-size: 14px; text-overflow: ellipsis; white-space: nowrap; }
.experience-source-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.experience-source-excerpt { flex: 1; min-width: 0; color: var(--ui-text-toned); font-size: 12px; }
@media (max-width: 640px) {
  .experience-source-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; width: 100%; }
  .experience-source-row > * { justify-self: start; }
  .experience-source-row > button:last-child { justify-self: end; }
  .experience-source-row > .experience-source-excerpt { grid-column: 1 / -1; grid-row: 2; }
}
.experience-tag.is-error { color: var(--ui-error); }
.experience-admission.is-checking .experience-admission-line { opacity: .6; }
.experience-empty { margin: 0; padding: 48px 0; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
.experience-section { display: grid; gap: 8px; }
.experience-group-title { margin: 0; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; }
.experience-group { margin: 0; padding: 0; list-style: none; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.experience-row { display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px; border-left: 3px solid transparent; transition: border-color .3s; }
.experience-row + .experience-row { border-top: 1px solid var(--ui-border-muted); }
.experience-row.is-highlighted { border-left-color: var(--channel-accent); }
.experience-row.is-off .experience-text { opacity: .5; }
.experience-row-main { flex: 1; min-width: 0; display: grid; gap: 4px; justify-items: start; }
.experience-row-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.experience-text { margin: 0; white-space: pre-wrap; color: var(--ui-text); font-size: 14px; line-height: 1.6; }
.experience-text.is-folded { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.experience-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.experience-link { color: var(--ui-text-muted); font-size: 12px; text-decoration: underline; text-underline-offset: 2px; }
@media (hover: hover) { .experience-link:hover { color: var(--ui-text-highlighted); } }
.experience-sources { display: grid; gap: 4px; justify-self: stretch; margin: 0; padding: 0 0 0 4px; list-style: none; }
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
.experience-waiting-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 6px 10px; padding: 10px 16px; }
.experience-waiting-head.is-moss { background: color-mix(in srgb, var(--channel-accent) 7%, transparent); }
.experience-waiting-icon { flex-shrink: 0; margin-top: 2px; color: var(--ui-text-muted); }
.experience-waiting-head.is-moss .experience-waiting-icon { color: var(--channel-accent); }
.experience-waiting-title { flex: 1; display: grid; gap: 2px; min-width: 0; }
.experience-waiting-title strong { flex-shrink: 0; font-size: 13px; font-weight: 600; }
.experience-waiting-scope { margin-left: 8px; color: var(--ui-text-muted); font-size: 12px; font-weight: 400; }
.experience-waiting-summary { display: -webkit-box; min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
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
.experience-tag.is-warning { color: var(--ui-warning); }
.experience-tag.is-effective { color: var(--ui-success); }
.experience-admission { grid-template-columns: 24px minmax(0, 1fr); }
.experience-admission-line { position: relative; display: block; overflow: hidden; padding-right: 20px; text-align: left; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 1.6; }
.experience-admission-chevron { position: absolute; inset: 4px 0 auto auto; color: var(--ui-text-muted); }
.experience-admission-line > .is-up { transform: rotate(180deg); }
.experience-draft-text { color: var(--ui-text-muted); font-size: 12px; }
.experience-draft-text summary { cursor: pointer; }
.experience-draft-text > .experience-organized { margin-top: 6px; }
.experience-organized { font-size: 14px; overflow-wrap: anywhere; }
.experience-organized-fallback { margin-top: 12px; padding-left: 18px; list-style: disc; }
.experience-pending-detail { display: grid; gap: 4px; padding-top: 4px; }
.experience-pending-detail > small { color: var(--ui-text-dimmed); font-size: 11px; }
.experience-pending-detail > p { margin: 0 0 6px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; }
.experience-pending-tools { display: flex; align-items: center; gap: 2px; }
.experience-admission-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; }
.experience-admission-foot > .experience-tags { min-width: 0; }
.experience-admission-line { -webkit-tap-highlight-color: transparent; }
.experience-waiting-title.is-toggle { text-align: left; -webkit-tap-highlight-color: transparent; }
.experience-waiting-title strong { display: inline-flex; align-items: center; gap: 4px; }
.experience-waiting-chevron { width: 14px; height: 14px; color: var(--ui-text-muted); transition: transform .15s; }
.experience-waiting-chevron.is-up { transform: rotate(180deg); }
.experience-waiting-source { align-self: flex-start; }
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
  .experience-status-tools .is-secondary { display: none; }
  .experience-status-tools > button { white-space: nowrap; }
  .experience-page { padding: 16px 14px 32px; }
  .experience-pending { grid-template-columns: 20px 24px minmax(0, 1fr); }
  .experience-pending-tools { grid-column: 3; }
  .experience-admission { grid-template-columns: 24px minmax(0, 1fr); }
  .experience-batch { border-radius: 14px; }
  .experience-main-action { min-height: 30px; padding-inline: 12px; }
}
</style>
