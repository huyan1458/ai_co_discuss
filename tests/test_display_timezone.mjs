import assert from "node:assert/strict";
import test from "node:test";
import { computed } from "vue";

const saved = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (name) => saved.get(name) ?? null,
  setItem: (name, value) => saved.set(name, value),
  removeItem: (name) => saved.delete(name),
} });
const KEY = "codiscuss.timezone";
saved.set(KEY, "invalid zone");

const runtime = await import("../frontend/timezone-runtime.js");
const ui = await import("../frontend/timezone.js");
const { analytics_query, report_cache_key, format_report_range } = await import("../frontend/analytics-state.js");
const { live_series } = await import("../frontend/analytics-live.js");
const { reset_time, time_zone } = await import("../frontend/quota.js");

test("loads valid storage, falls back on corruption, and publishes changes without a reload", async () => {
  assert.equal(runtime.timezone_preference(), "");
  assert.equal(runtime.display_timezone(), runtime.system_timezone());
  const updates = [];
  const unsubscribe = runtime.on_timezone_change((value) => updates.push(value));
  runtime.set_timezone("Asia/Shanghai");
  assert.equal(saved.get(KEY), "Asia/Shanghai");
  const reloaded = await import("../frontend/timezone-runtime.js?reloaded");
  assert.equal(reloaded.display_timezone(), "Asia/Shanghai");
  runtime.set_timezone("not/a/zone");
  assert.deepEqual(updates, ["Asia/Shanghai", ""]);
  assert.equal(saved.has(KEY), false);
  unsubscribe();
});

test("Vue labels and calendar partitions update at midnight and New Year", () => {
  const instant = Date.parse("2025-12-31T16:00:00Z");
  const other = Date.parse("2026-01-01T01:00:00Z");
  const day = computed(() => ui.calendar_day(instant));
  const clock = computed(() => ui.short_clock_time(instant));
  const same_day = computed(() => ui.calendar_day(instant) === ui.calendar_day(other));
  runtime.set_timezone("UTC");
  assert.equal(day.value, "2025-12-31");
  assert.equal(clock.value, "16:00");
  assert.equal(same_day.value, false);
  runtime.set_timezone("Asia/Shanghai");
  assert.equal(day.value, "2026-01-01");
  assert.equal(clock.value, "00:00");
  assert.equal(same_day.value, true);
  assert.equal(ui.compact_datetime(instant), "01-01 00:00");
});

test("calendar chart starts at local midnight through DST changes and non-hour offsets", () => {
  const start = (day, zone) => new Date(runtime.local_midnight(day, zone)).toISOString();
  assert.equal(start("2026-03-08", "America/Los_Angeles"), "2026-03-08T08:00:00.000Z");
  assert.equal(start("2026-03-09", "America/Los_Angeles"), "2026-03-09T07:00:00.000Z");
  assert.equal(start("2026-04-05", "Australia/Lord_Howe"), "2026-04-04T13:00:00.000Z");
  assert.equal(start("2026-04-06", "Australia/Lord_Howe"), "2026-04-05T13:30:00.000Z");
  assert.equal(start("2026-01-01", "Asia/Kathmandu"), "2025-12-31T18:15:00.000Z");
});

test("statistics use the selected zone in queries, cache keys, live clocks and report ranges", () => {
  const query = computed(() => new URL(analytics_query({ from: "2026-01-01", to: "2026-01-02" }), "https://example.test").searchParams);
  const cache = computed(() => report_cache_key("local", "7d", "all", ui.display_timezone()));
  const stamp = Date.parse("2025-12-31T16:00:00Z") / 1000;
  const live = computed(() => live_series({ timeline: { start: stamp, step: 60, points: [1] } }).clock(0));
  runtime.set_timezone("UTC");
  assert.equal(query.value.get("tz"), "UTC");
  assert.equal(live.value, "16:00");
  const original_key = cache.value;
  runtime.set_timezone("Asia/Shanghai");
  assert.equal(query.value.get("tz"), "Asia/Shanghai");
  assert.equal(query.value.get("to"), "2026-01-03");
  assert.notEqual(cache.value, original_key);
  assert.equal(live.value, "00:00");
  assert.match(format_report_range({ tz: "Asia/Shanghai", start_at: stamp, end_at: stamp + 3600 }), /00:00.*01:00/);
});

test("quota reset uses the chosen offset, including fractional hours and DST", () => {
  const marker = computed(time_zone);
  runtime.set_timezone("Asia/Kathmandu");
  assert.equal(marker.value, "GMT+5:45");
  assert.match(reset_time(Date.parse("2020-01-01T00:00:00Z") / 1000), /05:45/);
  runtime.set_timezone("Asia/Shanghai");
  assert.equal(marker.value, "GMT+8");
  assert.equal(runtime.timezone_offset(Date.parse("2026-07-01"), "America/Los_Angeles"), "GMT-7");
  assert.equal(runtime.timezone_offset(Date.parse("2026-01-01"), "America/Los_Angeles"), "GMT-8");
});
