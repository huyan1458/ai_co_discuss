<script setup>
import { display_timezone, format_date, format_clock_time, local_midnight } from "./timezone.js";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  adapter_display_label,
  add_days,
  analytics_query,
  date_in_zone,
  failure_class_label,
  format_clock,
  format_duration,
  format_previous_range,
  format_ratio,
  format_report_range,
  format_scheduler_duration,
  format_timestamp,
  group_model_rows,
  is_cached_period,
  period_key,
  read_report_cache,
  report_cache_key,
  today_in_zone,
  write_report_cache,
} from "./analytics-state.js";
import { analytics_card_blob, draw_analytics_card } from "./analytics-card.js";
import { analytics_csv_zip, analytics_export, has_analytics_data } from "./analytics-export.js";
import { live_series, use_live_analytics, waited_text, waiting_title, WAITING_ICONS } from "./analytics-live.js";
import { entrance, use_spring, wave } from "./analytics-motion.js";
import { use_workflow_library } from "./workflow-library.js";
import AnalyticsRooms from "./AnalyticsRooms.vue";
import MossAnalytics from "./MossAnalytics.vue";
import SubscriptionUsage from "./SubscriptionUsage.vue";
import { locale, t } from "./i18n.js";
import { cache_scope, create_latest_guard } from "./latest-guard.js";

const emit = defineEmits(["open-room", "open-message"]);
const { view, bridge } = inject("discussion");
const source = computed(() => {
  const { admin, entry_account } = view.value;
  const account = admin?.logged_in ? admin.profile?.username || "signed-in" : "";
  return `${cache_scope(view.value)}|${JSON.stringify([account, Boolean(admin?.local || admin?.logged_in || entry_account)])}`;
});

// Two top-level tabs (user #18314, #18337): the live monitor polls every 10 s, the range report is a cached snapshot.
const TABS = [
  { value: "live", label: t("实时监控"), icon: "i-lucide-activity" },
  { value: "range", label: t("统计报告"), icon: "i-lucide-chart-column" },
];
const PRESETS = [
  { value: "24h", label: t("近 24 小时") },
  { value: "7d", label: t("近 7 天") },
  { value: "30d", label: t("近 30 天") },
  { value: "all", label: t("全部时间") },
];
const ISSUE_PREVIEW = 3;
const STALL_PREVIEW = 5;
const STALL_NOTICE_SECONDS = 3 * 60;
const REASON_RUNS = 5;
const AXIS_LABELS = 8;
const FOLDER_SLOTS = 6;
const MEMBER_PREVIEW = 8;

const tab = ref("range");
const room_basis = ref("token_share");
const room_metrics_open = ref(false);
// A preset name, or "custom" with the inclusive whole-day range in `custom_range` (no hours or minutes, #18335).
const preset = ref("7d");
const custom_range = ref(null);
const period = computed(() => (preset.value === "custom" && custom_range.value ? custom_range.value : preset.value));
const period_id = computed(() => period_key(period.value));
const scope = ref("all");
const can_analyze_dispatch = ref(false);
let steward_read = 0;
// Read capability separately so visiting the analytics page never waits for the paired computer.
async function refresh_steward_skills() {
  const reading = ++steward_read;
  try {
    const status = await bridge.local_request("steward", {});
    if (reading === steward_read) can_analyze_dispatch.value = status.skills?.some(skill => skill.id === "dispatch-analysis" && skill.available && skill.allowed !== false) ?? false;
  } catch { if (reading === steward_read) can_analyze_dispatch.value = false; }
}
watch(() => view.value.launch.available, refresh_steward_skills, { immediate: true });
onMounted(() => document.addEventListener("discuss:steward-skills-changed", refresh_steward_skills));
onBeforeUnmount(() => {
  steward_read++;
  document.removeEventListener("discuss:steward-skills-changed", refresh_steward_skills);
});
const report = ref(null);
// When the shown report was computed (ms); a cached one shows at once while a fresh one is computed (user #17166).
const report_at = ref(0);
const loading = ref(true);
const error = ref("");
const members_expanded = ref(false);
const issues_expanded = ref(false);
const stalls_expanded = ref(false);
const open_issues = ref(new Set());
const model_sort = ref("executions");
const hovered_slot = ref(-1);
const share_open = ref(false);
const share_canvas = ref(null);
const copied_image = ref(false);
const report_guard = create_latest_guard();
onBeforeUnmount(() => report_guard.invalidate_all());
let report_key = "";
let entered = false;
let regrow = true;

const can_copy_image = typeof ClipboardItem !== "undefined" && Boolean(navigator.clipboard?.write);
const tz = computed(display_timezone);

// Motion (see analytics-motion.js): `enter` falls 1→0 once and staggers the fade-in without moving the blocks;
// `grow` rises 0→1 whenever the period or scope changes and drives every bar; the numbers are springs to their value.
const enter = use_spring(1);
const grow = use_spring(0);
const task_count = use_spring(0);
const unassisted_percent = use_spring(0);
const peak_members = use_spring(0);
const execution_total = use_spring(0);
const active_total = use_spring(0);
const block_style = (index) => ({ opacity: entrance(enter.value.value, index).opacity });

const report_heading = computed(() => {
  if (is_live.value) return t("实时监控");
  if (preset.value === "custom") return t("自定义范围");
  return PRESETS.find((item) => item.value === preset.value)?.label || "";
});
const date_range_label = computed(() => format_report_range(report.value?.range));
const prev_range_label = computed(() => format_previous_range(report.value?.range));
// The one-line summary under the tabs: dates without the current year, so dates and the previous period fit a phone row.
const short_range_label = computed(() => format_report_range(report.value?.range, true));
const short_prev_label = computed(() => format_previous_range(report.value?.range, true));
const meta_title = computed(() => [report_heading.value, date_range_label.value, prev_range_label.value && t("对比上期：{range}", { range: prev_range_label.value })].filter(Boolean).join(" · "));

// Custom range picker: a popover over the toolbar, so choosing dates never adds a row that pushes the page down (#18335).
const custom_open = ref(false);
const custom_from = ref("");
const custom_to = ref("");
const today = ref(today_in_zone(tz.value));
const custom_valid = computed(() => Boolean(custom_from.value && custom_to.value && custom_from.value <= custom_to.value && custom_to.value <= today.value));
/** The inclusive local days a report covers. A rolling window (24h) carries exact timestamps; its `from`/`to` only align
 * the sealed day, so its days come from `start_at` and `end_at - 1` in the report's zone. */
function report_days(range) {
  if (!range) return null;
  if (range.start_at != null && range.end_at != null) {
    const zone = range.tz || tz.value;
    return { from: date_in_zone(range.start_at, zone), to: date_in_zone(Math.max(range.start_at, range.end_at - 1), zone) };
  }
  return range.from && range.to ? { from: range.from, to: add_days(range.to, -1) } : null;
}
/** Open the picker on the range in use: the applied custom one, else the dates the shown report covers, else 7 days. */
function prepare_custom(open) {
  if (!open) return;
  today.value = today_in_zone(tz.value);
  const shown = report_days(report.value?.range);
  const applied = preset.value === "custom" ? custom_range.value : null;
  const start = applied?.from || (shown && shown.to >= shown.from ? shown.from : add_days(today.value, -6));
  const end = applied?.to || (shown?.to && shown.to <= today.value ? shown.to : today.value);
  custom_from.value = start;
  custom_to.value = end;
}
watch(custom_open, prepare_custom);
watch(tz, (zone) => { today.value = today_in_zone(zone); });
function apply_custom() {
  if (!custom_valid.value) return;
  custom_range.value = { from: custom_from.value, to: custom_to.value };
  preset.value = "custom";
  custom_open.value = false;
}
const custom_days = computed(() => {
  if (!custom_valid.value) return 0;
  return Math.round((Date.parse(`${custom_to.value}T00:00:00Z`) - Date.parse(`${custom_from.value}T00:00:00Z`)) / 86400000) + 1;
});
/** One fixed line under the date fields: the span to be counted, or what keeps “应用” disabled. */
const custom_hint = computed(() => {
  if (!custom_from.value || !custom_to.value) return t("请选择开始和结束日期");
  if (custom_from.value > custom_to.value) return t("开始日期不能晚于结束日期");
  if (custom_to.value > today.value) return t("结束日期不能晚于今天");
  return t("共 {count} 天，按自然日统计，含首尾两天", { count: custom_days.value });
});

/** Arrow keys, Home and End move between the two top-level tabs and focus the chosen one (WAI-ARIA tabs pattern). */
function tab_keydown(event) {
  const index = TABS.findIndex((item) => item.value === tab.value);
  const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: TABS.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const target = TABS[(next + TABS.length) % TABS.length].value;
  tab.value = target;
  nextTick(() => document.getElementById(`analytics-tab-${target}`)?.focus());
}

// The live view has its own data and polling (analytics-live.js); the range tab keeps its last report underneath.
const { live, loading: live_loading, error: live_error, load: load_live, set_active: set_live_active } = use_live_analytics(bridge);
const is_live = computed(() => tab.value === "live");
watch([is_live, source], ([value, current], previous) => {
  if (previous?.length && previous[1] !== current) {
    set_live_active(false);
    live.value = null;
    live_error.value = "";
  }
  set_live_active(value);
}, { immediate: true, flush: "sync" });
const live_rooms = computed(() => {
  const rooms = new Map();
  for (const run of live.value?.running || []) {
    if (!rooms.has(run.room_id)) rooms.set(run.room_id, { room_id: run.room_id, runs: [] });
    rooms.get(run.room_id).runs.push(run);
  }
  return [...rooms.values()];
});
const live_caption = computed(() => {
  const members = live.value?.running.length || 0;
  const waiting = live.value?.waiting.length || 0;
  const rooms = live_rooms.value.length;
  if (members && waiting) return t("现在 {members} 位专家在 {rooms} 个房间里工作，有 {count} 件事等你处理。", { members, rooms, count: waiting });
  if (members) return t("现在 {members} 位专家在 {rooms} 个房间里工作，没有等你处理的事。", { members, rooms });
  if (waiting) return t("现在没有专家在工作，有 {count} 件事等你处理。", { count: waiting });
  return t("现在没有专家在工作，也没有等你处理的事。");
});
const live_figures = computed(() => {
  const data = live.value;
  if (!data) return [];
  const queued = data.queue.requests + data.queue.messages;
  return [
    { key: "running", label: t("正在运行"), value: data.running.length,
      note: queued ? t("{rooms} 个房间 · {count} 个在排队", { rooms: live_rooms.value.length, count: queued }) : t("{count} 个房间", { count: live_rooms.value.length }) },
    { key: "waiting", label: t("等你处理"), value: data.waiting.length, note: "" },
    { key: "completed", label: t("最近 1 小时完成"), value: data.hour.completed, note: t("共结束 {count} 次运行", { count: data.hour.total }) },
    { key: "errors", label: t("最近 1 小时出错"), value: data.hour.errors, note: "" },
  ];
});
const LIVE_RECENT_PREVIEW = 8;
const live_recent_expanded = ref(false);
const live_recent = computed(() => {
  const runs = live.value?.hour.runs || [];
  return live_recent_expanded.value ? runs : runs.slice(0, LIVE_RECENT_PREVIEW);
});
/** Where a run is: the room, under its folder when it has one. */
function live_where(run) {
  const room = room_label(run.room_id);
  return run.folder ? t("{folder} / {room}", { folder: run.folder, room }) : room;
}
const LIVE_STATUS_ICONS = { completed: "i-lucide-circle-check", failed: "i-lucide-circle-x", cancelled: "i-lucide-circle-slash" };
/** One active room's hour in a sentence: who runs now, runs this hour, messages. Errors are shown apart, in red. */
function live_room_summary(room) {
  return room.running
    ? t("{running} 位在跑 · 最近 1 小时 {runs} 次运行 · {messages} 条消息", { running: room.running, runs: room.runs, messages: room.messages })
    : t("最近 1 小时 {runs} 次运行 · {messages} 条消息", { runs: room.runs, messages: room.messages });
}
const live_clock = (stamp) => format_clock_time(stamp * 1000, { hour: "2-digit", minute: "2-digit" });
const report_time = computed(() => (report_at.value ? format_timestamp(report_at.value / 1000, tz.value) : ""));
const live_updated = computed(() => (live.value ? format_clock_time(live.value.at * 1000) : ""));
// On a phone the “computed at” stamp leaves the subtitle (it would take a third line) and is read from the refresh button.
const refresh_label = computed(() => (!is_live.value && report_time.value ? t("刷新统计（{time} 统计）", { time: report_time.value }) : t("刷新统计")));
const live_note = computed(() => (live_updated.value ? t("每 10 秒自动刷新 · 更新于 {time}", { time: live_updated.value }) : t("每 10 秒自动刷新")));
function refresh(manual) {
  if (is_live.value) load_live(manual);
  else load(manual);
}

/** Load the analytics snapshot for the active period and room scope; stale responses are dropped. The last report for
 * the same preset shows at once from the cache and is replaced when the new one arrives; custom ranges are not cached. */
async function load(manual = false) {
  const ticket = report_guard.next();
  if (is_live.value) return;
  const zone = tz.value;
  const key = report_cache_key(source.value, period_id.value, scope.value, zone);
  const may_restore = (view.value.admin?.local || view.value.admin?.logged_in || view.value.entry_account) && is_cached_period(period.value);
  const cached = may_restore ? read_report_cache(key) : null;
  if (cached) { report.value = cached.data; report_at.value = cached.at; }
  else if (report_key !== key) { report.value = null; report_at.value = 0; }
  report_key = key;
  loading.value = true;
  error.value = "";
  try {
    const data = await bridge.request(analytics_query(period.value, zone, scope.value, { compact: true }));
    if (!report_guard.is_current(ticket)) return;
    report.value = data;
    report_at.value = Date.now();
    if (may_restore) write_report_cache(key, data, report_at.value);
  } catch (problem) {
    if (!report_guard.is_current(ticket)) return;
    const message = problem?.message || t("读取统计失败");
    error.value = message;
    if (manual) bridge.notify("error", message);
  } finally {
    if (report_guard.is_current(ticket)) loading.value = false;
  }
}

watch([tab, period_id, scope, source, tz], () => {
  members_expanded.value = issues_expanded.value = stalls_expanded.value = false;
  open_issues.value = new Set();
  regrow = true;
  load(false);
}, { immediate: true, flush: "sync" });

const overview = computed(() => report.value?.overview || null);
const unassisted = computed(() => format_ratio(overview.value?.unassisted, overview.value?.ended));
const peak = computed(() => report.value?.time?.peak || { rooms: 0, at: null, members: 0, members_at: null });


const approx = (dist) => (dist?.approximate ? "≈ " : "");
const execution_seconds = computed(() => report.value?.time?.execution_seconds || 0);
const has_active_seconds = computed(() => report.value?.time?.active_seconds != null);
const active_seconds = computed(() => report.value?.time?.active_seconds || 0);
const ISSUE_LEVELS = ["high", "normal", "info"];
// Errored runs come merged by reason; several reasons side by side read as the same complaint repeated (#15252), so
// they share one row with the reasons as its subtitle, and opening it lists each reason with its runs.
const issue_list = computed(() => {
  const issues = report.value?.issues || [];
  const errored = issues.filter((item) => item.rule === "not_finished");
  if (errored.length < 2) return issues;
  const group = {
    rule: "not_finished_group", params: {}, reasons: errored,
    count: errored.reduce((sum, item) => sum + item.count, 0),
    previous: errored.reduce((sum, item) => sum + (item.previous || 0), 0),
    level: ISSUE_LEVELS.find((level) => errored.some((item) => item.level === level)) || "normal",
  };
  return [group, ...issues.filter((item) => item.rule !== "not_finished")];
});
/** The reasons under the merged errored-runs row, largest first: “reason count · reason count”. */
const issue_reasons = (item) => item.reasons.map((reason) => t("{reason} {count}", { reason: issue_reason(reason.params), count: reason.count })).join(" · ");
const visible_issues = computed(() => (issues_expanded.value ? issue_list.value : issue_list.value.slice(0, ISSUE_PREVIEW)));
const stall_events = computed(() => {
  const events = issue_list.value.find(item => item.rule === "stall")?.events || [];
  return [...events.filter(event => !event.suspected), ...events.filter(event => event.suspected)];
});
const visible_stalls = computed(() => stalls_expanded.value ? stall_events.value : stall_events.value.slice(0, STALL_PREVIEW));

watch(report, (data) => {
  if (!data) return;
  if (!entered) { entered = true; enter.to(0); }
  if (regrow) { grow.jump(0); grow.to(1); regrow = false; }
  task_count.to(Number(data.overview?.initiated || 0));
  unassisted_percent.to(unassisted.value.percent ?? 0);
  peak_members.to(Number(peak.value.members || 0));
  execution_total.to(execution_seconds.value);
  active_total.to(active_seconds.value);
}, { immediate: true });

/**
 * One line under the title, built by a fixed template (no model). The page leads with figures and a chart; the
 * sentence is a caption, and the share card carries the story to others (Fable #14109).
 */
const conclusion = computed(() => {
  const params = {
    tasks: overview.value?.initiated || 0,
    hours: format_duration(execution_seconds.value),
    active: format_duration(active_seconds.value),
    experts: peak.value.members || 0,
  };
  if (has_active_seconds.value) {
    return {
      "24h": t("近 24 小时，AI 替你推进了 {tasks} 个任务，累计工作 {hours}（实际运行 {active}），最多 {experts} 位专家同时在跑。", params),
      "7d": t("这 7 天，AI 替你推进了 {tasks} 个任务，累计工作 {hours}（实际运行 {active}），最多 {experts} 位专家同时在跑。", params),
      "30d": t("这 30 天，AI 替你推进了 {tasks} 个任务，累计工作 {hours}（实际运行 {active}），最多 {experts} 位专家同时在跑。", params),
      all: t("至今，AI 替你推进了 {tasks} 个任务，累计工作 {hours}（实际运行 {active}），最多 {experts} 位专家同时在跑。", params),
      custom: t("{dates}，AI 替你推进了 {tasks} 个任务，累计工作 {hours}（实际运行 {active}），最多 {experts} 位专家同时在跑。", { ...params, dates: date_range_label.value }),
    }[preset.value];
  }
  return {
    "24h": t("近 24 小时，AI 替你推进了 {tasks} 个任务，累计工作 {hours}，最多 {experts} 位专家同时在跑。", params),
    "7d": t("这 7 天，AI 替你推进了 {tasks} 个任务，累计工作 {hours}，最多 {experts} 位专家同时在跑。", params),
    "30d": t("这 30 天，AI 替你推进了 {tasks} 个任务，累计工作 {hours}，最多 {experts} 位专家同时在跑。", params),
    all: t("至今，AI 替你推进了 {tasks} 个任务，累计工作 {hours}，最多 {experts} 位专家同时在跑。", params),
    custom: t("{dates}，AI 替你推进了 {tasks} 个任务，累计工作 {hours}，最多 {experts} 位专家同时在跑。", { ...params, dates: date_range_label.value }),
  }[preset.value];
});
const previous = computed(() => report.value?.previous || null);
const comparable = computed(() => Boolean(prev_range_label.value));

/**
 * The change against the previous period as `{ diff, text }`; null without a previous period.
 * `phrase(diff, sign, magnitude)` returns the whole translated sentence for this figure's unit.
 */
function change(now, before, phrase = (diff) => t("较上期 {diff}", { diff })) {
  if (!comparable.value || before === null || before === undefined) return null;
  const diff = Math.round(Number(now || 0) - Number(before || 0));
  const sign = diff > 0 ? "+" : "−";
  return { diff, text: diff ? phrase(`${sign}${Math.abs(diff)}`, sign, Math.abs(diff)) : t("与上期持平") };
}

/** The four figures that open the page, each with its change against the previous period. */
const figures = computed(() => {
  const before = previous.value || {};
  const before_rate = format_ratio(before.unassisted, before.ended);
  const hours = execution_seconds.value / 3600;
  return [
    { key: "hours", label: t("AI 累计工作"), value: format_duration(execution_total.value.value),
      note: has_active_seconds.value ? t("实际运行 {duration}", { duration: format_duration(active_total.value.value) }) : "",
      change: change(hours, before.execution_seconds === undefined ? null : before.execution_seconds / 3600, (diff, sign, hours) => hours >= 24
        ? t("较上期 {sign}{days} 天 {hours} 小时", { sign, days: Math.floor(hours / 24), hours: hours % 24 })
        : t("较上期 {diff} 小时", { diff })) },
    { key: "tasks", label: t("推进的任务"), value: Math.round(task_count.value.value), change: change(overview.value?.initiated, before.initiated) },
    { key: "experts", label: t("最多同时在跑"), value: t("{count} 位", { count: Math.round(peak_members.value.value) }),
      note: t("{count} 个房间", { count: peak.value.rooms || 0 }), change: change(peak.value.members, before.peak_members) },
    { key: "rate", label: t("不用再管"), value: unassisted.value.has_percent ? `${Math.round(unassisted_percent.value.value)}%` : unassisted.value.primary,
      note: t("你插手了 {count} 次", { count: stepped_in.value }),
      change: unassisted.value.has_percent && before_rate.has_percent && comparable.value
        ? change(unassisted.value.percent, before_rate.percent, (diff) => t("较上期 {diff} 个百分点", { diff })) : null },
  ];
});

/**
 * The timeline: experts running at once per time step, with the runs that did not finish as red marks on the same
 * axis, so a burst of failures reads as one incident at a glance (Fable #14109). Coordinates are in a 1000-wide box.
 */
const CHART_W = 1000;
const CHART_H = 150;
const MARK_H = 22;
const timeline = computed(() => {
  const live_info = is_live.value ? live_series(live.value) : null;
  const series = is_live.value ? live_info : report.value?.time?.concurrency;
  const points = series?.points || [];
  const unfinished = series?.unfinished || [];
  const room_points = series?.room_points || [];
  if (points.length < 2) return null;
  const peak_value = Math.max(1, ...points, ...room_points);
  const worst = Math.max(1, ...unfinished);
  const slot = CHART_W / points.length;
  const shared = { peak_value, slot, step: series.step, points, unfinished, room_points, rooms: series.rooms || [],
    area: (scale) => {
      const y = (value) => CHART_H - (value / peak_value) * (CHART_H - 8) * scale;
      const path = (values) => values.map((value, index) => `${(index + 0.5) * slot},${y(value).toFixed(1)}`).join(" L");
      const line = path(points);
      return { fill: `M0,${CHART_H} L${line} L${CHART_W},${CHART_H} Z`, stroke: `M${line}`, rooms: room_points.length ? `M${path(room_points)}` : "" };
    },
    marks: unfinished.map((count, index) => (count ? { x: index * slot, h: Math.max(3, (count / worst) * MARK_H), count, index } : null)).filter(Boolean) };
  if (live_info) {
    // Live steps slide with every refresh, so a pinned step is kept by its time, not its index.
    return { ...shared, when: live_info.clock, at: (index) => series.start + (index + 0.5) * series.step,
      index_at: (stamp) => Math.floor((stamp - series.start) / series.step),
      labels: points.map((_, index) => index).filter((index) => index % live_info.label_every === 0)
        .map((index) => ({ x: (index / points.length) * 100, text: live_info.clock(index) })) };
  }
  if (report.value.range?.start_at != null) {
    const start_at = Number(report.value.range.start_at);
    const zone = report.value.range.tz || tz.value;
    const label_every = Math.max(1, Math.ceil(points.length / 6));
    return {
      ...shared,
      at: (index) => start_at + (index + 0.5) * series.step,
      index_at: (stamp) => Math.floor((stamp - start_at) / series.step),
      labels: points.map((_, index) => index).filter((index) => index % label_every === 0)
        .map((index) => ({ x: (index / points.length) * 100, text: format_clock(start_at + index * series.step, zone) })),
      when: (index) => format_timestamp(start_at + index * series.step, zone),
    };
  }
  const zone = report.value.range.tz || tz.value;
  const origin = local_midnight(report.value.range.from, zone);
  const stamp = (index) => origin + index * series.step * 1000;
  const date_label = (index) => format_date(stamp(index), { month: "numeric", day: "numeric", timeZone: zone });
  const label_every = Math.max(1, Math.ceil((points.length * series.step) / 86400 / AXIS_LABELS)) * Math.max(1, Math.round(86400 / series.step));
  return {
    ...shared, at: (index) => index, index_at: (stamp) => stamp,
    labels: points.map((_, index) => index).filter((index) => index % label_every === 0)
      .map((index) => ({ x: (index / points.length) * 100, text: date_label(index) })),
    when: (index) => series.step < 86400 ? format_timestamp(stamp(index) / 1000, zone) : date_label(index),
  };
});
// Hovering only previews a step: the rooms panel lets the pointer through, so it never blocks moving across the chart
// (#17085). A click pins the step, and only a pinned panel takes the pointer so its rooms can be opened.
// Combine opposite-of-travel horizontal placement with chart-outside vertical selection (prefer below the card, flip
// above when below lacks room, and extend the dashed selection line to connect to the panel so the curve stays clear).
const PANEL_WIDTH = 260;
const PANEL_GAP_X = 16;
const PANEL_GAP_Y = 8;
const PANEL_FIT_WIDTH = PANEL_WIDTH + PANEL_GAP_X;
const PANEL_MAX_HEIGHT = 480;
const PANEL_MIN_OUTSIDE_HEIGHT = 180;
const PANEL_MIN_HEIGHT = 140;
const PANEL_VIEWPORT_GAP = 16;
const PANEL_UP_THRESHOLD = 240;
const PANEL_CONNECTOR_INSET = 16;
const HOVER_DIR_THRESHOLD = 6;
const hover_dir = ref(null);
const plot_width = ref(0);
const panel_layout = ref({ placement: "below", offset: 32, max_height: 0 });
let hover_anchor_x = null;
const pinned_at = ref(null);
const pinned_panel_left = ref(null);
const pinned_layout = ref(null);
const pinned_slot = computed(() => {
  if (pinned_at.value == null || !timeline.value) return -1;
  const index = timeline.value.index_at(pinned_at.value);
  return index >= 0 && index < timeline.value.points.length ? index : -1;
});
const readout_slot = computed(() => (hovered_slot.value >= 0 ? hovered_slot.value : pinned_slot.value));
const panel_slot = computed(() => (pinned_slot.value >= 0 ? pinned_slot.value : hovered_slot.value));
function clear_pin() {
  pinned_at.value = null;
  pinned_panel_left.value = null;
  pinned_layout.value = null;
}
watch([tab, period_id, scope, tz], clear_pin);
/** Track horizontal travel direction with hysteresis so tiny hand jitter does not flip the panel. */
function update_hover_direction(client_x) {
  if (hover_anchor_x === null) {
    hover_anchor_x = client_x;
    return;
  }
  const delta = client_x - hover_anchor_x;
  if (delta >= HOVER_DIR_THRESHOLD) {
    hover_dir.value = "right";
    hover_anchor_x = client_x;
  } else if (delta <= -HOVER_DIR_THRESHOLD) {
    hover_dir.value = "left";
    hover_anchor_x = client_x;
  } else if ((hover_dir.value === "right" && delta > 0) || (hover_dir.value === "left" && delta < 0)) {
    hover_anchor_x = client_x;
  }
}
/** Whether the rooms panel for a slot sits on its left: trails pointer travel unless that side cannot fit it. */
function compute_panel_on_left(slot) {
  const count = timeline.value?.points.length || 0;
  if (!count || slot < 0) return false;
  const ratio = (slot + 0.5) / count;
  const want_left = hover_dir.value === "right" ? true : hover_dir.value === "left" ? false : ratio > 0.5;
  if (!plot_width.value) return want_left;
  const left_space = ratio * plot_width.value;
  const right_space = plot_width.value - left_space;
  if (want_left) return left_space >= PANEL_FIT_WIDTH || left_space >= right_space;
  return right_space < PANEL_FIT_WIDTH && left_space > right_space;
}
const panel_on_left = computed(() => (pinned_slot.value >= 0 && pinned_panel_left.value !== null ? pinned_panel_left.value : compute_panel_on_left(panel_slot.value)));
/** Visible vertical range inside the window and any clipping scroll ancestor (such as .analytics-page). */
function visible_band(element) {
  let top = PANEL_VIEWPORT_GAP;
  let bottom = window.innerHeight - PANEL_VIEWPORT_GAP;
  for (let node = element?.parentElement; node && node !== document.body; node = node.parentElement) {
    if (!/auto|scroll|hidden|clip/.test(getComputedStyle(node).overflowY)) continue;
    const rect = node.getBoundingClientRect();
    top = Math.max(top, rect.top + PANEL_VIEWPORT_GAP);
    bottom = Math.min(bottom, rect.bottom - PANEL_VIEWPORT_GAP);
  }
  return { top, bottom };
}
/** Pick the clearest vertical zone for the rooms panel: outside the chart card when viewport space allows. */
function update_panel_vertical(plot_el) {
  const plot_box = plot_el.getBoundingClientRect();
  const card_box = plot_el.closest(".analytics-timeline")?.getBoundingClientRect() || plot_box;
  const band = visible_band(plot_el);
  const below_offset = Math.max(24, Math.round(card_box.bottom - plot_box.bottom)) + PANEL_GAP_Y;
  const above_offset = Math.max(24, Math.round(plot_box.top - card_box.top)) + PANEL_GAP_Y;
  const space_below = band.bottom - (plot_box.bottom + below_offset);
  const space_above = (plot_box.top - above_offset) - band.top;
  if (space_below >= PANEL_UP_THRESHOLD || (space_below >= PANEL_MIN_OUTSIDE_HEIGHT && space_below >= space_above)) {
    panel_layout.value = { placement: "below", offset: below_offset, max_height: Math.round(Math.min(PANEL_MAX_HEIGHT, space_below)) };
    return;
  }
  if (space_above >= PANEL_MIN_OUTSIDE_HEIGHT && space_above > space_below) {
    panel_layout.value = { placement: "above", offset: above_offset, max_height: Math.round(Math.min(PANEL_MAX_HEIGHT, space_above)) };
    return;
  }
  if (Math.max(space_below, space_above) >= PANEL_MIN_HEIGHT) {
    const use_above = space_above > space_below;
    panel_layout.value = {
      placement: use_above ? "above" : "below",
      offset: use_above ? above_offset : below_offset,
      max_height: Math.round(Math.min(PANEL_MAX_HEIGHT, use_above ? space_above : space_below)),
    };
    return;
  }
  const inside_down = band.bottom - plot_box.top;
  const inside_up = plot_box.bottom - band.top;
  const use_up = inside_up > inside_down;
  panel_layout.value = {
    placement: use_up ? "inside-up" : "inside-down",
    offset: 4,
    max_height: Math.round(Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, use_up ? inside_up : inside_down))),
  };
}
/** Positioned styles for the rooms panel and the extended dashed connector joining it to the selection line. */
const panel_geometry = computed(() => {
  const count = timeline.value?.points.length || 0;
  const slot = panel_slot.value;
  if (!count || slot < 0) return null;
  const ratio = (slot + 0.5) / count;
  const layout = pinned_slot.value >= 0 && pinned_layout.value ? pinned_layout.value : panel_layout.value;
  const panel_style = {
    ...(layout.max_height ? { maxHeight: `${layout.max_height}px` } : {}),
  };
  if (layout.placement === "below") {
    panel_style.top = `calc(100% + ${layout.offset}px)`;
    panel_style.bottom = "auto";
  } else if (layout.placement === "above") {
    panel_style.bottom = `calc(100% + ${layout.offset}px)`;
    panel_style.top = "auto";
  } else if (layout.placement === "inside-up") {
    panel_style.bottom = "4px";
    panel_style.top = "auto";
  } else {
    panel_style.top = "4px";
    panel_style.bottom = "auto";
  }
  const pw = plot_width.value;
  if (!pw) {
    panel_style.left = `${ratio * 100}%`;
    return { panel_style, connector: null };
  }
  const width = Math.min(PANEL_WIDTH, Math.max(180, pw));
  const line_x = ratio * pw;
  const raw_left = panel_on_left.value ? line_x - PANEL_GAP_X - width : line_x + PANEL_GAP_X;
  const panel_left = Math.max(0, Math.min(raw_left, Math.max(0, pw - width)));
  const x = Math.round(line_x);
  const p_left = Math.round(panel_left);
  const p_width = Math.round(width);
  const p_right = p_left + p_width;
  panel_style.left = `${p_left}px`;
  panel_style.width = `${p_width}px`;
  let connector = null;
  if (layout.placement === "below" || layout.placement === "above") {
    const dir = layout.placement;
    if (p_left > x) {
      connector = { kind: `${dir}-right`, style: { left: `${x}px`, width: `${p_left - x}px`, height: `${layout.offset + PANEL_CONNECTOR_INSET}px` } };
    } else if (p_right < x) {
      connector = { kind: `${dir}-left`, style: { left: `${p_right}px`, width: `${x - p_right + 1}px`, height: `${layout.offset + PANEL_CONNECTOR_INSET}px` } };
    } else {
      connector = { kind: `${dir}-straight`, style: { left: `${x}px`, width: "0px", height: `${layout.offset}px` } };
    }
  }
  return { panel_style, connector };
});
/** Which time step a pointer event lands on, from its position across the chart. */
function slot_from_pointer(event, box) {
  const count = timeline.value?.points.length || 0;
  if (!count || !box.width) return -1;
  return Math.min(count - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * count)));
}
/** Which time step the pointer is over, from its position across the chart. */
function hover_timeline(event) {
  const plot_el = event.currentTarget;
  const box = plot_el.getBoundingClientRect();
  plot_width.value = box.width;
  if (pinned_slot.value < 0) update_panel_vertical(plot_el);
  update_hover_direction(event.clientX);
  hovered_slot.value = slot_from_pointer(event, box);
}
function leave_timeline() {
  hovered_slot.value = -1;
  hover_anchor_x = null;
  hover_dir.value = null;
}
/** Pin the pointed step's rooms panel; clicking the pinned step again unpins it. */
function pin_timeline(event) {
  const plot_el = event?.currentTarget;
  let slot = hovered_slot.value;
  if (plot_el) {
    const box = plot_el.getBoundingClientRect();
    plot_width.value = box.width;
    if (slot < 0 && typeof event.clientX === "number") slot = slot_from_pointer(event, box);
  }
  const has_rooms = slot >= 0 && timeline.value?.rooms?.[slot]?.rooms.length;
  if (!has_rooms || slot === pinned_slot.value) {
    clear_pin();
    return;
  }
  if (plot_el) update_panel_vertical(plot_el);
  pinned_panel_left.value = compute_panel_on_left(slot);
  pinned_layout.value = { ...panel_layout.value };
  pinned_at.value = timeline.value.at(slot);
}
// Mouse hovers to preview and clicks to pin; a finger has no hover, so pressing shows the readout, dragging sideways
// moves it, and lifting pins that step. Vertical swipes stay page scrolls (touch-action: pan-y cancels the pointer).
const TOUCH_CLICK_GUARD_MS = 600;
let touch_pointer_id = null;
let touch_start_slot = -1;
let touch_was_pinned = -1;
let touch_saved_pin = null;
let touch_moved = false;
let touch_ended_at = 0;
function hover_pointer(event) {
  if (event.pointerType === "touch") {
    if (event.pointerId === touch_pointer_id) drag_touch(event);
    return;
  }
  hover_timeline(event);
}
function leave_pointer(event) {
  if (event.pointerType !== "touch") leave_timeline();
}
function click_timeline(event) {
  // The browser's own click after a tap would toggle the pin the finger just set.
  if (Date.now() - touch_ended_at < TOUCH_CLICK_GUARD_MS) return;
  pin_timeline(event);
}
function start_touch(event) {
  if (event.pointerType !== "touch" || touch_pointer_id !== null) return;
  touch_pointer_id = event.pointerId;
  touch_moved = false;
  touch_was_pinned = pinned_slot.value;
  touch_saved_pin = { at: pinned_at.value, left: pinned_panel_left.value, layout: pinned_layout.value };
  clear_pin();
  hover_anchor_x = null;
  hover_dir.value = null;
  hover_timeline(event);
  touch_start_slot = hovered_slot.value;
}
function drag_touch(event) {
  hover_timeline(event);
  if (hovered_slot.value !== touch_start_slot) touch_moved = true;
}
function end_touch(event) {
  if (event.pointerId !== touch_pointer_id) return;
  touch_pointer_id = null;
  touch_ended_at = Date.now();
  const slot = hovered_slot.value;
  leave_timeline();
  // Tapping the already pinned step again unpins it, like a second mouse click.
  if (slot < 0 || (!touch_moved && slot === touch_was_pinned)) return;
  pinned_panel_left.value = compute_panel_on_left(slot);
  pinned_layout.value = { ...panel_layout.value };
  pinned_at.value = timeline.value.at(slot);
}
function cancel_touch(event) {
  if (event.pointerId !== touch_pointer_id) return;
  touch_pointer_id = null;
  leave_timeline();
  // The page took the swipe as a scroll: put back whatever was pinned before the finger landed.
  if (touch_saved_pin) {
    pinned_at.value = touch_saved_pin.at;
    pinned_panel_left.value = touch_saved_pin.left;
    pinned_layout.value = touch_saved_pin.layout;
  }
}
function unpin_outside(event) {
  if (pinned_at.value != null && !event.target.closest?.(".analytics-timeline-plot")) clear_pin();
}
function unpin_on_escape(event) { if (event.key === "Escape") clear_pin(); }
onMounted(() => {
  document.addEventListener("pointerdown", unpin_outside);
  document.addEventListener("keydown", unpin_on_escape);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", unpin_outside);
  document.removeEventListener("keydown", unpin_on_escape);
});
const stepped_in = computed(() => Math.max(0, Number(overview.value?.ended || 0) - Number(overview.value?.unassisted || 0)));

/** Who an issue is about: software, model and effort, or the software alone. */
function issue_who(params) {
  const software = adapter_display_label(params.adapter);
  if (!("model" in params)) return software;
  return [software, params.model || t("未知模型"), params.effort].filter(Boolean).join(" · ");
}

/** What went wrong in a run-did-not-finish issue: the failure class when the adapter classified it, else its note. */
function issue_reason(params) {
  if (params.failure_class) return failure_class_label(params.failure_class);
  return params.reason || t("没有留下说明");
}

/** One sentence per issue rule, stating what happened and how often; never a recommendation to switch models. */
function issue_title(item) {
  const who = issue_who(item.params);
  const count = item.count;
  switch (item.rule) {
    case "not_finished": return t("「{reason}」：{count} 次运行出错", { reason: issue_reason(item.params), count });
    case "not_finished_group": return t("{count} 次运行出错", { count });
    case "interrupted": return t("你打断了 {who} {count} 次", { who, count });
    case "permission": return t("{who} 有 {count} 次运行被权限拦下", { who, count });
    case "late_recovery": return t("{who} 有 {count} 次先被判失败、后来又交回了回答", { who, count });
    case "unknown_model": return t("{software} 有 {count} 次运行没有记录模型", { software: who, count });
    case "scheduler": return t("「{room}」的智能调度收到 {count} 个差评", { room: item.params.title || item.params.room_id, count });
    case "scheduler_failure": return t("智能调度有 {count} 次故障或超时", { count });
    case "stall": return t("{count} 次停等", { count });
    default: return t("{rule}：{count} 次", { rule: item.rule, count });
  }
}

/** The facts under a title: who it touched, when it happened, its share of the related runs and last period's count. */
function issue_meta(item) {
  const parts = [];
  if (item.rule === "not_finished" && item.members?.length) {
    const named = item.members.slice(0, 2).map((member) => `${issue_who(member)} ${member.count}`).join("、");
    parts.push(item.members.length > 2
      ? t("涉及 {members} 等 {count} 组", { members: named, count: item.members.length })
      : t("涉及 {members}", { members: named }));
  }
  if (item.first_at && report.value) {
    const from = format_timestamp(item.first_at, report.value.range?.tz);
    const to = format_timestamp(item.last_at, report.value.range?.tz);
    parts.push(from === to ? from : t("{from} 至 {to}", { from, to }));
  }
  if (item.total) {
    const values = { total: item.total, share: share_text((item.count / item.total) * 100) };
    parts.push(item.rule === "scheduler_failure"
      ? t("占已记录的 {total} 次智能调度调用的 {share}", values) : t("占相关 {total} 次运行的 {share}", values));
  }
  if (comparable.value && item.previous) parts.push(t("上期 {count} 次", { count: item.previous }));
  return parts.join(" · ");
}

const ISSUE_ICONS = {
  not_finished: "i-lucide-circle-x", not_finished_group: "i-lucide-circle-x", interrupted: "i-lucide-hand", permission: "i-lucide-shield-alert",
  late_recovery: "i-lucide-clock-alert", unknown_model: "i-lucide-circle-help", scheduler: "i-lucide-thumbs-down", stall: "i-lucide-hourglass",
  scheduler_failure: "i-lucide-circle-x",
};
const issue_level = (item) => ({ high: "is-critical", normal: "is-normal", info: "is-info" })[item.level] || "is-normal";
const toggle_issue = (key) => toggle_set(open_issues, key);
const issue_key = (item) => `${item.rule}:${JSON.stringify(item.params)}`;
const RUN_STATUS = { completed: t("完成"), failed: t("失败"), cancelled: t("取消"), started: t("进行中"), dispatched: t("进行中") };

/** Open the room of one run at the message that asked for it (or just the room when that message is unknown). */
function open_run(run) {
  if (run.message_id) emit("open-message", { room_id: run.room_id, message_id: run.message_id });
  else open_room(run.room_id);
}

/** Resolve a room's title from the loaded directory; falls back to its id. */
function room_label(room_id) {
  if (!room_id) return "";
  const found = (view.value.rooms || []).find((item) => item.id === room_id);
  return found?.title || bridge.room_title?.(room_id) || room_id;
}

/** Folder share of execution time: the largest six keep their own colour slot, the rest fold into “其他”. */
const folders = computed(() => {
  const rows = (report.value?.time?.folders || [])
    .filter((row) => (row.initiated || 0) > 0 || (row.execution_seconds || 0) > 0)
    .map((row) => ({ ...row, display_name: row.folder_id === null ? t("未分组") : (row.name || t("未分组")) }))
    .sort((a, b) => (b.execution_seconds - a.execution_seconds) || (b.initiated - a.initiated));
  const head = rows.slice(0, FOLDER_SLOTS).map((row, index) => ({ ...row, slot: index + 1 }));
  const rest = rows.slice(FOLDER_SLOTS);
  if (rest.length) {
    head.push({
      folder_id: "__other__",
      display_name: t("其他 {count} 个文件夹", { count: rest.length }),
      initiated: rest.reduce((sum, row) => sum + (row.initiated || 0), 0),
      execution_seconds: rest.reduce((sum, row) => sum + (row.execution_seconds || 0), 0),
      slot: 0,
    });
  }
  // Each folder carries its rooms, largest first; a room's share is of its folder's time (rooms of folded folders join “其他”).
  const rooms = report.value?.time?.rooms || [];
  const kept = new Set(head.filter((row) => row.slot).map((row) => row.folder_id));
  for (const row of head) {
    row.key = row.folder_id ?? "__unfiled__";
    const members = rooms.filter((room) => (row.slot ? room.folder_id === row.folder_id : !kept.has(room.folder_id)));
    const folder_seconds = members.reduce((sum, room) => sum + (room.execution_seconds || 0), 0);
    row.rooms = members
      .map((room) => ({ ...room, share: folder_seconds ? (room.execution_seconds / folder_seconds) * 100 : 0 }))
      .sort((a, b) => (b.execution_seconds - a.execution_seconds) || (b.initiated - a.initiated));
  }
  const total = head.reduce((sum, row) => sum + (row.execution_seconds || 0), 0);
  const shares = head.map((row) => (total ? (row.execution_seconds / total) * 100 : 0));
  // Bar weights sum to exactly 1, so while the grow spring rises the filled length is the spring's own fraction.
  const visible = shares.map((share) => Math.max(share, 0.6));
  const weight_total = visible.reduce((sum, value) => sum + value, 0) || 1;
  return head.map((row, index) => ({ ...row, share: shares[index], weight: visible[index] / weight_total }));
});

const ROOM_PREVIEW = 8;
const open_folders = ref(new Set());
const all_rooms = ref(new Set());
/** Add or remove a folder key in a reactive set; the choice survives period switches since folders keep their keys. */
function toggle_set(store, key) {
  const next = new Set(store.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  store.value = next;
}
const toggle_folder = (key) => toggle_set(open_folders, key);
const toggle_all_rooms = (key) => toggle_set(all_rooms, key);

/** Folder share as a whole percent; a non-zero share under 1% reads “<1%” rather than “0%”. */
function share_text(share) {
  return share > 0 && share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** Report rows by software × model × effort, largest workload first; no rank numbers are shown. */
const model_rows = computed(() => {
  const rows = group_model_rows(report.value);
  const total = rows.reduce((sum, row) => sum + row.executions, 0);
  return rows.map((row) => ({ ...row, run_share: total ? (row.executions / total) * 100 : 0 }));
});

const MODEL_SORTS = {
  executions: (row) => row.executions,
  failed: (row) => row.failed,
  interrupted: (row) => row.interrupted + row.retries,
  duration: (row) => row.duration?.p50 ?? -1,
};
/** Rows ordered by the chosen column, largest first; runs break ties so the order stays stable. */
const sorted_models = computed(() => [...model_rows.value].sort((a, b) => (MODEL_SORTS[model_sort.value](b) - MODEL_SORTS[model_sort.value](a)) || (b.executions - a.executions)));

/**
 * How the runs of one row ended: completed, failed, stopped by you, cancelled otherwise and still running. The
 * completion rate alone hid why a row was low (a 75% row showed no failure type at all).
 */
function outcomes(row) {
  const stopped = Math.min(row.interrupted || 0, row.cancelled || 0);
  const parts = [
    { key: "done", count: row.completed || 0, label: t("完成") },
    { key: "failed", count: row.failed || 0, label: t("失败") },
    { key: "stopped", count: stopped, label: t("你停止") },
    { key: "cancelled", count: (row.cancelled || 0) - stopped, label: t("其他取消") },
  ];
  const running = Math.max(0, (row.executions || 0) - parts.reduce((sum, part) => sum + part.count, 0));
  parts.push({ key: "running", count: running, label: t("进行中") });
  const total = Math.max(1, row.executions || 0);
  return parts.filter((part) => part.count).map((part) => ({ ...part, share: (part.count / total) * 100 }));
}
const outcome_title = (row) => outcomes(row).map((part) => `${part.label} ${part.count}`).join(" · ");

// Host dispatch quality (#14596): computed only when its section is opened, since chain records are costly.
const DISPATCH_SAMPLE = 20;
const dispatch_open = ref(false);
const dispatch_report = ref(null);
const dispatch_loading = ref(false);
const dispatch_error = ref("");
let dispatch_serial = 0;
/** The period and room scope of the dispatch analysis, as one sentence the owner can read in the MOSS message. */
function dispatch_request_scope() {
  const rooms = scope.value === "all" ? t("含已删除的房间") : t("仅现存的房间");
  return date_range_label.value && !is_live.value
    ? t("范围：{period}（{dates}，时区 {tz}），{rooms}。", { period: report_heading.value, dates: date_range_label.value, tz: tz.value, rooms })
    : t("范围：{period}（时区 {tz}），{rooms}。", { period: report_heading.value, tz: tz.value, rooms });
}

/** Load the host dispatch section for the current period and scope; stale responses are dropped. */
async function load_dispatch() {
  const serial = ++dispatch_serial;
  dispatch_loading.value = true;
  dispatch_error.value = "";
  try {
    const data = await bridge.request(`${analytics_query(period.value, tz.value, scope.value)}&dispatch=1`);
    if (serial === dispatch_serial) dispatch_report.value = data.dispatch_quality || null;
  } catch (problem) {
    if (serial === dispatch_serial) dispatch_error.value = problem?.message || t("读取统计失败");
  } finally {
    if (serial === dispatch_serial) dispatch_loading.value = false;
  }
}
function toggle_dispatch(event) {
  dispatch_open.value = event.target.open;
  if (!dispatch_open.value) return;
  refresh_steward_skills();
  if (!dispatch_report.value && !dispatch_loading.value) load_dispatch();
}
watch([period_id, scope, source, tz], () => {
  dispatch_serial++;
  dispatch_report.value = null;
  dispatch_loading.value = false;
  dispatch_error.value = "";
  if (dispatch_open.value && !is_live.value) load_dispatch();
}, { flush: "sync" });

/** A rate from the dispatch section: under 20 chains only the counts are shown, never a percentage. */
function dispatch_rate(count, total, chains) {
  if (!total) return "—";
  if (chains < DISPATCH_SAMPLE) return `${count} / ${total}`;
  return `${share_text((count / total) * 100)} (${count}/${total})`;
}
/** Which host a group is: model and version, or why the version is not known. */
function dispatch_who(group) {
  const model = group.model === "mixed" ? t("多个模型") : (group.model || t("未知模型"));
  if (group.kind === "unknown") return { model, version: t("版本未记录（升级前的运行）") };
  if (group.kind === "mixed") return { model, version: t("链内换过版本") };
  return { model, version: t("程序 v{version} · 主持人提示词 {hash} · 主持技能 {skill}", { version: group.package_version || "?", hash: group.prompt_hash || t("无"), skill: group.skill_hash || t("无") }) };
}
const open_dispatch_rows = ref(new Set());
const dispatch_row_key = (group) => [group.kind, group.model, group.package_version, group.prompt_hash, group.skill_hash].join("|");
const toggle_dispatch_row = (key) => toggle_set(open_dispatch_rows, key);

const SCHEDULER_PREVIEW = 6;
const scheduler_view = ref("scene");
const scheduler_show_all = ref(false);
const scheduler_open_rows = ref(new Set());
const scheduler = computed(() => report.value?.scheduler);
const scheduler_summary = computed(() => scheduler.value?.summary);
const scheduler_groups = computed(() => scheduler.value?.groups || []);
const scheduler_rows = computed(() => scheduler_view.value === "scene"
  ? Object.entries(scheduler.value?.scenes || {}).map(([scene, counts]) => ({ scene, ...counts })).sort((a, b) => b.calls - a.calls)
  : scheduler_show_all.value ? scheduler_groups.value : scheduler_groups.value.slice(0, SCHEDULER_PREVIEW));
const scheduler_row_key = (row) => JSON.stringify([row.scene, row.provider, row.model, row.mode, row.prompt]);
const toggle_scheduler_row = (row) => toggle_set(scheduler_open_rows, scheduler_row_key(row));

/** Describe the recorded scene without exposing internal codes for known scenes. */
function scheduler_scene(scene) {
  return { route: t("未点名消息路由"), sequence: t("循环接力检查点"), goal: t("Goal 空闲唤醒"),
    review: t("评审交接"), round: t("讨论轮次"), interjection: t("讨论留言") }[scene] || scene;
}

/** A version number belongs to one scene and one prompt mode. */
function scheduler_version(row) {
  const mode = { guided: t("引导"), stable: t("稳定") }[row.mode] || row.mode;
  const prompt = row.prompt == null ? t("版本未记录") : t("v{version}", { version: row.prompt });
  return [scheduler_scene(row.scene), mode, prompt].filter(Boolean).join(" · ");
}

function scheduler_model(row) {
  const provider = { jev: "TypeSafe Jev", decisions: "OpenAI Decisions" }[row.provider] || row.provider;
  return [provider, row.model || t("未知模型")].filter(Boolean).join(" · ");
}

function scheduler_outcomes(row) {
  return t("直接代办 {delegated} · 判交主持人 {host} · 把握不足退回 {low} · 故障或超时 {failed}", {
    delegated: row.delegated, host: row.to_host, low: row.low_confidence, failed: row.failed,
  });
}

function scheduler_failure_text(row) {
  if (row.calls < 10) return row.failed;
  return t("{count} 次 · {share}", { count: row.failed, share: share_text(row.failed / row.calls * 100) });
}

function scheduler_example_label(item) {
  return [item.message_id ? `#${item.message_id}` : "", room_label(item.room_id), item.label, item.note].filter(Boolean).join(" · ");
}

// Workflows: the backend reports IDs// Workflows: the backend reports IDs; names come from this computer's workflow library when it has the workflow.
const workflow_library = use_workflow_library();
const all_runs = computed(() => model_rows.value.reduce((sum, row) => sum + row.executions, 0));
const workflow_rows = computed(() => (report.value?.workflows || []).map((row) => ({
  ...row,
  label: workflow_library.workflows.value.find((item) => item.id === row.id)?.label || row.id,
  card_entries: Object.entries(row.cards || {}).sort((a, b) => b[1] - a[1]),
  sub_entries: Object.entries(row.sub_workflows || {}).sort((a, b) => b[1] - a[1]),
})));
const workflow_share = computed(() => {
  const inside = workflow_rows.value.reduce((sum, row) => sum + row.executions, 0);
  return { inside, runs: all_runs.value, share: all_runs.value ? (inside / all_runs.value) * 100 : 0 };
});
const visible_models = computed(() => (members_expanded.value ? sorted_models.value : sorted_models.value.slice(0, MEMBER_PREVIEW)));

/** Width of the completion bar, or null when the sample is too small to show a percentage. */
function completion(row) {
  const ratio = format_ratio(row.completed, row.executions);
  return { ...ratio, width: ratio.has_percent ? ratio.percent : null };
}

/** “Usually X, slower ones Y”: the median and the 90th percentile in words a user reads at a glance. */
function typical(dist) {
  if (!dist?.samples) return "—";
  return t("通常 {usual} · 较慢 {slow}", { usual: `${approx(dist)}${format_duration(dist.p50)}`, slow: `${approx(dist)}${format_duration(dist.p90)}` });
}

const waiting_segments = computed(() => {
  const time = report.value?.time;
  if (!time) return [];
  const rows = [
    { key: "delivery", label: t("交付耗时"), note: t("从发出到收齐回答"), dist: overview.value?.delivery, subset: false },
    { key: "waiting", label: t("等待接手"), note: t("从发出到成员开始处理"), dist: time.waiting, subset: false },
    { key: "execution", label: t("成员处理"), note: t("每次运行从开始到结束"), dist: time.execution, subset: false },
    { key: "rework", label: t("其中：返工"), note: t("失败后重新安排的运行"), dist: time.rework, subset: true },
  ];
  const max = Math.max(1, ...rows.map((row) => Number(row.dist?.p90 || 0)));
  return rows.map((row) => ({
    ...row,
    p50_left: row.dist?.p50 ? Math.min(100, (row.dist.p50 / max) * 100) : 0,
    p90_left: row.dist?.p90 ? Math.min(100, (row.dist.p90 / max) * 100) : 0,
  }));
});
const delivery_note = computed(() => {
  const coverage = overview.value?.coverage;
  return coverage?.denominator ? t("{count} 个已结束任务里，{measured} 个能算出交付耗时", { count: coverage.denominator, measured: coverage.numerator }) : "";
});

const corrections = computed(() => report.value?.time?.corrections || { stops: 0, withdrawals: 0, rewinds: 0, affected_requests: 0 });
const additions = computed(() => report.value?.time?.additions || { interjections: 0 });
const queue_info = computed(() => report.value?.time?.queue || { count: 0, oldest_seconds: null });
const top_folder = computed(() => folders.value[0] || null);
const top_model = computed(() => model_rows.value[0] || null);
const correction_total = computed(() => (corrections.value.stops || 0) + (corrections.value.withdrawals || 0) + (corrections.value.rewinds || 0));

const scope_text = computed(() => {
  const info = report.value?.scope || {};
  if (info.mode === "all" && info.sealed_rooms) {
    return t("现存 {count} 个房间（含归档）与 {sealed} 个已删除房间的匿名统计", { count: info.rooms ?? 0, sealed: info.sealed_rooms });
  }
  if (info.mode === "all") return t("现存 {count} 个房间（含归档），暂无已删除房间的统计", { count: info.rooms ?? 0 });
  return t("现存 {count} 个房间，含归档，不含已删除", { count: info.rooms ?? 0 });
});

function open_room(room_id) {
  if (room_id) emit("open-room", room_id);
}

/** Draw the share card locally once the dialog's canvas exists. */
async function draw_share() {
  await nextTick();
  if (share_open.value && share_canvas.value && report.value) draw_analytics_card(share_canvas.value, report.value, report_heading.value, scope_text.value);
}
watch([share_open, report], draw_share);

async function save_share_canvas(canvas, filename) {
  try {
    const blob = await analytics_card_blob(canvas);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  } catch (problem) {
    bridge.notify("error", problem?.message || t("生成分享图失败"));
  }
}

function download_share_card() {
  if (!share_canvas.value || !report.value) return;
  return save_share_canvas(share_canvas.value, `codiscuss-analytics-${report.value.range?.from || "report"}.png`);
}

const export_available = computed(() => has_analytics_data(report.value));
const export_hint = computed(() => !report.value && loading.value
  ? t("统计正在加载，暂不能导出")
  : export_available.value ? t("导出数据") : t("没有可导出的统计数据"));
const export_formats = computed(() => [
  { label: t("CSV 表格（ZIP）"), onSelect: () => download_report("csv") },
  { label: "JSON", onSelect: () => download_report("json") },
]);

/** Download the same snapshot as the displayed report without another data request. */
function download_report(format) {
  if (!export_available.value || is_live.value) return;
  try {
    const data = analytics_export(report.value);
    const is_csv = format === "csv";
    const blob = is_csv ? new Blob([analytics_csv_zip(data)], { type: "application/zip" })
      : new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `codiscuss-analytics-${preset.value}-${report.value.range.from}.${is_csv ? "zip" : "json"}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    bridge.notify("error", t("导出统计数据失败"));
  }
}

function share_report() {
  if (preset.value !== "all") {
    share_open.value = true;
    return;
  }
  if (!report.value?.share_totals) return;
  const canvas = document.createElement("canvas");
  draw_analytics_card(canvas, report.value, report_heading.value, scope_text.value);
  return save_share_canvas(canvas, "codiscuss-analytics-all.png");
}

async function copy_share_card() {
  if (!share_canvas.value) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": analytics_card_blob(share_canvas.value) })]);
    copied_image.value = true;
    setTimeout(() => { copied_image.value = false; }, 2000);
  } catch {
    bridge.notify("warning", t("这个浏览器不能复制图片，请用“保存图片”。"));
  }
}
</script>

<template>
  <div v-keep-reading class="content-page analytics-page" role="region" :aria-label="t('统计')" :data-locale="locale">
    <div class="analytics-wrap">
      <header class="analytics-head">
        <!-- Top-level tabs come first so switching them never moves the switcher itself (#18337). The tab's actions sit
             at the row's end; refresh is last in both tabs, so it keeps its place when the tab changes. -->
        <div class="analytics-tabbar">
          <div class="analytics-tabs" role="tablist" :aria-label="t('统计视图')" @keydown="tab_keydown">
            <button v-for="item in TABS" :id="`analytics-tab-${item.value}`" :key="item.value" type="button" role="tab"
                    :aria-selected="tab === item.value" :aria-controls="`analytics-panel-${item.value}`" :tabindex="tab === item.value ? 0 : -1" @click="tab = item.value">
              <UIcon :name="item.icon" /><span>{{ item.label }}</span>
            </button>
          </div>
          <div class="analytics-actions">
            <button v-if="!is_live" type="button" class="analytics-share-button"
                    :title="preset === 'all' ? t('下载总战绩卡') : t('生成分享图')"
                    :aria-label="preset === 'all' ? t('下载总战绩卡') : t('生成分享图')"
                    :disabled="!report || (preset === 'all' && !report.share_totals)" @click="share_report">
              <UIcon :name="preset === 'all' ? 'i-lucide-download' : 'i-lucide-image'" /><span>{{ t("生成分享图") }}</span>
            </button>
            <UDropdownMenu v-if="!is_live" :items="export_formats" :content="{ align: 'end' }"
                           :ui="{ content: 'channel-menu' }" :disabled="!export_available">
              <button type="button" class="analytics-share-button" :title="export_hint"
                      :aria-label="export_hint" :disabled="!export_available">
                <UIcon name="i-lucide-file-down" /><span>{{ t("导出数据") }}</span>
              </button>
            </UDropdownMenu>
            <UTooltip :text="refresh_label">
              <UButton icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :aria-label="refresh_label" :loading="is_live ? live_loading && Boolean(live) : loading && Boolean(report)" @click="refresh(true)" />
            </UTooltip>
          </div>
        </div>
        <!-- The tab and the highlighted preset already name the view, so the heading is for screen readers only and the
             dates sit in one short line (#18704: a 24px heading and a fixed two-line subtitle left a hole on phones). -->
        <h1 class="sr-only">{{ report_heading }}</h1>
        <p class="analytics-meta" :title="is_live ? undefined : meta_title">
          <span v-if="is_live">{{ t("此刻 AI 在做什么、有什么在等你") }}</span>
          <template v-else-if="report">
            <span>{{ short_range_label }}</span>
            <span v-if="short_prev_label" class="analytics-dim">{{ t("对比上期：{range}", { range: short_prev_label }) }}</span>
            <span v-if="report_time" class="analytics-dim analytics-stamp" :aria-busy="loading">{{ t("{time} 统计", { time: report_time }) }}<UIcon name="i-lucide-loader-circle" class="analytics-stamp-spin" :class="{ 'is-on': loading }" :aria-label="loading ? t('正在更新') : undefined" /></span>
          </template>
          <span v-else class="analytics-dim">{{ report_heading }}</span>
        </p>
        <div class="analytics-controls">
          <!-- Presets and “自定义” never change width: the chosen dates show in the title, and the picker is a popover,
               so moving between them leaves the header and the opening blocks where they are (#18335). The live tab
               fills the same row with its refresh note, so on a phone the opening blocks stay put across tabs. -->
          <p v-if="is_live" class="analytics-live-note">{{ live_note }}</p>
          <div v-else class="analytics-segmented" role="group" :aria-label="t('统计周期')">
            <button v-for="item in PRESETS" :key="item.value" type="button" :aria-pressed="preset === item.value" @click="preset = item.value">{{ item.label }}</button>
            <UPopover v-model:open="custom_open" :content="{ side: 'bottom', align: 'end', sideOffset: 6 }">
              <button type="button" class="analytics-custom-trigger" :aria-pressed="preset === 'custom'" :title="t('按天选择起止日期')">
                <UIcon name="i-lucide-calendar-range" /><span>{{ t("自定义") }}</span>
              </button>
              <template #content>
                <form class="analytics-custom" @submit.prevent="apply_custom">
                  <label>
                    <span>{{ t("开始日期") }}</span>
                    <input v-model="custom_from" type="date" required :max="custom_to || today">
                  </label>
                  <label>
                    <span>{{ t("结束日期") }}</span>
                    <input v-model="custom_to" type="date" required :min="custom_from" :max="today">
                  </label>
                  <p class="analytics-custom-note">{{ custom_hint }}</p>
                  <UButton type="submit" :label="t('应用')" size="sm" color="neutral" block class="channel-primary-button" :disabled="!custom_valid" />
                </form>
              </template>
            </UPopover>
          </div>
        </div>
      </header>

      <div id="analytics-panel-live" class="analytics-tabpanel" role="tabpanel" aria-labelledby="analytics-tab-live" :hidden="!is_live">
        <template v-if="is_live">
          <!-- One skeleton for every period and the live view, built from the opening's own blocks so nothing moves when the
               data arrives (#15751): caption line, four figures, timeline. -->
          <section v-if="!live && !live_error" class="analytics-overview" role="status" :aria-label="t('正在加载统计…')">
            <p class="analytics-caption"><USkeleton class="analytics-skeleton-line w-1/2" /></p>
            <div class="analytics-figures">
              <article v-for="slot in 4" :key="slot" class="analytics-figure">
                <span class="analytics-figure-label"><USkeleton class="analytics-skeleton-line w-16" /></span>
                <strong class="analytics-figure-value"><USkeleton class="analytics-skeleton-line is-value w-24" /></strong>
                <span class="analytics-figure-foot" />
              </article>
            </div>
            <div class="analytics-timeline">
              <div class="analytics-timeline-head" />
              <div class="analytics-timeline-plot"><USkeleton class="h-full w-full rounded-lg" /></div>
            </div>
          </section>
          <section v-else-if="!live" class="analytics-error" role="alert">
            <UIcon name="i-lucide-circle-alert" />
            <p>{{ live_error }}</p>
            <UButton :label="t('重试')" size="xs" color="neutral" variant="soft" @click="load_live(true)" />
          </section>
          <template v-else>
          <section class="analytics-overview">
            <p class="analytics-caption">{{ live_caption }}</p>
            <div class="analytics-figures">
              <article v-for="figure in live_figures" :key="figure.key" class="analytics-figure" :class="{ 'is-alert': figure.key === 'waiting' && figure.value }">
                <span class="analytics-figure-label">{{ figure.label }}</span>
                <strong class="analytics-figure-value">{{ figure.value }}</strong>
                <span class="analytics-figure-foot"><span v-if="figure.note" class="analytics-dim">{{ figure.note }}</span></span>
              </article>
            </div>
            <div v-if="timeline" class="analytics-timeline">
              <div class="analytics-timeline-head">
                <span class="analytics-legend-inline">
                  <span><i class="analytics-key is-run" />{{ t("同时在跑的专家") }}</span>
                  <span><i class="analytics-key is-room" />{{ t("同时在跑的房间") }}</span>
                  <span><i class="analytics-key is-fail" />{{ t("出错的运行") }}</span>
                </span>
                <span v-if="readout_slot >= 0" class="analytics-timeline-readout">
                  {{ t("{when}：{experts} 位专家在 {rooms} 个房间里跑，{count} 次出错", { when: timeline.when(readout_slot), experts: timeline.points[readout_slot], rooms: timeline.room_points[readout_slot] ?? 0, count: timeline.unfinished[readout_slot] || 0 }) }}
                </span>
                <span v-else class="analytics-dim">{{ t("最近 60 分钟，每分钟一格") }}</span>
              </div>
              <div class="analytics-timeline-plot" @pointermove="hover_pointer" @pointerleave="leave_pointer" @pointerdown="start_touch"
                @pointerup="end_touch" @pointercancel="cancel_touch" @click="click_timeline">
                <svg :viewBox="`0 0 ${CHART_W} ${CHART_H + MARK_H + 6}`" preserveAspectRatio="none" role="img" :aria-label="t('同时在跑的专家')">
                  <path class="analytics-area" :d="timeline.area(1).fill" />
                  <path class="analytics-line" :d="timeline.area(1).stroke" vector-effect="non-scaling-stroke" />
                  <path v-if="timeline.room_points.length" class="analytics-room-line" :d="timeline.area(1).rooms" vector-effect="non-scaling-stroke" />
                  <line :x1="0" :x2="CHART_W" :y1="CHART_H" :y2="CHART_H" class="analytics-axis" vector-effect="non-scaling-stroke" />
                  <rect v-for="mark in timeline.marks" :key="mark.index" class="analytics-fail-mark" :x="mark.x" :y="CHART_H + 4" :width="Math.max(2, timeline.slot - 1)" :height="mark.h" />
                  <line v-if="pinned_slot >= 0" class="analytics-guide is-pinned" vector-effect="non-scaling-stroke"
                    :x1="(pinned_slot + 0.5) * timeline.slot" :x2="(pinned_slot + 0.5) * timeline.slot" y1="0" :y2="CHART_H + MARK_H + 6" />
                  <line v-if="hovered_slot >= 0 && hovered_slot !== pinned_slot" class="analytics-guide" vector-effect="non-scaling-stroke"
                    :x1="(hovered_slot + 0.5) * timeline.slot" :x2="(hovered_slot + 0.5) * timeline.slot" y1="0" :y2="CHART_H + MARK_H + 6" />
                </svg>
                <span v-for="label in timeline.labels" :key="label.x" class="analytics-axis-label" :style="{ left: `${label.x}%` }">{{ label.text }}</span>
                <!-- Which rooms ran in the pointed step (#15959): a hover preview lets the pointer through, a click pins it so its rooms open. -->
                <i v-if="panel_slot >= 0 && timeline.rooms[panel_slot]?.rooms.length && panel_geometry?.connector" class="analytics-timeline-connector"
                  :class="[`is-${panel_geometry.connector.kind}`, { 'is-pinned': pinned_slot >= 0 }]" :style="panel_geometry.connector.style" aria-hidden="true" />
                <div v-if="panel_slot >= 0 && timeline.rooms[panel_slot]?.rooms.length" class="analytics-timeline-panel"
                  :class="{ 'is-pinned': pinned_slot >= 0 }" :style="panel_geometry?.panel_style" @click.stop @pointerdown.stop @pointermove.stop>
                  <strong>{{ t("{when} 在跑的房间", { when: timeline.when(panel_slot) }) }}</strong>
                  <button v-for="room in timeline.rooms[panel_slot].rooms" :key="room.room_id" type="button" @click.stop="open_room(room.room_id)">
                    <span>{{ room_label(room.room_id) }}</span><small>{{ room.members.join(" · ") }}</small>
                  </button>
                  <small v-if="timeline.rooms[panel_slot].more" class="analytics-dim">{{ t("另有 {count} 个房间", { count: timeline.rooms[panel_slot].more }) }}</small>
                  <small class="analytics-dim analytics-timeline-pin">{{ pinned_slot >= 0 ? t("已固定，点击图表外或按 Esc 取消") : t("点击固定，可打开房间") }}</small>
                </div>
              </div>
            </div>
            <div v-else class="analytics-timeline">
              <div class="analytics-timeline-head" />
              <div class="analytics-timeline-plot is-empty">{{ t("暂无样本") }}</div>
            </div>
          </section>

          <section v-if="live.waiting.length" class="analytics-block">
            <div class="analytics-block-head"><h2>{{ t("等你处理") }}<span class="analytics-count">{{ live.waiting.length }}</span></h2></div>
            <div class="analytics-panel analytics-live-list">
              <button v-for="(item, index) in live.waiting" :key="`${item.kind}:${item.room_id}:${item.message_id}:${index}`" type="button" class="analytics-live-row" @click="open_run(item)">
                <UIcon :name="WAITING_ICONS[item.kind] || 'i-lucide-circle-alert'" class="analytics-live-icon is-waiting" />
                <span class="analytics-live-main"><strong>{{ waiting_title(item) }}<span v-if="item.count > 1" class="analytics-count">{{ item.count }}</span></strong><span class="analytics-dim">{{ room_label(item.room_id) }}</span></span>
                <span class="analytics-dim analytics-live-side">{{ waited_text(item.since, live.at) }}</span>
              </button>
            </div>
          </section>

          <section v-if="live.rooms?.length" class="analytics-block">
            <div class="analytics-block-head"><h2>{{ t("活跃的房间") }}<span class="analytics-count">{{ live.rooms.length }}</span></h2></div>
            <div class="analytics-panel analytics-live-list">
              <button v-for="room in live.rooms" :key="room.room_id" type="button" class="analytics-live-room-row" @click="open_room(room.room_id)">
                <span class="analytics-live-dot" :class="{ 'is-running': room.running }" aria-hidden="true" />
                <span class="analytics-live-where"><strong>{{ live_where(room) }}</strong><span class="analytics-dim">{{ live_room_summary(room) }}<template v-if="room.errors"> · </template><span v-if="room.errors" class="analytics-live-error">{{ t("{count} 次出错", { count: room.errors }) }}</span></span></span>
                <span class="analytics-dim analytics-live-side">{{ t("{time} 最后活动", { time: live_clock(room.last_at) }) }}</span>
              </button>
            </div>
          </section>

          <section v-if="live.running.length" class="analytics-block">
            <div class="analytics-block-head"><h2>{{ t("正在进行") }}<span class="analytics-count">{{ live.running.length }}</span></h2></div>
            <div class="analytics-panel analytics-live-list">
              <button v-for="run in live.running" :key="run.execution_id" type="button" class="analytics-live-run" @click="open_run(run)">
                <UIcon v-if="run.paused" name="i-lucide-pause" class="analytics-live-icon" /><span v-else class="analytics-live-dot is-running" aria-hidden="true" />
                <span class="analytics-live-who"><strong>{{ run.label }}</strong><span class="analytics-dim">{{ [run.model, run.effort].filter(Boolean).join(" · ") }}</span></span>
                <span class="analytics-live-where"><strong>{{ live_where(run) }}</strong><span class="analytics-dim">{{ run.task }}</span></span>
                <span class="analytics-dim analytics-live-side">{{ run.paused ? t("已暂停") : t("已运行 {duration}", { duration: format_duration(run.seconds) }) }}</span>
              </button>
            </div>
          </section>

          <section v-if="live.hour.runs.length" class="analytics-block">
            <div class="analytics-block-head"><h2>{{ t("最近 1 小时出错的运行") }}<span class="analytics-count">{{ live.hour.runs.length }}</span></h2></div>
            <div class="analytics-panel analytics-live-list">
              <button v-for="run in live_recent" :key="run.execution_id" type="button" class="analytics-live-run" @click="open_run(run)">
                <UIcon :name="LIVE_STATUS_ICONS[run.status] || 'i-lucide-circle'" class="analytics-live-icon" :class="{ 'is-error': run.error, 'is-done': run.status === 'completed' }" />
                <span class="analytics-live-who"><strong>{{ run.label }}</strong><span class="analytics-dim">{{ [run.model, run.effort].filter(Boolean).join(" · ") }}</span></span>
                <span class="analytics-live-where"><strong>{{ live_where(run) }}</strong><span class="analytics-dim">{{ run.task }}</span></span>
                <span class="analytics-dim analytics-live-side">{{ t("{time} 结束 · 用时 {duration}", { time: live_clock(run.finished_at), duration: format_duration(run.seconds) }) }}</span>
              </button>
              <button v-if="live.hour.runs.length > LIVE_RECENT_PREVIEW" type="button" class="analytics-more" @click="live_recent_expanded = !live_recent_expanded">
                {{ live_recent_expanded ? t("收起") : t("显示全部 {count} 次", { count: live.hour.runs.length }) }}
              </button>
            </div>
          </section>

          <p v-if="!live.running.length && !live.waiting.length && !live.rooms?.length" class="analytics-calm"><UIcon name="i-lucide-circle-check" />{{ t("现在很安静：没有在跑的专家，也没有等你处理的事。") }}</p>
        </template>
        </template>
      </div>

      <div id="analytics-panel-range" class="analytics-tabpanel" role="tabpanel" aria-labelledby="analytics-tab-range" :hidden="is_live">
      <template v-if="!is_live">
      <template v-if="loading && !report"><section class="analytics-overview" role="status" :aria-label="t('正在加载统计…')">
        <p class="analytics-caption"><USkeleton class="analytics-skeleton-line w-1/2" /></p>
        <div class="analytics-figures">
          <article v-for="slot in 4" :key="slot" class="analytics-figure">
            <span class="analytics-figure-label"><USkeleton class="analytics-skeleton-line w-16" /></span>
            <strong class="analytics-figure-value"><USkeleton class="analytics-skeleton-line is-value w-24" /></strong>
            <span class="analytics-figure-foot" />
          </article>
        </div>
        <div class="analytics-timeline">
          <div class="analytics-timeline-head" />
          <div class="analytics-timeline-plot"><USkeleton class="h-full w-full rounded-lg" /></div>
        </div>
      </section>

      </template>
      <section v-else-if="error && !report" class="analytics-error" role="alert">
        <UIcon name="i-lucide-circle-alert" />
        <p>{{ error }}</p>
        <UButton :label="t('重试')" size="xs" color="neutral" variant="soft" @click="load(true)" />
      </section>

      <template v-else-if="report">
        <!-- The opening: four figures and the timeline, analysis first; the sentence is a caption (Fable #14109). -->
        <section class="analytics-overview" :style="block_style(0)">
          <p class="analytics-caption">{{ conclusion }}</p>
          <div class="analytics-figures">
            <article v-for="figure in figures" :key="figure.key" class="analytics-figure">
              <span class="analytics-figure-label">{{ figure.label }}</span>
              <strong class="analytics-figure-value">{{ figure.value }}</strong>
              <span class="analytics-figure-foot">
                <span v-if="figure.change" class="analytics-change" :class="figure.change.diff > 0 ? 'is-up' : figure.change.diff < 0 ? 'is-down' : ''">{{ figure.change.text }}</span>
                <span v-if="figure.note" class="analytics-dim">{{ figure.note }}</span>
              </span>
            </article>
          </div>
          <div v-if="timeline" class="analytics-timeline">
            <div class="analytics-timeline-head">
              <span class="analytics-legend-inline">
                <span><i class="analytics-key is-run" />{{ t("同时在跑的专家") }}</span>
                  <span><i class="analytics-key is-room" />{{ t("同时在跑的房间") }}</span>
                <span><i class="analytics-key is-fail" />{{ t("出错的运行") }}</span>
              </span>
              <span v-if="readout_slot >= 0" class="analytics-timeline-readout">
                {{ t("{when}：{experts} 位专家在 {rooms} 个房间里跑，{count} 次出错", { when: timeline.when(readout_slot), experts: timeline.points[readout_slot], rooms: timeline.room_points[readout_slot] ?? 0, count: timeline.unfinished[readout_slot] || 0 }) }}
              </span>
              <span v-else class="analytics-dim">{{ t("峰值 {count} 位", { count: timeline.peak_value }) }}</span>
            </div>
            <div class="analytics-timeline-plot" @pointermove="hover_pointer" @pointerleave="leave_pointer" @pointerdown="start_touch"
                @pointerup="end_touch" @pointercancel="cancel_touch" @click="click_timeline">
              <svg :viewBox="`0 0 ${CHART_W} ${CHART_H + MARK_H + 6}`" preserveAspectRatio="none" role="img" :aria-label="t('同时在跑的专家')">
                <path class="analytics-area" :d="timeline.area(grow.value.value).fill" />
                <path class="analytics-line" :d="timeline.area(grow.value.value).stroke" vector-effect="non-scaling-stroke" />
                <path v-if="timeline.room_points.length" class="analytics-room-line" :d="timeline.area(grow.value.value).rooms" vector-effect="non-scaling-stroke" />
                <line :x1="0" :x2="CHART_W" :y1="CHART_H" :y2="CHART_H" class="analytics-axis" vector-effect="non-scaling-stroke" />
                <rect v-for="mark in timeline.marks" :key="mark.index" class="analytics-fail-mark" :x="mark.x" :y="CHART_H + 4" :width="Math.max(2, timeline.slot - 1)" :height="mark.h * grow.value.value" />
                <line v-if="pinned_slot >= 0" class="analytics-guide is-pinned" vector-effect="non-scaling-stroke"
                  :x1="(pinned_slot + 0.5) * timeline.slot" :x2="(pinned_slot + 0.5) * timeline.slot" y1="0" :y2="CHART_H + MARK_H + 6" />
                <line v-if="hovered_slot >= 0 && hovered_slot !== pinned_slot" class="analytics-guide" vector-effect="non-scaling-stroke"
                  :x1="(hovered_slot + 0.5) * timeline.slot" :x2="(hovered_slot + 0.5) * timeline.slot" y1="0" :y2="CHART_H + MARK_H + 6" />
              </svg>
              <span v-for="label in timeline.labels" :key="label.x" class="analytics-axis-label" :style="{ left: `${label.x}%` }">{{ label.text }}</span>
                <!-- Which rooms ran in the pointed step (#15959): a hover preview lets the pointer through, a click pins it so its rooms open. -->
                <i v-if="panel_slot >= 0 && timeline.rooms[panel_slot]?.rooms.length && panel_geometry?.connector" class="analytics-timeline-connector"
                  :class="[`is-${panel_geometry.connector.kind}`, { 'is-pinned': pinned_slot >= 0 }]" :style="panel_geometry.connector.style" aria-hidden="true" />
                <div v-if="panel_slot >= 0 && timeline.rooms[panel_slot]?.rooms.length" class="analytics-timeline-panel"
                  :class="{ 'is-pinned': pinned_slot >= 0 }" :style="panel_geometry?.panel_style" @click.stop @pointerdown.stop @pointermove.stop>
                  <strong>{{ t("{when} 在跑的房间", { when: timeline.when(panel_slot) }) }}</strong>
                  <button v-for="room in timeline.rooms[panel_slot].rooms" :key="room.room_id" type="button" @click.stop="open_room(room.room_id)">
                    <span>{{ room_label(room.room_id) }}</span><small>{{ room.members.join(" · ") }}</small>
                  </button>
                  <small v-if="timeline.rooms[panel_slot].more" class="analytics-dim">{{ t("另有 {count} 个房间", { count: timeline.rooms[panel_slot].more }) }}</small>
                  <small class="analytics-dim analytics-timeline-pin">{{ pinned_slot >= 0 ? t("已固定，点击图表外或按 Esc 取消") : t("点击固定，可打开房间") }}</small>
                </div>
            </div>
          </div>
          <div v-else class="analytics-timeline">
            <div class="analytics-timeline-head" />
            <div class="analytics-timeline-plot is-empty">{{ t("暂无样本") }}</div>
          </div>
        </section>

        <p v-if="!issue_list.length" class="analytics-calm" :style="block_style(1)"><UIcon name="i-lucide-circle-check" />{{ t("这段时间一切正常，没有需要你处理的事") }}</p>
        <section v-else class="analytics-block" :style="block_style(1)">
          <div class="analytics-block-head">
            <h2>{{ t("需要你看一下") }}<span class="analytics-count">{{ issue_list.length }}</span>
              <UPopover :content="{ side: 'top' }"><button type="button" class="analytics-info" :aria-label="t('统计口径')"><UIcon name="i-lucide-info" /></button><template #content><p class="analytics-popover">{{ t("按固定规则从这段时间的运行里挑出：出错的运行（失败，或被系统中途取消；你或主持人主动停止的不算）按原因合并，同一原因影响几个模型也只算一条。占相关运行 5% 以上或比上期翻倍才列出，占 10% 以上或翻倍的标红。只写发生了什么，不判断哪个模型更好。点开可以看到具体是哪几次，并跳到房间里对应的消息。") }}</p></template></UPopover>
            </h2>
          </div>
          <ul class="analytics-issues">
            <li v-for="item in visible_issues" :key="issue_key(item)" class="analytics-issue" :class="[issue_level(item), { 'is-open': open_issues.has(issue_key(item)) }]">
              <button type="button" class="analytics-issue-head" :aria-expanded="open_issues.has(issue_key(item))" @click="toggle_issue(issue_key(item))">
                <UIcon :name="ISSUE_ICONS[item.rule] || 'i-lucide-circle-alert'" class="analytics-issue-icon" />
                <span class="analytics-issue-main">
                  <strong>{{ issue_title(item) }}</strong>
                  <small v-if="item.reasons">{{ issue_reasons(item) }}</small>
                  <small v-if="item.rule === 'stall' && item.suspected_count">{{ t("另有 {count} 段疑似", { count: item.suspected_count }) }}</small>
                </span>
                <span v-if="item.rule !== 'stall' && comparable && item.previous && item.count !== item.previous" class="analytics-issue-trend" :class="item.count > item.previous ? 'is-more' : 'is-less'">
                  <UIcon :name="item.count > item.previous ? 'i-lucide-arrow-up-right' : 'i-lucide-arrow-down-right'" />{{ Math.abs(item.count - item.previous) }}
                </span>
                <UIcon :name="open_issues.has(issue_key(item)) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="analytics-issue-chevron" />
              </button>
              <div v-if="open_issues.has(issue_key(item)) && item.reasons" class="analytics-issue-body">
                <section v-for="reason in item.reasons" :key="issue_key(reason)" class="analytics-issue-reason">
                  <h3>{{ issue_title(reason) }}</h3>
                  <p v-if="issue_meta(reason)" class="analytics-issue-meta">{{ issue_meta(reason) }}</p>
                  <ul v-if="reason.runs?.length" class="analytics-runs">
                    <li v-for="run in reason.runs.slice(0, REASON_RUNS)" :key="run.execution_id">
                      <button type="button" class="analytics-run" :title="t('打开房间')" @click="open_run(run)">
                        <span class="analytics-run-time">{{ format_timestamp(run.created_at, report.range?.tz) }}</span>
                        <span class="analytics-run-room">{{ run.title || run.room_id }}</span>
                        <span class="analytics-run-member">{{ run.label || run.member }}</span>
                        <span class="analytics-run-status" :class="`is-${run.status}`">{{ RUN_STATUS[run.status] || run.status }}</span>
                        <span class="analytics-run-result">{{ run.failure_class ? failure_class_label(run.failure_class) : (run.result.startsWith('message:') ? '' : run.result) }}</span>
                        <UIcon name="i-lucide-arrow-up-right" class="analytics-run-jump" />
                      </button>
                    </li>
                  </ul>
                  <p v-if="reason.runs?.length && Math.min(reason.runs.length, REASON_RUNS) < reason.count" class="analytics-dim analytics-small">{{ t("只列出最近 {shown} 次，共 {count} 次", { shown: Math.min(reason.runs.length, REASON_RUNS), count: reason.count }) }}</p>
                </section>
              </div>
              <div v-else-if="item.rule === 'stall' && open_issues.has(issue_key(item))" class="analytics-issue-body">
                <details v-for="event in visible_stalls" :key="`${event.room_id}:${event.message_id}`" class="analytics-stall-event">
                  <summary>
                    <strong>{{ event.title || room_label(event.room_id) }}</strong>
                    <span>{{ event.end ? t("停了 {duration}", { duration: format_duration(event.seconds) }) : t("已等 {duration}", { duration: format_duration(event.seconds) }) }}</span>
                    <span v-if="event.suspected">{{ t("疑似停等") }}</span>
                    <span v-else-if="event.end">{{ event.end_reason === "user" ? t("你回复了") : t("已结束") }}</span>
                    <span v-if="!event.suspected && (!event.end || event.seconds >= STALL_NOTICE_SECONDS)">{{ event.notified ? t("已发送提醒") : t("未查到提醒记录") }}</span>
                  </summary>
                  <p class="analytics-issue-meta">
                    {{ format_timestamp(event.start, report.range?.tz) }}<template v-if="event.end"> — {{ format_timestamp(event.end, report.range?.tz) }}</template>
                  </p>
                  <p>
                    <span>{{ t("停前消息") }} </span>
                    <button type="button" class="analytics-scope-toggle" :title="t('打开房间')" @click="open_run(event)">
                      {{ event.excerpt || t("打开房间") }} <UIcon name="i-lucide-arrow-up-right" class="analytics-run-jump" />
                    </button>
                  </p>
                  <p v-if="event.reply_message_id">
                    <span>{{ t("你的回复") }} </span>
                    <button type="button" class="analytics-scope-toggle" @click="open_run({ room_id: event.room_id, message_id: event.reply_message_id })">
                      {{ event.reply || t("查看回复") }} <UIcon name="i-lucide-arrow-up-right" class="analytics-run-jump" />
                    </button>
                  </p>
                </details>
                <button v-if="stall_events.length > STALL_PREVIEW" type="button" class="analytics-more" :aria-expanded="stalls_expanded" @click="stalls_expanded = !stalls_expanded">
                  {{ stalls_expanded ? t("收起") : t("其余 {count} 条", { count: stall_events.length - STALL_PREVIEW }) }}
                  <UIcon :name="stalls_expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                </button>
                <p v-if="stalls_expanded && stall_events.length < item.count + (item.suspected_count || 0)" class="analytics-dim analytics-small">
                  {{ t("列出 {shown} 段，共 {count} 段", { shown: stall_events.length, count: item.count + (item.suspected_count || 0) }) }}
                </p>
              </div>
              <div v-else-if="open_issues.has(issue_key(item))" class="analytics-issue-body">
                <p v-if="issue_meta(item)" class="analytics-issue-meta">{{ issue_meta(item) }}</p>
                <div v-if="item.examples?.length" class="analytics-dispatch-examples">
                  <button v-for="example in item.examples" :key="example.decision_id" type="button" class="analytics-chip analytics-scheduler-chip"
                    :title="scheduler_example_label(example)" @click="open_run(example)">{{ scheduler_example_label(example) }}</button>
                </div>
                <ul v-if="item.runs?.length" class="analytics-runs">
                  <li v-for="run in item.runs" :key="run.execution_id">
                    <button type="button" class="analytics-run" :title="t('打开房间')" @click="open_run(run)">
                      <span class="analytics-run-time">{{ format_timestamp(run.created_at, report.range?.tz) }}</span>
                      <span class="analytics-run-room">{{ run.title || run.room_id }}</span>
                      <span class="analytics-run-member">{{ run.label || run.member }}</span>
                      <span class="analytics-run-status" :class="`is-${run.status}`">{{ RUN_STATUS[run.status] || run.status }}</span>
                      <span class="analytics-run-result">{{ run.failure_class ? failure_class_label(run.failure_class) : (run.result.startsWith('message:') ? '' : run.result) }}</span>
                      <UIcon name="i-lucide-arrow-up-right" class="analytics-run-jump" />
                    </button>
                  </li>
                </ul>
                <p v-if="item.runs?.length && item.runs.length < item.count" class="analytics-dim analytics-small">{{ t("只列出最近 {shown} 次，共 {count} 次", { shown: item.runs.length, count: item.count }) }}</p>
                <p v-if="item.rule === 'scheduler'" class="analytics-small"><button type="button" class="analytics-scope-toggle" @click="open_room(item.params.room_id)">{{ t("打开房间") }}</button></p>
              </div>
            </li>
            <li v-if="issue_list.length > ISSUE_PREVIEW">
              <button type="button" class="analytics-more" @click="issues_expanded = !issues_expanded">
                {{ issues_expanded ? t("收起") : t("其余 {count} 条", { count: issue_list.length - ISSUE_PREVIEW }) }}
                <UIcon :name="issues_expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
              </button>
            </li>
          </ul>
        </section>

        <div class="analytics-details-head" :style="block_style(2)">{{ t("明细") }}</div>

        <details class="analytics-detail analytics-room-detail" :open="room_metrics_open" @toggle="room_metrics_open = $event.currentTarget.open">
          <summary><h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("每个房间跑得怎样") }}</h2></summary>
          <template v-if="room_metrics_open">
            <div class="analytics-segmented" role="group" :aria-label="t('模型构成')">
              <button type="button" :aria-pressed="room_basis === 'token_share'" @click="room_basis = 'token_share'">{{ t("折算 token") }}</button>
              <button type="button" :aria-pressed="room_basis === 'time_share'" @click="room_basis = 'time_share'">{{ t("运行时长") }}</button>
            </div>
            <AnalyticsRooms :report="report" :basis="room_basis" @open-room="open_room" />
          </template>
        </details>
        <details class="analytics-detail" open :style="block_style(3)">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("哪些项目在吃时间") }}</h2>
            <span v-if="top_folder" class="analytics-dim">{{ t("{name} 占 {share}", { name: top_folder.display_name, share: share_text(top_folder.share) }) }}</span>
          </summary>
          <p class="analytics-detail-note">{{ t('按房间所在文件夹统计。') }}</p>
          <div class="analytics-panel">
            <template v-if="folders.length">
              <div class="analytics-stack" role="img" :aria-label="t('文件夹精力分布')">
                <i
                  v-for="(folder, index) in folders"
                  :key="folder.folder_id ?? '__unfiled__'"
                  :class="`slot-${folder.slot}`"
                  :style="{ flexGrow: folder.weight * wave(grow.value.value, index, folders.length, 0.4) }"
                  :title="`${folder.display_name} · ${share_text(folder.share)}`"
                />
              </div>
              <table class="analytics-legend">
                <tbody v-for="folder in folders" :key="folder.folder_id ?? '__unfiled__'" :class="{ 'is-open': open_folders.has(folder.key) }">
                  <tr class="analytics-folder-row">
                    <td>
                      <button type="button" class="analytics-folder-toggle" :aria-expanded="open_folders.has(folder.key)" :disabled="!folder.rooms.length" @click="toggle_folder(folder.key)">
                        <UIcon :name="open_folders.has(folder.key) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="analytics-folder-chevron" />
                        <span class="analytics-swatch" :class="`slot-${folder.slot}`" />
                        <span class="analytics-folder-name">{{ folder.display_name }}</span>
                        <small class="analytics-dim">{{ t("{count} 个房间", { count: folder.rooms.length }) }}</small>
                      </button>
                    </td>
                    <td class="num">{{ share_text(folder.share) }}</td>
                    <td class="num">{{ format_duration(folder.execution_seconds) }}</td>
                    <td class="num analytics-dim">{{ t("发起 {count} 次", { count: folder.initiated }) }}</td>
                  </tr>
                  <template v-if="open_folders.has(folder.key)">
                    <tr v-for="room in (all_rooms.has(folder.key) ? folder.rooms : folder.rooms.slice(0, ROOM_PREVIEW))" :key="room.room_id" class="analytics-room-row">
                      <td>
                        <button type="button" class="analytics-room-link" :title="t('打开房间')" @click="open_room(room.room_id)">
                          <span class="analytics-room-bar" aria-hidden="true"><i :class="`slot-${folder.slot}`" :style="{ width: `${room.share}%` }" /></span>
                          <span class="analytics-folder-name">{{ room.title || room.room_id }}</span>
                          <UIcon name="i-lucide-arrow-up-right" class="analytics-room-jump" />
                        </button>
                      </td>
                      <td class="num analytics-dim">{{ t("占 {share}", { share: share_text(room.share) }) }}</td>
                      <td class="num">{{ format_duration(room.execution_seconds) }}</td>
                      <td class="num analytics-dim">{{ t("发起 {count} 次", { count: room.initiated }) }}</td>
                    </tr>
                    <tr v-if="folder.rooms.length > ROOM_PREVIEW" class="analytics-room-row">
                      <td colspan="4">
                        <button type="button" class="analytics-room-more" @click="toggle_all_rooms(folder.key)">
                          {{ all_rooms.has(folder.key) ? t("收起") : t("其余 {count} 个房间", { count: folder.rooms.length - ROOM_PREVIEW }) }}
                        </button>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </template>
            <p v-else class="analytics-dim analytics-small">{{ t("本期暂无文件夹活动记录。") }}</p>
          </div>
        </details>

        <details class="analytics-detail" open :style="block_style(4)">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("哪个模型值得多用") }}</h2>
            <span v-if="top_model" class="analytics-dim">{{ t("{who} 承担了 {share} 的运行", { who: issue_who(top_model), share: share_text(top_model.run_share) }) }}</span>
          </summary>
          <p class="analytics-detail-note">{{ t('点表头排序；各模型接的活不同，完成率不宜直接比较。') }}</p>
          <div v-if="model_rows.length" class="analytics-panel analytics-table-wrap">
            <table class="analytics-table">
              <thead>
                <tr>
                  <th>{{ t("成员") }}</th>
                  <th class="num"><button type="button" class="analytics-sort" :aria-pressed="model_sort === 'executions'" @click="model_sort = 'executions'">{{ t("运行") }}<UIcon :class="{ invisible: model_sort !== 'executions' }" aria-hidden="true" name="i-lucide-arrow-down" /></button></th>
                  <th class="num">{{ t("占比") }}</th>
                  <th><button type="button" class="analytics-sort" :aria-pressed="model_sort === 'failed'" @click="model_sort = 'failed'">{{ t("结果") }}<UIcon :class="{ invisible: model_sort !== 'failed' }" aria-hidden="true" name="i-lucide-arrow-down" /></button></th>
                  <th><button type="button" class="analytics-sort" :aria-pressed="model_sort === 'duration'" @click="model_sort = 'duration'">{{ t("耗时（通常 · 较慢）") }}<UIcon :class="{ invisible: model_sort !== 'duration' }" aria-hidden="true" name="i-lucide-arrow-down" /></button></th>
                  <th class="num"><button type="button" class="analytics-sort" :aria-pressed="model_sort === 'interrupted'" @click="model_sort = 'interrupted'">{{ t("打断 / 重试") }}<UIcon :class="{ invisible: model_sort !== 'interrupted' }" aria-hidden="true" name="i-lucide-arrow-down" /></button></th>
                  <th>{{ t("失败类型") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in visible_models" :key="row.key">
                  <td>
                    <div class="analytics-who">
                      <strong>{{ adapter_display_label(row.adapter) }}</strong>
                      <span>{{ row.model || t("未知模型") }}<template v-if="row.effort"> · {{ row.effort }}</template></span>
                    </div>
                  </td>
                  <td class="num">{{ row.executions }}</td>
                  <td class="num">{{ share_text(row.run_share) }}</td>
                  <td>
                    <div class="analytics-rate" :title="outcome_title(row)">
                      <div class="analytics-outcome" aria-hidden="true">
                        <i v-for="part in outcomes(row)" :key="part.key" :class="`is-${part.key}`" :style="{ flexGrow: (part.share / 100) * grow.value.value }" />
                      </div>
                      <span class="num">{{ completion(row).primary }}</span>
                    </div>
                  </td>
                  <td class="analytics-typical"><span>{{ approx(row.duration) }}{{ format_duration(row.duration?.p50) }}</span><span>{{ approx(row.duration) }}{{ format_duration(row.duration?.p90) }}</span></td>
                  <td class="num"><span :class="{ 'analytics-dim': !row.interrupted }">{{ row.interrupted }}</span> / <span :class="{ 'analytics-dim': !row.retries }">{{ row.retries }}</span></td>
                  <td>
                    <span v-for="[kind, count] in row.failure_entries" :key="kind" class="analytics-pill">{{ failure_class_label(kind) }} {{ count }}</span>
                    <span v-if="!row.failure_entries.length" class="analytics-dim">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
            <button v-if="model_rows.length > MEMBER_PREVIEW" type="button" class="analytics-more" @click="members_expanded = !members_expanded">
              {{ members_expanded ? t("收起") : t("显示全部 {count} 组", { count: model_rows.length }) }}
              <UIcon :name="members_expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
            </button>
          </div>
          <p v-else class="analytics-dim analytics-small">{{ t("本期暂无成员执行记录。") }}</p>
        </details>

        <details class="analytics-detail analytics-dispatch" :style="block_style(5)" @toggle="toggle_dispatch">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("主持人调度得怎样") }}</h2>
            <span class="analytics-dim">{{ dispatch_report ? t("{count} 条主持人派过活的已结束任务链", { count: dispatch_report.ended }) : dispatch_loading ? t("计算中…") : dispatch_error ? t("读取失败") : t("展开后计算") }}</span>
          </summary>
          <div class="analytics-dispatch-action">
            <span :title="can_analyze_dispatch ? undefined : t('主理人的派活分析技能未获准或暂不可用')">
              <UButton :disabled="!can_analyze_dispatch" icon="i-lucide-sparkles" color="neutral" variant="soft" size="xs" :label="t('AI 分析')"
                @click="bridge.request_steward('dispatch-analysis', dispatch_request_scope())" />
            </span>
          </div>
          <p class="analytics-detail-note">{{ t("按主持人模型、版本、提示词和技能分组，可前后对比。") }}<UPopover :content="{ side: 'top' }"><button type="button" class="analytics-info" :aria-label="t('统计口径')"><UIcon name="i-lucide-info" /></button><template #content><p class="analytics-popover">{{ t("只看主持人派过活、已经结束的任务链，按主持人模型、程序版本、主持人提示词和主持技能分组，改了提示词、技能或升级后可以前后对比。作废派活：派出后被主持人撤回、被你停止、撤回或回退；浪费 token：作废、失败和其他取消的运行所花的 token；你出手的链：你对主持人派出的运行做过停止、撤回、回退、改派了主持人的活，或链结束时还有失败没处理；改派只记到能认出的部分，实际可能更多。不足 20 条链只显示次数。看不到漏派，例如该并行没并行、该派没派。") }}</p></template></UPopover></p>
          <div v-if="dispatch_loading && !dispatch_report" class="analytics-skeleton"><USkeleton class="h-24 w-full rounded-xl" /></div>
          <p v-else-if="dispatch_error" class="analytics-dim analytics-small">{{ dispatch_error }}</p>
          <div v-else-if="dispatch_report?.groups?.length" class="analytics-panel analytics-table-wrap">
            <table class="analytics-table is-dispatch">
              <thead>
                <tr>
                  <th>{{ t("主持人") }}</th>
                  <th class="num">{{ t("任务链") }}</th>
                  <th class="num">{{ t("作废派活") }}</th>
                  <th class="num">{{ t("浪费 token") }}</th>
                  <th class="num">{{ t("你出手的链") }}</th>
                  <th />
                </tr>
              </thead>
              <tbody v-for="group in dispatch_report.groups" :key="dispatch_row_key(group)">
                <tr class="analytics-dispatch-row" @click="toggle_dispatch_row(dispatch_row_key(group))">
                  <td><div class="analytics-who"><strong>{{ dispatch_who(group).model }}</strong><span>{{ dispatch_who(group).version }}</span></div></td>
                  <td class="num">{{ group.chains }}</td>
                  <td class="num">{{ dispatch_rate(group.voided, group.dispatch_messages, group.chains) }}</td>
                  <td class="num">
                    <template v-if="group.with_usage">{{ dispatch_rate(Math.round(group.tokens_wasted / 1000), Math.round(group.tokens_total / 1000), group.chains) }}<small class="analytics-dim analytics-token-note">{{ t("千 token · 有用量 {count}/{total} 次", { count: group.with_usage, total: group.executions }) }}</small></template>
                    <span v-else class="analytics-dim">{{ t("没有用量记录") }}</span>
                  </td>
                  <td class="num">{{ dispatch_rate(group.intervened, group.chains, group.chains) }}</td>
                  <td class="analytics-dispatch-chevron"><UIcon :name="open_dispatch_rows.has(dispatch_row_key(group)) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" /></td>
                </tr>
                <tr v-if="open_dispatch_rows.has(dispatch_row_key(group))" class="analytics-dispatch-detail">
                  <td colspan="6">
                    <div v-if="group.voided_examples.length" class="analytics-dispatch-examples">
                      <span class="analytics-dim">{{ t("作废的派活") }}</span>
                      <button v-for="item in group.voided_examples" :key="item.message_id" type="button" class="analytics-chip" @click="open_run({ room_id: item.room_id, message_id: item.message_id })">#{{ item.message_id }} · {{ room_label(item.room_id) }}</button>
                    </div>
                    <div v-if="group.intervened_examples.length" class="analytics-dispatch-examples">
                      <span class="analytics-dim">{{ t("你出手的链") }}</span>
                      <button v-for="item in group.intervened_examples" :key="item.message_id" type="button" class="analytics-chip" @click="open_run({ room_id: item.room_id, message_id: item.message_id })">#{{ item.message_id }} · {{ room_label(item.room_id) }}</button>
                    </div>
                    <p v-if="!group.voided_examples.length && !group.intervened_examples.length" class="analytics-dim analytics-small">{{ t("这一组没有作废的派活，也没有需要你出手的链。") }}</p>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="dispatch_report" class="analytics-calm analytics-calm-plain"><UIcon name="i-lucide-network" />{{ t("这段时间主持人没有派过活。") }}</p>
        </details>

        <details class="analytics-detail analytics-scheduler" :style="block_style(6)">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("智能调度帮上忙了吗") }}</h2>
            <span class="analytics-dim">{{ scheduler_summary?.calls
              ? t("{calls} 次调用 · 直接代办 {delegated} 次 · 故障或超时 {failed} 次", scheduler_summary)
              : t("这段时间没有智能调度记录") }}</span>
          </summary>
          <template v-if="scheduler_summary?.calls">
            <p class="analytics-detail-note">
              {{ t("看智能调度替主持人直接处理了多少次，以及每次判断要等多久。") }}
              <UPopover :content="{ side: 'top' }">
                <button type="button" class="analytics-info" :aria-label="t('智能调度统计口径')"><UIcon name="i-lucide-info" /></button>
                <template #content><p class="analytics-popover">{{ t("直接代办是调度自行处理或推进。判交主持人包括交回主持人、无需动作及未能执行的判断。把握不足退回指原本倾向自动处理，但没达到该动作的阈值。故障或超时是没有得到模型判断。除未点名路由外，目前不记录故障与超时。横线表示没有已记录的故障，不能当作零。撤停包括你停止、撤回或回退了关联的运行，不等于判断错误。只统计现存房间。") }}</p></template>
              </UPopover>
            </p>
            <div class="analytics-scheduler-tools">
              <div class="analytics-segmented" role="group" :aria-label="t('智能调度分组')">
                <button type="button" :aria-pressed="scheduler_view === 'scene'" @click="scheduler_view = 'scene'">{{ t("按场景") }}</button>
                <button type="button" :aria-pressed="scheduler_view === 'version'" @click="scheduler_view = 'version'">{{ t("按模型与版本") }}</button>
              </div>
              <div class="analytics-scheduler-legend">
                <span><i class="is-done" />{{ t("直接代办") }}</span>
                <span><i class="is-host" />{{ t("判交主持人") }}</span>
                <span><i class="is-stopped" />{{ t("把握不足退回") }}</span>
                <span><i class="is-failed" />{{ t("故障 / 超时") }}</span>
              </div>
            </div>
            <div class="analytics-panel analytics-table-wrap">
              <table class="analytics-table is-scheduler">
                <colgroup><col /><col /><col /><col /><col /><col /><col /></colgroup>
                <thead><tr>
                  <th>{{ t("场景 / 模型与版本") }}</th>
                  <th class="num">{{ t("调用") }}</th>
                  <th><span class="analytics-scheduler-desktop">{{ t("去向") }}</span><span class="analytics-scheduler-phone">{{ t("代办") }}</span></th>
                  <th class="num analytics-scheduler-desktop">{{ t("耗时（通常 · 较慢）") }}</th>
                  <th class="num">{{ t("故障 / 超时") }}</th>
                  <th class="num analytics-scheduler-desktop">{{ t("差评 / 撤停") }}</th>
                  <th />
                </tr></thead>
                <tbody v-for="row in scheduler_rows" :key="scheduler_row_key(row)">
                  <tr class="analytics-dispatch-row" @click="toggle_scheduler_row(row)">
                    <td><div class="analytics-who">
                      <strong>{{ scheduler_view === 'scene' ? scheduler_scene(row.scene) : scheduler_model(row) }}</strong>
                      <span v-if="scheduler_view === 'version'">{{ scheduler_version(row) }}</span>
                    </div></td>
                    <td class="num">{{ row.calls }}</td>
                    <td>
                      <div class="analytics-scheduler-outcome" :title="scheduler_outcomes(row)">
                        <div class="analytics-outcome analytics-scheduler-desktop" role="img" :aria-label="scheduler_outcomes(row)">
                          <i v-if="row.delegated" class="is-done" :style="{ flexGrow: row.delegated }" />
                          <i v-if="row.to_host" class="is-host" :style="{ flexGrow: row.to_host }" />
                          <i v-if="row.low_confidence" class="is-stopped" :style="{ flexGrow: row.low_confidence }" />
                          <i v-if="row.failed" class="is-failed" :style="{ flexGrow: row.failed }" />
                        </div>
                        <span class="num">{{ row.delegated }}</span>
                      </div>
                    </td>
                    <td class="num analytics-scheduler-desktop">{{ format_scheduler_duration(row.duration_ms.p50) }} · {{ format_scheduler_duration(row.duration_ms.p90) }}</td>
                    <td class="num">
                      <span v-if="row.scene !== 'route' && !row.failed" class="analytics-dim" :title="t('除未点名路由外，目前不记录故障与超时。')">—</span>
                      <span v-else :class="{ 'analytics-scheduler-error': row.calls >= 10 && row.failed / row.calls >= 0.1 }">{{ scheduler_failure_text(row) }}</span>
                    </td>
                    <td class="num analytics-scheduler-desktop">{{ row.feedback.bad }} / {{ row.overridden }}</td>
                    <td class="analytics-dispatch-chevron">
                      <button type="button" class="analytics-scheduler-toggle" :aria-label="t('查看调度样本')" :aria-expanded="scheduler_open_rows.has(scheduler_row_key(row))">
                        <UIcon :name="scheduler_open_rows.has(scheduler_row_key(row)) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                      </button>
                    </td>
                  </tr>
                  <tr v-if="scheduler_open_rows.has(scheduler_row_key(row))" class="analytics-dispatch-detail">
                    <td colspan="7">
                      <div v-if="row.failed_examples.length" class="analytics-dispatch-examples">
                        <span class="analytics-dim">{{ t("故障 / 超时") }}</span>
                        <button v-for="item in row.failed_examples" :key="item.decision_id" type="button" class="analytics-chip analytics-scheduler-chip"
                          :title="scheduler_example_label(item)" @click="open_run(item)">{{ scheduler_example_label(item) }}</button>
                      </div>
                      <div v-if="row.issue_examples.length" class="analytics-dispatch-examples">
                        <span class="analytics-dim">{{ t("退回、差评或撤停") }}</span>
                        <button v-for="item in row.issue_examples" :key="item.decision_id" type="button" class="analytics-chip analytics-scheduler-chip"
                          :title="scheduler_example_label(item)" @click="open_run(item)">{{ scheduler_example_label(item) }}</button>
                      </div>
                      <p v-if="!row.failed_examples.length && !row.issue_examples.length" class="analytics-dim analytics-small">{{ t("这一组没有问题样本。") }}</p>
                    </td>
                  </tr>
                </tbody>
              </table>
              <button v-if="scheduler_view === 'version' && scheduler_groups.length > SCHEDULER_PREVIEW" type="button" class="analytics-more"
                :aria-expanded="scheduler_show_all" @click="scheduler_show_all = !scheduler_show_all">
                {{ scheduler_show_all ? t("收起") : t("显示全部 {count} 组", { count: scheduler_groups.length }) }}
                <UIcon :name="scheduler_show_all ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
              </button>
            </div>
          </template>
          <p v-else class="analytics-calm analytics-calm-plain"><UIcon name="i-lucide-network" />{{ t("这段时间没有智能调度记录") }}</p>
        </details>

        <details class="analytics-detail" :style="block_style(6)">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("工作流用得怎样") }}</h2>
            <span class="analytics-dim">{{ workflow_rows.length ? t("工作流中的运行占 {share}", { share: share_text(workflow_share.share) }) : t("没有工作流运行") }}</span>
          </summary>
          <p class="analytics-detail-note">{{ t("只含现存房间。") }}</p>
          <div v-if="workflow_rows.length" class="analytics-panel analytics-table-wrap">
            <div class="analytics-mix">
              <div class="analytics-mix-head">
                <strong>{{ share_text(workflow_share.share) }}</strong>
                <span class="analytics-dim">{{ t("{inside} / {runs} 次", { inside: workflow_share.inside, runs: workflow_share.runs }) }}</span>
              </div>
              <div class="analytics-meter analytics-meter-wide" aria-hidden="true"><i :style="{ width: `${workflow_share.share * grow.value.value}%` }" /></div>
            </div>
            <table class="analytics-table is-workflow">
              <thead>
                <tr>
                  <th>{{ t("工作流") }}</th>
                  <th class="num">{{ t("运行") }}</th>
                  <th class="num">{{ t("房间") }}</th>
                  <th>{{ t("完成率") }}</th>
                  <th>{{ t("耗时（通常 · 较慢）") }}</th>
                  <th class="num">{{ t("打断") }}</th>
                  <th>{{ t("卡片与子工作流") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in workflow_rows" :key="row.id">
                  <td><div class="analytics-who"><strong>{{ row.label }}</strong><span v-if="row.label !== row.id">{{ row.id }}</span></div></td>
                  <td class="num">{{ row.executions }}</td>
                  <td class="num">{{ row.rooms }}</td>
                  <td>
                    <div class="analytics-rate">
                      <div v-if="completion(row).width !== null" class="analytics-meter" aria-hidden="true"><i :style="{ width: `${completion(row).width * grow.value.value}%` }" /></div>
                      <span class="num">{{ completion(row).primary }}</span>
                    </div>
                  </td>
                  <td class="analytics-typical"><span>{{ format_duration(row.duration?.p50) }}</span><span>{{ format_duration(row.duration?.p90) }}</span></td>
                  <td class="num" :class="{ 'analytics-dim': !row.interrupted }">{{ row.interrupted }}</td>
                  <td>
                    <span v-for="[card, count] in row.card_entries" :key="`c-${card}`" class="analytics-chip">{{ card }} {{ count }}</span>
                    <span v-for="[branch, count] in row.sub_entries" :key="`s-${branch}`" class="analytics-chip is-sub"><UIcon name="i-lucide-git-branch" />{{ branch }} {{ count }}</span>
                    <span v-if="!row.card_entries.length && !row.sub_entries.length" class="analytics-dim">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="analytics-calm analytics-calm-plain"><UIcon name="i-lucide-network" />{{ t("这段时间没有按工作流进行的运行。") }}</p>
        </details>

        <!-- Each plan's use across weeks, for choosing a plan next cycle (#15788); not bound to the period picked above. -->
        <details class="analytics-detail" :style="block_style(7)">
          <summary><h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("订阅利用") }}</h2><span class="analytics-dim">{{ t("固定近 8 周") }}</span></summary>
          <SubscriptionUsage />
        </details>

        <!-- MOSS's own room is left out of the figures above; its routing has a section of its own (#15623). -->
        <details class="analytics-detail" :style="block_style(7)">
          <summary><h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("MOSS") }}</h2><span class="analytics-dim">{{ t("分出去的工作") }}</span></summary>
          <MossAnalytics :period="period" :tz="tz" />
        </details>

        <details class="analytics-detail" :style="block_style(7)">
          <summary>
            <h2><UIcon name="i-lucide-chevron-right" class="analytics-detail-chevron" />{{ t("哪里卡住了") }}</h2>
            <span class="analytics-dim">
              {{ t("交付通常 {duration}", { duration: format_duration(overview.delivery?.p50) }) }} ·
              {{ t("纠正 {count} 次", { count: correction_total }) }} ·
              {{ t("当前排队 {count} 条", { count: queue_info.count || 0 }) }}
            </span>
          </summary>
          <div class="analytics-panel analytics-friction">
            <div class="analytics-friction-body">
              <div class="analytics-segments">
                <div v-for="seg in waiting_segments" :key="seg.key" class="analytics-segment" :class="{ 'is-subset': seg.subset }">
                  <div class="analytics-segment-name">
                    <strong>{{ seg.label }}</strong>
                    <small>{{ seg.note }}<template v-if="seg.key === 'delivery' && delivery_note"> · {{ delivery_note }}</template></small>
                  </div>
                  <div class="analytics-range" aria-hidden="true">
                    <i class="analytics-range-span" :style="{ left: `${seg.p50_left}%`, width: `${Math.max(0, seg.p90_left - seg.p50_left)}%` }" />
                    <i class="analytics-range-dot" :style="{ left: `${seg.p50_left}%` }" />
                  </div>
                  <div class="analytics-segment-values">
                    <span>{{ typical(seg.dist) }}</span>
                    <span class="analytics-dim">{{ t("{count} 次", { count: seg.dist?.samples ?? 0 }) }}</span>
                  </div>
                </div>
              </div>
              <div class="analytics-tiles">
                <div class="is-neutral"><span>{{ t("免介入率") }}</span><strong>{{ unassisted.primary }}</strong><small>{{ t("{count} / {total} 个已结束任务", { count: overview.unassisted, total: overview.ended }) }}</small></div>
                <div><span>{{ t("停止与打断") }}</span><strong>{{ corrections.stops || 0 }}</strong></div>
                <div><span>{{ t("撤回消息") }}</span><strong>{{ corrections.withdrawals || 0 }}</strong></div>
                <div><span>{{ t("回退对话") }}</span><strong>{{ corrections.rewinds || 0 }}</strong><small>{{ t("影响 {count} 条请求", { count: corrections.affected_requests || 0 }) }}</small></div>
                <div class="is-neutral"><span>{{ t("追加插话") }}</span><strong>{{ additions.interjections || 0 }}</strong><small>{{ t("不计入介入") }}</small></div>
                <div class="is-neutral"><span>{{ t("当前排队") }}</span><strong>{{ queue_info.count || 0 }}</strong><small v-if="queue_info.count">{{ t("最久已等 {duration}", { duration: format_duration(queue_info.oldest_seconds) }) }}</small></div>
              </div>
            </div>
          </div>
        </details>

        <footer class="analytics-foot" :style="block_style(8)">
          <span>{{ scope_text }}</span>
          <button v-if="report.scope?.sealed_rooms || scope === 'current'" type="button" class="analytics-scope-toggle" @click="scope = scope === 'all' ? 'current' : 'all'">
            {{ scope === "all" ? t("只看现存房间") : t("包含已删除房间") }}
          </button>
          <span>{{ t("时区：{tz}", { tz: report.range?.tz || tz }) }}</span>
          <span v-if="report.scope?.mode === 'all' && report.scope?.sealed_rooms">{{ t("问题清单、实际运行、并行峰值、文件夹、成员、工作流只含现存房间") }}</span>
        </footer>
      </template>
      </template>
      </div>
    </div>

    <UModal
      v-model:open="share_open"
      :title="t('生成分享图')"
      :description="t('在浏览器本地生成，不会上传到任何服务器；仅包含汇总数字、日期区间和统计范围，不含成员名、房间标题与文件夹名。')"
      :ui="{ content: 'glass-panel studio-modal analytics-share-modal', body: 'dialog-body' }"
    >
      <template #body>
        <div class="analytics-share-preview">
          <canvas ref="share_canvas" class="analytics-share-canvas" :aria-label="t('统计分享图预览')" />
        </div>
        <div class="analytics-share-actions">
          <UButton icon="i-lucide-download" :label="t('保存图片')" color="neutral" class="channel-primary-button" @click="download_share_card" />
          <UButton v-if="can_copy_image" :icon="copied_image ? 'i-lucide-check' : 'i-lucide-copy'" :label="copied_image ? t('已复制图片') : t('复制图片')" color="neutral" variant="soft" @click="copy_share_card" />
          <UButton :label="t('关闭')" color="neutral" variant="ghost" @click="share_open = false" />
        </div>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
/* Categorical slots from the validated dataviz palette; dark steps are selected, not flipped.
   Motion lives in analytics-motion.js (springs, no durations); this sheet has no transitions or keyframes. */
.analytics-page {
  --viz-1: #338ced; --viz-2: #e76624; --viz-3: #00a888; --viz-4: #d28e05; --viz-5: #e24d8b; --viz-6: #0aac23; --viz-other: #6b6f78;
  --viz-up: #3fb27f; --viz-down: #e5797a;
  flex: 1; min-height: 0; overflow-y: auto; scrollbar-gutter: stable both-edges; container-type: inline-size;
}
:global(:root[data-theme="channel-light"]) .analytics-page {
  --viz-1: #257de0; --viz-2: #f47230; --viz-3: #00b894; --viz-4: #f2a600; --viz-5: #ee7fac; --viz-6: #008a17; --viz-other: #a3a7ae;
  --viz-up: #1a7f4b; --viz-down: #c2413f;
}
.analytics-wrap { display: grid; gap: 16px; max-width: 1080px !important; margin: 0 auto; padding-bottom: 24px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.analytics-dim { color: var(--ui-text-dimmed); }
.analytics-small { font-size: 12px; margin: 0; }
.analytics-eyebrow { display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 500; letter-spacing: .02em; color: var(--ui-text-muted); }
.analytics-info { display: inline-grid; place-items: center; padding: 2px; margin: -2px; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); cursor: help; }
.analytics-info :deep([class*="icon"]) { width: 13px; height: 13px; }
.analytics-info:hover, .analytics-info:focus-visible, .analytics-info[data-state="open"] { color: var(--ui-text-highlighted); outline: none; }
.analytics-hint { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline dotted color-mix(in srgb, var(--ui-text) 35%, transparent); text-underline-offset: 3px; cursor: help; }
.analytics-popover { max-width: 280px; margin: 0; padding: 8px 11px; font-size: 12px; line-height: 1.55; color: var(--ui-text); }

/* Header: tab row (tabs + the tab's actions); under it one row with the summary line on the left and the period picker
   (or the live refresh note) on the right. On a phone the picker comes first and the summary line follows it. */
.analytics-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 12px 20px; }
.analytics-tabbar { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 40px; border-bottom: 1px solid var(--ui-border-muted); }
.analytics-tabs { display: flex; align-self: stretch; gap: 4px; }
.analytics-tabs button { position: relative; display: inline-flex; align-items: center; gap: 6px; padding: 0 10px; border: 0; background: none; color: var(--ui-text-muted); font-size: 14px; font-weight: 550; white-space: nowrap; }
.analytics-tabs button :deep([class*="icon"]) { width: 15px; height: 15px; }
.analytics-tabs button:hover { color: var(--ui-text-highlighted); }
.analytics-tabs button:focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -2px; border-radius: 6px; }
.analytics-tabs button[aria-selected="true"] { color: var(--ui-text-highlighted); }
.analytics-tabs button[aria-selected="true"]::after { content: ""; position: absolute; inset: auto 6px -1px; height: 2px; border-radius: 2px; background: var(--channel-accent); }
.analytics-actions { display: flex; align-items: center; gap: 6px; }
/* One line, always: the full text is in the title; items after the first give way with an ellipsis. */
.analytics-meta { grid-column: 1; grid-row: 2; display: flex; align-items: center; gap: 0 14px; min-width: 0; block-size: 20px; margin: 0; overflow: hidden; white-space: nowrap; font-size: 12.5px; line-height: 20px; color: var(--ui-text-toned); font-variant-numeric: tabular-nums; }
.analytics-meta > span { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.analytics-meta > span:first-child { flex-shrink: 0; }
.analytics-controls { grid-column: 2; grid-row: 2; }
@container (max-width: 760px) {
  .analytics-head { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .analytics-controls { grid-column: 1; grid-row: 2; }
  .analytics-meta { grid-row: 3; }
}
/* When the shown figures were computed; the spinner turns while newer ones are computed, in a slot that never moves the text. */
.analytics-stamp { display: inline-flex; align-items: center; gap: 4px; }
.analytics-stamp-spin { width: 12px; height: 12px; visibility: hidden; }
.analytics-stamp-spin.is-on { visibility: visible; animation: analytics-stamp-turn 1s linear infinite; }
@keyframes analytics-stamp-turn { to { transform: rotate(360deg); } }
.analytics-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-block-size: 34px; }
/* The live tab's note takes the picker's row, at the picker's height. */
.analytics-live-note { min-width: 0; margin: 0; overflow: hidden; font-size: 12px; line-height: 34px; white-space: nowrap; text-overflow: ellipsis; color: var(--ui-text-dimmed); font-variant-numeric: tabular-nums; }
.analytics-tabpanel { display: grid; gap: 22px; min-width: 0; }
.analytics-tabpanel[hidden] { display: none; }
.analytics-segmented { display: inline-flex; padding: 2px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: var(--ui-bg-muted); }
.analytics-segmented button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; padding: 4px 11px; border: 0; border-radius: 6px; background: transparent; color: var(--ui-text-muted); font-size: 12.5px; line-height: 20px; white-space: nowrap; }
.analytics-segmented button:hover { color: var(--ui-text-highlighted); }
.analytics-segmented button[aria-pressed="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px #0000001f, 0 0 0 1px var(--ui-border-muted); }
.analytics-custom-trigger :deep([class*="icon"]) { width: 14px; height: 14px; }
.analytics-custom-trigger[data-state="open"] { color: var(--ui-text-highlighted); }
/* On a phone the picker takes the full width under the title; buttons share it evenly so all five fit one row. The
   “computed at” stamp would push the subtitle to a third line under the picker, so it moves to the refresh button's
   label and the subtitle keeps two lines: dates, then the previous period. */
@container (max-width: 760px) {
  .analytics-controls { flex-wrap: nowrap; }
  .analytics-segmented { flex: 1 1 auto; display: flex; width: 100%; }
  .analytics-segmented button { flex: 1 1 auto; padding: 4px 6px; font-size: 12px; }
  .analytics-stamp { display: none; }
}
@container (max-width: 480px) {
  .analytics-share-button { width: 30px; padding: 0; justify-content: center; }
  .analytics-share-button span { display: none; }
  .analytics-controls:lang(en) > .analytics-segmented > button {
    flex: 1 1 0; min-width: 0; min-height: 28px; padding: 0 4px; line-height: 14px; white-space: normal;
  }
  .analytics-controls:lang(en) > .analytics-segmented > .analytics-custom-trigger { flex: 0 0 auto; white-space: nowrap; }
}
/* Captions with both cumulative and active duration can reach three lines on narrow phones; keep the same height for every period. */
@container (max-width: 520px) {
  .analytics-caption { block-size: 4.5em; -webkit-line-clamp: 3; }
}
/* The custom range popover: two whole-day fields, one fixed hint line, apply. */
.analytics-custom { display: grid; gap: 10px; width: 240px; padding: 12px; }
.analytics-custom label { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
/* The native calendar icon follows color-scheme, so it follows the app theme rather than the system one. */
.analytics-custom input { height: 32px; padding: 0 8px; border: 1px solid var(--ui-border); border-radius: 7px; background: var(--ui-bg); color: var(--ui-text-highlighted); font: inherit; font-size: 13px; font-variant-numeric: tabular-nums; color-scheme: dark; }
:global(:root[data-theme="channel-light"]) .analytics-custom input { color-scheme: light; }
.analytics-custom input:focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -1px; }
.analytics-custom-note { margin: 0; min-height: 3em; font-size: 12px; line-height: 1.5; color: var(--ui-text-dimmed); }

.analytics-share-button { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border: 1px solid var(--ui-border); border-radius: 7px; background: transparent; color: var(--ui-text-highlighted); font-size: 12.5px; }
.analytics-share-button:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-text) 6%, transparent); }
.analytics-share-button:disabled { opacity: .5; }
.analytics-share-button :deep([class*="icon"]) { width: 15px; height: 15px; }
.analytics-skeleton { display: grid; gap: 20px; }
.analytics-skeleton-line { display: inline-block; height: .8em; vertical-align: middle; border-radius: 4px; }
.analytics-skeleton-line.is-value { height: .75em; }
.analytics-error { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border: 1px solid color-mix(in srgb, var(--ui-error) 35%, var(--ui-border)); border-radius: 12px; background: color-mix(in srgb, var(--ui-error) 8%, transparent); font-size: 13px; }
.analytics-error p { margin: 0; flex: 1; }

.analytics-meter { height: 4px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 9%, transparent); overflow: hidden; }
.analytics-meter i { display: block; height: 100%; border-radius: 999px; background: var(--channel-accent); }

/* Overview: figures and the timeline lead the page (Fable #14109); the sentence above them is a caption. Heights come
   from the content, not from reserved blank lines (#18704); only the parts whose text varies by period keep a fixed
   number of lines, so switching periods moves nothing. */
.analytics-overview { position: relative; z-index: 2; display: grid; gap: 12px; }
.analytics-caption { margin: 0; block-size: 3em; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-size: 13px; line-height: 1.5; color: var(--ui-text-toned); }
.analytics-figures { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border: 1px solid var(--ui-border-muted); border-radius: 14px; background: var(--ui-bg-elevated); overflow: hidden; }
.analytics-figure { display: grid; align-content: start; gap: 4px; padding: 14px 18px 12px; min-width: 0; }
.analytics-figure + .analytics-figure { border-left: 1px solid var(--ui-border-muted); }
.analytics-figure-label { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; line-height: 1.4; font-size: 12px; font-weight: 500; color: var(--ui-text-muted); }
.analytics-figure-value { font-size: 28px; line-height: 1.1; font-weight: 700; letter-spacing: -.02em; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.analytics-figure:first-child .analytics-figure-value { color: var(--channel-accent); }
/* Change and note, one line each: two fixed lines whatever the period's numbers are. */
.analytics-figure-foot { display: grid; grid-auto-rows: 16px; gap: 2px; block-size: 34px; overflow: hidden; font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; }
.analytics-figure-foot > span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.analytics-change { color: var(--ui-text-toned); }
.analytics-change.is-up { color: var(--viz-up); }
.analytics-change.is-down { color: var(--viz-down); }
.analytics-figure:last-child .analytics-change.is-up { color: var(--viz-up); }

.analytics-timeline { display: grid; gap: 6px; padding: 12px 18px 24px; border: 1px solid var(--ui-border-muted); border-radius: 14px; background: var(--ui-bg-elevated); }
/* Legend and the pointed step's readout share one line; on a phone each gets its own line. */
.analytics-timeline-head { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: 2px 12px; block-size: 18px; overflow: hidden; line-height: 18px; font-size: 12px; color: var(--ui-text-muted); }
.analytics-timeline-head > * { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.analytics-timeline-head > :last-child { justify-self: end; }
@container (max-width: 640px) {
  .analytics-timeline-head { grid-template-columns: minmax(0, 1fr); block-size: 38px; }
  .analytics-timeline-head > :last-child { justify-self: start; }
}
.analytics-timeline-readout { color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.analytics-legend-inline { display: inline-flex; gap: 14px; }
.analytics-legend-inline > span { display: inline-flex; align-items: center; gap: 6px; }
.analytics-key { display: inline-block; width: 9px; height: 9px; border-radius: 3px; }
.analytics-key.is-run { background: var(--channel-accent); }
.analytics-key.is-fail { background: var(--ui-error); }
.analytics-key.is-room { height: 2px; border-radius: 0; background: var(--viz-4); }
.analytics-timeline-plot { position: relative; height: 180px; cursor: crosshair; touch-action: pan-y; }
/* Pressing the chart on a phone must not select the legend or readout or open the long-press menu. */
.analytics-timeline { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.analytics-timeline-connector { position: absolute; z-index: 19; pointer-events: none; box-sizing: border-box; --connector-color: var(--ui-text-dimmed); }
.analytics-timeline-connector.is-pinned { --connector-color: var(--channel-accent); }
.analytics-timeline-connector.is-below-right { top: 100%; border-left: 1px dashed var(--connector-color); border-bottom: 1px dashed var(--connector-color); border-bottom-left-radius: 6px; }
.analytics-timeline-connector.is-below-left { top: 100%; border-right: 1px dashed var(--connector-color); border-bottom: 1px dashed var(--connector-color); border-bottom-right-radius: 6px; }
.analytics-timeline-connector.is-below-straight { top: 100%; border-left: 1px dashed var(--connector-color); }
.analytics-timeline-connector.is-above-right { bottom: 100%; border-left: 1px dashed var(--connector-color); border-top: 1px dashed var(--connector-color); border-top-left-radius: 6px; }
.analytics-timeline-connector.is-above-left { bottom: 100%; border-right: 1px dashed var(--connector-color); border-top: 1px dashed var(--connector-color); border-top-right-radius: 6px; }
.analytics-timeline-connector.is-above-straight { bottom: 100%; border-left: 1px dashed var(--connector-color); }
.analytics-timeline-panel { position: absolute; z-index: 20; display: grid; gap: 2px; width: 260px; max-height: min(480px, 60vh); overflow-y: auto; padding: 8px; border: 1px solid var(--ui-border); border-radius: 10px; background: var(--ui-bg-elevated); box-shadow: 0 8px 24px rgb(0 0 0 / .35); cursor: default; }
.analytics-timeline-panel:not(.is-pinned) { pointer-events: none; }
.analytics-timeline-panel.is-pinned { border-color: var(--channel-accent); }
.analytics-timeline-panel > small.analytics-timeline-pin { padding-top: 4px; white-space: normal; font-size: 11px; }
.analytics-timeline-panel > strong { padding: 2px 6px 4px; font-size: 11.5px; font-weight: 600; color: var(--ui-text-muted); }
.analytics-timeline-panel button { display: grid; gap: 1px; padding: 5px 6px; border: 0; border-radius: 6px; background: none; text-align: left; cursor: pointer; }
.analytics-timeline-panel button:hover { background: color-mix(in srgb, var(--ui-text) 6%, transparent); }
.analytics-timeline-panel button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; color: var(--ui-text-highlighted); }
.analytics-timeline-panel button small, .analytics-timeline-panel > small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-inline: 6px 0; font-size: 11.5px; color: var(--ui-text-muted); }
.analytics-timeline-panel button small { padding: 0; }
.analytics-timeline-plot.is-empty { display: grid; place-items: center; color: var(--ui-text-muted); cursor: default; }
.analytics-timeline-plot svg { display: block; width: 100%; height: 100%; overflow: visible; }
.analytics-area { fill: color-mix(in srgb, var(--channel-accent) 22%, transparent); }
.analytics-line { fill: none; stroke: var(--channel-accent); stroke-width: 2px; stroke-linejoin: round; }
.analytics-room-line { fill: none; stroke: var(--viz-4); stroke-width: 1.5px; stroke-dasharray: 4 3; stroke-linejoin: round; }
.analytics-axis { stroke: var(--ui-border); stroke-width: 1px; }
.analytics-fail-mark { fill: var(--ui-error); opacity: .85; }
.analytics-guide { stroke: var(--ui-text-dimmed); stroke-width: 1px; stroke-dasharray: 3 3; }
.analytics-guide.is-pinned { stroke: var(--channel-accent); }
.analytics-axis-label { position: absolute; top: calc(100% + 4px); transform: translateX(-2px); font-size: 11px; color: var(--ui-text-dimmed); white-space: nowrap; }
.analytics-calm { display: flex; align-items: center; gap: 8px; margin: 0; padding: 10px 14px; border: 1px dashed var(--ui-border); border-radius: 10px; font-size: 13px; color: var(--ui-text-muted); }
.analytics-calm :deep([class*="icon"]) { width: 15px; height: 15px; color: var(--viz-up); }
.analytics-count { margin-left: 2px; padding: 0 7px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); font-size: 12px; font-weight: 600; color: var(--ui-text-toned); }

/* Issues: the part of the page to act on. */
/* One quiet list, one line per issue (#14383: the bordered red cards took too much of the page); details open on click. */
.analytics-issues { list-style: none; margin: 0; padding: 0; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: var(--ui-bg-elevated); overflow: hidden; }
.analytics-issue + .analytics-issue { border-top: 1px solid var(--ui-border-muted); }
.analytics-issue-head { width: 100%; display: flex; align-items: center; gap: 10px; padding: 9px 14px; border: 0; background: transparent; color: var(--ui-text); text-align: left; }
.analytics-issue-head:hover { background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.analytics-issue-icon { width: 15px; height: 15px; flex-shrink: 0; }
.is-critical .analytics-issue-icon { color: var(--ui-error); }
.is-normal .analytics-issue-icon { color: var(--ui-text-dimmed); }
.is-info .analytics-issue-icon { color: var(--ui-text-dimmed); }
.analytics-issue-main { flex: 1; min-width: 0; }
.analytics-issue-main strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 500; color: var(--ui-text-highlighted); }
.analytics-issue-main small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ui-text-muted); }
.analytics-issue-reason { display: grid; gap: 6px; }
/* Under a reason heading every run shares that reason: its result column would only repeat it. */
.analytics-issue-reason .analytics-run-result { display: none; }
.analytics-issue-reason h3 { margin: 0; font-size: 12.5px; font-weight: 600; color: var(--ui-text-toned); }
.analytics-issue-trend { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; font-size: 12px; font-variant-numeric: tabular-nums; }
.analytics-issue-trend :deep([class*="icon"]) { width: 12px; height: 12px; }
.analytics-issue-trend.is-more { color: var(--viz-down); }
.analytics-issue-trend.is-less { color: var(--viz-up); }
.analytics-issue-chevron { width: 14px; height: 14px; flex-shrink: 0; color: var(--ui-text-dimmed); }
.analytics-issue-body { display: grid; gap: 8px; padding: 0 14px 12px 39px; }
.analytics-issue-meta { margin: 0; font-size: 12px; line-height: 1.55; color: var(--ui-text-muted); font-variant-numeric: tabular-nums; }
.analytics-stall-event { padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 8px; font-size: 12px; overflow-wrap: anywhere; }
.analytics-stall-event summary { cursor: pointer; color: var(--ui-text-muted); }
.analytics-stall-event summary > * { margin-inline-end: 8px; }
.analytics-stall-event summary strong { color: var(--ui-text-highlighted); }
.analytics-stall-event p { margin: 6px 0 0; }
.analytics-stall-event button { max-width: 100%; text-align: start; }
.analytics-reasons { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: 12px; }
.analytics-reason { display: inline-flex; align-items: baseline; min-width: 0; gap: 6px; max-width: 100%; padding: 2px 9px; border-radius: 6px; background: color-mix(in srgb, var(--ui-text) 6%, transparent); color: var(--ui-text-toned); }
.analytics-reason span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.analytics-reason b { flex-shrink: 0; white-space: nowrap; }
.analytics-reason b { font-weight: 600; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.analytics-runs { list-style: none; margin: 0; padding: 0; display: grid; max-height: 240px; overflow-y: auto; border-top: 1px solid var(--ui-border-muted); }
.analytics-run { width: 100%; display: grid; grid-template-columns: 92px minmax(0, 1.2fr) minmax(0, .8fr) 52px minmax(0, 2fr) 14px; align-items: center; gap: 10px; padding: 7px 0; border: 0; border-bottom: 1px solid var(--ui-border-muted); background: transparent; color: var(--ui-text); font-size: 12.5px; text-align: left; }
.analytics-run:hover .analytics-run-room { color: var(--ui-text-highlighted); text-decoration: underline; text-underline-offset: 3px; }
.analytics-run > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.analytics-run-time { color: var(--ui-text-muted); font-variant-numeric: tabular-nums; }
.analytics-run-member, .analytics-run-result { color: var(--ui-text-muted); }
.analytics-run-status { font-size: 11.5px; }
.analytics-run-status.is-failed { color: var(--ui-error); }
.analytics-run-status.is-cancelled { color: var(--ui-warning); }
.analytics-run-status.is-completed { color: var(--viz-up); }
.analytics-run-jump { width: 12px; height: 12px; color: var(--ui-text-dimmed); }
.analytics-more-plain { border-top: 0; justify-content: flex-start; padding: 8px 2px 0; width: auto; }

/* Details: everything else, folded under a title phrased as the owner's question. */
.analytics-details-head { margin-top: -6px; font-size: 12px; font-weight: 600; letter-spacing: .04em; color: var(--ui-text-dimmed); }
.analytics-room-detail { min-width: 0; }
.analytics-detail { border-top: 1px solid var(--ui-border-muted); }
/* Detail sections stack as one list: the page grid gap would leave a band between collapsed titles (#16168). */
.analytics-detail + .analytics-detail { margin-top: -28px; }
.analytics-detail summary { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; padding: 14px 2px; cursor: pointer; list-style: none; }
.analytics-detail summary::-webkit-details-marker { display: none; }
.analytics-detail summary h2 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 15px; font-weight: 600; color: var(--ui-text-highlighted); }
.analytics-detail summary > span { font-size: 12.5px; font-variant-numeric: tabular-nums; }
.analytics-dispatch summary { display: grid; grid-template-columns: max-content minmax(0, 1fr); }
.analytics-dispatch summary > span { text-align: end; }
.analytics-dispatch-action { margin-bottom: 8px; }
@container (max-width: 580px) {
  .analytics-dispatch summary { grid-template-columns: minmax(0, 1fr); }
  .analytics-dispatch summary > span { text-align: start; }
}
.analytics-detail summary:hover h2 { color: var(--channel-accent); }
.analytics-detail-chevron { width: 15px; height: 15px; color: var(--ui-text-dimmed); }
.analytics-detail[open] .analytics-detail-chevron { transform: rotate(90deg); }
.analytics-detail[open] { padding-bottom: 18px; }
.analytics-detail-note { margin: -4px 0 12px 21px; font-size: 12px; line-height: 1.55; color: var(--ui-text-dimmed); }
.analytics-detail + .analytics-foot { border-top: 1px solid var(--ui-border-muted); padding-top: 14px; }
.analytics-friction { padding: 18px 20px; }

/* Outcome bar: completed / failed / stopped by you / cancelled otherwise / running. */
.analytics-outcome { display: flex; gap: 1px; height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 9%, transparent); overflow: hidden; }
.analytics-outcome i { display: block; flex-basis: 0; min-width: 0; }
.analytics-outcome .is-done { background: var(--channel-accent); }
.analytics-outcome .is-failed { background: var(--ui-error); }
.analytics-outcome .is-stopped { background: var(--ui-warning); }
.analytics-outcome .is-cancelled { background: var(--viz-other); }
.analytics-outcome .is-running { background: color-mix(in srgb, var(--channel-accent) 35%, transparent); }
.analytics-dispatch-row { cursor: pointer; }
.analytics-dispatch-chevron { width: 28px; color: var(--ui-text-dimmed); }
.analytics-dispatch-chevron :deep([class*="icon"]) { width: 14px; height: 14px; }
.analytics-token-note { display: block; font-size: 11px; font-weight: 400; }
.analytics-dispatch-detail td { background: color-mix(in srgb, var(--ui-text) 2%, transparent); }
.analytics-dispatch-examples { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; padding: 2px 0; font-size: 12px; }
.analytics-dispatch-examples .analytics-chip { border: 0; cursor: pointer; }
.analytics-dispatch-examples .analytics-chip:hover { color: var(--ui-text-highlighted); }
.analytics-scheduler-tools { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.analytics-scheduler-legend { display: flex; flex-wrap: wrap; gap: 6px 12px; color: var(--ui-text-muted); font-size: 11px; }
.analytics-scheduler-legend span { display: inline-flex; align-items: center; gap: 4px; }
.analytics-scheduler-legend i { width: 7px; height: 7px; border-radius: 50%; }
.analytics-scheduler-legend .is-done { background: var(--channel-accent); }
.analytics-scheduler-legend .is-host { background: var(--viz-other); }
.analytics-scheduler-legend .is-stopped { background: var(--ui-warning); }
.analytics-scheduler-legend .is-failed { background: var(--ui-error); }
.analytics-table.is-scheduler { table-layout: fixed; }
.is-scheduler col:nth-child(2) { width: 9%; }
.is-scheduler col:nth-child(3) { width: 21%; }
.is-scheduler col:nth-child(4) { width: 21%; }
.is-scheduler col:nth-child(5) { width: 16%; }
.is-scheduler col:nth-child(6) { width: 12%; }
.is-scheduler col:nth-child(7) { width: 42px; }
.analytics-table.is-scheduler th { white-space: normal; }
.analytics-scheduler-outcome { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) 3ch; gap: 6px; text-align: end; }
.analytics-outcome .is-host { background: var(--viz-other); }
.analytics-scheduler-error { color: var(--ui-error); }
.analytics-scheduler-phone { display: none; }
.analytics-scheduler-toggle { display: inline-grid; place-items: center; padding: 0; border: 0; background: none; }
.analytics-dispatch-examples .analytics-scheduler-chip { display: inline-block; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.analytics-live-list { display: grid; padding: 4px 0; }
.analytics-live-run { display: grid; grid-template-columns: 18px 190px minmax(0, 1fr) 200px; align-items: center; gap: 12px; padding: 7px 18px; border: 0; background: none; text-align: left; cursor: pointer; }
.analytics-live-run:hover { background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.analytics-live-who, .analytics-live-where { display: grid; gap: 1px; min-width: 0; }
.analytics-live-who strong, .analytics-live-where strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.analytics-live-where strong { font-weight: 500; }
.analytics-live-who span, .analytics-live-where span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.analytics-live-dot { justify-self: center; width: var(--status-dot); height: var(--status-dot); border-radius: 50%; --lamp: var(--status-idle); background: var(--lamp); }
.analytics-live-dot.is-running { --lamp: var(--status-running); }
.analytics-live-room-row { display: grid; grid-template-columns: 18px minmax(0, 1fr) 200px; align-items: center; gap: 12px; padding: 7px 18px; border: 0; background: none; text-align: left; cursor: pointer; }
.analytics-live-room-row:hover { background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.analytics-live-error { color: var(--ui-error); }
.analytics-live-icon.is-error { color: var(--ui-error); }
.analytics-live-icon.is-done { color: var(--ui-success); }
@media (prefers-reduced-motion: reduce) { .analytics-live-dot.is-running, .analytics-live-dot.is-running::after { animation: none; } }
.analytics-live-row { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 8px 18px; border: 0; background: none; text-align: left; cursor: pointer; }
.analytics-live-row:hover { background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.analytics-live-icon { width: 16px; height: 16px; color: var(--ui-text-muted); }
.analytics-live-icon.is-waiting { color: var(--ui-warning); }
.analytics-live-main { display: grid; gap: 1px; min-width: 0; }
.analytics-live-main strong { font-size: 13px; font-weight: 600; }
.analytics-live-main span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.analytics-live-side { font-size: 12px; white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
.analytics-figure.is-alert .analytics-figure-value { color: var(--ui-warning); }
.analytics-sort { display: inline-flex; align-items: center; gap: 3px; padding: 0; border: 0; background: none; color: inherit; font: inherit; }
.analytics-sort:hover, .analytics-sort[aria-pressed="true"] { color: var(--ui-text-highlighted); }
.analytics-sort :deep([class*="icon"]) { width: 11px; height: 11px; }

/* Section blocks */
.analytics-block { display: grid; gap: 12px; }
.analytics-block-head h2 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 15px; font-weight: 600; color: var(--ui-text-highlighted); }
.analytics-panel { border: 1px solid var(--ui-border-muted); border-radius: 12px; background: var(--ui-bg-elevated); padding: 18px 20px; }


/* Time */
.analytics-stack { display: flex; gap: 2px; height: 12px; margin-bottom: 16px; }
.analytics-stack i { display: block; flex-basis: 0; min-width: 0; border-radius: 2px; }
.analytics-stack i:first-child { border-radius: 4px 2px 2px 4px; }
.analytics-stack i:last-child { border-radius: 2px 4px 4px 2px; }
.slot-1 { background: var(--viz-1); } .slot-2 { background: var(--viz-2); } .slot-3 { background: var(--viz-3); }
.slot-4 { background: var(--viz-4); } .slot-5 { background: var(--viz-5); } .slot-6 { background: var(--viz-6); } .slot-0 { background: var(--viz-other); }
.analytics-legend { width: 100%; border-collapse: collapse; font-size: 13px; }
.analytics-legend td { padding: 6px 0; border-top: 1px solid var(--ui-border-muted); color: var(--ui-text); }
.analytics-legend tr:first-child td { border-top: 0; }
.analytics-legend td:first-child { max-width: 0; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.analytics-legend td + td { padding-left: 24px; }
.analytics-legend tbody + tbody .analytics-folder-row td { border-top: 1px solid var(--ui-border-muted); }
.analytics-folder-toggle, .analytics-room-link { display: flex; align-items: center; gap: 0; width: 100%; min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; }
.analytics-folder-toggle:disabled { cursor: default; }
.analytics-folder-toggle:disabled .analytics-folder-chevron { visibility: hidden; }
.analytics-folder-toggle:not(:disabled):hover .analytics-folder-name, .analytics-room-link:hover .analytics-folder-name { color: var(--ui-text-highlighted); text-decoration: underline; text-underline-offset: 3px; }
.analytics-folder-chevron { width: 13px; height: 13px; flex-shrink: 0; margin-right: 6px; color: var(--ui-text-dimmed); }
.analytics-folder-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.analytics-folder-toggle small { flex-shrink: 0; margin-left: 8px; font-size: 11.5px; }
.analytics-room-row td { padding: 4px 0; border-top: 0; font-size: 12.5px; }
.analytics-room-row td:first-child { padding-left: 19px; }
.analytics-room-link { color: var(--ui-text-toned); }
.analytics-room-bar { flex-shrink: 0; width: 48px; height: 4px; margin-right: 10px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); overflow: hidden; }
.analytics-room-bar i { display: block; height: 100%; border-radius: 999px; }
.analytics-room-jump { width: 12px; height: 12px; flex-shrink: 0; margin-left: 6px; color: var(--ui-text-dimmed); opacity: 0; }
.analytics-room-link:hover .analytics-room-jump, .analytics-room-link:focus-visible .analytics-room-jump { opacity: 1; }
.analytics-legend tbody.is-open .analytics-room-row:last-child td { padding-bottom: 10px; }
.analytics-room-more { padding: 2px 0; border: 0; background: none; color: var(--channel-accent); font-size: 12px; }
.analytics-room-more:hover { text-decoration: underline; text-underline-offset: 3px; }
.analytics-swatch { display: inline-block; width: 9px; height: 9px; margin-right: 9px; border-radius: 3px; vertical-align: 0; }

/* Team table */
.analytics-table-wrap { padding: 4px 0 0; overflow-x: auto; }
.analytics-mix { display: grid; gap: 10px; padding: 14px 20px 16px; border-bottom: 1px solid var(--ui-border-muted); }
.analytics-mix-head { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--ui-text-muted); }
.analytics-mix .analytics-stack { margin-bottom: 0; }
.analytics-meter-wide { height: 6px; }
.analytics-chip { display: inline-flex; align-items: center; gap: 3px; margin: 1px 4px 1px 0; padding: 1px 7px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-toned); font-size: 11px; white-space: nowrap; }
.analytics-chip.is-sub { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--ui-text-highlighted); }
.analytics-chip :deep([class*="icon"]) { width: 11px; height: 11px; }
.analytics-calm-plain :deep([class*="icon"]) { color: var(--ui-text-dimmed); }
.analytics-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.analytics-table th { padding: 10px 14px; font-size: 11.5px; font-weight: 500; color: var(--ui-text-muted); text-align: left; white-space: nowrap; border-bottom: 1px solid var(--ui-border-muted); }
.analytics-table th.num { text-align: right; }
.analytics-table td { padding: 10px 14px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text-highlighted); vertical-align: middle; }
.analytics-table tbody tr:last-child td { border-bottom: 0; }
.analytics-table tbody tr:hover td { background: color-mix(in srgb, var(--ui-text) 2.5%, transparent); }
.analytics-table th:first-child, .analytics-table td:first-child { padding-left: 20px; }
.analytics-table th:last-child, .analytics-table td:last-child { padding-right: 20px; }
.analytics-who { display: grid; gap: 1px; min-width: 150px; }
.analytics-who strong { font-weight: 600; }
.analytics-who span { font-size: 11.5px; color: var(--ui-text-muted); }
.analytics-rate { display: grid; grid-template-columns: 64px auto; align-items: center; gap: 8px; min-width: 120px; }
.analytics-rate .num { text-align: left; grid-column: 2; }
.analytics-typical { white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--ui-text-toned); }
.analytics-typical span { display: inline-block; min-width: 92px; text-align: right; }
.analytics-typical span + span { color: var(--ui-text-muted); }
.analytics-pill { display: inline-block; margin: 1px 4px 1px 0; padding: 1px 7px; border-radius: 999px; background: color-mix(in srgb, var(--ui-error) 11%, transparent); color: var(--ui-error); font-size: 11px; white-space: nowrap; }
.analytics-more { display: flex; align-items: center; justify-content: center; gap: 4px; width: 100%; padding: 9px; border: 0; border-top: 1px solid var(--ui-border-muted); background: transparent; color: var(--ui-text-muted); font-size: 12.5px; }
.analytics-more:hover { color: var(--ui-text-highlighted); }

/* Durations and friction */
.analytics-friction { padding: 0; }
.analytics-friction-body { display: grid; gap: 20px; }
.analytics-segments { display: grid; gap: 4px; padding-top: 12px; }
.analytics-segment { display: grid; grid-template-columns: 240px minmax(0, 1fr) 260px; align-items: center; gap: 18px; padding: 8px 0; }
.analytics-segment.is-subset .analytics-segment-name { padding-left: 14px; border-left: 2px solid var(--ui-border-accented); }
.analytics-segment-name { display: grid; gap: 1px; }
.analytics-segment-name strong { font-size: 13px; font-weight: 500; color: var(--ui-text-highlighted); }
.analytics-segment-name small { font-size: 11px; color: var(--ui-text-dimmed); }
.analytics-range { position: relative; height: 8px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 6%, transparent); }
.analytics-range-span { position: absolute; top: 0; bottom: 0; border-radius: 999px; background: color-mix(in srgb, var(--channel-accent) 35%, transparent); }
.analytics-range-dot { position: absolute; top: 50%; width: 10px; height: 10px; border-radius: 50%; background: var(--channel-accent); box-shadow: 0 0 0 2px var(--ui-bg-elevated); transform: translate(-50%, -50%); }
.analytics-segment-values { display: flex; justify-content: flex-end; gap: 14px; font-size: 12px; color: var(--ui-text-toned); font-variant-numeric: tabular-nums; white-space: nowrap; }
.analytics-tiles { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
.analytics-tiles > div { display: grid; gap: 2px; padding: 12px 14px; border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3.5%, transparent); }
.analytics-tiles span { font-size: 12px; color: var(--ui-text-muted); }
.analytics-tiles strong { font-size: 22px; line-height: 1.25; font-weight: 650; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.analytics-tiles small { font-size: 11px; color: var(--ui-text-dimmed); }
.analytics-tiles .is-neutral strong { color: var(--ui-text-toned); }

.analytics-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 18px; font-size: 12px; color: var(--ui-text-dimmed); }
.analytics-scope-toggle { padding: 0; border: 0; background: none; color: var(--channel-accent); font-size: 12px; }
.analytics-scope-toggle:hover { text-decoration: underline; text-underline-offset: 3px; }

.analytics-share-preview { display: grid; place-items: center; padding: 8px 0 14px; }
.analytics-share-canvas { width: 100%; max-width: 440px; height: auto; border-radius: 12px; border: 1px solid var(--ui-border-muted); box-shadow: 0 8px 24px #00000026; }
.analytics-share-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }

@media (max-width: 900px) {
  .analytics-figures { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .analytics-figure:nth-child(3) { border-left: 0; }
  .analytics-figure:nth-child(n+3) { border-top: 1px solid var(--ui-border-muted); }
  .analytics-segment { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .analytics-segment-values { justify-content: flex-start; }
  .analytics-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 600px) {
  .analytics-panel { padding: 16px; }
  .analytics-figures { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .analytics-figure:nth-child(3) { border-left: 0; }
  .analytics-figure:nth-child(n+3) { border-top: 1px solid var(--ui-border-muted); }
  /* Phones (#18704): tabs, picker, summary, four figures and the whole timeline fit one iPhone screen (~660px). */
  .analytics-wrap { gap: 10px; }
  .analytics-tabpanel { gap: 16px; }
  .analytics-overview { gap: 8px; }
  .analytics-tabbar { min-height: 38px; }
  .analytics-figure { gap: 3px; padding: 9px 12px 8px; }
  .analytics-figure-value { font-size: 20px; }
  .analytics-timeline { gap: 6px; padding: 10px 12px 24px; }
  .analytics-timeline-plot { height: 110px; }
  .analytics-legend-inline { gap: 10px; font-size: 11.5px; }
  .analytics-issue-head { padding: 10px 12px; gap: 10px; }
  .analytics-issue-main strong { white-space: normal; }
  .analytics-issue-body { padding: 2px 12px 12px; }
  .analytics-run { grid-template-columns: minmax(0, 1fr) 44px 12px; row-gap: 2px; }
  .analytics-run-time, .analytics-run-member { display: none; }
  .analytics-run-result { grid-column: 1 / -1; grid-row: 2; }
  .analytics-detail-note { margin-left: 0; }
  .analytics-friction { padding: 14px; }
  /* Phones: period switch, refresh and share sit on one row; the share button keeps only its icon (#13468). */
  .analytics-controls { flex-wrap: nowrap; gap: 4px; width: 100%; }
  .analytics-segmented { min-width: 0; overflow-x: auto; scrollbar-width: none; }
  .analytics-segmented::-webkit-scrollbar { display: none; }
  .analytics-segmented button { padding: 4px 6px; font-size: 12px; white-space: nowrap; flex-shrink: 0; }
  .analytics-share-button { width: 32px; padding: 0; justify-content: center; margin-left: auto; flex-shrink: 0; }
  .analytics-share-button span { display: none; }
  /* Phones: tables keep the columns needed to compare at a glance instead of scrolling sideways (2026-11-26 #13416).
     Member scorecard keeps member, runs, share and completion; workflows keep name, runs, completion and cards;
     the folder legend drops the started count so folder and room names stay readable. */
  .analytics-legend td + td { padding-left: 12px; }
  .analytics-legend td:nth-child(4) { display: none; }
  .analytics-folder-toggle small { display: none; }
  .analytics-room-bar { width: 28px; margin-right: 8px; }
  .analytics-table-wrap { overflow-x: visible; }
  .analytics-table th, .analytics-table td { padding: 9px 8px; }
  .analytics-table th:first-child, .analytics-table td:first-child { padding-left: 14px; }
  .analytics-table th:last-child, .analytics-table td:last-child { padding-right: 14px; }
  .analytics-who { min-width: 0; }
  .analytics-who strong, .analytics-who span { overflow-wrap: break-word; }
  .analytics-table.is-workflow td:first-child { min-width: 120px; }
  .analytics-rate { grid-template-columns: auto; min-width: 0; }
  .analytics-rate .analytics-meter { display: none; }
  .analytics-rate .num { grid-column: 1; text-align: right; }
  .analytics-table:not(.is-workflow, .is-dispatch, .is-scheduler) :is(th, td):nth-child(n+5) { display: none; }
  .analytics-table.is-workflow :is(th, td):is(:nth-child(3), :nth-child(5), :nth-child(6)) { display: none; }
  .analytics-table.is-workflow td:last-child { white-space: normal; }
  .analytics-table.is-dispatch :is(th, td):nth-child(4) { display: none; }
  .is-scheduler .analytics-scheduler-desktop, .is-scheduler col:is(:nth-child(4), :nth-child(6)) { display: none; }
  .is-scheduler col:nth-child(2) { width: 14%; }
  .is-scheduler col:nth-child(3) { width: 14%; }
  .is-scheduler col:nth-child(5) { width: 25%; }
  .is-scheduler col:nth-child(7) { width: 32px; }
  .is-scheduler .analytics-who strong, .is-scheduler .analytics-who span { white-space: normal; overflow-wrap: anywhere; }
  .analytics-scheduler-outcome { display: block; text-align: start; }
  .analytics-scheduler-phone { display: inline; }
  .analytics-scheduler-legend { display: none; }
  .analytics-live-run { grid-template-columns: 16px minmax(0, 1fr) auto; gap: 4px 10px; padding: 8px 14px; }
  .analytics-live-run .analytics-live-where { grid-column: 2 / 4; grid-row: 2; }
  .analytics-live-room-row { grid-template-columns: 16px minmax(0, 1fr) auto; gap: 4px 10px; padding: 8px 14px; }
  .analytics-live-room-row .analytics-live-where span { white-space: normal; }
  .analytics-live-row { padding: 8px 14px; }
  .analytics-table.is-dispatch td:first-child:not([colspan]) { min-width: 96px; }
  .analytics-table.is-dispatch td.num { white-space: normal; }
  .analytics-mix { padding: 12px 14px 14px; }
  /* The folded friction block is a one-line summary, not a card: title and figures stack tightly. */
  .analytics-segment { padding: 6px 0; }
  .analytics-segment-values { flex-wrap: wrap; gap: 4px 12px; }
  .analytics-tiles { gap: 8px; }
  .analytics-tiles > div { padding: 10px 12px; }
  .analytics-tiles strong { font-size: 19px; }
  .analytics-calm { padding: 9px 12px; font-size: 12.5px; }
  .analytics-foot { gap: 2px 12px; }
}
</style>
