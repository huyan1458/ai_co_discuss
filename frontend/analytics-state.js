import { ref } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { calendar_day, display_timezone, format_clock_time, format_datetime } from "./timezone.js";

const page_open = ref(false);

/** Shared state for the full-page Analytics workspace view, matching workflows and invited rooms. */
export function use_analytics_page() {
  return {
    page_open,
    open() { page_open.value = true; },
    close() { page_open.value = false; },
  };
}

// The last report per preset period, scope and time zone, kept in this browser so the page opens on it at once while a
// fresh one is computed (user #17166). Only the latest few are kept: a report can run to a few hundred KB. Custom date
// ranges are never stored, so a one-off range cannot push out the presets that are opened every day (#18335).
const REPORT_CACHE_STORAGE = "codiscuss.analytics-cache.scoped";
/** The preset periods of the range report, in display order. */
export const RANGE_PRESETS = ["24h", "7d", "30d", "all"];
// One slot per preset and room scope (all rooms / current room), so switching around never evicts a preset (#21243).
const REPORT_CACHE_LIMIT = RANGE_PRESETS.length * 2;
let report_cache = null;

function report_cache_entries() {
  if (report_cache) return report_cache;
  try { report_cache = JSON.parse(localStorage.getItem(REPORT_CACHE_STORAGE) || "{}") || {}; } catch { report_cache = {}; }
  return report_cache;
}

/** The cache key for one report. */
export const report_cache_key = (source, preset, scope, tz) => `${source}|${preset}|${scope}|${tz}`;

/** The cached `{ data, at }` for a key, or null. */
export function read_report_cache(key) {
  const entry = report_cache_entries()[key];
  return entry?.data && entry.at ? entry : null;
}

/** Whether a period is one of the cached presets (custom `{ from, to }` ranges are not). */
export const is_cached_period = (period) => RANGE_PRESETS.includes(period);

/** Keep a fresh report, dropping the oldest beyond the limit. When the storage is full, the stored copy keeps only this
 * report so the next visit still opens on it; if even that fails, it lives for this page only. */
export function write_report_cache(key, data, at) {
  const entries = report_cache_entries();
  entries[key] = { data, at };
  for (const old of Object.keys(entries).sort((a, b) => entries[a].at - entries[b].at).slice(0, -REPORT_CACHE_LIMIT)) delete entries[old];
  try { localStorage.setItem(REPORT_CACHE_STORAGE, JSON.stringify(entries)); return; } catch { /* storage full */ }
  try {
    localStorage.removeItem(REPORT_CACHE_STORAGE);
    localStorage.setItem(REPORT_CACHE_STORAGE, JSON.stringify({ [key]: entries[key] }));
  } catch { /* still full: memory only */ }
}


/** Add whole calendar days to a YYYY-MM-DD date string without local-DST drift. */
function shift_iso_date(iso, days) {
  const [year, month, day] = String(iso || "").split("-").map(Number);
  if (!year || !month || !day) return "";
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

/** Today's calendar date (YYYY-MM-DD) in a time zone. */
export function today_in_zone(tz = display_timezone()) {
  return date_in_zone(Date.now() / 1000, tz);
}

/** The local calendar date (YYYY-MM-DD) of a Unix timestamp in seconds, in a time zone. */
export function date_in_zone(epoch_seconds, tz = display_timezone()) {
  return calendar_day(epoch_seconds * 1000, tz);
}

/** Shift a YYYY-MM-DD date by whole days. */
export const add_days = (iso, days) => shift_iso_date(iso, days);

/** A stable string for a period: the preset name, or `from~to` for an inclusive custom range. */
export const period_key = (period) => (typeof period === "string" ? period : `${period?.from || ""}~${period?.to || ""}`);

/**
 * Build the `/api/analytics` query string in the display timezone and room scope. `period` is a preset (24h, 7d, 30d,
 * all) or an inclusive custom range of whole days `{ from, to }`; the backend's range is half-open, so `to` is sent as the
 * day after the last day. `compact` asks for the page's report without the per-room `members` and `insights` it never
 * reads (older backends ignore it); the MOSS and dispatch requests leave it off.
 */
export function analytics_query(period, tz = display_timezone(), scope = "all", { compact = false } = {}) {
  const params = new URLSearchParams();
  if (period && typeof period === "object") {
    params.set("from", period.from);
    params.set("to", shift_iso_date(period.to, 1));
  } else {
    params.set("range", RANGE_PRESETS.includes(period) ? period : "7d");
  }
  params.set("tz", tz);
  if (scope === "current") params.set("scope", "current");
  if (compact) params.set("compact", "1");
  return `/api/analytics?${params.toString()}`;
}

/** A date without its year when it falls in the current year, for the page's one-line summary. */
function short_date(iso, short) {
  return short && String(iso).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? String(iso).slice(5) : iso;
}

/** Format an exclusive [from, to) calendar range as inclusive display text; `short` drops the current year. */
export function inclusive_date_range(from, to, short = false) {
  if (!from || !to) return "";
  const last_day = shift_iso_date(to, -1);
  if (!last_day || last_day <= from) return short_date(from, short);
  return t("{from} 至 {to}", { from: short_date(from, short), to: short_date(last_day, short) });
}

/** Format a report's active window: exact timestamps for rolling-hour periods, inclusive dates otherwise. */
export function format_report_range(range, short = false) {
  if (!range) return "";
  if (range.start_at != null && range.end_at != null) {
    return t("{from} 至 {to}", { from: format_timestamp(range.start_at, range.tz), to: format_timestamp(range.end_at, range.tz) });
  }
  return inclusive_date_range(range.from, range.to, short);
}

/** Format a report's previous window for comparison, or an empty string when none exists. */
export function format_previous_range(range, short = false) {
  if (!range) return "";
  if (range.previous_start_at != null && range.previous_end_at != null) {
    return range.previous_start_at < range.previous_end_at
      ? t("{from} 至 {to}", { from: format_timestamp(range.previous_start_at, range.tz), to: format_timestamp(range.previous_end_at, range.tz) })
      : "";
  }
  return range.previous_from < range.previous_to ? inclusive_date_range(range.previous_from, range.previous_to, short) : "";
}

/** Format a Unix timestamp in seconds as HH:MM in the report timezone. */
export function format_clock(epoch_seconds, tz = display_timezone()) {
  return epoch_seconds == null ? "" : format_clock_time(epoch_seconds * 1000, {
    timeZone: tz, hour: "2-digit", minute: "2-digit",
  });
}

/**
 * Format a duration in seconds for compact display; null becomes an em dash. The smaller unit is always shown once the
 * larger one appears ("11 小时 0 分", not "11 小时"), so a value that lands on a whole hour does not look truncated and the
 * text keeps its shape while a number counts up. From 24 hours on it shows days and hours ("14 天 16 小时").
 */
export function format_duration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return "—";
  const total = Math.max(0, Math.round(Number(seconds)));
  if (total < 60) return t("{count} 秒", { count: total });
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const rem = total % 60;
    return t("{minutes} 分 {seconds} 秒", { minutes, seconds: rem });
  }
  if (total < 86400) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return t("{hours} 小时 {minutes} 分", { hours, minutes });
  }
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  return t("{days} 天 {hours} 小时", { days, hours });
}

/** Keep sub-ten-second model calls distinguishable in the scheduler report. */
export function format_scheduler_duration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return "—";
  const seconds = milliseconds / 1000;
  return t("{duration} 秒", { duration: seconds < 10 ? seconds.toFixed(1) : Math.round(seconds) });
}

/** Format a Unix timestamp in seconds using the browser locale and report timezone. */
export function format_timestamp(epoch_seconds, tz = display_timezone()) {
  return epoch_seconds == null ? "" : format_datetime(epoch_seconds * 1000, {
    timeZone: tz, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

/**
 * Sample-size rule: when denominator < 10, show only counts and never a percentage.
 * Returns `{ primary, detail, has_percent, percent }`.
 */
export function format_ratio(numerator, denominator) {
  const num = Number(numerator || 0);
  const den = Number(denominator || 0);
  if (den <= 0) return { primary: "—", detail: t("暂无样本"), has_percent: false, percent: null };
  if (den < 10) {
    return {
      primary: `${num} / ${den}`,
      detail: t("样本不足 10 条，仅显示次数"),
      has_percent: false,
      percent: null,
    };
  }
  const percent = Math.round((num / den) * 100);
  return {
    primary: `${percent}%`,
    detail: `${num} / ${den}`,
    has_percent: true,
    percent,
  };
}

/** Compact inline ratio text honoring the denominator < 10 rule. */
export function inline_ratio(numerator, denominator) {
  const den = Number(denominator || 0);
  const num = Number(numerator || 0);
  if (den <= 0) return "—";
  if (den < 10) return `${num} / ${den}`;
  return `${Math.round((num / den) * 100)}% (${num}/${den})`;
}

/** Localized display label for an execution failure_class identifier. */
export function failure_class_label(kind) {
  const labels = {
    quota: t("额度用尽"),
    auth: t("登录失效"),
    output_truncated: t("输出截断"),
    compaction_failed: t("压缩失败"),
    policy_blocked: t("策略拦截"),
    region_blocked: t("地区受限"),
  };
  return labels[kind] || kind;
}

/** Adapter display name from the static adapter profile table (never branching on software names). */
export function adapter_display_label(adapter) {
  if (!adapter) return t("未知");
  const profile = adapter_profile(adapter);
  if (!profile) return adapter;
  return profile.kind === "api" ? t("模型 API") : profile.label;
}

const COUNT_FIELDS = ["accepted", "executions", "completed", "failed", "cancelled", "interrupted", "retries", "denied", "revived"];

/**
 * Report rows per software × model × effort, largest workload first (no rank numbers are shown).
 * Uses the backend's cross-room `models` when present: its quantiles come from every execution sample. Older
 * snapshots only have per-room `members`; those are summed here and the quantiles kept only when one room supplied them.
 */
export function group_model_rows(report) {
  const source = report?.models || report?.members || [];
  const map = new Map();
  for (const row of source) {
    const key = [row.adapter || "", row.model || "", row.effort || ""].join("\0");
    let item = map.get(key);
    if (!item) {
      item = { key, adapter: row.adapter || "", model: row.model || "", effort: row.effort || "", failures: {}, parts: 0, duration: row.duration || null };
      for (const field of COUNT_FIELDS) item[field] = 0;
      map.set(key, item);
    }
    item.parts += 1;
    for (const field of COUNT_FIELDS) item[field] += Number(row[field] || 0);
    for (const [kind, count] of Object.entries(row.failures || {})) item.failures[kind] = (item.failures[kind] || 0) + Number(count || 0);
  }
  return [...map.values()]
    .map((item) => ({
      ...item,
      duration: item.parts === 1 ? item.duration : null,
      failure_entries: Object.entries(item.failures).sort((a, b) => b[1] - a[1]),
    }))
    .sort((a, b) => b.executions - a.executions || b.accepted - a.accepted || a.key.localeCompare(b.key));
}
