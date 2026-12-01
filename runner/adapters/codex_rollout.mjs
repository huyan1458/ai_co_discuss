import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { marked, PREVIEW_MESSAGES, PREVIEW_TEXT_LIMIT, prompt_text, SESSION_TITLE_LIMIT, typed_prompt } from './common.mjs';

const CHUNK_BYTES = 64 * 1024;
const SMALL_LINE_BYTES = 512 * 1024;
const LF = 0x0a;
const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Run a scan against one open file and one fixed upper byte boundary. */
export function with_rollout(file, scan) {
  const fd = openSync(file, 'r');
  try { return scan({ fd, size: fstatSync(fd).size }); }
  finally { closeSync(fd); }
}

function read_bytes(fd, buffer, start, length = buffer.length) {
  for (let filled = 0; filled < length;) {
    const count = readSync(fd, buffer, filled, length - filled, start + filled);
    if (!count) throw new Error('Rollout changed during read');
    filled += count;
  }
  return buffer.subarray(0, length);
}

function line_range(start, end, chunk, base) {
  return { start, end, offset: start, bytes: start >= base && end <= base + chunk.length
    ? chunk.subarray(start - base, end - base) : null };
}

/** Enumerate record ranges without stitching chunks together. In-chunk bytes are valid until the next iteration. */
export function* rollout_ranges({ fd, size }, { start = 0, reverse = false, empty = false } = {}) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  if (reverse) {
    let end = size;
    for (let pos = size; pos > 0;) {
      const base = Math.max(0, pos - buffer.length);
      const chunk = read_bytes(fd, buffer, base, pos - base);
      for (let lf = chunk.lastIndexOf(LF); lf >= 0; lf = lf ? chunk.lastIndexOf(LF, lf - 1) : -1) {
        const next = base + lf + 1;
        if (next < end || (empty && next === end && end !== size)) yield line_range(next, end, chunk, base);
        end = next - 1;
      }
      pos = base;
    }
    if (end > 0) yield { start: 0, end, offset: 0 };
    return;
  }
  let next = start;
  let aligned = !start || (start < size && read_bytes(fd, buffer, start - 1, 1)[0] === LF);
  for (let pos = start; pos < size;) {
    const chunk = read_bytes(fd, buffer, pos, Math.min(buffer.length, size - pos));
    for (let lf = chunk.indexOf(LF); lf >= 0; lf = chunk.indexOf(LF, lf + 1)) {
      if (aligned && (empty || next < pos + lf)) yield line_range(next, pos + lf, chunk, pos);
      next = pos + lf + 1;
      aligned = true;
    }
    pos += chunk.length;
  }
  if (aligned && next < size) yield { start: next, end: size, offset: next };
}

const invalid_json = () => { throw new SyntaxError('Invalid rollout JSON'); };
const string_body = /[^"\\\x00-\x1f]*/y;
const whitespace = /[ \t\r\n]*/y;
const hex = /^[0-9a-fA-F]$/;
const digit = /^[0-9]$/;
const nonzero = /^[1-9]$/;
const STRING_RANGE = Symbol('rollout string');
const CONTENT_RANGE = Symbol('rollout content');

class JsonCursor {
  constructor(fd, { start, end }) {
    this.fd = fd;
    this.base = start;
    this.end = end;
    this.buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    this.utf8 = decoder();
    this.chunk = '';
    this.index = 0;
  }

  get offset() { return this.base + this.index; }

  refill() {
    if (this.index < this.chunk.length) return true;
    this.base += this.chunk.length;
    this.index = 0;
    this.chunk = '';
    if (this.base >= this.end) return false;
    const bytes = read_bytes(this.fd, this.buffer, this.base, Math.min(this.buffer.length, this.end - this.base));
    this.utf8.decode(bytes, { stream: this.base + bytes.length < this.end });
    this.chunk = bytes.toString('latin1');
    return true;
  }

  peek() { return this.refill() ? this.chunk[this.index] : ''; }
  take() { const char = this.peek(); if (char) this.index++; return char; }
  eat(char) { if (this.peek() !== char) return false; this.index++; return true; }
  expect(char) { if (!this.eat(char)) invalid_json(); }

  skip(pattern) {
    while (this.refill()) {
      pattern.lastIndex = this.index;
      pattern.exec(this.chunk);
      this.index = pattern.lastIndex;
      if (this.index < this.chunk.length) break;
    }
  }

  string() {
    const start = this.offset;
    this.expect('"');
    for (;;) {
      this.skip(string_body);
      if (this.eat('"')) return { start, end: this.offset, [STRING_RANGE]: true };
      this.expect('\\');
      const escape = this.take();
      if (escape === 'u') {
        for (let pos = 0; pos < 4; pos++) if (!hex.test(this.take())) invalid_json();
      } else if (!escape || !'"\\/bfnrt'.includes(escape)) invalid_json();
    }
  }

  number() {
    const start = this.offset;
    this.eat('-');
    if (!this.eat('0')) {
      if (!nonzero.test(this.take())) invalid_json();
      while (digit.test(this.peek())) this.index++;
    }
    if (this.eat('.')) this.digits();
    if (this.eat('e') || this.eat('E')) {
      if (!this.eat('+')) this.eat('-');
      this.digits();
    }
    return { start, end: this.offset };
  }

  digits() {
    if (!digit.test(this.take())) invalid_json();
    while (digit.test(this.peek())) this.index++;
  }
}

function parse_bytes(fd, { start, end }) {
  return JSON.parse(decoder().decode(read_bytes(fd, Buffer.allocUnsafe(end - start), start)));
}

function read_scalar(cursor, range) {
  if (range.end - range.start <= SMALL_LINE_BYTES) return parse_bytes(cursor.fd, range);
  return range[STRING_RANGE] ? range : NaN;
}

function read_object(cursor, schema) {
  const result = schema ? Object.create(null) : undefined;
  cursor.expect('{');
  cursor.skip(whitespace);
  if (cursor.eat('}')) return result;
  do {
    cursor.skip(whitespace);
    const range = cursor.string();
    const key = schema && range.end - range.start <= MAX_KEY_BYTES ? parse_bytes(cursor.fd, range) : null;
    cursor.skip(whitespace);
    cursor.expect(':');
    const selected = key !== null && Object.hasOwn(schema, key);
    const value = read_value(cursor, selected ? schema[key] : null);
    if (selected) result[key] = value;
    cursor.skip(whitespace);
    if (cursor.eat('}')) return result;
    cursor.expect(',');
  } while (true);
}

function read_array(cursor, visit, schema) {
  cursor.expect('[');
  cursor.skip(whitespace);
  if (cursor.eat(']')) return;
  do {
    const value = read_value(cursor, schema);
    visit(value);
    cursor.skip(whitespace);
    if (cursor.eat(']')) return;
    cursor.expect(',');
  } while (true);
}

function read_keyword(cursor, char) {
  const keyword = char === 't' ? 'true' : char === 'f' ? 'false' : char === 'n' ? 'null' : '';
  if (!keyword) invalid_json();
  for (const letter of keyword) cursor.expect(letter);
  return keyword === 'true' ? true : keyword === 'false' ? false : null;
}

function skip_leaf(cursor, char) {
  if (char === '"') cursor.string();
  else if (char === '-' || digit.test(char)) cursor.number();
  else read_keyword(cursor, char);
}

// Skipped subtrees retain only closing delimiters, never keys, strings, or container contents.
function skip_value(cursor) {
  const stack = [];
  for (;;) {
    cursor.skip(whitespace);
    const char = cursor.peek();
    if (char === '{' || char === '[') {
      cursor.take();
      const close = char === '{' ? '}' : ']';
      cursor.skip(whitespace);
      if (!cursor.eat(close)) {
        stack.push(close);
        if (close === '}') skip_key(cursor);
        continue;
      }
    } else skip_leaf(cursor, char);
    while (stack.length) {
      cursor.skip(whitespace);
      if (!cursor.eat(stack.at(-1))) break;
      stack.pop();
    }
    if (!stack.length) return;
    cursor.expect(',');
    if (stack.at(-1) === '}') skip_key(cursor);
  }
}

function skip_key(cursor) {
  cursor.skip(whitespace);
  cursor.string();
  cursor.skip(whitespace);
  cursor.expect(':');
}

function read_value(cursor, schema) {
  cursor.skip(whitespace);
  const char = cursor.peek();
  if (!schema) { skip_value(cursor); return undefined; }
  if (schema === CONTENT_RANGE) {
    const start = cursor.offset;
    skip_value(cursor);
    return { start, end: cursor.offset, [CONTENT_RANGE]: true };
  }
  if (char === '{') return read_object(cursor, schema === true ? {} : schema);
  if (char === '[') { skip_value(cursor); return []; }
  if (char === '"') {
    const range = cursor.string();
    return schema === STRING_RANGE ? range : read_scalar(cursor, range);
  }
  if (char === '-' || digit.test(char)) return read_scalar(cursor, cursor.number());
  return read_keyword(cursor, char);
}

const MAX_KEY_BYTES = 256;
const counter = { input_tokens: true, cached_input_tokens: true, output_tokens: true };
const limit = { used_percent: true, usedPercent: true, window_minutes: true, windowDurationMins: true, resets_at: true, resetsAt: true };
const record_fields = {
  type: true, timestamp: true, thread_id: true, turn_id: true,
  payload: {
    type: true, id: true, cwd: true, source: true, originator: true, thread_source: true, model: true, effort: true,
    service_tier: true, collaboration_mode: { settings: { reasoning_effort: true } },
    thread_settings: { service_tier: true }, role: true, content: CONTENT_RANGE,
    turn_id: true, root_turn_id: true, parent_turn_id: true, last_agent_message: STRING_RANGE,
    error: { message: true, codex_error_info: true, codexErrorInfo: true },
    info: { total_token_usage: counter, last_token_usage: counter, model_context_window: true },
    rate_limits: { primary: limit, secondary: limit, plan_type: true, planType: true },
  },
};

/** Parse small records directly. Project large records without retaining unrelated strings or array items. */
export function read_rollout_record(fd, range) {
  try {
    if (range.bytes) return JSON.parse(decoder().decode(range.bytes));
    if (range.end - range.start <= SMALL_LINE_BYTES) return parse_bytes(fd, range);
    const cursor = new JsonCursor(fd, range);
    const entry = read_value(cursor, record_fields);
    cursor.skip(whitespace);
    if (cursor.peek()) invalid_json();
    return entry;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return undefined;
    throw error;
  }
}

/** Reread a selected answer only after recovery has established the unique, matching terminator. */
export function rollout_answer(fd, value) {
  if (!value?.[STRING_RANGE]) return value;
  let text = '';
  for (const fragment of text_chunks(fd, value)) text += fragment;
  return text;
}

const escape_values = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const escapes = /\\(?:u([0-9a-fA-F]{4})|(.))/g;

/** Decode one already validated JSON string in bounded slices, keeping split escapes and UTF-8 intact. */
function* text_chunks(fd, { start, end }) {
  const utf8 = decoder(), buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let carry = '';
  for (let pos = start + 1; pos < end - 1;) {
    const bytes = read_bytes(fd, buffer, pos, Math.min(buffer.length, end - 1 - pos));
    pos += bytes.length;
    const text = carry + utf8.decode(bytes, { stream: pos < end - 1 });
    escapes.lastIndex = 0;
    let offset = 0;
    for (let match; (match = escapes.exec(text));) {
      if (match[2] === 'u' && pos < end - 1) break;
      if (match.index > offset) yield text.slice(offset, match.index);
      yield match[1] ? String.fromCharCode(parseInt(match[1], 16)) : escape_values[match[2]] ?? match[2];
      offset = escapes.lastIndex;
    }
    const pending = text.indexOf('\\', offset);
    if (pending < 0) { if (offset < text.length) yield text.slice(offset); carry = ''; }
    else {
      if (pending > offset) yield text.slice(offset, pending);
      carry = text.slice(pending);
    }
  }
}

function content_parts(fd, range, types, on_text, allow_string = false) {
  const cursor = new JsonCursor(fd, range);
  if (cursor.peek() === '"') {
    if (allow_string) on_text(cursor.string());
    return;
  }
  if (cursor.peek() !== '[') return;
  let joined = false;
  read_array(cursor, part => {
    if (!types.includes(part?.type)) return;
    if (joined) on_text('\n');
    joined = true;
    if (part.text?.[STRING_RANGE]) on_text(part.text);
    else if (part.text) on_text(String(part.text));
  }, { type: true, text: STRING_RANGE });
}

function feed_text(fd, part, consume) {
  if (typeof part === 'string') consume(part);
  else for (const fragment of text_chunks(fd, part)) consume(fragment);
}

const is_string = value => typeof value === 'string' || Boolean(value?.[STRING_RANGE]);

const user_types = ['text', 'input_text'];

/** Match decoded user content continuously across read chunks and original part separators. */
export function rollout_marked(fd, content, markers) {
  if (!content?.[CONTENT_RANGE]) return marked(prompt_text(content), markers);
  if (!markers.length) return false;
  const overlap = Math.max(...markers.map(marker => marker.length)) - 1;
  let tail = '', found = markers.includes('');
  content_parts(fd, content, user_types, part => {
    if (!found) feed_text(fd, part, fragment => {
      if (found) return;
      const contiguous = tail + fragment;
      found = marked(contiguous, markers);
      tail = overlap > 0 ? contiguous.slice(-overlap) : '';
    });
  }, true);
  return found;
}

const preview_types = [...user_types, 'output_text'];
const REMINDER_OPEN = '<system-reminder>';
const REMINDER_CLOSE = '</system-reminder>';
const AGENTS_PREFIX = '# AGENTS.md instructions';
const PREVIEW_PROBE = PREVIEW_TEXT_LIMIT + 1;
const TITLE_PROBE = SESSION_TITLE_LIMIT + 1;

function append_preview(state, text) {
  if (!state.started) text = text.trimStart();
  if (!text) return;
  state.started = true;
  if (state.tag === undefined) state.tag = text[0] === '<' ? 'open' : false;
  if (state.tag === 'open' || state.tag === 'first' || state.tag === 'name') update_tag(state, text);
  if (state.preview.length < PREVIEW_PROBE) state.preview += text.slice(0, PREVIEW_PROBE - state.preview.length);
  if (state.preview.length < PREVIEW_PROBE || state.length <= PREVIEW_PROBE) {
    const length = text.trimEnd().length;
    if (length) state.end = state.length + length;
  } else if (state.end <= PREVIEW_PROBE && /\S/.test(text)) state.end = PREVIEW_PROBE + 1;
  state.length += text.length;
  if (state.title.length < TITLE_PROBE && /\S/.test(text)) {
    const folded = text.trim().replace(/\s+/g, ' ');
    const gap = state.title && (state.gap || /^\s/.test(text)) ? ' ' : '';
    state.title += (gap + folded).slice(0, TITLE_PROBE - state.title.length);
    state.gap = /\s$/.test(text);
  } else if (/\s$/.test(text)) state.gap = true;
}

function update_tag(state, text) {
  if (state.tag === 'open') {
    text = text.slice(1);
    if (!text) { state.tag = 'first'; return; }
    state.tag = 'first';
  }
  if (state.tag === 'first') {
    if (!/^[A-Za-z_-]/.test(text)) { state.tag = false; return; }
    state.tag = 'name';
  }
  const end = /[^A-Za-z_-]/.exec(text);
  if (end) state.tag = end[0] === '>';
}

function preview_state() { return { preview: '', title: '', length: 0, end: 0 }; }

// Keep only a possible delimiter suffix. Keep a bounded alternate preview of an unmatched opening tag.
function strip_reminders(consume) {
  let carry = '', pending = null;
  const feed = (state, fragment) => { if (fragment) append_preview(state, fragment); };
  return {
    write(fragment) {
      let text = carry + fragment;
      while (text) {
        const delimiter = pending ? REMINDER_CLOSE : REMINDER_OPEN;
        const found = text.indexOf(delimiter);
        if (found >= 0) {
          if (pending) pending = null;
          else {
            feed(consume, text.slice(0, found));
            pending = { ...consume };
            feed(pending, delimiter);
          }
          text = text.slice(found + delimiter.length);
          continue;
        }
        let suffix = Math.min(text.length, delimiter.length - 1);
        while (suffix && !delimiter.startsWith(text.slice(-suffix))) suffix--;
        feed(pending || consume, text.slice(0, text.length - suffix));
        carry = suffix ? text.slice(-suffix) : '';
        return;
      }
      carry = '';
    },
    finish() {
      feed(pending || consume, carry);
      return pending || consume;
    },
  };
}

/** Capture message and title probes after the same cleanup applied to normal-length user messages. */
export function rollout_message(fd, entry, title = false) {
  const payload = entry?.payload;
  if (entry?.type !== 'response_item' || payload?.type !== 'message' || !['user', 'assistant'].includes(payload.role)) return null;
  if (!payload.content?.[CONTENT_RANGE]) {
    const parts = Array.isArray(payload.content) ? payload.content : [];
    const raw = parts.filter(part => preview_types.includes(part?.type)).map(part => part.text || '').join('\n').trim();
    const text = payload.role === 'assistant' ? raw : raw.startsWith(AGENTS_PREFIX) ? '' : typed_prompt(raw);
    return text ? { role: payload.role, text: title ? text : text.slice(0, PREVIEW_PROBE), at: entry.timestamp || '' } : null;
  }
  const raw = preview_state(), cleaned = preview_state();
  const reminders = payload.role === 'user' ? strip_reminders(cleaned) : null;
  content_parts(fd, payload.content, preview_types, part => feed_text(fd, part, fragment => {
    append_preview(raw, fragment);
    reminders?.write(fragment);
  }));
  const state = reminders?.finish() || raw;
  if (reminders && (raw.preview.startsWith(AGENTS_PREFIX) || state.tag === true)) return null;
  const text = title ? state.title : state.preview.slice(0, state.end);
  return text ? { role: payload.role, text, at: entry.timestamp || '' } : null;
}


/** Return the first metadata and, if needed, the first user title without reading the tail. */
export function describe_rollout(file, names) {
  return with_rollout(file, ({ fd, size }) => {
    let meta, title;
    for (const range of rollout_ranges({ fd, size })) {
      const entry = read_rollout_record(fd, range);
      if (!meta && entry?.type === 'session_meta') {
        meta = entry.payload;
        if (!meta?.id || (meta.thread_source && meta.thread_source !== 'user')) return null;
        if (names.has(meta.id)) return { id: meta.id, cwd: meta.cwd, title: names.get(meta.id) };
      }
      if (!title && entry?.payload?.role === 'user') title = rollout_message(fd, entry, true)?.text;
      if (meta && title) break;
    }
    return meta ? { id: meta.id, cwd: meta.cwd, title } : null;
  });
}

/** Read up to one extra message, so a 40-message preview can distinguish a complete history from a truncated one. */
export function preview_rollout(file) {
  return with_rollout(file, ({ fd, size }) => {
    const messages = [];
    for (const range of rollout_ranges({ fd, size }, { reverse: true })) {
      const message = rollout_message(fd, read_rollout_record(fd, range));
      if (message) messages.push(message);
      if (messages.length > PREVIEW_MESSAGES) break;
    }
    return messages.reverse();
  });
}

/** Find the first real user prompt that identifies a turn to cut, keeping turn order for the fork RPC. */
export function scan_turns(file, markers) {
  return with_rollout(file, ({ fd, size }) => {
    const turns = [];
    let cut = -1;
    for (const range of rollout_ranges({ fd, size })) {
      const entry = read_rollout_record(fd, range);
      const payload = entry?.payload;
      if (entry?.type === 'event_msg' && payload?.type === 'task_started' && payload.turn_id) turns.push(payload.turn_id);
      else if (cut < 0 && turns.length && entry?.type === 'response_item' && payload?.type === 'message' && payload.role === 'user'
        && rollout_marked(fd, payload.content, markers)) cut = turns.length - 1;
    }
    return { turns, cut };
  });
}

/** Inspect only the first line. A null probe means the full line must be read off the main thread. */
export function rollout_desktop(file, probe = false) {
  return with_rollout(file, snapshot => {
    const { fd, size } = snapshot;
    if (probe && size > CHUNK_BYTES && !read_bytes(fd, Buffer.allocUnsafe(CHUNK_BYTES), 0).includes(LF)) return null;
    const range = rollout_ranges(snapshot).next().value;
    if (!range || range.start !== 0) return false;
    const entry = read_rollout_record(fd, range);
    return entry?.type === 'session_meta' && entry.payload?.originator === 'Codex Desktop';
  });
}

const unknown = { status: 'unknown', exact: false };
const is_end = type => type === 'task_complete' || type === 'turn_aborted';

function turn_outcome(fd, event) {
  if (event.type === 'turn_aborted') return { status: 'interrupted', exact: true };
  if (event.error != null) {
    const error = event.error;
    return typeof error === 'object' && !Array.isArray(error)
      && [error.message, error.codex_error_info, error.codexErrorInfo].some(is_string)
      ? { status: 'failed', exact: true } : unknown;
  }
  const text = rollout_answer(fd, event.last_agent_message);
  return text == null || typeof text === 'string' ? { status: 'completed', exact: true, text: text || '' } : unknown;
}

function blank_line(fd, range) {
  const cursor = new JsonCursor(fd, range);
  try {
    cursor.skip(whitespace);
    return !cursor.peek();
  } catch { return false; }
}

/** Prove a unique, ordered root turn in the matching thread before rereading any large answer. */
export function scan_recovery(file, { thread_id, turn_id }) {
  return with_rollout(file, ({ fd, size }) => {
    let meta_seen = false, started = false, ended, seen = false, blank = false;
    for (const range of rollout_ranges({ fd, size }, { empty: true })) {
      const entry = read_rollout_record(fd, range);
      if (entry === undefined && blank_line(fd, range)) { blank ||= seen; continue; }
      if (blank) return unknown;
      if (entry === undefined || entry === null) return unknown;
      seen = true;
      const event = entry.payload;
      if (!meta_seen && entry.type === 'session_meta') {
        if (event?.id !== thread_id || (typeof event.source === 'object' && !is_string(event.source))) return unknown;
        meta_seen = true;
      }
      if (entry.type !== 'event_msg' || event?.turn_id !== turn_id) continue;
      if (event.type !== 'task_started' && !is_end(event.type)) continue;
      if (event.root_turn_id !== turn_id || event.parent_turn_id) return unknown;
      if (event.type === 'task_started') {
        if (started) return unknown;
        started = true;
      } else {
        if (!started || ended) return unknown;
        ended = event;
      }
    }
    return meta_seen && ended ? turn_outcome(fd, ended) : unknown;
  });
}

function usage_turn_id(log_path, id) {
  if (!log_path) return null;
  try {
    return with_rollout(log_path, ({ fd, size }) => {
      for (const range of rollout_ranges({ fd, size })) {
        const entry = read_rollout_record(fd, range);
        if (['codiscuss.turn', 'codiscuss.entry'].includes(entry?.type) && entry.thread_id === id && entry.turn_id) return entry.turn_id;
      }
      return null;
    });
  } catch { return null; }
}

/** Normalize Codex account quota from a rollout event or a live app-server response. */
export function codex_limits(limits, reset_credits) {
  const windows = [];
  for (const item of [limits?.primary, limits?.secondary]) {
    const percent = item?.used_percent ?? item?.usedPercent;
    if (!Number.isFinite(percent)) continue;
    const minutes = item.window_minutes ?? item.windowDurationMins;
    const kind = minutes === 300 ? 'five_hour' : minutes === 10080 ? 'seven_day' : 'other';
    windows.push({ kind, minutes, used: percent / 100, resets_at: item.resets_at ?? item.resetsAt });
  }
  return windows.length ? { windows, plan: limits.planType ?? limits.plan_type,
    ...(reset_credits && { reset_credits: { available: reset_credits.availableCount } }) } : null;
}

function turn_delta({ first, first_call, end, before }, at_head) {
  if (!end || (!before && (!at_head || !first_call))) return null;
  const delta = key => before ? (end[key] || 0) - (before[key] || 0)
    : (end[key] || 0) - (first[key] || 0) + (first_call[key] || 0);
  const cache_read = delta('cached_input_tokens');
  const input = delta('input_tokens') - cache_read;
  const output = delta('output_tokens');
  return Math.min(input, cache_read, output) >= 0 ? { input, cache_read, cache_write: 0, output } : null;
}

function collect_turn(state, event, turn_id) {
  const usage = event.type === 'token_count' ? event.info?.total_token_usage : null;
  const total = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null;
  if (state.started) {
    if (total) state.before ||= total;
    return;
  }
  if (event.type === 'task_started' && event.turn_id === turn_id) state.started = true;
  else if (event.type === 'task_started' || is_end(event.type)) {
    state.first = state.first_call = state.end = null;
  } else if (total) {
    state.first = total;
    state.first_call = event.info.last_token_usage;
    state.end ||= state.first;
  }
}

function read_settings(fd, payload) {
  const effort = rollout_answer(fd, payload.effort || payload.collaboration_mode?.settings?.reasoning_effort || '');
  return { model: rollout_answer(fd, payload.model), effort: String(effort),
    ...(is_string(payload.service_tier) ? { service_tier: rollout_answer(fd, payload.service_tier) } : {}) };
}

function finish_observation(fd, state, at_head) {
  const { thread_settings, latest, turn } = state;
  let { settings } = state;
  if (settings && settings.service_tier === undefined && is_string(thread_settings?.service_tier)) {
    settings = { ...settings, service_tier: rollout_answer(fd, thread_settings.service_tier), service_tier_source: 'thread' };
  }
  const usage = latest ? {
    context: { used: latest.info?.last_token_usage?.input_tokens, window: latest.info?.model_context_window },
    account: codex_limits(latest.rate_limits), turn: turn.started ? turn_delta(turn, at_head) : null,
  } : null;
  return { settings, usage };
}

/** Find settings, most recent account/context and optional execution delta in one reverse scan. */
export function scan_observation(file, { include_usage = false, log_path, session_id, include_settings = true } = {}) {
  const turn_id = include_usage && usage_turn_id(log_path, session_id);
  return with_rollout(file, ({ fd, size }) => {
    let settings = null, thread_settings, latest = null;
    const turn = {};
    for (const range of rollout_ranges({ fd, size }, { reverse: true })) {
      const entry = read_rollout_record(fd, range);
      const event = entry?.payload;
      if (include_settings && !settings && entry?.type === 'turn_context' && is_string(event?.model)) settings = read_settings(fd, event);
      if (entry?.type === 'event_msg' && event) {
        if (include_settings && thread_settings === undefined && event.type === 'thread_settings_applied') thread_settings = event.thread_settings || {};
        if (include_usage && !latest && event.type === 'token_count') latest = event;
        if (turn_id && !turn.before) collect_turn(turn, event, turn_id);
      }
      if ((!include_settings || (settings && (settings.service_tier !== undefined || thread_settings !== undefined)))
        && (!include_usage || (latest && (!turn_id || (turn.started && (!turn.end || turn.before)))))) {
        return finish_observation(fd, { settings, thread_settings, latest, turn }, range.offset === 0);
      }
    }
    return finish_observation(fd, { settings, thread_settings, latest, turn }, true);
  });
}
