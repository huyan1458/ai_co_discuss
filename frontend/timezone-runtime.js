const STORAGE_KEY = "codiscuss.timezone";
const formatter_cache = new Map();
const listeners = new Set();

/** Return an accepted IANA name or the empty follow-system value. */
export function valid_timezone(value) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return "";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch { return ""; }
}

function read_timezone() {
  try { return valid_timezone(globalThis.localStorage?.getItem(STORAGE_KEY)); }
  catch { return ""; }
}

let preference = read_timezone();
let cached_system_timezone;
export const timezone_preference = () => preference;
export const system_timezone = () => cached_system_timezone ??= Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const display_timezone = () => preference || system_timezone();

function update_timezone(next) {
  if (next === preference) return;
  preference = next;
  for (const listener of listeners) listener(next);
}

/** Save the display preference for this origin and update the current page synchronously. */
export function set_timezone(value) {
  const next = valid_timezone(value);
  try {
    if (next) globalThis.localStorage?.setItem(STORAGE_KEY, next);
    else globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch { /* preference still applies to the current page */ }
  update_timezone(next);
}

export function on_timezone_change(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

globalThis.addEventListener?.("storage", (event) => {
  if ((event.key === STORAGE_KEY || event.key === null) && event.storageArea === globalThis.localStorage) update_timezone(read_timezone());
});
globalThis.document?.addEventListener("visibilitychange", () => {
  if (globalThis.document.visibilityState !== "visible") return;
  const previous = cached_system_timezone;
  cached_system_timezone = undefined;
  if (previous && !preference && system_timezone() !== previous) {
    for (const listener of listeners) listener(preference);
  }
});

function formatter(locale, options) {
  const { hour12, ...fields } = options;
  const key = JSON.stringify([locale, fields]);
  let result = formatter_cache.get(key);
  if (!result) {
    result = new Intl.DateTimeFormat(locale, { ...fields, hourCycle: "h23" });
    if (formatter_cache.size >= 64) formatter_cache.delete(formatter_cache.keys().next().value);
    formatter_cache.set(key, result);
  }
  return result;
}

const DEFAULT_FIELDS = {
  date: { year: "numeric", month: "numeric", day: "numeric" },
  time: { hour: "2-digit", minute: "numeric", second: "numeric" },
};

/** Format a Date, ISO timestamp, or epoch milliseconds (not seconds). */
export function format_datetime(value, locale, options, kind) {
  const date = new Date(value);
  if (!Number.isFinite(+date)) return "";
  const defaults = DEFAULT_FIELDS[kind] || { ...DEFAULT_FIELDS.date, ...DEFAULT_FIELDS.time };
  const { timeZone = display_timezone(), ...fields } = options || {};
  return formatter(locale, { ...(Object.keys(fields).every((key) => key === "hour12") ? defaults : fields), timeZone }).format(date);
}

/** Calendar date key in the chosen zone. Compare these keys for day/year boundaries. */
export function calendar_day(value, timeZone = display_timezone()) {
  const date = new Date(value);
  if (!Number.isFinite(+date)) return "";
  const parts = formatter("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year.padStart(4, "0")}-${fields.month}-${fields.day}`;
}

/** Offset for this instant, including DST and fractional hours. */
export function timezone_offset(value = Date.now(), timeZone = display_timezone()) {
  return formatter("en", { timeZoneName: "shortOffset", timeZone }).formatToParts(new Date(value))
    .find((part) => part.type === "timeZoneName")?.value.replace("−", "-") || "";
}

/** Epoch milliseconds for the local midnight of a report date, choosing the earlier instant on overlaps. */
export function local_midnight(day, timeZone = display_timezone()) {
  const nominal = Date.parse(`${day}T00:00:00Z`);
  const offset_at = (stamp) => {
    const match = /^GMT([+-])(\d+)(?::(\d+)(?::(\d+))?)?$/.exec(
      formatter("en", { timeZoneName: "longOffset", timeZone }).formatToParts(stamp)
        .find((part) => part.type === "timeZoneName")?.value.replace("−", "-") || "");
    return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3] || 0) * 60 + Number(match[4] || 0)) * 1000 : 0;
  };
  const candidates = [...new Set([offset_at(nominal - 86_400_000), offset_at(nominal + 86_400_000)])]
    .map((offset) => nominal - offset).sort((left, right) => left - right);
  return candidates.find((stamp) => stamp + offset_at(stamp) === nominal) ?? candidates.at(-1);
}
