import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { route_scheduled_report, scheduled_report_channel } from './channels.mjs';
import { api } from './discussion_runner.mjs';
import { site_fetch } from './entry_client.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const POLL_MS = 5_000;
const MAX_BATCH = 100;
const SCHEDULE_GRACE_MS = 30 * 60_000;
const MAX_MUTES = 50;
const MUTE_TEXT_LENGTH = 200;

export const EXPERIENCE_REVIEW_DUTY = "host-experience-review";

export function proactive_settings(saved = {}) {
  return { enabled: false, active_hours: { start: '09:00', end: '22:00' }, digest_at: '21:00', duties: [], mutes: [], ...saved };
}

/** General settings cannot create or overwrite duties and mutes. */
export function proactive_patch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['enabled', 'active_hours', 'digest_at'].includes(key)) ||
    (Object.hasOwn(value, 'enabled') && typeof value.enabled !== 'boolean') ||
    (Object.hasOwn(value, 'digest_at') && (typeof value.digest_at !== 'string' || !TIME.test(value.digest_at))) ||
    (Object.hasOwn(value, 'active_hours') && !valid_hours(value.active_hours))) throw new Error(t('MOSS 主动汇报设置无效，时间须为 HH:MM'));
  return value;
}

/** Change a single entry while the caller holds the local MOSS settings lock. */
export function revise_proactive_list(settings, field, action, input) {
  if (action === 'remove' && typeof input.id === 'string' && input.id) return settings[field].filter(item => item.id !== input.id);
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (action !== 'add' || !text || (field === 'mutes' && !reason)) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
  const entry = { id: randomUUID(), text, created_at: new Date().toISOString() };
  if (field === 'duties' && (input.schedule !== undefined || input.deliver !== undefined)) {
    const schedule = input.schedule;
    const days = schedule?.weekdays;
    if (!schedule || typeof schedule.at !== 'string' || !TIME.test(schedule.at) || (days !== undefined && (!Array.isArray(days) || !days.length ||
        days.some(day => !Number.isInteger(day) || day < 0 || day > 6))) ||
        !['window', 'channel'].includes(input.deliver ?? 'window')) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
    if (schedule.timezone !== undefined && !valid_timezone(schedule.timezone)) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
    entry.schedule = { at: schedule.at, ...(days ? { weekdays: [...new Set(days)].sort() } : {}), ...(schedule.timezone ? { timezone: schedule.timezone } : {}) };
    entry.deliver = input.deliver ?? 'window';
  }
  return field === 'mutes' ? [...settings[field], { ...entry, text: [...text].slice(0, MUTE_TEXT_LENGTH).join(''), reason }].slice(-MAX_MUTES)
    : [...settings[field], entry];
}

function valid_hours(hours) {
  return hours && Object.keys(hours).length === 2 && [hours.start, hours.end].every(time => typeof time === 'string' && TIME.test(time));
}

function time_of(date) {
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
}

export function within_active_hours(hours, date) {
  const time = time_of(date);
  const { start, end } = hours;
  return start === end || (start < end ? start <= time && time < end : time >= start || time < end);
}

/** Find the next eligible digest time, including yesterday's digest if it was delayed overnight. */
function digest_time(settings, now) {
  const clock = (time, days = 0) => {
    const [hour, minute] = time.split(':').map(Number);
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, minute);
  };
  const eligible = offset => {
    const digest = clock(settings.digest_at, offset);
    if (within_active_hours(settings.active_hours, digest)) return digest;
    const start = clock(settings.active_hours.start, offset);
    return start > digest ? start : clock(settings.active_hours.start, offset + 1);
  };
  const minute = new Date(now);
  minute.setSeconds(0, 0);
  const previous = eligible(-1);
  if (previous >= minute) return +previous;
  const today = eligible(0);
  return +(today >= minute ? today : eligible(1));
}

/** Establish a baseline for newly seen rooms, then keep only changes to relevant states. */
export function observe_attention(state, rooms, due) {
  const attention = {};
  for (const room of rooms) {
    if (room.system_kind || room.archived || !/^[A-Za-z0-9_-]+$/.test(room.id)) continue;
    const current = room.attention || '', previous = state.attention?.[room.id];
    attention[room.id] = current;
    if (previous === undefined || previous === current) continue;
    const type = ['waiting_user', 'failed'].includes(current) ? current : previous === 'running' && !current ? 'completed' : null;
    if (!type) continue;
    const key = `${room.id}:${type}`;
    state.events[key] = { id: randomUUID(), room: room.id, type, message: Number.isInteger(room.latest_id) ? room.latest_id : 0,
      ...(type !== 'waiting_user' ? { due: state.events[key]?.due ?? due } : {}) };
  }
  state.attention = attention;
  for (const [key, event] of Object.entries(state.events)) {
    if (event.type === 'waiting_user' && attention[event.room] !== 'waiting_user') delete state.events[key];
  }
}

function next_trigger(state, now) {
  const events = Object.values(state.events);
  const urgent = events.find(event => event.type === 'waiting_user');
  if (urgent) return { id: randomUUID(), events: [urgent] };
  const due = events.filter(event => (event.due ?? 0) <= +now);
  return due.length ? { id: randomUUID(), events: due.slice(0, MAX_BATCH) } : null;
}

async function read_rooms(site) {
  const response = await site_fetch(`${site}/api/rooms`, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).rooms;
}

function valid_timezone(zone) {
  if (typeof zone !== 'string' || !zone) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

/** Wall-clock fields of an instant in a zone; no zone means this computer's zone. */
function zoned_fields(date, zone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(date);
  const field = type => Number(parts.find(part => part.type === type).value);
  return { year: field('year'), month: field('month'), day: field('day'), hour: field('hour'), minute: field('minute') };
}

const DAY_MS = 24 * 60 * 60_000;
const wall_ms = ({ year, month, day, hour, minute }) => Date.UTC(year, month - 1, day, hour, minute);

/** Resolve a wall time, using the earlier instant in a fold and moving forward by the gap when absent. */
function zoned_instant(year, month, day, hour, minute, zone) {
  const target = wall_ms({ year, month, day, hour, minute });
  const wall_at = instant => wall_ms(zoned_fields(new Date(instant), zone));
  const offsets = new Set([-DAY_MS, 0, DAY_MS].map(delta => wall_at(target + delta) - (target + delta)));
  const candidates = [...offsets].map(offset => target - offset)
    .map(instant => ({ instant, wall: wall_at(instant) }))
    .filter(candidate => candidate.wall >= target)
    .sort((left, right) => left.wall - right.wall || left.instant - right.instant);
  return new Date(candidates[0].instant);
}
/** Locate one occurrence in the schedule's calendar time (its zone, else this computer's), including across a week boundary. */
export function occurrence(schedule, now, direction) {
  const [hour, minute] = schedule.at.split(':').map(Number);
  const today = zoned_fields(now, schedule.timezone);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + direction * offset));
    const date = zoned_instant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, schedule.timezone);
    if ((!schedule.weekdays || schedule.weekdays.includes(day.getUTCDay())) && (direction > 0 ? date > now : date <= now)) return date;
  }
}

const day_key = (date, zone) => {
  const { year, month, day } = zoned_fields(date, zone);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
};

function review_day(slot, duty) { return day_key(new Date(slot), duty.schedule.timezone); }

function review_already_sent(previous, date, duty) {
  return (previous.last_run_date || (previous.last_run && review_day(previous.last_run, duty))) === date;
}

function next_review(duty, now, previous) {
  const next = occurrence(duty.schedule, now, 1);
  return review_already_sent(previous, review_day(next, duty), duty) ? occurrence(duty.schedule, next, 1) : next;
}

function scheduled_runs(home) {
  const path = join(home, 'steward-proactive.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).scheduled || {} : {};
}

/** The delivery receipt is not a completed review; only the matching recorded report confirms completion. */
export function scheduled_review_status(home, duty, reports = [], now = new Date()) {
  const run = scheduled_runs(home)[EXPERIENCE_REVIEW_DUTY] || {};
  const legacy = [run.last_run, run.skipped_at].filter(Boolean).sort().at(-1);
  const latest = run.last_result || (legacy ? { scheduled_for: legacy, at: null,
    status: legacy === run.last_run ? 'sent' : 'skipped', reason: legacy === run.last_run ? null : 'missed_window' } : null);
  const report = latest?.status === 'sent' && latest.message_id && reports.find(row =>
    row.source?.room_id === latest.room_id && row.source?.message_id === latest.message_id);
  return { ...(duty ? { next_run: next_review(duty, now, run).toISOString() } : {}),
    last_result: report ? { ...latest, status: 'recorded', at: report.created_at } : latest };
}

/** Show run status alongside stored duties without persisting derived fields in settings. */
export function scheduled_duties(home, settings, now = new Date()) {
  if (!settings.duties.some(duty => duty.schedule)) return settings;
  const runs = scheduled_runs(home);
  return { ...settings, duties: settings.duties.map(duty => duty.schedule ? { ...duty,
    last_run: runs[duty.id]?.last_run, skipped_at: runs[duty.id]?.skipped_at, next_run: (duty.id === EXPERIENCE_REVIEW_DUTY ? next_review(duty, now, runs[duty.id] || {}) : occurrence(duty.schedule, now, 1)).toISOString() } : duty) };
}

/** Only the daily review can catch up outside the ordinary grace window. Persist its stable date before sending. */
async function run_review(path, state, duty, { config, now, send, log }) {
  const due = occurrence(duty.schedule, now, -1);
  const date = review_day(due, duty), changed_at = duty.schedule_changed_at || duty.created_at;
  if (changed_at && date < review_day(changed_at, duty)) return;
  state.scheduled ??= {};
  const previous = state.scheduled[duty.id] || {};
  if (review_already_sent(previous, date, duty)) return;
  const pending = previous.pending && (previous.pending_date || review_day(previous.pending, duty)) === date;
  const scheduled_for = pending ? previous.pending : due.toISOString();
  // Keep the old ISO-based submission for an in-flight slot written before date-based deduplication.
  const key = pending && !previous.pending_date ? scheduled_for : date;
  const result = { scheduled_for, at: now.toISOString(), room_id: config.room };
  const row = { ...previous, pending: scheduled_for, pending_date: pending ? previous.pending_date : date };
  state.scheduled[duty.id] = row;
  atomic_json(path, state);
  try {
    const receipt = await send(config, { duty, slot: scheduled_for, id: duty.id + '-' + key });
    if (receipt.message?.id) {
      Object.assign(row, { last_run: scheduled_for, last_run_date: date,
        last_result: { ...result, status: 'sent', reason: null, message_id: receipt.message.id } });
      delete row.pending;
      delete row.pending_date;
    } else {
      row.last_result = { ...result, status: 'failed', reason: 'missing_receipt' };
    }
  } catch (error) {
    row.last_result = { ...result, status: 'failed', reason: 'delivery_error',
      ...(Number.isInteger(error?.status) ? { http_status: error.status } : {}) };
    if (previous.last_result?.reason !== row.last_result.reason || previous.last_result?.scheduled_for !== scheduled_for)
      log(`MOSS daily review delivery: ${error?.message ?? error}`);
  }
  atomic_json(path, state);
}

async function run_scheduled(path, state, duties, { config, now, send, skip, log }) {
  for (const duty of duties.filter(item => item.schedule)) {
    if (duty.id === EXPERIENCE_REVIEW_DUTY) {
      await run_review(path, state, duty, { config, now, send, log });
      continue;
    }
    const due = occurrence(duty.schedule, now, -1);
    if (due < new Date(duty.created_at)) continue;
    const slot = due.toISOString();
    state.scheduled ??= {};
    const previous = state.scheduled[duty.id] || {};
    if ([previous.last_run, previous.skipped_at].includes(slot)) continue;
    if (now - due > SCHEDULE_GRACE_MS && previous.pending !== slot) {
      await skip(config, { duty_id: duty.id, slot });
      state.scheduled[duty.id] = { ...previous, skipped_at: slot };
    } else {
      state.scheduled[duty.id] = { ...previous, pending: slot };
      atomic_json(path, state);
      const result = await send(config, { duty, slot, id: duty.id + '-' + slot });
      if (!result.message?.id) continue;
      state.scheduled[duty.id] = { ...previous, last_run: slot };
      delete state.scheduled[duty.id].pending;
    }
    atomic_json(path, state);
  }
}

async function send_trigger(config, batch) {
  if (batch.duty) {
    const deliver = batch.duty.id === EXPERIENCE_REVIEW_DUTY ? (scheduled_report_channel(config.api_home) ? 'channel' : 'window') : batch.duty.deliver;
    const result = await api(config, '/messages', { author: '用户', text: batch.duty.text,
    steward_scheduled: true, duty_id: batch.duty.id, deliver, submission_id: 'scheduled-' + batch.id });
    const actual_delivery = result.message?.texts?.text?.params?.deliver ?? deliver;
    if (actual_delivery === 'channel' && result.message?.id) route_scheduled_report(config.api_home, config, 'scheduled-' + batch.id, result.message.id);
    return result;
  }

  const text = batch.events.map(event => `${event.type} ${config.site}/?room=${event.room}${event.message ? ` #${event.message}` : ''}`).join('\n');
  return api(config, '/messages', { author: '用户', text, steward_proactive: true, submission_id: `steward-proactive-${batch.id}` });
}

/** Sample the local site once for all rooms. Persist before sending so a lost receipt never wakes MOSS twice. */
export async function steward_proactive_tick(home, config, settings, { now = new Date(), rooms = read_rooms, send = send_trigger, skip = (room, occurrence) => api(room, '/steward-schedule-skip', occurrence), log = console.error, current = () => settings } = {}) {
  const path = join(home, 'steward-proactive.json');
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const state = saved?.room === config?.room && saved ? saved : { room: config?.room, events: {}, scheduled: saved?.scheduled || {} };
  const snapshot = JSON.stringify(saved);
  if (config) await run_scheduled(path, state, current().duties, { config, now, send, skip, log });
  const eligible = value => value.enabled && value.duties.some(item => !item.schedule);
  if (!config || !eligible(settings)) {
    if (!saved) return;
    state.events = {};
    delete state.batch;
    delete state.attention;
    if (JSON.stringify(state) !== snapshot) atomic_json(path, state);
    return;
  }
  observe_attention(state, await rooms(config.site), digest_time(settings, now));
  if (state.batch?.events.some(event => event.type === 'waiting_user' && state.attention[event.room] !== 'waiting_user')) delete state.batch;
  const latest = current();
  const can_send = eligible(latest) && within_active_hours(latest.active_hours, now);
  if (can_send) state.batch ??= next_trigger(state, now) || undefined;
  if (JSON.stringify(state) !== snapshot) atomic_json(path, state);
  if (!state.batch || !can_send) return;
  const receipt = await send(config, state.batch);
  // The site confirmed it did not write. Keep the events and let a new waiting-user event take priority next poll.
  if (receipt.busy) {
    delete state.batch;
    atomic_json(path, state);
    return;
  }
  if (!receipt.message?.id) return;
  for (const event of state.batch.events) {
    const key = `${event.room}:${event.type}`;
    if (state.events[key]?.id === event.id) delete state.events[key];
  }
  delete state.batch;
  atomic_json(path, state);
}

export { POLL_MS as STEWARD_PROACTIVE_POLL_MS };
