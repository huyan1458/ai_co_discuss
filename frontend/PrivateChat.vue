<script setup>
import { format_datetime, format_clock_time, calendar_day, compact_datetime, display_timezone } from "./timezone.js";
import { t } from './i18n.js';
/**
 * Private chat, shown as a terminal session with one room member, laid out as the CLIs print it: `>` for what the owner
 * said (in the room or here), `●` for the member's remarks and each tool step, `⎿` under a step for its first output
 * lines (a long one folds to `… +N 行`, opened by a click), all in one flowing stream with no per-answer folding. The
 * owner's lines and replies are kept by the website (owner only); the room tasks the same session ran come from the
 * room; each turn's steps are read from this computer's own log and refreshed on writes. Keys follow a local CLI: Enter sends, Shift+Enter breaks
 * the line, ↑/↓ recall earlier lines, Esc pauses a room task (its turn goes on with the next line) or stops a chat
 * line. On phones and tablets, as in the message composer, the return key breaks the line and the send and stop
 * buttons do the rest. A line sent while the member works goes into that turn as an
 * interjection; otherwise it runs as the next turn of the member's session.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { adapter_capabilities, terminal_style } from "../runner/adapters/profiles.mjs";
import { ENTER_SENDS } from "./enter-sends.js";
import { cache_scope } from "./latest-guard.js";
import { private_chat, private_room_key, private_session } from "./private-chat.js";
import { PHASE_LABELS } from "./timeline-model.js";
import BackgroundTaskList from "./BackgroundTaskList.vue";
import ContextMeter from "./ContextMeter.vue";
import AccountQuotas from "./AccountQuotas.vue";
import WakeupText from "./WakeupText.vue";
import { background_events } from "./background-tasks.js";

const { view, bridge, act } = inject("discussion");
const can_read_wakeup_text = computed(() => Boolean(view.value.access?.can_manage && !view.value.guest && !view.value.share));
const LIVE_RECONNECT_MS = 1000;
// Turns whose steps are read at once, and how long (s) a failed read waits before it is tried again.
const READ_CONCURRENCY = 4;
const ERROR_RETRY_S = 30;
const SHOWN_EXECUTIONS = 30;
// Output lines a step shows before folding to `… +N 行`, as the CLIs do.
const OUTPUT_LINES = 3;
const PROMPT_LINES = 6;
// Match room references in plain prompts using the same boundaries as Markdown.
const MESSAGE_REF_PATTERN = /https?:\/\/[^\s<>"']+|(?<![\w&#])(?<!\[(?:图片|文件) )#(\d{1,9})(?![\w-])/gu;
const TOOL_TITLE_PREFIX = /^(?:Edit|MultiEdit|Write|NotebookEdit|WebSearch|web_search|write_file|edit_file)\s+/i;
// A step that took this long (s) shows its duration without hovering.
const SLOW_STEP_S = 10;
// Room (px) a step's time needs right of the column to sit beside it; matches --term-aside below.
const ASIDE_PX = 150;
const ACTIVE = ["dispatched", "started"];
// How each kind of step is named on its `●` line.
const terminal = computed(() => terminal_style(member.value?.adapter));
const scroll_positions = new Map();
const markdown = (text) => window.discuss_markdown.render_markdown(text, [], { message_refs: true });
// The spinner the CLI cycles while it works.
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const SPIN_MS = 120;
// scrollHeight/clientHeight round differently from scrollTop.
const BOTTOM_ROUNDING_PX = 1;
// How long (ms) after the last scroll event and the finger lifting the screen counts as still.
const SCROLL_IDLE_MS = 200;
// Space left above a turn opened from a message card, and how long it stays marked.
const JUMP_GAP_PX = 12;
const TARGET_MS = 2000;


const room = computed(() => view.value.room);
// Same order as the room page's member cards: the room's default speaking order, others after it.
const members = computed(() => {
  const rank = room.value?.speaking_order?.default || [];
  const place = (name) => rank.includes(name) ? rank.indexOf(name) : rank.length;
  return [...(room.value?.free?.members || [])].sort((left, right) => place(left.name) - place(right.name));
});
const room_key = computed(() => private_room_key(view.value));
const member = computed(() => (private_chat.room_key === room_key.value
  ? members.value.find((item) => item.name === private_chat.member) : null) || members.value[0] || null);
const jump_id = computed(() => private_chat.room_key === room_key.value ? private_chat.execution_id : null);
const member_key = computed(() => member.value ? JSON.stringify([room_key.value, member.value.id]) : "");
const composer = computed(() => private_session(member_key.value).composer);
const draft = computed({ get: () => composer.value.draft, set: (value) => { composer.value.draft = value; } });
const sending = computed(() => Boolean(composer.value.pending));
const file_picker = ref(null);
const MAX_CHAT_FILES = 10;
let history_index = -1;
const name = computed(() => member.value?.name || "");
/** Why this member cannot take a private line here, or "" when it can. */
// An external expert runs on the other computer: its session is not here, so only its room tasks and answers show.
const external = computed(() => Boolean(member.value && (member.value.access === "external" || member.value.external)));
// A MOSS group window answers here in a session of its own, after its public turn in the group (#17347).
const group_window = computed(() => room.value?.system_kind === "steward_group");
const unsupported = computed(() => !member.value ? t('房间里还没有 AI 成员')
  : external.value ? t('外部专家在对方电脑上运行，不能在这里私聊')
  : member.value.access !== "runner" ? t('这位成员是手动接入的，请在它自己的窗口里对话')
    : !adapter_capabilities(member.value.adapter).chat ? t('这位成员的接入方式看不到它的输出，暂不支持私聊窗') : "");

const chats = ref([]);
const approvals = ref([]);
const deciding = ref(new Set());
const approvals_by_chat = computed(() => {
  const by_chat = new Map();
  for (const card of approvals.value) {
    if (!by_chat.has(card.chat_id)) by_chat.set(card.chat_id, []);
    by_chat.get(card.chat_id).push(card);
  }
  return by_chat;
});
const approval_labels = computed(() => ({
  queued: t('正在提交审批决定'),
  expired: t('已自动拒绝'),
  allowed: t('已放行'),
  denied: t('已拒绝'),
  closed: t('审批已关闭'),
}));
const busy_members = ref([]);
const compact_requests = ref(new Set());
const compact_block = computed(() => {
  if (unsupported.value || !adapter_capabilities(member.value?.adapter).compact_context) return t('当前接入方式不支持压缩上下文');
  if (compact_requests.value.has(member_key.value) || chats.value.some(chat => chat.kind === "compact" && ["pending", "running"].includes(chat.status))) return t('已请求压缩上下文');
  if (running_item.value) return t('会话执行中，请等它完成');
  return "";
});
const details = ref(new Map());
// Why a turn's steps could not be read and when ({message, at}), by turn, shown in its place until a retry succeeds.
const errors = ref(new Map());
const open_output = ref(new Set());
const error = ref("");
// A touch screen has no key hint, so with no error and no context reading the hint row would be an empty band (#17364).
const hint_empty = computed(() => !error.value && !unsupported.value && !ENTER_SENDS && !member.value?.usage?.context_used);
const now = ref(Date.now() / 1000);
let timer = null;
let live_read = null;
let live_key = "";
// Whether the screen follows new output (false once the owner scrolls up to read).
let stick = true;
let serial = 0;

// The scrolling screen and its content (see "Scrolling" below).
const screen = ref(null);
const screen_width = ref(null);
const content = ref(null);
const positioning = ref("bottom");
let position_frame = 0;
// Set when output arrives while the owner reads further up, so a button can bring the screen back to it.
const unread = ref(false);
let touching = false;
let touch_point = null;
// The line at the top of the screen and its distance from the screen's top, as of the last scroll.
let anchor = null;
// The screen and stream dimensions as on_resize last saw them.
let last_height = 0;
let last_layout = "";
// The screen's scrollTop at the last scroll event, to tell the reader moving up from output arriving below.
let last_top = 0;
let anchor_frame = 0;
let anchor_pending = false;
let observer = null;
// The screen's lines in order, read again only after the content changes size, not on every scroll.
let anchor_lines = null;
// More than a screen above the newest output, when a button offers the way back.
const away = ref(false);
// Whether the screen is wide enough for steps' times to sit right of the column instead of over its text.
const aside = ref(false);
// When (performance.now()) the screen last scrolled; iOS keeps firing scroll events through momentum.
let scrolled_at = -Infinity;
let placed_top = null;
let scroll_event_pending = false;
// Step reads that arrived while the reader scrolled, applied once the screen is still (see when_still).
let deferred = [];
let still_timer = 0;
// Turns whose read waits in deferred, so a poll meanwhile does not read them again.
const waiting = new Set();
// Whether this member's turns have all been read once, so further growth is new output.
let settled = false;
// The key of the room and member currently shown.
let session_key = "";
// The turn a message card asked for: kept on the screen even when older than the last SHOWN_EXECUTIONS, and marked.
const kept_execution = ref(null);
const target = ref("");
let target_timer = null;

/** The room tasks this member ran and its chat lines, oldest first, as one session. */
const items = computed(() => {
  const executions = (room.value?.free?.executions || []).filter((item) => item.member === name.value)
    .sort((a, b) => a.id - b.id).filter((item, index, all) => index >= all.length - SHOWN_EXECUTIONS || item.id === kept_execution.value);
  return [...executions.map((execution) => ({ key: `exec-${execution.id}`, at: execution.created_at, execution })),
    ...[...chats.value, ...(composer.value.pending ? [composer.value.pending] : [])]
      .map((chat) => ({ key: `chat-${chat.id}`, at: chat.created_at, chat }))].sort((a, b) => a.at - b.at);
});
// The turns on screen, with what the owner said and the final reply: as of the last moment the screen was still (see
// when_still), so a turn added or dropped, or a room message leaving the page's window, does not move the screen
// mid-swipe. Polls and the status line use items itself.
const shown_items = ref([]);
const snapshot = () => items.value.map((item) => {
  const reply = reply_of(item);
  return { ...item, prompt: prompt_of(item), reply, tail: tail_of(item, reply) };
});
watch(() => [items.value, view.value.messages], () => when_still(() => { shown_items.value = snapshot(); }), { immediate: true });
const running = (item) => item.chat ? item.chat.status === "running" : ACTIVE.includes(item.execution.status);
const running_item = computed(() => [...items.value].reverse().find((item) => running(item) || item.chat?.status === "pending") || null);
// A room task the owner paused here: its software stopped, the task itself goes on with the owner's next line.
const paused = computed(() => Boolean(running_item.value?.execution?.paused_at));
// Esc pauses a room task (its turn in the room goes on) and stops a private chat line.
const stop_label = computed(() => running_item.value?.execution ? t('暂停') : t('打断'));
// A room task whose software cannot pause and resume has nothing to pause here: no button, and Esc says why.
const can_interrupt = computed(() => Boolean(running_item.value && !paused.value
  && (running_item.value.chat || running_item.value.execution?.capabilities?.resume)));
const status_line = computed(() => {
  const item = running_item.value;
  if (!item) return t('{value1} · 空闲', { value1: bridge.display_name(name.value) });
  if (item.chat?.status === "pending") return t('等 {value1} 空闲后处理{value2}', { value1: bridge.display_name(name.value), value2: ENTER_SENDS ? t('（esc 撤回）') : "" });
  if (paused.value) return t('已暂停，发一句补充后它接着做这次任务');
  const started = item.chat ? item.chat.updated_at : item.execution.created_at;
  const phase = item.execution && member.value?.execution?.id === item.execution.id && member.value.execution.activity
    ? t('{value1}中', { value1: PHASE_LABELS[member.value.execution.activity] || t('处理') }) : t('处理中');
  return `${phase}…（${elapsed(now.value - started)}${ENTER_SENDS ? ` · esc ${stop_label.value}` : ""}）`;
});

/** `m:ss` or `h:mm:ss`. */
function elapsed(seconds) {
  const value = Math.max(0, Math.floor(seconds));
  const pad = (part) => String(part).padStart(2, "0");
  return value >= 3600 ? `${Math.floor(value / 3600)}:${pad(Math.floor(value / 60) % 60)}:${pad(value % 60)}` : `${Math.floor(value / 60)}:${pad(value % 60)}`;
}

/**
 * Read the chat from the website and the steps of every turn not read yet. The room's tasks are already known from the
 * room, so their steps are read alongside the chat rather than after it (through the relay each read is a round trip);
 * the chat's own turns follow once the chat is in. The turn a message card opened goes first, then newest first so the
 * latest show soonest, a few at a time. The selected running turn watches its log. A hidden page catches up when shown.
 */
async function refresh() {
  clearTimeout(timer);
  live_read?.abort();
  const target = member.value, room_id = room.value?.id, current = ++serial;
  if (!target || !room_id || document.hidden) return;
  const previous = live_key;
  live_key = "";
  const read = new Set();
  const chat_read = (async () => {
    try {
      // Replaced only when something changed, so an unchanged poll renders nothing (see the v-memo on each turn).
      if (!unsupported.value || chats.value.length) {
        const { chats: next, running_members = [], approvals: next_approvals = [] } = await bridge.read_member_chat(room_id, target.id);
        if (current !== serial) return;
        busy_members.value = running_members;
        if (JSON.stringify(next_approvals) !== JSON.stringify(approvals.value)) approvals.value = next_approvals;
        if (JSON.stringify(next) !== JSON.stringify(chats.value)) chats.value = next;
        private_session(session_key).read = true;
      }
      error.value = "";
    } catch (failure) {
      if (current === serial && !private_session(session_key).read) error.value = failure.message || t('未能读取私聊');
    }
  })();
  await Promise.all([chat_read, read_due(room_id, current, read, (item) => item.execution, previous)]);
  if (current !== serial) return;
  await read_due(room_id, current, read, () => true, previous);
  if (current !== serial) return;
  settled = true;
  const active = [...items.value].reverse().find(item => running(item) && item.chat?.kind !== "compact");
  if (active) watch_output(active, room_id, current);
}

/** Keep one log watch open for the selected running turn. */
async function watch_output(item, room_id, current) {
  const controller = new AbortController();
  live_read = controller;
  live_key = item.key;
  let revision = details.value.get(item.key)?.revision ?? "";
  while (serial === current && !controller.signal.aborted) {
    try {
      const next = await bridge.read_execution_details(room_id, item.execution?.id, {
        chat_id: item.chat?.id, revision, wait: true, signal: controller.signal,
      });
      if (controller.signal.aborted || serial !== current) return;
      if (typeof next.revision !== "string") throw new Error("Missing log revision");
      revision = next.revision;
      if (!next.unchanged) when_still(() => { details.value = new Map(details.value).set(item.key, next); });
    } catch {
      if (!controller.signal.aborted && current === serial) timer = setTimeout(refresh, LIVE_RECONNECT_MS);
      return;
    }
  }
}
/** Read the steps of the turns `pick` chooses that are due and not yet `read` this round, a few at a time. */
async function read_due(room_id, current, read, pick, previous) {
  const retry_after = Date.now() / 1000 - ERROR_RETRY_S;
  const due = (item) => pick(item) && item.chat?.kind !== "compact" && !read.has(item.key)
    && (item.key === previous || running(item) || (!details.value.has(item.key) && !waiting.has(item.key) && !(errors.value.get(item.key)?.at > retry_after)));
  const queue = [...items.value].reverse().filter(due);
  const first = (item) => Number(item.execution?.id === kept_execution.value);
  queue.sort((a, b) => first(b) - first(a));
  queue.forEach((item) => read.add(item.key));
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, async () => {
    while (queue.length && current === serial) await read_steps(queue.shift(), room_id, current);
  }));
}
/** Read one turn's steps; kept only when they changed, and a failure is shown in its place until a retry succeeds. */
async function read_steps(item, room_id, current) {
  try {
    const result = await bridge.read_execution_details(room_id, item.execution?.id, item.chat ? { chat_id: item.chat.id } : {});
    if (current !== serial) return;
    waiting.add(item.key);
    when_still(() => {
      waiting.delete(item.key);
      if (JSON.stringify(result) !== JSON.stringify(details.value.get(item.key))) details.value = new Map(details.value).set(item.key, result);
      if (errors.value.has(item.key)) {
        const next = new Map(errors.value);
        next.delete(item.key);
        errors.value = next;
      }
    });
  } catch (failure) {
    if (current !== serial || details.value.has(item.key)) return;
    when_still(() => { errors.value = new Map(errors.value).set(item.key, { message: failure.message || t('未能读取过程'), at: Date.now() / 1000 }); });
  }
}
/**
 * Apply a change to what the screen shows (a step read, the list of turns) once the screen is still. Content changing
 * above the reader makes on_resize write scrollTop to keep the top line in place, and iOS Safari drops a swipe or its
 * momentum on such a write, so the screen jerks and flickers. A change meant for another member (switched away
 * meanwhile) is dropped; that member's page is set up afresh.
 */
function when_still(change) {
  const key = session_key;
  deferred.push(() => { if (key === session_key) change(); });
  apply_when_still();
}
function apply_when_still() {
  clearTimeout(still_timer);
  still_timer = 0;
  const wait = scroll_idle_remaining();
  if (wait > 0) {
    still_timer = setTimeout(apply_when_still, wait);
    return;
  }
  if (anchor_pending) remember_anchor();
  const changes = deferred;
  deferred = [];
  changes.forEach((change) => change());
}

function scroll_idle_remaining() {
  return touching ? SCROLL_IDLE_MS : scrolled_at + SCROLL_IDLE_MS - performance.now();
}
function on_visibility() {
  if (document.hidden) live_read?.abort();
  else refresh();
}
document.addEventListener("visibilitychange", on_visibility);
// A string key: the room object is replaced on every refresh, and only another room or member starts the page over.
watch(member_key, (key) => {
  if (session_key && screen.value) scroll_positions.set(session_key, remember_position());
  save_session();
  session_key = key;
  const saved = private_session(key);
  chats.value = saved.chats; approvals.value = saved.approvals; details.value = saved.details; errors.value = new Map();
  error.value = ""; deferred = []; history_index = -1;
  kept_execution.value = jump_id.value;
  open_output.value = saved.open_output; anchor = null; anchor_lines = null; unread.value = false; settled = saved.read; waiting.clear(); shown_items.value = snapshot();
  const position = scroll_positions.get(key);
  last_height = last_top = 0;
  last_layout = "";
  scrolled_at = -Infinity;
  touching = anchor_pending = scroll_event_pending = false;
  touch_point = placed_top = null;
  stick = !position || position.stick;
  positioning.value = stick ? "bottom" : "reading";
  cancelAnimationFrame(position_frame);
  nextTick(() => { if (session_key === key && screen.value) restore_position(position); });
  refresh();
}, { immediate: true });
watch(room, (next, previous) => {
  if (next?.id === previous?.id && member_key.value === session_key) refresh();
});
const clock = setInterval(() => { now.value = Date.now() / 1000; }, 1000);
const frame = ref(0);
const spinner = setInterval(() => { if (running_item.value) frame.value = (frame.value + 1) % SPINNER.length; }, SPIN_MS);
// Leaving the page keeps what it showed, so coming back starts from there instead of empty while the reads catch up.
onBeforeUnmount(() => { save_session(); session_key = ""; serial++; live_read?.abort(); clearTimeout(timer); clearInterval(clock); clearInterval(spinner); document.removeEventListener("visibilitychange", on_visibility); });

/** A room message's text as the page already holds it (the message stream keeps the room's recent messages). */
function room_text(id) {
  return id ? view.value.messages?.find((message) => message.id === id)?.text || "" : "";
}
/** What the owner said to start a turn: a chat line, or the room message the task answered. */
function prompt_of(item) {
  if (item.chat?.kind === "compact") return t('压缩上下文');
  return item.chat ? item.chat.text : room_text(item.execution.request_message_id) || (item.execution.request_message_id ? t('（房间消息 #{value1}）', { value1: item.execution.request_message_id }) : "");
}
/** Fold long owner input while keeping room references usable. */
function displayed_prompt(item) {
  const lines = item.prompt.split(/\r?\n/);
  const expanded = open_output.value.has(item.key);
  const text = expanded ? item.prompt : lines.slice(0, PROMPT_LINES).join("\n");
  const parts = [];
  let offset = 0;
  for (const match of text.matchAll(MESSAGE_REF_PATTERN)) {
    parts.push({ text: text.slice(offset, match.index) }, { text: match[0], id: match[1] });
    offset = match.index + match[0].length;
  }
  parts.push({ text: text.slice(offset) });
  return { parts, folded: lines.length > PROMPT_LINES, expanded };
}

/** The member's final words for a turn: the chat reply, or its answer in the room. */
function reply_of(item) {
  return item.chat ? item.chat.reply : room_text(item.execution.answer_id);
}
/**
 * What closes a turn after its steps: the event lines its background work left (started, ended; background-tasks.js)
 * and its reply, in time order, so work that ended after the member answered shows under the answer. A line is
 * `{key, reply: true}` for the reply, else an event.
 */
function tail_of(item, reply) {
  const events = item.execution ? background_events(item.execution.background_tasks) : [];
  const replied = item.execution && reply ? to_date(view.value.messages?.find((message) => message.id === item.execution.answer_id)?.created_at)?.getTime() ?? Infinity : Infinity;
  return [...events.filter((event) => event.at <= replied), ...(reply ? [{ key: "reply", reply: true }] : []), ...events.filter((event) => event.at > replied)];
}
/** A timestamp as a Date: the chat and executions give seconds, room messages an ISO string. */
function to_date(value) {
  if (!value) return null;
  return new Date(typeof value === "number" ? value * 1000 : value);
}
/** `14:32` today, `11-05 14:32` on another day. */
function short_time(date) {
  return calendar_day(date) === calendar_day(Date.now()) ? format_clock_time(date, { hour: "2-digit", minute: "2-digit" }) : compact_datetime(date);
}
/** The turn's header: when it was sent, where it came from, and when the reply came. */
function turn_meta(item) {
  const sent = to_date(item.at);
  const replied = item.chat ? (item.chat.reply ? to_date(item.chat.updated_at) : null)
    : to_date(view.value.messages?.find((message) => message.id === item.execution.answer_id)?.created_at);
  return { source: item.chat ? t('私聊') : t('房间任务 #{value1}', { value1: item.execution.id }),
    sent: sent ? short_time(sent) : "", sent_title: sent ? format_datetime(sent) : "",
    replied: replied ? short_time(replied) : "", replied_title: replied ? format_datetime(replied) : "" };
}
/** A turn's steps, without a remark that repeats its final reply. */
function steps_of(item) {
  const reply = item.reply?.trim();
  return (details.value.get(item.key)?.entries || []).filter((entry) => !(reply && entry.kind === "message" && entry.body?.trim() === reply));
}
/** The `●` line of a tool step as the CLIs print it, a bold name then its subject in brackets: Bash(…), Update(…). */
function step_line(entry) {
  const title = String(entry.title || "");
  const [first, ...rest] = title.split(" ");
  const tool = entry.tool || terminal.value[entry.kind] || first;
  const subject = entry.tool ? title : entry.kind === "command" ? title
    : terminal.value[entry.kind] ? title.replace(TOOL_TITLE_PREFIX, "") : rest.join(" ");
  const unwrapped = subject.replace(/^["']?(?:[^"'\r\n]*[\\/])?(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?["']?\s+(?:-[\w-]+\s+)*(?:-command|-c|-lc|\/c)\s+/i, "");
  const lines = unwrapped.trim().split(/\r?\n/);
  const compact = lines[0].replace(/^(["']?)(?:[A-Za-z]:[\\/]|\/)(?:[^\s"']+[\\/])+/, "$1");
  return { tool, subject, compact: compact + (lines.length > 1 ? "…" : "") };
}
/**
 * A step's time, when its software logs one: the clock time it started, shown only on hover, and how long it took,
 * shown all the time once it took SLOW_STEP_S or more (the step worth noticing) and otherwise only on hover.
 */
function step_time(entry) {
  const started = entry.at ? new Date(entry.at) : null;
  if (!started || Number.isNaN(started.getTime())) return null;
  const seconds = entry.ended_at ? Math.max(0, (new Date(entry.ended_at) - started) / 1000) : null;
  const took = seconds == null ? "" : seconds < 60 ? `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s` : elapsed(seconds);
  return { clock: format_clock_time(started, { hour: "2-digit", minute: "2-digit", second: "2-digit" }), title: format_datetime(started),
    took, slow: seconds != null && seconds >= SLOW_STEP_S };
}
/** A diff line's tint: added or removed, as the CLI colours an edit. */
function diff_tone(entry, line) {
  if (entry.kind !== "edit") return "";
  if (/^\+(?!\+\+)/.test(line)) return "is-added";
  return /^-(?!--)/.test(line) ? "is-removed" : "";
}
/** A step's output lines with their tint: the first few, or all of them once opened. */
function output_of(item, entry) {
  const lines = String(entry.body || "").replace(/\s+$/, "").split(/\r?\n/);
  const all = open_output.value.has(`${item.key}/${entry.id ?? entry.title}`);
  const shown = all ? lines : lines.slice(0, OUTPUT_LINES);
  return { all, lines: shown.map((text) => ({ text, tone: diff_tone(entry, text) })), hidden: all ? 0 : Math.max(0, lines.length - OUTPUT_LINES) };
}
/** Unfold a step's output in place: the screen stays where it is, even at the bottom. */
function toggle(key) {
  stick = false;
  const next = new Set(open_output.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  open_output.value = next;
}
/** What happened to a chat line, when it is not simply answered. */
function chat_note(chat) {
  if (chat.kind === "compact" && chat.status === "answered") return t('上下文已压缩');
  if (chat.status === "interjected") {
    if (chat.execution_id == null) return chat.confirmed ? t('软件已收到') : t('已向当前私聊发送插话，软件接收情况未确认');
    const state = { pending: t('待送达'), delivered: chat.confirmed ? t('软件已收到') : t('已发出，软件接收情况未确认'), failed: t('未送达') }[chat.interjection] || t('已发出');
    return t('作为插话进入房间任务 #{value1}：{value2}{value3}', { value1: chat.execution_id, value2: state, value3: chat.reason ? `，${chat.reason}` : "" });
  }
  if (chat.status === "sending") return t('发送中…');
  if (chat.status === "pending") return chat.attachments?.length ? t('等成员空闲后发送') : t('排队中，等它空闲后处理');
  if (chat.status === "stopped") return t('已撤回');
  if (chat.status === "failed") return chat.reason || t('未完成');
  return "";
}

/*
 * Scrolling. The stream changes on its own all the time: each poll re-reads the running turn, older turns' steps arrive
 * one by one, the oldest turn drops off the top, a room message leaves the page's window. So the screen reacts only to
 * a real change of the rendered height (a ResizeObserver), not to every poll: following, it goes to the bottom; reading
 * further up, it keeps the line at the top of the screen where it was (done here, as Safari has no scroll anchoring).
 * It does not follow while a finger is on the screen, and a wheel turned up stops following at once.
 */
function distance_to_bottom(element) {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}
/** Show the way back once the reader is more than a screen above the newest output. */
function update_away() {
  const element = screen.value;
  if (element) away.value = distance_to_bottom(element) > element.clientHeight;
}
/** Keep fractional layout changes visible even when scrollHeight and clientHeight round to the same values. */
function screen_layout(element) {
  const viewport = element.getBoundingClientRect(), stream = content.value.getBoundingClientRect();
  return `${viewport.width}/${viewport.height}/${stream.width}/${stream.height}`;
}
/**
 * Remember the first visible line and its turn, keeping any offset the browser could not represent after a restore.
 * Do not record while a size change waits for on_resize, or the displaced line becomes the new baseline.
 */
function remember_anchor(remainder = 0) {
  anchor_pending = false;
  const element = screen.value;
  if (!element || !content.value || element.scrollHeight !== last_height || screen_layout(element) !== last_layout) return;
  const top = element.getBoundingClientRect().top;
  const lines = anchor_lines ||= content.value.querySelectorAll(".term-welcome, .term-turn > *");
  let low = 0, high = lines.length - 1, found = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (lines[middle].getBoundingClientRect().bottom > top) { found = lines[middle]; high = middle - 1; } else low = middle + 1;
  }
  if (!found) { anchor = null; return; }
  const rect = found.getBoundingClientRect();
  const turn = found.closest(".term-turn[data-key]");
  anchor = {
    line: found, top: rect.top - top - remainder, height: rect.height, width: rect.width, scroll_top: element.scrollTop,
    turn: turn ? { key: turn.dataset.key, top: turn.getBoundingClientRect().top - top - remainder } : null,
  };
}
function on_scroll() {
  if (placed_top === null) scrolled_at = performance.now();
  scroll_event_pending = true;
  anchor_frame ||= requestAnimationFrame(update_scroll_position);
}
/** Read the scroll geometry once per frame, outside the native scroll event. */
function update_scroll_position() {
  anchor_frame = 0;
  const element = screen.value;
  if (!element) return;
  const top = element.scrollTop, height = element.clientHeight;
  const distance = element.scrollHeight - top - height;
  if (scroll_event_pending && top !== placed_top) {
    if (placed_top !== null) scrolled_at = performance.now();
    // Resize frames and programmatic placements cannot re-enable following.
    if (top < last_top && distance > BOTTOM_ROUNDING_PX) stick = false;
    else if (top > last_top && distance <= BOTTOM_ROUNDING_PX) stick = true;
  }
  if (scroll_event_pending) placed_top = null;
  scroll_event_pending = false;
  last_top = top;
  if (stick) unread.value = false;
  away.value = distance > height;
  // Output is deferred during scrolling. Measure its anchor once, before applying the next change.
  if (anchor?.scroll_top !== top) {
    anchor_pending = true;
    if (!still_timer) apply_when_still();
  }
}
/** A finger on the screen only holds updates if the reader has left the bottom. */
function on_touch_start(event) {
  touching = !stick;
  touch_point = event.touches.length === 1 ? event.touches[0] : null;
}
function on_touch_move(event) {
  if (!touch_point || event.touches.length !== 1) return;
  const next = event.touches[0];
  const delta = touch_point.clientY - next.clientY;
  const horizontal = touch_point.clientX - next.clientX;
  touch_point = next;
  if (!delta || Math.abs(horizontal) >= Math.abs(delta)) return;
  if (scroll_has_inner_target(event.target, screen.value, delta)) {
    touching = true;
    return;
  }
  if (delta > 0 && stick) {
    event.preventDefault();
    touching = false;
    if (still_timer) apply_when_still();
    return;
  }
  touching = true;
  if (delta < 0) stick = false;
  scrolled_at = performance.now();
}
function on_touch_end() {
  touching = false;
  touch_point = null;
}
/** Whether the input can scroll nested output without moving the transcript. */
function scroll_has_inner_target(target, screen, delta) {
  for (let node = target; node && node !== screen; node = node.parentElement) {
    const remaining = delta > 0 ? distance_to_bottom(node) : node.scrollTop;
    if (remaining > BOTTOM_ROUNDING_PX && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return true;
  }
  return false;
}
/** Consume an exhausted downward wheel so its native animation cannot race the live bottom placement. */
function on_wheel(event) {
  const element = screen.value;
  if (event.deltaY > Math.abs(event.deltaX || 0) && stick && element) {
    if (!scroll_has_inner_target(event.target, element, event.deltaY)) event.preventDefault();
    return;
  }
  scrolled_at = performance.now();
  if (event.deltaY < 0) stick = false;
}
/** Measure the anchor's drift, using the turn if the recorded row was replaced by loaded steps. */
function anchor_shift(element, max_top) {
  if (!anchor) return 0;
  const viewport_top = element.getBoundingClientRect().top;
  // Exclude any scroll the browser already clamped after the range shrank.
  const scrolled = element.scrollTop - Math.min(anchor.scroll_top, max_top);
  if (element.contains(anchor.line)) {
    const rect = anchor.line.getBoundingClientRect();
    const offset = anchor.top - scrolled;
    const rewrapped = rect.width !== anchor.width && anchor.line.matches(".term-line, .term-block");
    const inside = offset < 0 && -offset < anchor.height;
    const expected = rewrapped && inside ? offset / anchor.height * rect.height : offset;
    return rect.top - viewport_top - expected;
  }
  if (!anchor.turn) return 0;
  const turn = content.value.querySelector(`.term-turn[data-key="${CSS.escape(anchor.turn.key)}"]`);
  return turn ? turn.getBoundingClientRect().top - viewport_top - anchor.turn.top + scrolled : 0;
}
/** The rendered height changed: follow to the bottom, or keep the reader's line in place. */
function on_resize() {
  const element = screen.value;
  if (!element || !content.value || !element.clientHeight) return;
  screen_width.value = element.clientWidth;
  const pad = parseFloat(getComputedStyle(content.value).paddingRight) || 0;
  const free = element.getBoundingClientRect().left + element.clientWidth - content.value.getBoundingClientRect().right + pad;
  aside.value = free >= ASIDE_PX;
  anchor_lines = null;
  const grew = element.scrollHeight > last_height;
  last_height = element.scrollHeight;
  last_layout = screen_layout(element);
  let remainder = 0;
  if (scroll_idle_remaining() > 0) {
    // Intrinsic sizes can change during a gesture even with Vue updates deferred.
    // Let the scheduled frame read the position and refresh the anchor only once idle.
    anchor_pending = true;
    anchor_frame ||= requestAnimationFrame(update_scroll_position);
    if (stick && distance_to_bottom(element) > 0) when_still(() => {
      if (stick && distance_to_bottom(element) > 0) follow_bottom(element);
    });
    else if (!still_timer) apply_when_still();
    return;
  } else if (stick) {
    if (distance_to_bottom(element) > 0) follow_bottom(element);
  } else {
    const max_top = Math.max(0, element.scrollHeight - element.clientHeight);
    const shift = anchor_shift(element, max_top);
    if (shift) {
      const target = element.scrollTop + shift;
      place_scroll(element, target);
      // Retain an in-range fraction even if the browser rounds it to zero, but not an out-of-range target.
      if (target > 0 && target < max_top) remainder = target - element.scrollTop;
    }
    // Steps still arriving for the turns already there are not new output.
    if (grew && settled) unread.value = true;
  }
  update_away();
  cancelAnimationFrame(anchor_frame);
  anchor_frame = 0;
  remember_anchor(remainder);
}
/** Exclude our own placements from the scroll events that change following. */
function place_scroll(element, target) {
  const previous_top = element.scrollTop;
  element.scrollTop = target;
  last_top = element.scrollTop;
  // A member switch can clamp the old offset before this write. Its queued scroll event is still programmatic.
  if (positioning.value || last_top !== previous_top) placed_top = last_top;
}
function follow_bottom(element) {
  if (stick) place_scroll(element, element.scrollHeight);
}
/** Keep a line reference across members, even if unmeasured turns before it change the scroll range. */
function remember_position() {
  const element = screen.value;
  if (!stick && anchor?.scroll_top !== element.scrollTop) remember_anchor();
  const turn = anchor?.line.closest(".term-turn");
  return {
    top: element.scrollTop, stick, unread: unread.value,
    line: turn && anchor.scroll_top === element.scrollTop
      ? { key: turn.dataset.key, index: Array.prototype.indexOf.call(turn.children, anchor.line), offset: anchor.top }
      : null,
  };
}
/** Measure the new DOM and set its reading position before the browser paints the selected member. */
function restore_position(position) {
  const element = screen.value;
  if (stick) follow_bottom(element);
  else if (position) {
    const saved = position.line;
    const line = saved && content.value.querySelector(`.term-turn[data-key="${CSS.escape(saved.key)}"]`)?.children[saved.index];
    const top = line
      ? element.scrollTop + line.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset
      : position.top;
    place_scroll(element, top);
    unread.value = position.unread;
  }
  on_resize();
  // Keep those turns laid out through the first paint, then let offscreen turns skip layout again.
  position_frame = requestAnimationFrame(() => {
    position_frame = requestAnimationFrame(() => { positioning.value = ""; });
  });
}
/** Jump to the newest output and follow it again. */
function to_bottom() {
  stick = true;
  unread.value = false;
  away.value = false;
  nextTick(() => { if (screen.value) follow_bottom(screen.value); });
}
/** Keep this member's lines and steps, so coming back to it (or to this page) shows them at once. */
function save_session() {
  if (!session_key) return;
  Object.assign(private_session(session_key), { chats: chats.value, approvals: approvals.value, details: details.value, open_output: open_output.value });
}
/** Open the turn a message card asked for ("查看这次执行的过程") at the top of the screen, marked for a moment. */
function jump_to_execution() {
  const id = jump_id.value;
  const section = id && screen.value && content.value?.querySelector(`[data-key="exec-${id}"]`);
  if (!section) return;
  private_chat.execution_id = null;
  stick = false;
  const element = screen.value;
  place_scroll(element, element.scrollTop + section.getBoundingClientRect().top - element.getBoundingClientRect().top - JUMP_GAP_PX);
  update_away();
  remember_anchor();
  target.value = section.dataset.key;
  clearTimeout(target_timer);
  target_timer = setTimeout(() => { target.value = ""; }, TARGET_MS);
}
watch(() => [jump_id.value, shown_items.value.length], () => {
  if (jump_id.value) kept_execution.value = jump_id.value;
  nextTick(jump_to_execution);
}, { immediate: true });
onMounted(() => {
  observer = new ResizeObserver(on_resize);
  observer.observe(screen.value);
  observer.observe(content.value);
});
onBeforeUnmount(() => { observer?.disconnect(); cancelAnimationFrame(anchor_frame); cancelAnimationFrame(position_frame); clearTimeout(target_timer); clearTimeout(still_timer); });

/*
 * The member's background work for its latest room task, as in Claude Code: one line under the input box says how much
 * runs, and opens the panel (BackgroundTaskList.vue) in the input box's place; Esc or the line closes it again.
 */
const background = computed(() => member.value?.execution?.background_tasks || []);
const background_open = ref(false);
const field = ref(null);
watch(name, () => { background_open.value = false; });
const background_line = computed(() => {
  const count = background.value.filter((task) => task.state === "running").length;
  if (count) return background_open.value ? t('{value1} 个后台任务运行中 · 收起', { value1: count }) : t('{value1} 个后台任务运行中 · 查看', { value1: count });
  const ended = background.value.length;
  return background_open.value ? t('{value1} 个后台任务已结束 · 收起', { value1: ended }) : t('{value1} 个后台任务已结束 · 查看', { value1: ended });
});
function toggle_background() {
  background_open.value = !background_open.value;
  if (!background_open.value) nextTick(() => field.value?.focus());
}



function add_chat_files(files) {
  if (unsupported.value || !files.length) return;
  if (composer.value.files.length + files.length > MAX_CHAT_FILES) {
    bridge.notify("warning", t('每条消息最多 10 个附件'));
    return;
  }
  composer.value.files.push(...Array.from(files, file => ({ id: crypto.randomUUID(), file, private_scope: true })));
}

function paste_chat_files(event) {
  const files = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  add_chat_files(files);
}

function drop_chat_files(event) {
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
  if (event.type === "drop") add_chat_files(event.dataTransfer.files);
}

/** Send the line; a retry keeps both its uploads and its submission id. */
async function send(retry_id) {
  const entry = retry_id ? composer.value.failed.get(retry_id) : { text: draft.value.trim(), files: composer.value.files.slice() };
  if (!entry || (!entry.text && !entry.files.length) || sending.value || unsupported.value) return;
  const { text, files } = entry;
  const room_id = room.value.id, member_id = member.value.id, state = composer.value;
  const send_scope = cache_scope(view.value);
  const session = private_session(session_key);
  const active = () => Boolean(session_key) && state === composer.value;
  const submission_id = retry_id || crypto.randomUUID();
  const now = Date.now() / 1000;
  state.pending = { id: `sending-${submission_id}`, text, status: "sending", created_at: now, updated_at: now,
    attachments: files.map(item => ({ id: item.id, file_name: item.file.name })) };
  if (!retry_id) {
    state.draft = "";
    state.files = [];
    if (text) state.history.push(text);
  }
  history_index = -1;
  to_bottom();
  try {
    const chat = await bridge.send_member_chat(room_id, member_id, text, submission_id, undefined, files);
    const known = active() ? chats.value : session.chats;
    if (chat?.id && !known.some((item) => item.id === chat.id)) {
      session.chats = [...known, chat];
      if (active()) chats.value = session.chats;
    }
    state.failed.delete(submission_id);
    state.pending = null;
    if (active()) await refresh();
  } catch (failure) {
    state.pending = null;
    state.failed.set(submission_id, entry);
    if (cache_scope(view.value) === send_scope) bridge.notify("error", failure.message || t('未能发出'));
  }
}

/** Drop a failed send and take back any drafts that went up before it failed. */
function remove_failed_chat(id) {
  const state = composer.value;
  const entry = state.failed.get(id);
  if (!entry || state.pending?.id === `sending-${id}`) return;
  state.failed.delete(id);
  for (const item of entry.files) bridge.discard_draft_upload(item);
}

async function compact_context() {
  if (compact_block.value || !member.value) return;
  const key = member_key.value;
  compact_requests.value.add(key);
  try {
    await bridge.send_member_chat(room.value.id, member.value.id, "compact", crypto.randomUUID(), "compact");
    if (key === member_key.value) await refresh();
  } catch (failure) {
    if (key === member_key.value) bridge.notify("error", failure.message || t('未能压缩上下文'));
  } finally { compact_requests.value.delete(key); }
}

/** Display the local countdown while the server and adapter enforce the actual deadline. */
function approval_state(card) {
  if (["pending", "queued"].includes(card.status) && card.expires_at <= now.value * 1000) return "expired";
  return card.status;
}

async function decide_approval(card, decision) {
  const key = JSON.stringify([session_key, card.chat_id, card.request_id]);
  if (deciding.value.has(key) || approval_state(card) !== "pending") return;
  const selected = session_key;
  deciding.value.add(key);
  try {
    await bridge.decide_chat_approval(room.value.id, card.chat_id, card.request_id, decision);
    if (selected === session_key) approvals.value = approvals.value.map(item => item.chat_id === card.chat_id
      && item.request_id === card.request_id && item.status === "pending" ? { ...item, status: "queued" } : item);
  } catch (failure) {
    if (selected === session_key) bridge.notify("error", failure.message || t('未能提交审批决定'));
  } finally {
    deciding.value.delete(key);
    if (selected === session_key) await refresh();
  }
}
/** Enter sends with a keyboard, except while an input method is still composing (choosing Chinese characters). */
function on_enter(event) {
  if (!ENTER_SENDS || sending.value || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  send();
}
/**
 * Esc stops a private chat line, or pauses the room task the member works on: its software stops, but the task and
 * its turn in the room go on with the owner's next line. Ending the task is the stop on its message card.
 */
async function interrupt() {
  const item = running_item.value;
  if (!item || paused.value) return;
  if (!can_interrupt.value) {
    bridge.notify("warning", t('这位成员的接入方式不能暂停后接着做；要结束这次任务请用消息卡片上的停止'));
    return;
  }
  try {
    if (item.chat) await bridge.stop_member_chat(room.value.id, item.chat.id);
    else {
      await bridge.pause_execution(room.value.id, item.execution.id);
      await act("refresh");
    }
    await refresh();
  } catch (failure) { bridge.notify("error", failure.message || t('未能{value1}', { value1: stop_label.value })); }
}
/** ↑/↓ walk earlier lines when the caret is on the first or last line, as a shell does. */
function recall(event, step) {
  if (!ENTER_SENDS) return;
  const field = event.target;
  const at_edge = step < 0 ? !field.value.slice(0, field.selectionStart).includes("\n") : !field.value.slice(field.selectionEnd).includes("\n");
  const history = composer.value.history;
  if (!history.length || !at_edge) return;
  event.preventDefault();
  history_index = history_index < 0 ? (step < 0 ? history.length - 1 : -1) : history_index + step;
  if (history_index >= history.length) history_index = -1;
  history_index = Math.max(-1, history_index);
  draft.value = history_index < 0 ? "" : history[history_index];
}
</script>

<template>
  <div class="term" :style="{ '--term-accent': terminal.accent, '--term-screen-width': screen_width == null ? undefined : `${screen_width}px` }" role="tabpanel" :aria-label="t('私聊')">
    <div class="term-tabs-bar">
    <nav class="term-tabs" :aria-label="t('成员')">
      <button v-for="item in members" :key="item.id" type="button" class="term-tab" :class="{ 'is-current': item.name === name }"
        :aria-current="item.name === name" @click="private_chat.room_key = room_key; private_chat.member = item.name; private_chat.execution_id = null">
        <span class="term-dot" :class="{ 'is-busy': ACTIVE.includes(item.execution?.status) || busy_members.includes(item.id) }" />{{ bridge.display_name(item.name) }}
      </button>
    </nav>
    </div>
    <div class="term-stage">
    <div ref="screen" class="term-screen" :class="{ 'has-aside': aside }" @scroll.passive="on_scroll" @wheel="on_wheel"
      @touchstart.passive="on_touch_start" @touchmove="on_touch_move" @touchend="on_touch_end" @touchcancel="on_touch_end">
      <div ref="content" class="term-content" :class="{ 'is-entering': positioning === 'bottom', 'is-restoring': positioning === 'reading' }">
      <div v-if="member" class="term-welcome">
        <div><span class="term-accent">✻</span> {{ t('和') }} <b>{{ bridge.display_name(name) }}</b> {{ t('私聊') }}</div>
        <div class="term-dim">{{ external ? t('它在对方电脑上运行，这里只显示它在房间里收到的任务和回答') : group_window ? t('私聊只在这里，不会发到群；MOSS 正在群里回复时，私聊会等它回复完再处理') : t('用它在房间里的同一个会话回答，记录只有你看得到') }}</div>
      </div>
      <p v-else class="term-dim">{{ t('房间里还没有 AI 成员') }}</p>
      <section v-for="item in shown_items" :key="item.key" class="term-turn" :class="{ 'is-target': target === item.key }" :data-key="item.key"
        v-memo="[display_timezone(), item.at, item.prompt, item.reply, JSON.stringify(item.tail), running(item), item.chat && chat_note(item.chat), JSON.stringify(item.chat?.attachments), details.get(item.key), errors.get(item.key), open_output, terminal, target === item.key, approvals_by_chat.get(item.chat?.id), approvals_by_chat.get(item.chat?.id)?.some(card => ['pending', 'queued'].includes(card.status)) ? now : null, deciding.size, can_read_wakeup_text]">
        <div v-for="meta in [turn_meta(item)]" :key="'meta'" class="term-meta">
          <time :title="meta.sent_title">{{ meta.sent }}</time><span>{{ meta.source }}</span>
          <span v-if="meta.replied" class="term-meta-end">{{ t('回复于') }} <time :title="meta.replied_title">{{ meta.replied }}</time></span>
        </div>
        <WakeupText v-if="can_read_wakeup_text" :room_id="room.id" :execution_id="item.execution?.id" :chat_id="item.chat?.id" @opening="stick = false" />
        <div v-if="item.prompt" class="term-prompt">
          <span v-for="prompt in [displayed_prompt(item)]" :key="item.key" class="term-body">
            <template v-for="(part, index) in prompt.parts" :key="index"><button v-if="part.id" type="button" class="message-ref" :data-message-ref="part.id">{{ part.text }}</button><template v-else>{{ part.text }}</template></template>
            <button v-if="prompt.folded" type="button" class="term-more" :aria-expanded="prompt.expanded" @click="toggle(item.key)">{{ prompt.expanded ? t('收起') : t('展开') }}</button>
          </span>
        </div>
        <ul v-if="item.chat?.attachments?.length" class="term-files">
          <li v-for="file in item.chat.attachments" :key="file.id">
            <button v-if="file.download_url && !file.cleared_at" type="button" :title="file.file_name" @click="bridge.download_private_attachment(file)">{{ file.file_name }} ↓</button>
            <span v-else :title="file.file_name">{{ file.file_name }}</span>
          </li>
        </ul>
        <div v-if="errors.get(item.key) && !details.has(item.key)" class="term-sub term-warn"><span class="term-corner">⎿</span><span class="term-body">{{ t('未能读取过程：{value1}', { value1: errors.get(item.key).message }) }}</span></div>
        <template v-for="(entry, index) in steps_of(item)" :key="entry.id ?? index">
          <div v-if="entry.kind === 'message'" class="term-line term-msg"><span class="term-bullet">{{ terminal.bullet }}</span><div class="term-body markdown-body term-markdown" v-html="markdown(entry.body)" /></div>
          <div v-else-if="entry.kind === 'interjection'" class="term-prompt term-msg"><span class="term-body">{{ entry.body }}</span></div>
          <div v-else-if="entry.kind === 'thinking'" class="term-line term-thinking"><span class="term-bullet">✻</span><span class="term-body">{{ entry.body }}</span></div>
          <div v-else-if="entry.kind === 'plan'" class="term-block">
            <div class="term-line"><span class="term-bullet">{{ terminal.bullet }}</span><span class="term-body"><b class="term-tool">{{ terminal.plan }}</b></span></div>
            <div class="term-sub"><span class="term-corner">⎿</span><span class="term-body">{{ entry.body }}</span></div>
          </div>
          <div v-else-if="entry.kind === 'error'" class="term-line term-error"><span class="term-bullet">{{ terminal.bullet }}</span><span class="term-body">{{ entry.body || entry.title }}</span></div>
          <div v-else class="term-block">
            <div class="term-line term-step"><span class="term-bullet" :class="`is-${entry.state || 'done'}`">{{ terminal.bullet }}</span><span v-for="step in [step_line(entry)]" :key="'step'" class="term-body"><b class="term-tool">{{ step.tool }}</b><button v-if="step.subject" type="button" class="term-subject" :class="{ expanded: open_output.has(item.key + '/title/' + (entry.id ?? index)) }" :aria-expanded="open_output.has(item.key + '/title/' + (entry.id ?? index))" @click="toggle(item.key + '/title/' + (entry.id ?? index))">({{ open_output.has(item.key + '/title/' + (entry.id ?? index)) ? entry.full_title || step.subject : step.compact }})</button></span><span v-for="time in [step_time(entry)]" :key="'time'" class="term-when"><template v-if="time"><span v-if="time.took" class="term-took" :class="{ 'is-slow': time.slow }">{{ time.took }}</span><time class="term-clock" :title="time.title">{{ time.clock }}</time></template></span></div>
            <div v-if="entry.body" v-for="output in [output_of(item, entry)]" :key="'out'" class="term-sub" :class="{ 'term-error': entry.state === 'failed' }">
              <span class="term-corner">⎿</span><span class="term-body"><span v-for="(line, at) in output.lines" :key="at" class="term-out" :class="line.tone">{{ line.text || " " }}</span><button v-if="output.hidden || output.all" type="button" class="term-more" @click="toggle(item.key + '/' + (entry.id ?? entry.title))">{{ output.all ? t('收起') : t('… +{value1} 行（点击展开）', { value1: output.hidden }) }}</button><small v-if="entry.truncated" class="term-out">{{ t('输出已截断') }}</small></span>
            </div>
          </div>
        </template>
        <div v-for="card in approvals_by_chat.get(item.chat?.id)" :key="card.request_id" class="term-approval">
          <strong>{{ t('工具审批') }} · {{ card.tool }}</strong>
          <pre v-if="card.command">{{ card.command }}</pre>
          <div class="term-approval-actions">
            <template v-if="approval_state(card) === 'pending'">
              <span>{{ t('剩余 {seconds} 秒', { seconds: Math.ceil(card.expires_at / 1000 - now) }) }}</span>
              <UButton size="xs" color="primary" :disabled="deciding.has(JSON.stringify([session_key, card.chat_id, card.request_id]))" @click="decide_approval(card, 'allow')">{{ t('放行') }}</UButton>
              <UButton size="xs" color="neutral" variant="outline" :disabled="deciding.has(JSON.stringify([session_key, card.chat_id, card.request_id]))" @click="decide_approval(card, 'deny')">{{ t('拒绝') }}</UButton>
            </template>
            <span v-else>{{ approval_labels[approval_state(card)] }}</span>
          </div>
        </div>
        <template v-for="line in item.tail" :key="line.key">
          <div v-if="line.reply" class="term-line term-msg"><span class="term-bullet">{{ terminal.bullet }}</span><div class="term-body markdown-body term-markdown" v-html="markdown(item.reply)" /></div>
          <!-- Background work started or ended, as Claude Code notes it: a green, red or grey `●`, the work it started listed under it. -->
          <div v-else class="term-block term-event">
            <div class="term-line"><span class="term-bullet" :class="`is-${line.tone}`">{{ terminal.bullet }}</span><span class="term-body">{{ line.text }}<span v-if="line.after" class="term-event-after"> · {{ line.after }}</span></span></div>
            <div v-for="(child, at) in line.children" :key="at" class="term-sub term-tree"><span class="term-corner">{{ at === line.children.length - 1 ? "└" : "├" }}</span><span class="term-body">{{ child }}</span></div>
          </div>
        </template>
        <div v-if="item.chat && chat_note(item.chat)" class="term-sub" :class="{ 'term-error': item.chat.status === 'failed' }"><span class="term-corner">⎿</span><span class="term-body">{{ chat_note(item.chat) }}</span></div>
      </section>
      </div>
    </div>
    </div>
    <div class="term-status" :class="{ 'is-running': running_item && !paused }">
      <span v-if="error || unsupported" class="term-mobile-warning term-warn" role="status" :title="error || unsupported">{{ error || unsupported }}</span>
      <span class="term-status-text" role="status" :title="status_line">
        <span v-if="running_item && !paused" class="term-spin">{{ SPINNER[frame] }}</span><span>{{ status_line }}</span>
      </span>
      <button v-if="unread || away" type="button" class="term-unread" :class="{ 'is-unread': unread }" @click="to_bottom">{{ unread ? t('↓ 新输出') : t('↓ 回到底部') }}</button>
    </div>
    <!-- The background panel floats above the composer without changing its position. -->
    <div class="term-composer" @dragover="drop_chat_files" @drop="drop_chat_files">
    <div v-if="background_open && background.length" class="term-background-panel"><BackgroundTaskList :tasks="background" @close="toggle_background" /></div>
    <ul v-if="composer.files.length" class="term-files term-draft-files">
      <li v-for="(item, index) in composer.files" :key="item.id">
        <span :title="item.file.name">{{ item.file.name }}</span>
        <button type="button" :aria-label="t('移除附件 {name}', { name: item.file.name })" @click="composer.files.splice(index, 1)">×</button>
      </li>
    </ul>
    <div class="term-input">
      <span class="term-caret" aria-hidden="true">&gt;</span>
      <textarea ref="field" v-model="draft" rows="1" :enterkeyhint="ENTER_SENDS ? 'send' : 'enter'" :disabled="Boolean(unsupported)" :placeholder="unsupported ? t('暂不可用') : composer.files.length ? t('输入消息…') : paused ? t('补充后它接着做…') : running_item ? t('插话引导它…') : t('输入消息…')"
        :aria-label="t('私聊输入')" maxlength="4000" @keydown.enter.exact="on_enter" @keydown.esc.prevent="interrupt"
        @keydown.up="recall($event, -1)" @keydown.down="recall($event, 1)" @paste="paste_chat_files" />
      <input ref="file_picker" type="file" multiple hidden @change="add_chat_files($event.target.files); $event.target.value = ''" />
      <button type="button" class="term-button is-attach" :aria-label="t('添加附件')" :title="t('添加附件')" :disabled="Boolean(unsupported)" @click="file_picker?.click()">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
          <path d="M8 13.5l7-7a3 3 0 014.2 4.2l-8.7 8.7a5 5 0 01-7.1-7.1l8.7-8.7m-3.8 10 6.4-6.4a1.5 1.5 0 112.1 2.1l-7 7" />
        </svg>
      </button>
      <!-- Touch keyboards have no Esc and often no Enter that sends, so both keys also have buttons. -->
      <button type="button" class="term-button is-stop" :aria-label="stop_label" :title="can_interrupt ? `${stop_label}（Esc）` : status_line" :disabled="!can_interrupt" @click="interrupt"><span class="term-stop-square" /></button>
      <button type="button" class="term-button" :aria-label="t('发送')" :title="ENTER_SENDS ? t('发送（Enter）') : t('发送')" :disabled="(!draft.trim() && !composer.files.length) || sending || Boolean(unsupported)" @click="send()">↑</button>
    </div>
    <div v-for="[id, entry] in composer.failed" :key="id" class="term-hint">
      <span class="term-status-text">{{ [entry.text, ...entry.files.map(item => item.file.name)].filter(Boolean).join(" · ") }}</span>
      <button type="button" class="term-more" :disabled="sending || Boolean(unsupported)" @click="send(id)">{{ t('重试') }}</button>
      <button v-if="entry.files.length" type="button" class="term-more" :disabled="composer.pending?.id === `sending-${id}`" @click="remove_failed_chat(id)">{{ t('移除') }}</button>
    </div>
    </div>
    <!-- Background work is only counted on the message page (#13168); here one line under the input opens it. -->
    <div class="term-background-line">
      <button v-if="background.length" type="button" class="term-background-toggle" :class="{ 'is-running': background.some((task) => task.state === 'running') }" :aria-expanded="background_open" @click="toggle_background">{{ background_line }}</button>
    </div>
    <div class="term-hint" :class="{ 'is-empty': hint_empty }">
      <span v-if="error" class="term-warn">{{ error }}</span>
      <span v-else-if="unsupported" class="term-warn">{{ unsupported }}</span>
      <span v-else-if="ENTER_SENDS">{{ t('enter 发送 · shift+enter 换行 · ↑↓ 历史{value1}', { value1: can_interrupt ? ` · esc ${stop_label}` : "" }) }}</span>
      <!-- This member's context under the input, as dsh lays out its session stats; an account window joins it only when running low. -->
      <span v-if="member?.usage" class="term-stats">
        <ContextMeter :usage="member.usage" mode="full" labelled>
          <template #actions>
            <UButton color="neutral" variant="outline" size="xs" :disabled="Boolean(compact_block)" @click="compact_context">{{ t('压缩上下文') }}</UButton>
            <span v-if="compact_block">{{ compact_block }}</span>
          </template>
        </ContextMeter>
        <AccountQuotas v-if="member.usage.account" pill :account="member.usage.account" />
      </span>
    </div>
  </div>
</template>

<style scoped>
/* Laid out and coloured as Claude Code prints it (its light and dark themes): one monospace stream, `>` prompts on a
   grey band, `●` lines with a blank line between blocks, `⎿` output in grey under a step, diff lines tinted, the orange
   spinner line above a rounded input box, and a grey key hint under it. */
/* Base colours come from the site's own tokens so the page sits in the workspace like the other channels; only the
   terminal accents (orange, green, red, diff tints) are the CLI's. The line height is whole pixels: a fractional one
   (13.5px × 1.7) makes each new block round the bottom differently, and the text following the bottom shakes by 1px. */
.term { position: relative; --term-font: ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "Microsoft YaHei UI", "PingFang SC", monospace;
  --term-size: 13.5px; --term-line: 23px; --term-gutter: 24px;
  --term-width: min(var(--channel-reading-width), calc(var(--term-screen-width, 100%) - var(--channel-message-map-width)));
  --term-bg: var(--ui-bg); --term-text: var(--ui-text); --term-strong: var(--ui-text-highlighted); --term-dim: var(--ui-text-muted);
  --term-faint: var(--ui-text-dimmed); --term-band: color-mix(in srgb, var(--ui-text) 6%, var(--ui-bg)); --term-border: var(--ui-border);
  --term-field: color-mix(in srgb, var(--ui-text) 4%, var(--ui-bg));
  --term-accent: #d77757; --term-green: #2c7a39; --term-red: #ab2b3f; --term-blue: #5769f7; --term-added: #dcf5e0; --term-removed: #fbe3e6;
  display: flex; flex-direction: column; flex: 1 0 0; width: 100%; min-height: 360px; color: var(--term-text);
  font-family: var(--term-font); font-size: var(--term-size); line-height: var(--term-line); background: var(--term-bg); overflow: hidden; }
.dark .term { --term-green: #4eba65; --term-red: #ff6b80; --term-blue: #b1b9f9; --term-added: #1f3d25; --term-removed: #45222a; }
/* Tabs, stream, status and input share the available width; the stream scrolls across
   the whole page so its scrollbar sits at the page edge, not beside the column. */
.term-tabs, .term-content, .term-status, .term-input, .term-hint { width: 100%; max-width: var(--term-width); margin-inline: auto; }
.term-tabs-bar { border-bottom: 1px solid var(--term-border); }
.term-tabs { display: flex; gap: 4px; padding: 10px var(--term-gutter) 0; overflow-x: auto; scrollbar-width: none; scroll-snap-type: x proximity; }
.term-tab { display: flex; align-items: center; gap: 7px; padding: 5px 12px 7px; border: 0; border-bottom: 2px solid transparent; scroll-snap-align: start;
  background: none; color: var(--term-dim); font: inherit; font-size: 12.5px; line-height: 1.4; cursor: pointer; white-space: nowrap; }
.term-tab:hover { color: var(--term-text); }
.term-tab.is-current { color: var(--term-strong); font-weight: 600; border-bottom-color: var(--term-accent); }
.term-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--term-faint); flex: none; }
.term-dot.is-busy { background: var(--term-accent); animation: term-pulse 1.2s ease-in-out infinite; }
@keyframes term-pulse { 50% { opacity: .3; } }
/* The browser's own scroll anchoring is off: the script keeps the reading position, in every browser alike. */
/* Reserve the scrollbar's room on both sides so the centred column lines up with the tabs and composer whether or not it scrolls. */
.term-stage { position: relative; display: flex; flex: 1; min-height: 0; }
.term-screen { flex: 1; min-width: 0; overflow-y: auto; scrollbar-gutter: stable both-edges; padding: 20px 0 12px; overscroll-behavior: contain; overflow-anchor: none; }
.term-content { padding-inline: var(--term-gutter); }
/* A turn opened from a message card is marked for a moment. */
.term-turn.is-target { animation: term-flash 2s ease-out; border-radius: 4px; }
@keyframes term-flash { from { background-color: color-mix(in srgb, var(--term-accent) 16%, transparent); } }
.term-welcome { display: inline-block; max-width: 100%; margin-bottom: 20px; padding: 10px 16px; border: 1px solid var(--term-accent); border-radius: 8px; }
.term-welcome .term-dim { margin-top: 2px; font-size: 12.5px; }
.term-welcome b, .term-tool { font-weight: 700; color: var(--term-strong); }
.term-accent { color: var(--term-accent); }
/* A blank line between blocks and between turns, as the CLI leaves one. */
.term-turn { display: flex; flex-direction: column; gap: 10px; margin-bottom: 24px; }
/* Separators come in three strengths: between tasks a solid rule and a header line (when sent, where from, when the
   reply came); inside a task a dashed rule before each of the member's remarks and its reply; between tool steps only
   space. An interjection already stands out on its grey band, so it gets space rather than a rule. */
.term-turn + .term-turn { padding-top: 20px; border-top: 1px solid var(--term-border); }
.term-turn > .term-line.term-msg { margin-top: 4px; padding-top: 14px; border-top: 1px dashed color-mix(in srgb, var(--term-border) 70%, transparent); }
.term-turn > .term-prompt.term-msg { margin-top: 8px; }
.term-turn > :is(.term-meta, .term-prompt) + .term-msg { margin-top: 0; padding-top: 0; border-top: 0; }
.term-meta { display: flex; align-items: baseline; gap: 1.5ch; margin-bottom: -6px; color: var(--term-faint); font-size: 11.5px; line-height: 18px; font-variant-numeric: tabular-nums; }
.term-meta time { color: var(--term-dim); }
.term-meta-end { margin-left: auto; }
/* As on the message page, turns off the screen skip layout and paint: a long session is tens of thousands of pixels of
   text, and laying all of it out again made scrolling and every arriving step slow. WebKit is left out (font:
   -apple-system-body matches only it), as on the message page: a turn that turns real above the screen while the
   reader swipes up makes on_resize write scrollTop, and iOS Safari then drops the swipe and its momentum. */
@supports not (font: -apple-system-body) {
  /* An unmeasured turn must not shrink the scroll range when scrolling brings it into layout. */
  .term-turn { content-visibility: auto; contain-intrinsic-block-size: auto 0px; }
  .is-entering .term-turn:nth-last-child(-n+2), .is-restoring .term-turn { content-visibility: visible; }
}
.term-prompt { display: grid; grid-template-columns: 1ch minmax(0, 1fr); column-gap: 1ch; padding: 3px 10px; border-radius: 4px;
  background: var(--term-band); color: var(--term-text); }
.term-prompt::before { content: ">"; color: var(--term-dim); }
.term-block { display: flex; flex-direction: column; gap: 2px; }
.term-line, .term-sub { display: grid; grid-template-columns: 1ch minmax(0, 1fr); column-gap: 1ch; }
.term-sub { padding-left: 2ch; }
/* A step's time takes no room from the text, so showing it never rewraps the line. Where the screen has room right of
   the column (has-aside) it sits there: a slow step's duration always, faintly; its clock time and a quick step's
   duration while the pointer is over the step, the duration first so hovering adds the clock after it instead of
   pushing the duration aside. Turns stretch their box into that room (and draw their top rule as
   before), since content-visibility clips what overflows them. On a narrower screen (phone, tablet) everything shows
   only while the step is hovered or tapped, laid over the right end of its line on the page background. */
.term-step { position: relative; }
.term-when { position: absolute; top: 0; right: 0; padding-left: 3ch; color: var(--term-faint); font-size: 11.5px; white-space: nowrap;
  font-variant-numeric: tabular-nums; pointer-events: none; }
.term-when > * { display: none; }
.term-block:hover .term-when { background: linear-gradient(to right, transparent, var(--term-bg) 2ch); }
.term-block:hover .term-when > * { display: inline; }
.term-block:hover .term-took + .term-clock::before { content: " · "; }
.has-aside { --term-aside: 150px; }
.has-aside .term-turn { margin-right: calc(-1 * var(--term-aside)); padding-right: var(--term-aside); }
.has-aside .term-turn + .term-turn { border-top-color: transparent;
  background: linear-gradient(var(--term-border) 0 0) 0 0 / calc(100% - var(--term-aside)) 1px no-repeat border-box; }
.has-aside .term-when, .has-aside .term-block:hover .term-when { left: 100%; right: auto; padding-left: 2ch; background: none; }
.has-aside .term-when > .term-took.is-slow { display: inline; }
.term-body { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.term-prompt .term-body { color: var(--term-text); }
.term-sub .term-body, .term-dim { color: var(--term-dim); }
.term-thinking .term-body { color: var(--term-dim); font-style: italic; }
.term-thinking .term-bullet { color: var(--term-accent); }
.term-subject { color: var(--term-text); }
.term-bullet { color: var(--term-strong); }
.term-bullet.is-done { color: var(--term-green); }
.term-bullet.is-failed, .term-error .term-bullet, .term-error .term-body { color: var(--term-red); }
.term-bullet.is-running { color: var(--term-dim); animation: term-pulse 1s ease-in-out infinite; }
.term-corner { color: var(--term-faint); }
.term-warn { color: var(--term-red); }
.term-out { display: block; }
.term-out.is-added { background: var(--term-added); }
.term-out.is-removed { background: var(--term-removed); }
.term-more { all: unset; display: block; cursor: pointer; color: var(--term-faint); }
.term-more:hover { color: var(--term-dim); text-decoration: underline; }
/* Fixed height so showing or hiding the jump button at the right end never shifts the stream or composer. */
.term-status { display: flex; align-items: center; gap: 12px; height: 32px; padding: 0 var(--term-gutter) 0 calc(var(--term-gutter) + 2px); color: var(--term-dim); font-size: 12.5px; }
.term-status-text { display: flex; align-items: center; gap: 1ch; min-width: 0; flex: 1; }
.term-status-text > span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.term-status.is-running { color: var(--term-accent); }
.term-mobile-warning { display: none; }
.term-spin { display: inline-block; flex: none; width: 1ch; text-align: center; }
/* The input box looks like the message composer: a filled, rounded field on the page colour. */
.term-input { display: flex; align-items: flex-start; gap: 1ch; width: calc(100% - 2 * var(--term-gutter)); max-width: calc(var(--term-width) - 2 * var(--term-gutter));
  padding: 9px 10px 9px 14px; border: 1px solid var(--term-border); border-radius: 5px; background: var(--term-field); transition: border-color .15s; }
.term-input:focus-within { border-color: var(--ui-border-accented, var(--term-dim)); }
.term-caret { line-height: 23px; color: var(--term-dim); }
.term-input textarea { flex: 1; min-width: 0; height: auto; min-height: 23px; max-height: 6lh; padding: 0; field-sizing: content; resize: none;
  border: 0; outline: 0; background: none; color: var(--term-text); font: inherit; line-height: 23px; }
.term-input textarea::placeholder { color: var(--term-faint); font-size: var(--term-size); opacity: 1; }
.term-input textarea:disabled { color: var(--term-dim); }
/* A keyboard has Enter and Esc, as in the CLI, so the buttons show only on touch screens. */
.term-button { display: none; flex: none; place-items: center; width: 23px; height: 23px; border: 0; border-radius: 50%;
  background: var(--term-strong); color: var(--term-bg); font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
.term-button:disabled { opacity: .2; cursor: default; }
.term-button.is-attach { display: grid; color: var(--term-dim); background: transparent; }
.term-button.is-attach:is(:hover, :focus-visible) { background: var(--term-band); color: var(--term-strong); }
.term-files { display: flex; flex-wrap: wrap; gap: 5px; padding: 0; margin: 4px 0; list-style: none; min-width: 0; }
.term-files li { display: flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 8px; border: 1px solid var(--term-border); border-radius: 5px; font-size: 12px; color: var(--term-dim); }
.term-files li > :is(span, button) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.term-files button:hover { text-decoration: underline; }
.term-draft-files { width: calc(100% - 2 * var(--term-gutter)); max-width: calc(var(--term-width) - 2 * var(--term-gutter)); margin: 0 auto 5px; }
.term-button.is-stop { background: var(--term-band); color: var(--term-red); }
.term-button.is-stop:disabled { color: var(--term-dim); }
.term-stop-square { width: 9px; height: 9px; border-radius: 2px; background: currentColor; }
/* Background work's event lines reuse the step lines; what it started lists under them like output, the run time is faint. */
.term-bullet.is-stopped { color: var(--term-dim); }
.term-event-after { color: var(--term-faint); }
.term-tree .term-body { overflow: hidden; color: var(--term-dim); white-space: nowrap; text-overflow: ellipsis; }
/* The line under the input box that opens the background panel, in the column with the hint under it. */
.term-background-line { width: 100%; max-width: var(--term-width); min-height: 24px; margin-inline: auto; padding: 6px calc(var(--term-gutter) + 2px) 0; font-size: 12px; line-height: 18px; }
.term-composer { position: relative; }
.term-background-panel { position: absolute; z-index: 2; inset: auto var(--term-gutter) calc(100% + 8px); width: calc(100% - 2 * var(--term-gutter)); max-width: calc(var(--term-width) - 2 * var(--term-gutter)); max-height: 45dvh; margin-inline: auto; overflow: auto; background: var(--term-bg); border: 1px solid var(--term-border); border-radius: 12px; }
.term-background-toggle { all: unset; cursor: pointer; color: var(--term-dim); }
.term-background-toggle.is-running { color: var(--term-blue); }
.term-background-toggle:is(:hover, :focus-visible) { text-decoration: underline; }
.term-stats { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; font-family: system-ui, sans-serif; }
.term-hint { display: flex; align-items: start; gap: 8px; height: calc(50px + env(safe-area-inset-bottom)); overflow: auto; padding: 4px calc(var(--term-gutter) + 2px) calc(10px + env(safe-area-inset-bottom)); color: var(--term-faint); font-size: 11.5px; line-height: 18px; }
/* Nothing to show (touch, no error, no context reading): only the safe area stays; an account pill shown alone still fits. */
.term-hint.is-empty { height: auto; padding-top: 0; padding-bottom: env(safe-area-inset-bottom); }
.term-unread { flex: none; height: 24px; padding: 0 10px; border: 1px solid var(--term-border); border-radius: 999px;
  background: var(--term-field); color: var(--term-text); font: inherit; font-size: 12px; line-height: 22px; white-space: nowrap; cursor: pointer; transition: border-color .12s, background .12s, color .12s; }
.term-unread:hover { border-color: var(--ui-border-accented, var(--term-dim)); color: var(--term-strong); }
.term-unread.is-unread { border-color: color-mix(in srgb, var(--term-accent) 55%, var(--term-border)); color: var(--term-accent); }
.term-unread.is-unread:hover { background: color-mix(in srgb, var(--term-accent) 12%, var(--term-field)); }
.term button { touch-action: manipulation; }
/* Touch: send and stop buttons with room to tap, and a 16px input so iOS does not zoom (its placeholder stays small). */
@media (pointer: coarse) {
  .term-status { height: 36px; }
  .term-unread { height: 28px; padding: 0 12px; line-height: 26px; }
  .term-button { display: grid; width: 32px; height: 32px; font-size: 15px; }
  .term-input { align-items: center; padding: 4px 4px 4px 12px; }
  .term-input textarea { font-size: 16px; }
  .term-tab { padding: 9px 14px; }
  .term-more { padding: 4px 0; }
}
@media (max-width: 640px) {
  .term { --term-size: 13px; --term-line: 22px; --term-gutter: 12px; }
  .term-screen { padding: 12px 0 8px; }
  .term-background-line { min-height: 0; padding-block: 0; }
  .term-mobile-warning { display: block; min-width: 0; flex: 1; line-height: 16px; max-height: 32px; overflow: auto; }
  .term-mobile-warning + .term-status-text, .term > .term-hint > .term-warn { display: none; }
  /* One compact row, including when there is no reading. Keep the touch targets and add the safe area only here. */
  .term > .term-hint { flex: none; align-items: center;
    height: calc(32px + env(safe-area-inset-bottom)); padding-block: 0 env(safe-area-inset-bottom);
    line-height: 16px; overflow: auto hidden; scrollbar-width: none; white-space: nowrap; }
  .term-composer .term-hint { height: auto; padding-block: 0; }
}
.term-step .term-body { display: flex; align-items: baseline; overflow: hidden; }
.term-approval { margin-block: 6px; padding: 8px 12px; border: 1px solid var(--term-border); border-radius: 5px; }
.term-approval pre { margin-block: 4px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 12lh; overflow: auto; }
.term-approval-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.term-step .term-tool { flex: none; white-space: nowrap; }
.term-subject { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: start; color: inherit; }
.term-subject.expanded { white-space: pre-wrap; overflow-wrap: anywhere; }
.term-markdown { white-space: normal; font: inherit; max-width: 100%; overflow: auto; }
.term-markdown :deep(:is(h1,h2,h3,h4,h5,h6,p,li,table,pre,code)) { font-family: inherit; line-height: inherit; }
.term-markdown :deep(:is(p,ul,ol,pre,table,h1,h2,h3,h4,h5,h6)) { margin-block: .25em; }
</style>
