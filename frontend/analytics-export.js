import { strToU8, zipSync } from "fflate";
import { local_midnight } from "./timezone.js";

const TIME_FIELDS = new Set(["at", "members_at", "start_at", "end_at", "previous_start_at", "previous_end_at",
  "created_at", "first_at", "last_at", "start", "end"]);
const GROUPS = ["folders", "rooms", "models", "members", "workflows", "issues"];
const iso = (milliseconds) => new Date(milliseconds).toISOString();

/** Whether the snapshot contains activity rather than just zero-filled time slots. */
export function has_analytics_data(report) {
  return [report?.overview, report?.previous].some((period) => period?.initiated || period?.ended || period?.answered)
    || Boolean(report?.time?.execution_seconds || report?.previous?.execution_seconds || report?.issues?.length
      || report?.models?.length || report?.scheduler?.summary?.calls || report?.share_totals?.files_and_sites
      || report?.time?.queue?.count || Object.values(report?.time?.corrections || {}).some(Boolean)
      || Object.values(report?.time?.additions || {}).some(Boolean));
}

function normalize(key, value) {
  return TIME_FIELDS.has(key) && typeof value === "number" ? (value ? iso(value * 1000) : null) : value;
}

function bounds(range, previous = false) {
  const prefix = previous ? "previous_" : "";
  const start = range[prefix + "start_at"];
  const end = range[prefix + "end_at"];
  return {
    start_at: iso(start == null ? local_midnight(range[prefix + "from"], range.tz) : start * 1000),
    end_at: iso(end == null ? local_midnight(range[prefix + "to"], range.tz) : end * 1000),
  };
}

/** Build an export envelope around the exact report snapshot currently shown. */
export function analytics_export(report, generated_at = new Date().toISOString()) {
  const range = bounds(report.range);
  const previous_range = bounds(report.range, true);
  const comparable = previous_range.start_at !== previous_range.end_at;
  return {
    generated_at,
    range: { ...range, time_zone: report.range.tz, previous: comparable ? previous_range : null },
    units: {
      timestamps: "ISO 8601 UTC",
      calendar_dates_time_zone: report.range.tz,
      interval: "[start_at, end_at)",
      seconds: ["seconds", "*_seconds", "time.concurrency.step", "duration.p50/p90", "delivery.p50/p90",
        "time.waiting.p50/p90", "time.execution.p50/p90", "time.rework.p50/p90"],
      milliseconds: ["scheduler.*.duration_ms.p50/p90/max"],
      unassisted_rate: "unassisted / ended",
    },
    report: JSON.parse(JSON.stringify(report, normalize)),
  };
}

function csv_cell(value) {
  if (value == null) return "";
  if (typeof value !== "string") return String(value);
  // Report text can come from room titles and excerpts. Excel must not evaluate it as a formula.
  const safe = /^[\t\r\n]|^\s*[=+@-]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

function csv(rows, columns = [...new Set(rows.flatMap(Object.keys))]) {
  return strToU8("\uFEFF" + [columns, ...rows.map((row) => columns.map((key) => row[key]))]
    .map((row) => row.map(csv_cell).join(",")).join("\r\n") + "\r\n");
}

function flatten(record, prefix = "") {
  return Object.fromEntries(Object.entries(record ?? {}).flatMap(([key, value]) => {
    const path = prefix + key;
    if (Array.isArray(value)) return [];
    if (value && typeof value === "object") return Object.entries(flatten(value, path + "."));
    return [[path, value]];
  }));
}

function period_summary(overview) {
  return { ...flatten(overview),
    stepped_in: Math.max(0, overview.ended - overview.unassisted),
    unassisted_rate: overview.ended >= 10 ? overview.unassisted / overview.ended : null };
}

function summary_rows(data) {
  const { overview, previous, time, share_totals, scheduler, scope } = data.report;
  const current = { ...period_summary(overview), ...flatten(time, "time."),
    ...flatten(share_totals, "share_totals."), ...flatten(scheduler?.summary, "scheduler."),
    ...flatten(scope, "scope.") };
  const { execution_seconds, active_seconds, peak_rooms, peak_members, ...previous_overview } = previous;
  const earlier = data.range.previous ? { ...period_summary(previous_overview),
    "time.execution_seconds": execution_seconds, "time.active_seconds": active_seconds,
    "time.peak.rooms": peak_rooms, "time.peak.members": peak_members } : {};
  return [...new Set([...Object.keys(current), ...Object.keys(earlier)])].map((metric) => ({
    metric, current: current[metric], previous: earlier[metric],
  }));
}

function timeline_rows(data) {
  const { step, points, room_points, unfinished } = data.report.time.concurrency;
  const start = Date.parse(data.range.start_at);
  const end = Date.parse(data.range.end_at);
  return points.map((experts, index) => ({
    start_at: iso(start + index * step * 1000),
    end_at: iso(Math.min(end, start + (index + 1) * step * 1000)),
    running_experts: experts,
    running_rooms: room_points?.[index] ?? 0,
    errored_runs: unfinished?.[index] || 0,
  }));
}

/** Package individually importable Excel/pandas tables, with one header and BOM per CSV. */
export function analytics_csv_zip(data) {
  const { report, range, generated_at } = data;
  const tables = {
    "range.csv": csv([{ generated_at, ...range,
      previous_start_at: range.previous?.start_at, previous_end_at: range.previous?.end_at, scope: report.scope.mode }],
    ["generated_at", "start_at", "end_at", "time_zone", "previous_start_at", "previous_end_at", "scope"]),
    "summary.csv": csv(summary_rows(data), ["metric", "current", "previous"]),
    "timeline.csv": csv(timeline_rows(data), ["start_at", "end_at", "running_experts", "running_rooms", "errored_runs"]),
    "daily.csv": csv(report.overview.daily || [], ["date", "initiated", "ended", "unassisted", "execution_seconds"]),
  };
  for (const group of GROUPS) {
    const rows = report.time[group] || report[group];
    if (rows?.length) tables[group + ".csv"] = csv(rows.map((row) => flatten(row)));
  }
  const rooms = report.room_performance || [];
  if (rooms.length) {
    tables["room-performance.csv"] = csv(rooms.map((row) => flatten(row)));
    tables["room-models.csv"] = csv(rooms.flatMap((room) => room.models.map((row) => ({ room_id: room.room_id, ...flatten(row) }))));
  }
  const scenes = Object.entries(report.scheduler?.scenes || {});
  if (scenes.length) tables["scheduler-scenes.csv"] = csv(scenes.map(([scene, row]) => ({ scene, ...flatten(row) })));
  const groups = report.scheduler?.groups;
  if (groups?.length) tables["scheduler-models.csv"] = csv(groups.map((row) => flatten(row)));
  return zipSync(tables);
}
