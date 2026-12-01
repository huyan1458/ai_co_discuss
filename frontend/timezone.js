import { computed, shallowRef } from "vue";
import { locale } from "./i18n.js";
import * as fallback_runtime from "./timezone-runtime.js";

const runtime = globalThis.codiscuss_i18n?.display_timezone ? globalThis.codiscuss_i18n : fallback_runtime;
const zone_state = shallowRef({ preference: runtime.timezone_preference(), effective: runtime.display_timezone() });
runtime.on_timezone_change((preference) => {
  zone_state.value = { preference, effective: runtime.display_timezone() };
});

export const timezone_preference = computed(() => zone_state.value.preference);
export const { local_midnight, set_timezone, system_timezone } = runtime;
/** Read the effective zone from Vue computed state, templates or watchers. */
export const display_timezone = () => zone_state.value.effective;

export function format_datetime(value, options, kind) {
  return runtime.format_datetime(value, locale, { timeZone: display_timezone(), ...options }, kind);
}

export const format_date = (value, options) => format_datetime(value, options, "date");
export const format_clock_time = (value, options) => format_datetime(value, options, "time");
export const short_clock_time = (value) => format_clock_time(value, { hour: "2-digit", minute: "2-digit" });
export const calendar_day = (value, zone = display_timezone()) => runtime.calendar_day(value, zone);
export const timezone_offset = (value, zone = display_timezone()) => runtime.timezone_offset(value, zone);
/** Fixed compact date and clock for quick room names and compact timestamps. */
export function compact_datetime(value) {
  return `${calendar_day(value).slice(5)} ${runtime.format_datetime(value, "en-GB", {
    timeZone: display_timezone(), hour: "2-digit", minute: "2-digit",
  })}`;
}
