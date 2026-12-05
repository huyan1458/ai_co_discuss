<script>
import { host_allowed } from '../runner/host_permissions.mjs';
import { PINYIN_QUERY, pinyin_match } from '../runner/pinyin.mjs';
import { ref as module_ref } from "vue";
// Kept outside the component so creating a room or visiting the welcome page (which unmounts this view while no room
// is open) does not refold expanded messages, rewinds or execution notes when returning to the previous room.
const expanded_answers = module_ref(new Set());
const expanded_rewinds = module_ref(new Set());
const open_working_notes = module_ref(new Set());
const execution_notes = module_ref(new Map());
const composer_media_drafts = module_ref(new Map());
const composer_media_jobs = module_ref(new Map());
const media_reveals = module_ref(new Set());
const media_published_references = module_ref(new Map());
const MAX_MEDIA_REFERENCE_SNAPSHOTS = 6;
const MEDIA_DISPLAY_FIELDS = [
  "mode", "action", "model", "size", "quality", "output_format", "n", "seconds", "background", "complexity",
  "moderation", "frame_count", "frame_duration_ms", "input_fidelity",
];
const MEDIA_STORAGE_PREFIX = "discuss-media-job:";
const MEDIA_MODES = ["image", "video"];
const MEDIA_ARGUMENTS = [
  "action", "prompt", "async", "submission_id", "model", "size", "quality", "complexity", "background", "output_format",
  "output_compression", "n", "moderation", "frame_count", "frame_duration_ms", "svg_model", "svg_reasoning_effort",
  "input_fidelity", "images", "mask", "markup", "seconds", "input_reference",
];

/** Persist only the browser-owned media fields. Room and connection credentials never enter this record. */
function store_media_job(key, job) {
  const { mode, request, reply_to, job_id, attachment_ids, message_submission_id, partial, terminal, unconfirmed, media_request } = job;
  localStorage.setItem(MEDIA_STORAGE_PREFIX + key, JSON.stringify({
    mode, request: Object.fromEntries(MEDIA_ARGUMENTS.filter(field => Object.hasOwn(request, field)).map(field => [field, request[field]])),
    reply_to, job_id, attachment_ids, message_submission_id, partial, terminal, unconfirmed, media_request,
  }));
}

/** Restore a journal only for the matching computer, room and mode. */
function saved_media_job(key, mode) {
  try {
    const job = JSON.parse(localStorage.getItem(MEDIA_STORAGE_PREFIX + key));
    if (job?.mode === mode && typeof job.request?.submission_id === "string") return job;
  } catch { /* A corrupt or inaccessible journal cannot be resumed. */ }
  return null;
}

function remove_media_job(key) {
  localStorage.removeItem(MEDIA_STORAGE_PREFIX + key);
  composer_media_jobs.value.delete(key);
}
</script>

<script setup>
import { format_datetime, format_date, format_clock_time, calendar_day, short_clock_time, display_timezone } from "./timezone.js";
import AccountQuotas from "./AccountQuotas.vue";
import ComposerModeSwitch from "./ComposerModeSwitch.vue";
import { adapter_capabilities } from "../runner/adapters/profiles.mjs";
import ComposerMediaBar from "./ComposerMediaBar.vue";
import MediaRequestCard from "./MediaRequestCard.vue";
import QuestionAnswerCard from "./QuestionAnswerCard.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import MemberTextDialog from "./MemberTextDialog.vue";
import { room_image_mode } from "./use-discussion.js";
import { cached_media_settings, read_media_settings } from "./ImageService.vue";
import TokenUsage from "./TokenUsage.vue";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import ScheduleCard from "./ScheduleCard.vue";
import SchedulerDecision from "./SchedulerDecision.vue";
function open_experience(id, edit = false) { document.dispatchEvent(new CustomEvent("discuss:experience", { detail: { id, edit } })); }
import DispatchFeedback from "./DispatchFeedback.vue";
import TopicCard from "./TopicCard.vue";
import DiscussionEndCard from "./DiscussionEndCard.vue";
import GoalNoticeCard from "./GoalNoticeCard.vue";
import ExecutionDenials from "./ExecutionDenials.vue";
import ExecutionNotes from "./ExecutionNotes.vue";
import ExecutionDetails from "./ExecutionDetails.vue";
import WorkingText from "./loading/WorkingText.vue";
import UploadPercent from "./UploadPercent.vue";
import AttachmentUploadRing from "./loading/AttachmentUploadRing.vue";
import QueuedMessages from "./QueuedMessages.vue";
import QuestionCard from "./QuestionCard.vue";
import WeixinFailureNotice from "./WeixinFailureNotice.vue";
import { active_workflow } from "./workflow-state.js";
import { workflow_problem } from "./workflow-library.js";
import WorkflowQuickStart from "./WorkflowQuickStart.vue";
import { open_private_chat } from "./private-chat.js";
import { ENTER_SENDS } from "./enter-sends.js";
import { speech_switches, take_speech_switches, use_read_aloud } from "./read-aloud.js";
import { use_broadcast } from "./broadcast.js";
import { format_voice_time, use_voice_input, use_voice_press } from "./voice-input.js";
import ExcerptEditCard from "./ExcerptEditCard.vue";
import AnswerFiles from "./AnswerFiles.vue";
import AnswerSites from "./AnswerSites.vue";
import ExecutionChanges from "./ExecutionChanges.vue";
import MessageVisualBody from "./MessageVisualBody.vue";
import { add_excerpt, diff_excerpt_recipient, excerpt_mark_place, excerpt_range, inner_scroll_follower, excerpt_source, excerpts_markdown, file_preview, hold_selection, room_quotes, take_excerpts, text_offset } from "./file-preview.js";
import { keep_reading_position } from "./scroll-anchor.js";
import { cancel_token_tap, open_attachment_picker, guard_token_edit, reference_name, select_cut_tokens, snap_caret, step_over_token, token_mirror, track_token_tap } from "./attachment-tokens.js";
import { FILE_MENTION_PATTERN } from "./file-mention.mjs";
import { slash_insertion } from "../runner/slash_names.mjs";
import MemoBlock from "./memo-block.js";
import UTooltip from "@nuxt/ui/components/Tooltip.vue";
import { animate, motion, useSpring, useTransform } from "motion-v";
import FlipDigit from "./FlipDigit.vue";
import { locale, t } from './i18n.js';
import { experience_status, experience_with_admission } from "./experience-status.js";
import ExternalMemberDialog from "./ExternalMemberDialog.vue";
import { declined, awaiting_member, copy_seat_link as copy_seat } from "./external-members.js";
import GuestPresence from "./GuestPresence.vue";
import { member_protection, use_guest_state } from "./external-guests.js";
import RequestStatus from "./RequestStatus.vue";
import { delegation_state, moss_avatar, moss_local, moss_running, moss_window_name, report_state_label, report_tone } from "./moss.js";

const pending_seat = ref(null), pending_seat_open = ref(false);
const emit = defineEmits(["detail", "edit", "open-room-message", "return-room", "dismiss-room-return"]);
/** After a `#123` led to another room, the room it came from (ChannelWorkspace.vue room_return); its pill leads back. */
const props = defineProps({ roomReturn: { type: Object, default: null } });
let topic_card = null;
const { view, bridge, field, act, is_running } = inject("discussion");
// The 设置 → 外观 folding level (ChannelWorkspace.vue FOLD_LEVELS); read where messages fold.
const fold_level = inject("fold_level", ref(null));
const fold_keep = inject("fold_keep", ref(null));
// Typing publishes no snapshot: a publish re-renders the whole transcript, hundreds of milliseconds per key in a long room.
const text = field("message-input", { quiet: true });
const text_length = computed(() => [...text.value].length);
const EDITOR_MAX_ROWS = 6;
const LENGTH_WARNING_RATIO = 0.9;
const RETRACT_ESCAPE_WINDOW_MS = 500;
const near_length_limit = computed(() => text_length.value >= bridge.max_message_length * LENGTH_WARNING_RATIO);
const search = field("search-input");
const transcript = ref(null);
const transcript_end = ref(null);
const device_pixel = () => 1 / (window.devicePixelRatio || 1);
const DEVICE_GRID_EPSILON = 1e-7;

/** Snap a floating coordinate to a device pixel inside its viewport bounds. */
function snap_in_viewport(value, minimum, maximum) {
  const pixel = device_pixel();
  return Math.max(Math.ceil(minimum / pixel), Math.min(Math.round(value / pixel), Math.floor(maximum / pixel))) * pixel;
}
let visual_tail_space = 0;

/** Retain only the scroll range needed to keep a collapsed preview's control on screen. */
function set_visual_tail_space(height) {
  if (height === visual_tail_space) return;
  visual_tail_space = height;
  transcript.value?.style.setProperty("--visual-tail-space", `${height}px`);
}

/** Remaining scroll range measured in the same fractional coordinates as an inline panel. */
function visual_tail_room(element) {
  const marker = transcript_end.value;
  if (!marker) return element.scrollHeight - element.clientHeight - element.scrollTop;
  const style = getComputedStyle(element);
  const end = marker.getBoundingClientRect().top + parseFloat(style.paddingBottom);
  const edge = element.getBoundingClientRect().bottom - parseFloat(style.borderBottomWidth);
  return end - edge;
}

/** Remove the temporary range only when the current viewport also fits without it. */
function release_visual_tail_space(element) {
  if (!visual_tail_space) return;
  if (element.scrollTop === 0) { set_visual_tail_space(0); return; }
  const room = Math.floor(visual_tail_room(element));
  if (room >= 1) set_visual_tail_space(Math.max(0, visual_tail_space - room));
}

// Speech settings kept by the local service, read at most once a minute: whether a key is set, each platform's voice, following.
const SPEECH_CHECK_MS = 60000;
// Voices are re-read when a reading starts, so a change in settings is heard right away.
const SPEECH_VOICE_MS = 10000;
let speech_checked = 0, speech = {};
/** Read the local speech settings, reusing an answer younger than `fresh_ms`. */
async function speech_settings(fresh_ms = SPEECH_CHECK_MS) {
  if (Date.now() - speech_checked < fresh_ms) return speech;
  speech_checked = Date.now();
  try { speech = await bridge.local_request("tts-settings", {}); take_speech_switches(speech); } catch { speech = {}; }
  set_speech_ready(Boolean(speech.api_key_ref), Boolean(speech.stt_key_ref));
  return speech;
}
// Read-aloud runs on the local service; a long answer is shown in full before it is read so its sentences can be highlighted.
const reader = use_read_aloud({ bridge, container: () => transcript.value,
  message_of: (id) => view.value.messages.find((message) => message.id === id),
  // An AI member speaks in its platform's voice; the user, program messages and unset platforms use the default voice.
  voice_for: async (name) => (await speech_settings(SPEECH_VOICE_MS)).member_voices?.[bridge.platform_of(name)] || "",
  title: () => room.value?.title || "",
  prepare: async (id) => {
    if (!answer_preview(view.value.messages.find((message) => message.id === id))?.truncated || expanded_answers.value.has(id)) return;
    expanded_answers.value.add(id);
    await nextTick();
  } });
// Voice broadcast announces new replies and room events while on; the switch sits beside the microphone.
const broadcast = use_broadcast({ view, bridge, reader });
// Whether read-aloud and voice input were set up when last read in this browser, so their buttons are in place before
// the read returns; without a service they are not shown at all.
const SPEECH_READY_KEY = "ai-codiscuss-speech-ready";
const VOICE_INPUT_READY_KEY = "ai-codiscuss-voice-input-ready";
const stored_flag = (key) => { try { return localStorage.getItem(key) === "1"; } catch { return false; } };
const speech_configured_here = ref(stored_flag(SPEECH_READY_KEY));
const voice_input_configured = ref(stored_flag(VOICE_INPUT_READY_KEY));
// Shown when the service is set up and not switched off in "Settings → Speech".
const speech_ready = computed(() => speech_configured_here.value && speech_switches.reading);
const voice_input_ready = computed(() => voice_input_configured.value && speech_switches.input);
/** Show the speech buttons as the latest read says and remember it for the next visit. */
function set_speech_ready(reading, input) {
  speech_configured_here.value = reading;
  voice_input_configured.value = input;
}
// Remembered as shown (set up and switched on), so the next visit starts with the same buttons.
watch([speech_ready, voice_input_ready], ([reading, input]) => {
  try { localStorage.setItem(SPEECH_READY_KEY, reading ? "1" : "0"); localStorage.setItem(VOICE_INPUT_READY_KEY, input ? "1" : "0"); } catch { /* Shown only after the read next time. */ }
});
// Voice input inserts recognized text where the caret was in the composer.
const voice = use_voice_input({ bridge, on_text: (spoken) => {
  const area = prompt.value?.textareaRef, value = text.value || "";
  const start = area ? area.selectionStart : value.length, end = area ? area.selectionEnd : value.length;
  text.value = `${value.slice(0, start)}${spoken}${value.slice(end)}`;
  // On touch screens focusing would raise the keyboard over the send key, so the text is only inserted.
  nextTick(() => { if (ENTER_SENDS) area?.focus(); area?.setSelectionRange(start + spoken.length, start + spoken.length); });
} });
// Tap, hold or Space to talk, the same as on the welcome page's composer.
const voice_press = use_voice_press({ voice, textarea: () => prompt.value?.textareaRef, text, busy: () => is_running("send") || !voice_input_ready.value });
const voice_hold = voice_press.hold;
// Where "listen from here" shows for text selected in a message, with the selection kept for the click.
const listen_here = ref(null);
// The phone toolbar has room for three buttons, so read-aloud joins the "more" menu there.
const narrow_query = window.matchMedia("(max-width: 700px)");
const narrow = ref(narrow_query.matches);
const track_narrow = (event) => { narrow.value = event.matches; };
watch(() => view.value.room?.id, () => set_visual_tail_space(0), { flush: "sync" });
// "Listen from here" waits until a selection has settled (pointer released, no change for a moment), and shows only when
// speech is configured on this computer; most selections are for copying.
const LISTEN_SETTLE_MS = 350;
// The offer pills and the comment box sit just above the selection (below it when there is no room), kept on screen.
const QUOTE_OFFER_WIDTH = 190;
const QUOTE_OFFER_HEIGHT = 28;
const QUOTE_COMMENT_WIDTH = 440;
const QUOTE_COMMENT_HEIGHT = 92;
const QUOTE_GAP = 6;
let listen_timer = 0, pointer_down = false, selection_check = 0;
const speech_configured = async () => Boolean((await speech_settings()).api_key_ref) && speech_switches.reading;
// A selection being added to the chat: `{ id, range, text, to, touch, left, top }`, waiting for an optional comment.
const quoting = ref(null);
const quote_comment = ref("");
const quote_input = ref(null);
// A quoted passage reopened from its number mark: `{ excerpt, range, left, top }`.
const mark_editing = ref(null);
const MARK_CARD_WIDTH = QUOTE_COMMENT_WIDTH;
const MARK_CARD_HEIGHT = QUOTE_COMMENT_HEIGHT;
// Number marks at the end of each quoted passage still in the composer: message id → [{ number, left, top }].
const excerpt_marks = ref(new Map());
/** Hide the offer while a selection is changing and check again once it settles. */
function schedule_listen() {
  listen_here.value = null;
  selection_check += 1;
  window.clearTimeout(listen_timer);
  if (!pointer_down) listen_timer = window.setTimeout(track_selection, LISTEN_SETTLE_MS);
}
// Pressing the offer or the comment box must not hide it before its click lands; pressing elsewhere drops the comment box.
const on_offer = (event) => Boolean(event.target.closest?.(".channel-listen-mark, .channel-listen-pill, .selection-comment, .excerpt-mark, .excerpt-edit"));
// Only a mouse or pen holds the offer until release: iOS sends no pointerup or pointercancel after a long-press selection
// or a handle drag, so a touch press would hold it until the next touch; touch selections rely on the settle delay alone.
const press = (event) => { if (on_offer(event)) return; pointer_down = event.pointerType !== "touch"; if (quoting.value) cancel_quote(); if (mark_editing.value) close_mark(); };
const release = (event) => { if (on_offer(event)) return; pointer_down = false; schedule_listen(); };
/** Fixed place `{ left, top }` for a box of this size above the range's start, or below its end when there is no room. */
function place_by(range, width, height) {
  const rects = range.getClientRects(), first = rects[0] || range.getBoundingClientRect(), last = rects[rects.length - 1] || first;
  const floor = transcript.value?.getBoundingClientRect().top ?? 0;
  const above = first.top - height - QUOTE_GAP;
  const ratio = window.devicePixelRatio || 1;
  const x = Math.round((above >= floor ? first.left : last.right - width / 2) * ratio);
  const left = Math.max(Math.ceil(8 * ratio), Math.min(x, Math.floor((window.innerWidth - width - 8) * ratio))) / ratio;
  const y = above >= floor ? Math.max(Math.ceil(floor * ratio), Math.round(above * ratio)) : Math.ceil((last.bottom + QUOTE_GAP) * ratio);
  return { left, top: y / ratio };
}
/** Offer quoting (and, with speech configured, reading from) a selection made inside a message's text. */
async function track_selection() {
  // A share page has no conversation to add a quote to.
  if (quoting.value || view.value.share) return;
  const selection = document.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const start = range && (range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement);
  const body = start?.closest(".channel-answer > .channel-message-text");
  const card = body && transcript.value?.contains(body) ? body.closest(".channel-message[data-message-id]") : null;
  const text = card ? range.toString().replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim() : "";
  if (!text) { listen_here.value = null; return; }
  const kept = range.cloneRange();
  // Both buttons show together: wait for whether speech is set up before offering, and drop the offer if the selection
  // changed meanwhile.
  const check = ++selection_check;
  const speech = await speech_configured().catch(() => false);
  if (check !== selection_check || pointer_down || quoting.value) return;
  // On touch screens the system's own selection menu sits next to the selection, so the buttons wait above the composer instead.
  const touch = window.matchMedia("(pointer: coarse)").matches;
  const all = body.textContent;
  let to = body.contains(kept.endContainer) ? text_offset(body, kept.endContainer, kept.endOffset) : all.length;
  let from = text_offset(body, kept.startContainer, kept.startOffset);
  // A triple-click ends at the next block, taking the blank between blocks, which has no box to mark: trim it off
  // (2026-11-26 user #12560: notes on whole list items lost their underline and number).
  while (to > from && /\s/.test(all[to - 1])) to--;
  while (from < to && /\s/.test(all[from])) from++;
  listen_here.value = { id: Number(card.dataset.messageId), range: kept, text, from, to, speech, touch, ...place_by(kept, QUOTE_OFFER_WIDTH, QUOTE_OFFER_HEIGHT) };
}
/** Open the comment box for the offered selection, keeping the selected text highlighted meanwhile. */
async function start_quote() {
  const offer = listen_here.value;
  listen_here.value = null;
  quoting.value = { ...offer, ...place_by(offer.range, QUOTE_COMMENT_WIDTH, QUOTE_COMMENT_HEIGHT) };
  quote_comment.value = "";
  hold_selection(offer.range);
  document.getSelection()?.removeAllRanges();
  await nextTick();
  quote_input.value?.focus();
}
/** Keep the comment box (or a mark's edit card) beside its passage while the transcript scrolls. */
function place_quote() {
  if (quoting.value && !quoting.value.touch) Object.assign(quoting.value, place_by(quoting.value.range, QUOTE_COMMENT_WIDTH, QUOTE_COMMENT_HEIGHT));
  if (mark_editing.value?.range) Object.assign(mark_editing.value, place_by(mark_editing.value.range, MARK_CARD_WIDTH, MARK_CARD_HEIGHT));
}
/** Open a quoted passage's edit card from its number mark, highlighting the passage again. */
function open_mark(excerpt_id) {
  cancel_quote();
  const excerpt = file_preview.excerpts.find((item) => item.id === excerpt_id);
  const range = excerpt && excerpt_range(document.getElementById(`channel-answer-${excerpt.message_id}`), excerpt.from, excerpt.to);
  if (!range) return;
  hold_selection(range);
  // Docked above the composer on touch screens, as adding a note is: one control for writing a note either way.
  mark_editing.value = { excerpt, range, touch: window.matchMedia("(pointer: coarse)").matches, ...place_by(range, MARK_CARD_WIDTH, MARK_CARD_HEIGHT) };
}
// The notes list in the composer: open or closed, so editing one note on a phone can close it.
const excerpt_list_open = ref(false);
/**
 * Edit a listed note. On a phone it is edited in the same bar at the bottom as a note being added (user 2026-11-17:
 * a different box inside the list made the same action look like two), so the list closes first; elsewhere in the row.
 */
function edit_listed_excerpt(excerpt) {
  if (!window.matchMedia("(pointer: coarse)").matches) { editing_excerpt.value = editing_excerpt.value === excerpt.id ? 0 : excerpt.id; return; }
  excerpt_list_open.value = false;
  cancel_quote();
  mark_editing.value = { excerpt, range: null, touch: true };
}
/** The docked edit box's line naming its note: its number and the start of the quoted text. */
function mark_context(excerpt) {
  return t('修改注释 {value1} · {value2}', { value1: file_preview.excerpts.indexOf(excerpt) + 1, value2: excerpt.text.replace(/\s+/g, " ").trim() });
}
function close_mark() {
  mark_editing.value = null;
  hold_selection(null);
}
function save_mark(comment) {
  mark_editing.value.excerpt.comment = comment;
  close_mark();
}
function remove_mark() {
  remove_excerpt(mark_editing.value.excerpt);
  close_mark();
}
function cancel_quote() {
  quoting.value = null;
  hold_selection(null);
}
/** Put the selection and its comment in the composer as an excerpt of its message, numbered in place. */
function submit_quote() {
  const { id, text, from, to } = quoting.value;
  const author = view.value.messages.find((message) => message.id === id)?.author || "";
  add_excerpt({ path: `#${id}`, name: bridge.display_name(author), message_id: id, start: 0, end: 0, text, from, to, comment: quote_comment.value.trim() });
  cancel_quote();
}
function quote_keydown(event) {
  if (event.isComposing) return;
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel_quote(); }
  else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submit_quote(); }
}
// Name of the CSS highlight underlining quoted passages in messages; the file preview keeps its own.
const QUOTED_HIGHLIGHT = "excerpt-quoted";
/** Re-measure where each quoted passage ends, for its number mark, and underline the passages. */
function place_marks() {
  const marks = new Map(), ranges = [];
  file_preview.excerpts.forEach((excerpt, index) => {
    // A visual's result is not text of its message, so it has no place to mark there.
    const body = !excerpt.visual_key && excerpt.message_id && document.getElementById(`channel-answer-${excerpt.message_id}`);
    const place = body && excerpt_mark_place(body, body.parentElement, excerpt.to);
    if (!place) return;
    const range = excerpt_range(body, excerpt.from, excerpt.to);
    if (range) ranges.push(range);
    marks.set(excerpt.message_id, [...(marks.get(excerpt.message_id) || []), { id: excerpt.id, number: index + 1, ...place }]);
  });
  // Runs after every transcript update; a new Map with the same marks would redraw the whole transcript once more.
  if (!same_value(excerpt_marks.value, marks)) excerpt_marks.value = marks;
  if (!globalThis.CSS?.highlights || typeof Highlight !== "function") return;
  if (ranges.length) CSS.highlights.set(QUOTED_HIGHLIGHT, new Highlight(...ranges));
  else CSS.highlights.delete(QUOTED_HIGHLIGHT);
}
watch([() => file_preview.excerpts.map((excerpt) => excerpt.id).join(), () => view.value.messages, () => [...expanded_answers.value].join(), narrow], () => nextTick(place_marks), { flush: "post" });
/** Start reading where the selection begins and continue to the latest message. */
function listen_from_selection() {
  const { id, range } = listen_here.value;
  listen_here.value = null;
  document.getSelection()?.removeAllRanges();
  reader.start(id, range);
}
onMounted(() => {
  document.addEventListener("selectionchange", schedule_listen);
  document.addEventListener("pointerdown", press);
  document.addEventListener("pointerup", release);
  // A touch long-press that starts a selection ends in pointercancel, not pointerup.
  document.addEventListener("pointercancel", release);
  narrow_query.addEventListener("change", track_narrow);
  transcript.value?.addEventListener("scroll", schedule_listen, { passive: true });
  transcript.value?.addEventListener("scroll", place_quote, { passive: true });
  window.addEventListener("resize", place_marks);
  // A wide table or code block scrolls sideways inside its message: its marks follow it.
  transcript.value?.addEventListener("scroll", inner_scroll_follower(() => { if (file_preview.excerpts.length) place_marks(); }), { capture: true, passive: true });
  watch(() => room.value?.id, () => { reader.stop(); voice.cancel(); cancel_quote(); });
  // Switching a service off (or losing it) ends what it was doing, so a hidden button leaves nothing playing or recording.
  watch(speech_ready, (ready) => { if (ready) return; if (broadcast.on.value) broadcast.toggle(); reader.stop(); listen_here.value = null; });
  watch(voice_input_ready, (ready) => { if (!ready) voice.cancel(); });
  speech_settings().catch(() => {});
});
onBeforeUnmount(() => { document.removeEventListener("selectionchange", schedule_listen); document.removeEventListener("pointerdown", press); document.removeEventListener("pointerup", release); document.removeEventListener("pointercancel", release); window.removeEventListener("resize", place_marks); window.clearTimeout(listen_timer); narrow_query.removeEventListener("change", track_narrow); reader.stop(); voice.cancel(); hold_selection(null); globalThis.CSS?.highlights?.delete(QUOTED_HIGHLIGHT); });
// A folded excerpt ends at a sentence boundary when one falls past this share of its length.
const MESSAGE_PREVIEW_BOUNDARY_SHARE = 0.6;
// The least of a block cut by the fold that is still worth showing; less, and the excerpt ends before the block.
const MESSAGE_PREVIEW_PART_MIN_ROWS = 2;
const MESSAGE_PREVIEW_PART_MIN_LINES = 2;
// A visual is laid out only once it runs, so the fold assumes this height for it (a frame's default plus its inset and margins)
// and shows at least this much of one it cuts through.
const MESSAGE_VISUAL_ESTIMATE_PX = 280;
const MESSAGE_VISUAL_PART_MIN_PX = 96;
// When that would leave the excerpt under half its height, it may run this far past it to show the block's least part
// (a phone's table rows are several lines tall each, and dropping the table would leave only the opening line).
const MESSAGE_PREVIEW_STRETCH = 1.5;
// Both what counts as long and how much a folded message keeps follow the screen it is read on (user 2026-11-18, #4871:
// an answer of a few lines was folded for passing a character count; user 2026-11-20, #6099: a fixed 160-character
// excerpt kept too little, and how readily messages fold is a reader's choice). Without a level the first one applies.
// `fold`: a message folds when shown whole it is taller than this share of the window; `keep`: the excerpt's share.
// How much the excerpt keeps is a separate choice (设置 → 阅读 → 折叠后显示, user 2026-11-21), also a share of the window's
// height so phones, tablets and computers each keep lines in proportion to what they show.
const MESSAGE_FOLD_LEVELS = { loose: { fold: 1.2 }, standard: { fold: 0.7 }, compact: { fold: 0.5 } };
// User 2026-11-22, #6937: 0.15 / 0.3 / 0.5 kept only a heading or two on a phone, where the headings alone fill a few
// tenths of the window; even the shortest level should show some of the answer itself.
const MESSAGE_FOLD_KEEP_SHARES = { short: 0.35, medium: 0.6, long: 0.9 };
const MESSAGE_FOLD_KEEP_MIN_LINES = 3;
// The message text's size in px (frontend/channel.css `.channel-message-text`), for estimating its height without laying it out.
const MESSAGE_FONT_PX = 16;
const MESSAGE_LINE_PX = 26;
// Space a card takes from the transcript's column on each kind of screen: its margins, padding and borders.
const MESSAGE_CARD_INSET_PX = 78;
const MESSAGE_CARD_INSET_NARROW_PX = 48;
const MESSAGE_READING_WIDTH_PX = 960;
// The share of a line a Latin character takes against a Chinese one.
const MESSAGE_LATIN_WIDTH = 0.47;
// A table cell's padding across and down (frontend/channel.css), and the narrowest a column wraps to before the table scrolls.
const MESSAGE_TABLE_CELL_PADDING_PX = 26;
const MESSAGE_TABLE_ROW_PADDING_PX = 15;
const MESSAGE_TABLE_COLUMN_MIN_PX = 96;
// Widths closer than this fold the same, so a scrollbar appearing does not refold the room.
const MESSAGE_FOLD_WIDTH_STEP_PX = 40;
const MESSAGE_BLOCK_TAGS = /^(P|H[1-6]|UL|OL|PRE|TABLE|BLOCKQUOTE|HR|DIV|SECTION|DETAILS|FIGURE)$/;

/** The text width of a message card and the height above which it folds, for this window. */
function read_fold_area(column_width, reading, scale) {
  const level = Object.hasOwn(MESSAGE_FOLD_LEVELS, fold_level.value) ? MESSAGE_FOLD_LEVELS[fold_level.value] : MESSAGE_FOLD_LEVELS.loose;
  const column = Math.min(column_width || window.innerWidth, reading);
  const width = Math.max(MESSAGE_FOLD_WIDTH_STEP_PX, column - (narrow_query.matches ? MESSAGE_CARD_INSET_NARROW_PX : MESSAGE_CARD_INSET_PX));
  const stepped = Math.round(width / MESSAGE_FOLD_WIDTH_STEP_PX) * MESSAGE_FOLD_WIDTH_STEP_PX;
  // Estimates run at the medium text size; the card text size (channel.css --card-text-scale) scales every line, so
  // measure the column and the screen in medium-size units: larger text wraps sooner, and fewer lines fill the same share.
  const keep_share = MESSAGE_FOLD_KEEP_SHARES[fold_keep.value] || MESSAGE_FOLD_KEEP_SHARES.medium;
  const keep_lines = Math.max(MESSAGE_FOLD_KEEP_MIN_LINES, Math.floor(window.innerHeight * keep_share / (MESSAGE_LINE_PX * scale)));
  return {
    width: Math.round(stepped / scale),
    limit: Math.round(window.innerHeight * level.fold / scale),
    keep_height: keep_lines * MESSAGE_LINE_PX,
  };
}

/** How wide a run of text stands on one line, in px. */
function estimated_text_width(text) {
  let units = 0;
  for (const character of text.trim()) units += character.codePointAt(0) > 0x2E7F ? 1 : MESSAGE_LATIN_WIDTH;
  return units * MESSAGE_FONT_PX;
}

/** The height of a run of text wrapped to `width`. */
function estimated_text_height(text, width, line = MESSAGE_LINE_PX) {
  return Math.max(1, Math.ceil(estimated_text_width(text) / Math.max(MESSAGE_FONT_PX, width))) * line;
}

/** How many characters from the start of `text` fill `width` px of lines, Latin letters counting narrower than Chinese. */
function characters_within(text, width) {
  let used = 0, count = 0;
  for (const character of text) {
    used += character.codePointAt(0) > 0x2E7F ? MESSAGE_FONT_PX : MESSAGE_FONT_PX * MESSAGE_LATIN_WIDTH;
    if (used > width) break;
    count += 1;
  }
  return count;
}

/** The height of one table: columns share the width by how much they hold, and a table too wide for the card scrolls sideways. */
function estimated_table_height(table, width) {
  return estimated_table_rows(table, width).reduce((total, row) => total + row, 0);
}

/** The height of each row of a table, header rows included, in document order. */
function estimated_table_rows(table, width) {
  const rows = [...table.querySelectorAll("tr")].map((row) => [...row.children].map((cell) => estimated_text_width(cell.textContent)));
  const columns = [];
  for (const row of rows) row.forEach((cell, index) => { columns[index] = Math.max(columns[index] || 0, cell); });
  const content = columns.reduce((total, column) => total + column, 0) || 1;
  const share = (index) => Math.max(MESSAGE_TABLE_COLUMN_MIN_PX, width * columns[index] / content - MESSAGE_TABLE_CELL_PADDING_PX);
  return rows.map((row) => MESSAGE_TABLE_ROW_PADDING_PX
    + Math.max(MESSAGE_LINE_PX, ...row.map((cell, index) => Math.ceil(cell / share(index)) * MESSAGE_LINE_PX)));
}

/** Estimate one inline image grid's height (2 columns on desktop and multi-image phones, 1 column for a single phone image). */
function estimated_inline_grid_height(grid, width) {
  const items = [...grid.children];
  if (!items.length) return 0;
  const phone = narrow_query.matches;
  const cols = phone && items.length === 1 ? 1 : 2;
  const gap = phone ? 8 : 10;
  const max_height = phone ? (items.length === 1 ? 260 : 220) : 280;
  const column = Math.max(120, (width - gap * (cols - 1)) / cols);
  let total = 22;
  for (let index = 0; index < items.length; index += cols) {
    let row = 0;
    for (const item of items.slice(index, index + cols)) {
      const style = item.getAttribute("style") || "";
      const ratio = Number(/--image-ratio-num:\s*([0-9.]+)/.exec(style)?.[1]);
      const natural = Number(/--image-natural-width:\s*([0-9.]+)px/.exec(style)?.[1]);
      const height = ratio > 0 ? Math.min(max_height, Math.min(column, natural || column) / ratio) : Math.min(max_height, column * 0.65);
      row = Math.max(row, height);
    }
    total += row + (index > 0 ? gap : 0);
  }
  return total;
}

/** The height of one block element, margins included. */
function estimated_block_height(block, width) {
  const tag = block.tagName;
  if (block.classList?.contains("attachment-inline-grid")) return estimated_inline_grid_height(block, width);
  if (block.hasAttribute?.("data-visual-slot")) return MESSAGE_VISUAL_ESTIMATE_PX;
  if (tag === "PRE") return block.textContent.trimEnd().split("\n").length * MESSAGE_LINE_PX + 54;
  if (tag === "TABLE") return estimated_table_height(block, width) + MESSAGE_FONT_PX;
  if (tag === "HR") return 42;
  if (/^H[1-6]$/.test(tag)) return estimated_text_height(block.textContent, width / 1.2, 32) + 30;
  if (tag === "UL" || tag === "OL") return [...block.children].reduce((height, item) => height + estimated_blocks_height(item, width - 30) + 4, 22);
  if (tag === "BLOCKQUOTE") return estimated_blocks_height(block, width - 35) + 38;
  if (tag === "P") return estimated_text_height(block.textContent, width) + 13;
  return estimated_blocks_height(block, width);
}

/** Estimate how tall rendered message content stands at `width`, without laying it out: this runs for every message. */
function estimated_blocks_height(parent, width) {
  let height = 0, inline = "";
  const end_inline = () => { if (inline.trim()) height += estimated_text_height(inline, width); inline = ""; };
  for (const node of parent.childNodes) {
    if (node.nodeType === Node.ELEMENT_NODE && MESSAGE_BLOCK_TAGS.test(node.tagName)) { end_inline(); height += estimated_block_height(node, width); }
    else inline += node.textContent;
  }
  end_inline();
  return height;
}

let fold_column = 0, fold_reading = MESSAGE_READING_WIDTH_PX, fold_scale = 1, fold_style_key = "";
const fold_area = ref(read_fold_area(fold_column, fold_reading, fold_scale));
function update_fold_area(width_only = false) {
  const area = read_fold_area(fold_column, fold_reading, fold_scale);
  // Only a new width refolds: a phone's keyboard or address bar changes the height alone, and must not refold what is being read.
  const before = fold_area.value;
  if (area.width !== before.width || (!width_only && (area.limit !== before.limit || area.keep_height !== before.keep_height))) fold_area.value = area;
}

/** Read the CSS values only when one of their layout preferences changes. */
function read_fold_style() {
  const root = document.documentElement;
  const key = JSON.stringify([root.dataset.theme, root.dataset.cardText, root.style.getPropertyValue("--channel-reading-width")]);
  if (key === fold_style_key) return false;
  fold_style_key = key;
  const style = getComputedStyle(root);
  fold_reading = parseFloat(style.getPropertyValue("--channel-reading-width")) || MESSAGE_READING_WIDTH_PX;
  fold_scale = parseFloat(style.getPropertyValue("--card-text-scale")) || 1;
  return true;
}
const fold_style_observer = new MutationObserver(() => {
  if (fold_style_key && read_fold_style()) update_fold_area();
});
watch([fold_level, fold_keep], () => update_fold_area());
watch(narrow, () => update_fold_area(true));
onMounted(() => fold_style_observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-card-text", "style"] }));
onBeforeUnmount(() => fold_style_observer.disconnect());
const answer_preview_cache = new WeakMap();
/** Reuse immutable message excerpts while the room refreshes; they are made again for a screen of another size. */
/**
 * A message's folded preview, built when its card is drawn (#8162): building one for every message parsed the whole
 * history's HTML and rendered all its Markdown as the room opened, though only the newest cards are mounted.
 */
function answer_preview(message) {
  if (!message) return null;
  let cached = answer_preview_cache.get(message);
  if (cached?.area !== fold_area.value) answer_preview_cache.set(message, cached = { area: fold_area.value, preview: build_answer_preview(message, fold_area.value) });
  return cached.preview;
}
const message_map = ref(null);
const navigation_keyboard = ref(false);
const active_message = ref(null);
const jump_target = ref(null);
const preview_message = ref(null);
const preview_entry = ref(null);
const preview_is_round = ref(false);
const preview_open = ref(false);
const preview_content = ref(null);
const preview_left = ref(0);
const preview_top = ref(0);
const preview_size = ref(0);
// Critically damped (ζ 1, 3.91 Hz): same snappy pace without underdamped overshoot that snaps text across pixel bounds.
const NAV_SPRING = { type: "spring", mass: 1, stiffness: 604.0197893466687, damping: 49.15362812028044 };
const NAV_PX_SPRING = { ...NAV_SPRING, restDelta: 0.25, restSpeed: 2 };
const PREVIEW_WIDTH = 320;
const PREVIEW_PADDING = 34; // Two 16px paddings and two 1px borders.
const PREVIEW_INSET = 12;
const PREVIEW_GAP = 16;
const WHEEL_LINE_PX = 40; // Firefox reports mouse wheel deltas in lines; one line scrolls about this far natively.
const NAV_ENTRY_HEIGHT = 14;
const NAV_TICK_WIDTH = 8;
const NAV_ACTIVE_WIDTH = 28;
const NAV_READING_WIDTH = 18;
const NAV_TICK_HEIGHT = 1;
const NAV_ACTIVE_HEIGHT = 1.5;
const NAV_HOVER_REACH = 3;
const NAV_HOVER_EXTENSION = 6;
const NAV_TICK_OPACITY = 0.62;
const NAV_READING_OPACITY = 0.72;
const NAV_ACTIVE_OPACITY = 0.88;
const NAV_HOVER_OPACITY = 0.16;
const NAV_EDGE_INSET = 12;
const NAV_TOUCH_SLOP = 8;
const NAV_SCRUB_EDGE = 40; // Scrubbing within this distance of either end auto-scrolls the map.
const NAV_SCRUB_SPEED = 12; // Auto-scroll pixels per frame at the very end.
const NAV_SCRUB_CANCEL = 24; // Releasing this far sideways outside the map cancels the jump.
const NAV_HAPTIC_MS = 8;
let navigation_scrub = null;
let suppress_navigation_click = false;
// Feel.words("smooth, crisp"): m 1, 2.62 Hz, ζ 0.96, no overshoot, settles in 327 ms. A sent message and the transcript
// under it move on this one spring: unhurried enough to read as gliding, damped so it lands without a bounce.
const SEND_SPRING = { type: "spring", mass: 1, stiffness: 270.0323764138049, damping: 31.550710806760762 };
// The sending card rises this far from the composer as it fades in.
const SEND_RISE = 12;
const preview_y = useSpring(0, NAV_PX_SPRING);
const preview_height = useSpring(0, NAV_PX_SPRING);
const preview_visibility = useSpring(0, NAV_SPRING);
const preview_x = useTransform(preview_visibility, [0, 1], [-8, 0]);
const preview_opacity = useTransform(preview_visibility, [0, 1], [0, 1]);
// A group window's messages come from the group's people (`external`, #15906): each shows the name the group gave, the
// owner's own account as the owner, everyone else with the outside-user mark.
const EXTERNAL_SPEAKER = "guest:";
function message_identity(message) {
  if (message.external && !message.external.owner) return bridge.identities[EXTERNAL_SPEAKER];
  if (!message.relay_room) return bridge.identities[message.author];
  const identity = bridge.identities[message.relay_member] || bridge.identities[message.relay_host]
    || Object.values(bridge.identities).find(item => item.label === message.relay_host);
  return identity?.style === "user" ? undefined : identity;
}
function message_name(message) {
  if (message.external) return message.external.sender_name || message.external.sender_id || bridge.display_name(message.author);
  return message.relay_room ? message.relay_host : bridge.display_name(message.author);
}
function relay_label(message) {
  const window = moss_window_name(room_of(message.relay_room));
  if (window) return t('来自 {window}', { window });
  const room = message.relay_title ?? t('已删除的房间');
  return message.relay_relation === 'parent' ? t('父房间主持 · {room}', { room })
    : message.relay_relation === 'child' ? t('子房间主持 · {room}', { room }) : t('来自房间「{room}」的主持人', { room });
}
const preview = computed(() => view.value.messages.find((message) => message.id === preview_message.value));
const preview_group = computed(() => navigation_groups.value.find((group) => group.messages.some((message) => message.id === preview_message.value)));
const preview_round = computed(() => preview_group.value?.label);
const preview_index = computed(() => preview_open.value ? navigation_entries.value.findIndex((entry) => entry.key === preview_entry.value) : -1);
const prompt = ref(null);
const follow_tail = ref(true);
const send_clipped = ref(false);
let sent_position = null;
let debug_log = null;

/** Follow growing status cards until scrolling farther would hide the sent message's heading. */
function follow_destination(element) {
  const bottom = element.scrollHeight - element.clientHeight;
  // An empty room reads from the top (#25166): the topic card first, then the welcome and its workflow choice.
  if (!sent_position && element.querySelector(".channel-empty")) return 0;
  if (!sent_position) return bottom;
  const latest = view.value.messages.at(-1);
  const sending = view.value.sending_previews?.some(card => card.id === sent_position.id) ?? view.value.sending_preview?.id === sent_position.id;
  if (!sending && latest?.submission_id !== sent_position.id) {
    if (typeof debug_log === "function") debug_log("follow", { send: sent_position.id, reason: "send-no-longer-latest", target: bottom });
    sent_position = null;
    return bottom;
  }
  const preview = element.querySelector(`[data-sending-id="${CSS.escape(sent_position.id)}"]`);
  const card = preview || (latest?.submission_id === sent_position.id && element.querySelector(`[data-message-id="${latest.id}"]`));
  if (!card) {
    if (typeof debug_log === "function") debug_log("follow", { send: sent_position.id, reason: "card-not-mounted", target: bottom });
    return bottom;
  }
  const rise = Number((preview ? card.querySelector?.(".channel-message") : card)?.dataset?.entryOffset || 0);
  const heading = element.scrollTop + card.getBoundingClientRect().top - rise - reading_top(element) - READING_OFFSET;
  const target = Math.max(0, Math.min(bottom, heading));
  if (typeof debug_log === "function") debug_log("follow", { send: sent_position.id, message: preview ? null : latest.id,
    reason: target < bottom ? "keep-heading" : "bottom", heading, bottom, target, actual: element.scrollTop });
  return target;
}
const FOLLOW_TAIL_THRESHOLD = 70;
// A room just opened keeps following its end this long while cards settle, unless the reader scrolls by hand: estimated
// heights turning into measured ones make the browser shift the page by itself, and that scroll used to count as the
// reader leaving the end (2026-11-16: first opening a room stopped 70–358px short, with "回到最新" shown).
const ROOM_SETTLE_MS = 8000;
let settle_until = performance.now() + ROOM_SETTLE_MS, moved_by_hand = false;
// Keep a few screens mounted on either side of the reader and use measured heights for evicted rows.
const WINDOW_OVERSCAN = 2;
const WINDOW_MAX_ROWS = 100;
const ESTIMATED_ROW_HEIGHT = 200;
const LOAD_EARLIER_MARGIN = 2000;
// The reader is still scrolling until this long (ms) after their last scroll event. iOS sends scroll events only for
// whole-pixel moves, so the slow end of a swipe's momentum can go quiet for longer than a frame or two.
const SCROLL_SETTLE_MS = 300;
// Scroll events this soon (ms) after a wheel turn, a drag or a scroll key are the reader's; any other scroll the page did
// not write (the browser's own anchoring, a clamp after content shrank) does not hold the page back.
const READER_INPUT_MS = 1000;
// Only Blink and Gecko keep the reading position themselves. Apple's WebKit (Safari and every iOS browser; the font keyword
// -apple-system-body exists only there) reports overflow-anchor since its scroll anchoring shipped in 2026, but that does
// not hold while a touch scroll runs: taking the report at its word, the page left the position to the browser and every
// slice of earlier cards slid what the reader saw down, screen after screen, for seconds after a short swipe (2026-11-17
// recordings). There channel.css turns the browser's anchoring off and the page keeps the position by hand (keep_reading),
// in whole pixels, as WebKit scrolls: a top pad under 1px takes each shift's fraction, which made the text wobble.
const SCROLL_ANCHORING = CSS.supports("overflow-anchor", "auto") && !CSS.supports("font", "-apple-system-body");
const READING_OFFSET = 20;
const room = computed(() => view.value.room);
// MOSS's own room reads as one conversation with it (user #15318, after Claude Duet): its greeting and prompt name it.
// 主理人 and the private chat are both MOSS conversations: they can hand work to rooms and show its send cards (§12.1).
const is_moss = computed(() => ["steward", "steward_private"].includes(room.value?.system_kind));
const is_private_window = computed(() => room.value?.system_kind === "steward_private");
// A group window shows group chat and private instructions from the owner.
const is_group_window = computed(() => room.value?.system_kind === "steward_group");
const group_disabled = computed(() => is_group_window.value && (room.value.archived ||
  !(moss_local.groups?.find(group => group.room === room.value.id)?.enabled ?? room.value.group_enabled)));
const composer_blocked = computed(() => view.value.share || group_disabled.value || view.value.destroying.includes(room.value?.id));
// A MOSS answer to a proactive trigger (a system message, template `steward_proactive`) can be muted from its card:
// the reason goes to this computer's mute list through `steward-mute`, and MOSS leaves that kind out from then on (#15355).
const proactive_requests = computed(() => is_moss.value
  ? new Set(view.value.messages.filter((item) => item.texts?.template === "steward_proactive").map((item) => item.id)) : new Set());
// A scheduled duty's trigger (template `steward_scheduled`, Design_MOSS §3.6): its answer is a 定时汇报 card naming the
// duty, and has no "这条不用告诉我" (deleting the duty stops it).
const scheduled_duties = computed(() => is_moss.value
  ? new Map(view.value.messages.filter((item) => item.texts?.template === "steward_scheduled")
    .map((item) => [item.id, item.texts?.text?.params?.events || item.text])) : new Map());
/** The duty a 定时汇报 answers, or "" for any other card. */
const scheduled_duty = (message) => message.author === "用户" ? "" : scheduled_duties.value.get(message.request_message_id) ?? "";
// Where an answer sent to a chat channel stands (`channel_out`, §3.5); one badge whose words change in place, no reflow.
const CHANNEL_OUT_LABELS = {
  pending: (channel) => [t("待发往{channel}", { channel }), t("正在发到消息渠道")],
  sent: (channel) => [t("已发往{channel}", { channel }), t("已发到消息渠道")],
  failed: (channel) => [t("发往{channel}失败", { channel }), t("发到消息渠道时失败，回答只在这里")],
  dropped: (channel) => [t("未发往{channel}", { channel }), t("发送前复查判断不再需要发出，回答只在这里")],
};
/** The 已发往 badge's words and hover text, both "" for an answer that was not sent to a channel. */
function channel_out_label(message) {
  const out = message.channel_out;
  if (!out) return ["", ""];
  const channel = moss_local.channels?.find((item) => item.id === out.channel)?.label || out.channel || t("消息渠道");
  return (CHANNEL_OUT_LABELS[out.state] || CHANNEL_OUT_LABELS.pending)(channel);
}
// A relay between MOSS's windows names the window, and one sent to a group window says whether MOSS may speak in the group
// (`speak`, §3.4): without it the group's MOSS only does the work and reports back.
const room_of = (id) => view.value.rooms.find((item) => item.id === id);
const relay_mode = (speak) => speak ? t("对外发言") : t("内部指令");
const mute_open = ref(0);
const mute_reason = ref("");
const mute_sending = ref(0);
const muted_answers = reactive(new Set());
/** "" when the card is not a proactive report, else where its "这条不用告诉我" stands. */
function mute_state(message) {
  if (!proactive_requests.value.has(message.request_message_id) || message.author === "用户" || is_share.value) return "";
  if (muted_answers.has(message.id)) return "done";
  return mute_sending.value === message.id ? "sending" : mute_open.value === message.id ? "open" : "ready";
}
function open_mute(message) { mute_open.value = message.id; mute_reason.value = ""; }
async function send_mute(message) {
  const reason = mute_reason.value.trim();
  if (!reason || mute_sending.value) return;
  mute_sending.value = message.id;
  try {
    await bridge.local_request("steward-mute", { message_id: message.id, reason });
    muted_answers.add(message.id);
    mute_open.value = 0;
    bridge.notify("info", t("已记下，同类提醒不再告诉你"));
  } catch (error) { bridge.notify("error", error.message); }
  finally { mute_sending.value = 0; }
}
const moss_picture = computed(() => moss_avatar(view.value.rooms.find((item) => item.id === room.value?.id) || room.value, moss_running(room.value)));
// While an external user is in under the conservative mode, a member that cannot be confined takes no work: its queued
// cards say so instead of "正在唤醒" (external-guests.js member_protection).
const guest_state = use_guest_state(bridge, () => (view.value.access?.can_manage && !view.value.share ? room.value?.id : "")).state;
/** Whether two derived values hold the same data: identical leaves, or Maps, arrays and plain objects with equal entries. */
function same_value(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (left instanceof Map) return left.size === right.size && [...left].every(([key, value]) => right.has(key) && same_value(value, right.get(key)));
  if (left instanceof Set) return left.size === right.size && [...left].every((value) => right.has(value));
  if (Array.isArray(left)) return left.length === right.length && left.every((value, index) => same_value(value, right[index]));
  if (Object.getPrototypeOf(left) !== Object.prototype) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && same_value(left[key], right[key]));
}
/**
 * A computed that keeps its previous value while a recompute yields the same data. Every publish hands over a new view
 * snapshot, so derived Maps and arrays are rebuilt even when the room has not changed; keeping the old reference lets the
 * transcript's v-memo hit instead of re-rendering every card.
 */
const stable_computed = (getter) => computed((previous) => {
  const next = getter();
  return previous !== undefined && same_value(previous, next) ? previous : next;
});
const can_manage = computed(() => Boolean(view.value.access?.can_manage));
// Read inside the cards' slots instead of `view.*` and `room.*`: a slot's reads belong to the child component that renders
// it (UChatMessage, a tooltip), so reading the snapshot there redrew every card on each publish, data changed or not. A
// computed re-reads each snapshot but tells its readers only when its value changes.
const is_share = computed(() => Boolean(view.value.share));
const view_query = computed(() => view.value.query);
const view_source_filter = computed(() => view.value.source_filter);
const current_room_id = computed(() => room.value?.id);
// A host's intent (a rule to remember, or a way of working to save as a workflow) under the answer that raised it, for the
// owner only: the list lives on this computer. Shown from intent to outcome, in the same place; dismissed or lapsed ones go.
// Only the owner's own management view: a cached list in this browser is not a grant to a guest or a shared page.
const owner_experience = computed(() => can_manage.value && !is_share.value && !view.value.guest ? view.value.launch.host_experience : null);
const intent_lines = computed(() => {
  const data = owner_experience.value, lines = new Map();
  if (!data) return lines;
  for (const source of [...(data.history || []), ...(data.suggestions || [])]) {
    const item = experience_with_admission(source, data.admissions || []);
    const room_of = item.source?.room_id ?? item.room_id;
    if ((item.origin || "review") !== "intent" || room_of !== current_room_id.value || item.execution_id == null) continue;
    if (["dismissed", "expired"].includes(item.status)) { lines.delete(item.execution_id); continue; }
    lines.set(item.execution_id, item);
  }
  return lines;
});
// What a review produced and what became of each, from this computer's list (owner only, so rule text stays private):
// on MOSS's daily-review report (by review_id), and on the host's answer to a "$experience-summary" request in this room
// (by the request's message id, summary_message_id).
const experience_outputs = computed(() => {
  const data = owner_experience.value;
  const reports = new Map();
  if (!data) return reports;
  const add = (key, item) => {
    if (!reports.has(key)) reports.set(key, []);
    reports.get(key).push(experience_with_admission(item, data.admissions || []));
  };
  for (const item of [...(data.suggestions || []), ...(data.history || [])]) {
    if (item.stage === "intent") continue;
    if (item.review_id != null) add(item.review_id, item);
    else if (item.summary_message_id != null && (item.source?.room_id ?? item.room_id) === current_room_id.value) add(item.summary_message_id, item);
  }
  return reports;
});
const intent_busy = reactive({});
async function answer_intent(item, action) {
  if (intent_busy[item.id]) return;
  intent_busy[item.id] = true;
  try {
    if (action === "go") await bridge.start_experience_intent(item);
    else await bridge.manage_experience({ action, id: item.id });
  } catch (error) { bridge.notify("error", error.message); }
  finally { delete intent_busy[item.id]; }
}
// Every view snapshot rebuilds these lists, empty ones included; the transcript's v-memo keys on them, so keep the old
// reference while their content is the same.
const sending_previews = stable_computed(() => view.value.sending_previews);
const failed_sends = stable_computed(() => view.value.failed_sends);
const session = stable_computed(() => room.value?.session);
const speaking_turn = stable_computed(() => ["pending", "notified"].includes(room.value?.current_turn?.status)
  && !["paused", "concluded"].includes(room.value.phase) ? room.value.current_turn : null);
const is_manual_member = (member) => member?.access === "manual" && member.status === "active";
const speaking_member = computed(() => (room.value.members || []).find((member) => member.name === speaking_turn.value?.expert));
// Invited manual experts that have not registered yet; each keeps its own notice until it does.
const unregistered_members = computed(() => room.value?.archived ? []
  : (room.value?.members || []).filter(awaiting_member));
const queue_hint = computed(() => {
  const member = speaking_member.value;
  if (!speaking_turn.value || !member) return "";
  const name = bridge.display_name(member.name);
  if (is_manual_member(member)) return member.registered_at ? t('{value1} 是手动启动，轮到它时需到其 AI 会话触发；不接入可在进度看板点「跳过」本次发言', { value1: name }) : "";
  return text.value.trim() ? t('新消息会在 {value1} 回复后交给主持人；可在进度看板点「跳过」本次发言', { value1: name }) : "";
});
const free = computed(() => !["active", "paused"].includes(room.value?.session?.status));
/**
 * The room view lists only recent executions, plans, missed turns and decisions; older ones come with the transcript
 * (`view.history_cards`). Cards read from both: the room view's copy wins, being the newer one.
 */
function with_history(kind, recent) {
  const key_of = (item) => item.key || item.id || item.message_id;
  const items = new Map((view.value.history_cards?.[kind] || []).map((item) => [key_of(item), item]));
  for (const item of recent || []) items.set(key_of(item), item);
  return [...items.values()];
}
const all_executions = computed(() => with_history("executions", room.value.free?.executions));
const executions_by_id = computed(() => new Map(all_executions.value.map((item) => [item.id, item])));
const executions_by_answer = computed(() => {
  const index = new Map();
  for (const item of all_executions.value) {
    if (item.answer_id != null && !index.has(item.answer_id)) index.set(item.answer_id, item);
  }
  return index;
});
const all_decisions = computed(() => with_history("scheduler_decisions", room.value.scheduler_decisions));
const all_arrangements = computed(() => with_history("host_arrangements", room.value.host_arrangements));
const all_cancelled_turns = computed(() => with_history("cancelled_turns", room.value.cancelled_turns));
const all_failure_wakes = computed(() => with_history("failure_wakes", room.value.free?.failure_wakes));
const all_quiet_checkins = computed(() => with_history("quiet_checkins", room.value.free?.quiet_checkins));
/** What the runner last saw a member's software doing; unknown phases keep the generic text. Declared before `free_busy`, which an immediate watch reads during setup. */
const ACTIVITY_LABELS = { thinking: t('正在执行'), command: t('正在运行命令'), tool: t('正在调用工具'), editing: t('正在修改文件'), writing: t('正在撰写回答'), waiting: t('正在等待后台任务') };
/** Active members a free-room message can name; chips appear only when there is a choice. */
const free_members = computed(() => (room.value.free?.members || []).filter((member) => member.status === "active" && !awaiting_member(member)));
/** Declared before `free_busy` too: its cards' line marks (line_marks) read the host. */
const free_host = computed(() => free_members.value.find((member) => member.role === "host"));
/**
 * Who hosted when message `at` was posted (user 2026-11-25, #10406: the host changes over a long task). The site lists
 * each host's term from the event log; live cards (no message ID) and rooms without recorded terms use today's host.
 */
function host_at(at) {
  const terms = room.value.free?.host_terms || [];
  if (typeof at !== "number" || !terms.length) return free_host.value?.name;
  let name = null;
  for (const term of terms) {
    if (term.from != null && term.from > at) break;
    name = term.name;
  }
  return name ?? free_host.value?.name;
}
const detaching_executions = ref(new Set());

/** All room work uses member executions; queued requests stay in the side panel. */
const free_busy = computed(() => {
  if (room.value.archived) return [];
  const reports = new Map(all_executions.value.map((execution) => [execution.id, execution]));
  const wake_replaces = new Map(all_failure_wakes.value.map((wake) => [wake.message_id, wake.execution_id]));
  return (room.value.free?.members || []).flatMap((member) => {
    const execution = member.execution;
    if (execution && ["dispatched", "started"].includes(execution.status)) {
      // The delivery did not take (a manual session refused it, or the software failed before starting) and the runner
      // waits to deliver again; once it does, `attempt` keeps which retry is running.
      const report = reports.get(execution.id);
      const detached = Boolean(report?.background_supplement || detaching_executions.value.has(execution.id));
      const detach_blocked = report?.requests?.some((request) => request.purpose === "discuss_host") ?? false;
      const retry = !detached && execution.retry?.retry_at && !execution.retry.stopped ? execution.retry : null;
      const attempt = !retry && !execution.retry?.stopped ? execution.retry?.attempt || 0 : 0;
      const replaced_id = report?.replaces_execution_id || wake_replaces.get(report?.request_message_id) || 0;
      const replaced = replaced_id ? (reports.get(replaced_id) || { id: replaced_id }) : null;
      const work_message_id = report?.requests?.length
        ? Math.max(...report.requests.map((request) => request.message_id || 0)) || report.request_message_id
        : report?.request_message_id;
      return [{ id: `free-${execution.id}`, author: member.name, member_id: member.id, retry, attempt, replaced,
        text: execution.stale ? t('等待接入程序续租') : retry ? t('等待自动重试')
          : execution.paused_at ? t('已在私聊中暂停，等你补充后接着做') : ACTIVITY_LABELS[execution.activity] || t('正在处理'),
        paused: Boolean(execution.paused_at), stale: execution.stale, working: !retry, created_at: execution.created_at, adapter: member.adapter, capabilities: execution.capabilities,
        activity: execution.activity, activity_at: execution.activity_at, model: execution.model || "", effort: execution.effort || "", notes: execution.notes || 0, last_note: execution.last_note || "", steps: execution.steps || 0, tools: execution.tools || [],
        background_tasks: execution.background_tasks || [],
        execution_id: execution.id, request_message_id: report?.request_message_id, work_message_id, layout_after: report?.layout_after,
        layout_at: report?.layout_at ?? execution.created_at, background: detached || Boolean(report?.background), detached, detach_blocked,
        discussion_request: report?.requests?.find((request) => request.discussion_session_id),
        marks: line_marks(member.name, report) }];
    }
    return [];
  }).sort((left, right) => (left.created_at ?? Infinity) - (right.created_at ?? Infinity));
});
/**
 * What a working card reports while it runs. These change with every progress report (the heartbeat alone moves
 * activity_at), so the transcript's cards leave them out and each card reads them through LiveClock: a report redraws that
 * card's status and tool counts instead of the whole transcript.
 */
const PROGRESS_FIELDS = ["text", "activity", "activity_at", "notes", "last_note", "steps", "tools"];
const working_progress = computed(() => new Map(free_busy.value.map((item) =>
  [item.execution_id, Object.fromEntries(PROGRESS_FIELDS.map((field) => [field, item[field]]))])));
function without_progress(item) {
  const rest = { ...item };
  for (const field of PROGRESS_FIELDS) delete rest[field];
  return rest;
}
function with_progress(message) {
  const progress = message?.execution_id && working_progress.value.get(message.execution_id);
  return progress ? { ...message, ...progress } : message;
}
/**
 * The same reports in the room's member and execution lists, plus the runner's lease renewals, which nothing on the page
 * shows: the transcript's v-memo keys on the rest of the room.
 */
const EXECUTION_PROGRESS_FIELDS = new Set(["activity", "activity_at", "notes", "last_note", "steps", "tools", "lease_until"]);
const execution_shape = (execution) => execution && Object.fromEntries(Object.entries(execution).filter(([key]) => !EXECUTION_PROGRESS_FIELDS.has(key)));
const free_shape = stable_computed(() => {
  const free = room.value.free;
  if (!free) return free;
  return { ...free, members: (free.members || []).map((member) => member.execution ? { ...member, execution: execution_shape(member.execution) } : member),
    executions: (free.executions || []).map(execution_shape) };
});
/** Requests that name who answers next: a user's @, a host dispatch, a message to the host. Internal wake-ups are not. */
const QUEUED_PURPOSES = new Set(["ask", "route", "group", "all"]);
/**
 * Requests not yet delivered, shown at once as the member's card (user 2026-11-21, an exception to "only work that has
 * happened"): who answers is known when the message is sent, so the card need not wait for the runner to deliver.
 * Discussion turns have their own arrangement cards; a member that cannot be taken over shows an undeliverable card.
 */
/**
 * Pending requests eligible for a slot card: hide a retried/interrupted request only when a newer *visible* request
 * of the same member is in the same next delivery batch (`next_batch`), so an earlier card never vanishes behind a
 * hidden analysing route card or a request from a separate delivery lane.
 */
function visible_pending_requests(requests, predicate) {
  const eligible = (requests || []).filter(predicate).sort((left, right) => left.id - right.id);
  const latest_batch = new Map();
  for (const request of eligible) {
    if (request.next_batch) latest_batch.set(request.member_id, request.id);
  }
  return eligible.filter((request) => {
    const newer = latest_batch.get(request.member_id);
    const hidden = request.retried && request.next_batch && newer !== request.id;
    if (hidden && typeof debug_log === "function") debug_log("card-hidden", { request: request.id, message: request.message_id,
      reason: "newer-visible-in-next-batch", newer });
    return !hidden;
  });
}
const free_queued = computed(() => {
  // A share page is frozen in time: a request pending when it was made would say "waking" forever.
  if (room.value.archived || view.value.query || view.value.share) return [];
  const members = new Map((room.value.free?.members || []).map((member) => [member.id, member]));
  // Requests bundled into the same next execution share one wake-up; separate lanes wait for the next turn.
  const waking = new Set();
  const requests = room.value.free?.requests || [];
  const visible = visible_pending_requests(requests, (request) => request.status === "pending" && !request.execution_id
    && QUEUED_PURPOSES.has(request.purpose) && !request.discussion_session_id
    && members.get(request.member_id)?.status === "active" && !members.get(request.member_id).adopt_error
    // While smart scheduling is still judging an unnamed message the host is not woken yet (user 2026-11-23, #7974):
    // only the "analysing" card shows, and the host's card appears once the judgment says it takes the message.
    && !(request.purpose === "route" && routing_messages.value.has(request.message_id) && !scheduler_decisions.value.get(request.message_id)?.length));
  const has_batch = new Set(visible.filter((request) => request.next_batch).map((request) => request.member_id));
  const cards = visible.map((request) => {
      const member = members.get(request.member_id);
      const busy = ["dispatched", "started"].includes(member.execution?.status);
      const in_batch = Boolean(request.next_batch);
      const waits_batch = !in_batch && has_batch.has(member.id);
      const later = !waits_batch && waking.has(member.id);
      if (!waits_batch) waking.add(member.id);
      // The same states as the member's line in the side panel: a manual member is not woken by the runner, and one
      // out of quota is not delivered to until it recovers.
      const paused = member_protection(guest_state.value, member, view.value.launch?.room_models?.room_id === room.value?.id ? view.value.launch.room_models : null)?.paused;
      const text = paused ? t('暂停接单：外部用户在场，保守档下不投递；对方离开或切到信任档后再处理')
        : member.access === "manual" ? t('等它在自己的会话里接入')
        : member.quota_until ? t('额度已用尽，预计 {time} 恢复', { time: format_clock_time(member.quota_until * 1000, { hour: "2-digit", minute: "2-digit" }) })
        : busy ? t('排队中：等当前执行结束')
        : waits_batch ? t('排队中：等上一轮结束')
        : later ? (in_batch ? t('将和上一条一起处理') : t('排队中：等上一轮结束'))
        : member.held_until ? t('排队中：等上一轮结束') : t('正在唤醒');
      const queued_at = request.layout_at ?? request.created_at;
      return { id: `queued-${request.id}`, author: member.name, member_id: member.id, queued: true, slot_card: true, text,
        compact_queue: busy && member.access !== "manual" && !member.quota_until, created_at: queued_at, request_message_id: request.message_id,
        layout_after: request.layout_after ?? request.message_id, layout_at: queued_at, marks: line_marks(member.name, null) };
    });
  for (const { message, members: recipients } of view.value.recipient_previews || []) {
    for (const member of recipients) {
      if (requests.some(request => request.message_id === message.id && request.member_id === member.id)) continue;
      const busy = ["dispatched", "started"].includes(member.execution?.status);
      const created_at = Date.parse(message.created_at) / 1000;
      cards.push({ id: `receipt-${message.id}-${member.id}`, author: member.name, member_id: member.id,
        queued: true, slot_card: true, provisional: true, created_at, request_message_id: message.id,
        layout_after: message.id, layout_at: created_at, marks: line_marks(member.name, null),
        compact_queue: busy && member.access !== "manual" && !member.quota_until,
        text: busy ? t('排队中，等它做完当前工作') : t('等待开始…') });
    }
  }
  return cards;
});
const free_now = ref(Math.floor(Date.now() / 1000));
/** Each busy or queued member keeps its own card, so the elapsed time ticks while any is shown. */
watch(() => free_busy.value.length > 0 || free_queued.value.length > 0, (busy, _previous, cleanup) => {
  if (!busy) return;
  free_now.value = Math.floor(Date.now() / 1000);
  const timer = setInterval(() => { free_now.value = Math.floor(Date.now() / 1000); }, 1000);
  cleanup(() => clearInterval(timer));
}, { immediate: true });
/**
 * Reads the ticking clock for its slot only: the slot renders inside this component, so each second redraws just the
 * elapsed texts instead of the whole transcript (a 580-message room spent most of every second redrawing it).
 */
// With a working card as `message`, the slot's `work` is that card with its latest progress (see working_progress). Both
// are getters, so a slot that reads only `work` does not redraw every second.
const LiveClock = { props: { message: { type: Object, default: null } },
  setup: (props, { slots }) => () => slots.default?.({ get now() { return free_now.value; }, get work() { return with_progress(props.message); },
    // Process notes, by execution: each arriving note or opened fold redraws only the cards that read them.
    get note_map() { return execution_notes.value; } }) };
const free_working = computed(() => view.value.query ? [] : free_busy.value);
/** Late text is owner-only and fetched only when its fold opens; never cache it across rooms or loss of access. */
const late_answers = ref(new Map());
// Separate sources, compared one by one: a getter returning a new array fired on every view update, and the new Map
// redrew the whole transcript each time.
watch([() => room.value.id, () => view.value.access?.can_manage], () => { late_answers.value = new Map(); });
async function load_late_answer(execution_id, event) {
  if (!event.target.open || !view.value.access?.can_manage || late_answers.value.has(execution_id)) return;
  const room_id = room.value.id;
  late_answers.value = new Map(late_answers.value).set(execution_id, null);
  try {
    const answer = await bridge.request(`/api/rooms/${room_id}/executions/${execution_id}/late-answer`);
    if (room.value.id === room_id && view.value.access?.can_manage) late_answers.value = new Map(late_answers.value).set(execution_id, answer);
  } catch (error) {
    if (room.value.id !== room_id) return;
    late_answers.value.delete(execution_id);
    event.target.open = false;
    bridge.notify("error", t('未采纳的回答读取失败：{value1}', { value1: error.message }));
  }
}
/** What a working card calls a tool: its own name, or the kind of action for software that does not report names. */
const TOOL_KIND_LABELS = { command: t('命令'), editing: t('编辑'), tool: t('工具') };
const tool_label = (item) => item.tool || TOOL_KIND_LABELS[item.phase];
// A completed run's phases are immutable. Cache both the result (including an empty list) and any in-flight read.
const run_segments = new Map();
/** Read a finished execution's phases, or return the cached list synchronously. */
function read_run_segments(id) {
  const room_id = room.value.id;
  const share = is_share.value;
  const path = `/api/rooms/${room_id}/timeline`;
  const key = JSON.stringify([share, room_id, id]);
  if (run_segments.has(key)) return run_segments.get(key);
  const reading = (share
    ? bridge.request(path).then(({ executions }) => executions.find((item) => item.source === "free" && item.id === id)?.segments || [])
    : bridge.request(`${path}/segments?ids=${id}`).then(({ segments }) =>
      (segments[id] || []).map(([phase, tool, start_ms, end_ms]) => ({ phase, tool, start_ms, end_ms }))))
    .then((items) => {
      run_segments.set(key, items);
      return items;
    }, (error) => {
      run_segments.delete(key);
      throw error;
    });
  run_segments.set(key, reading);
  return reading;
}
/** How many background tasks the working card's execution still has running. */
const background_running = (message) => (message.background_tasks || []).filter((task) => task.state === "running").length;
async function read_note_texts(room_id, execution_id) {
  const { notes } = await bridge.request(`/api/rooms/${room_id}/executions/${execution_id}/notes`);
  return notes;
}
async function load_notes(execution_id) {
  const room_id = room.value.id;
  const early = note_preloads.get(execution_id);
  note_preloads.delete(execution_id);
  try {
    const notes = await (early ? early.catch(() => read_note_texts(room_id, execution_id)) : read_note_texts(room_id, execution_id));
    if (room.value.id === room_id && notes.length >= (execution_notes.value.get(execution_id)?.length || 0)) {
      execution_notes.value = new Map(execution_notes.value).set(execution_id, notes);
    }
  } catch (error) { return error.message || t('过程说明读取失败'); }
}
// Reads of folded notes, by execution. Kept out of execution_notes until opened: that map redraws every card that reads
// it (each through LiveClock), which must not happen for every card scrolled past.
const NOTE_PRELOAD_CONCURRENCY = 2;
const note_preloads = new Map();
const note_preload_queue = new Set();
let note_preloads_running = 0;
watch(() => room.value.id, () => { note_preloads.clear(); note_preload_queue.clear(); });
/** Queue a folded row's notes while it is near the screen; the row reached last is read first. */
function preload_notes(execution_id, near) {
  if (!near) { note_preload_queue.delete(execution_id); return; }
  if (note_preloads.has(execution_id)) return;
  note_preload_queue.add(execution_id);
  run_note_preloads();
}
function run_note_preloads() {
  while (note_preloads_running < NOTE_PRELOAD_CONCURRENCY && note_preload_queue.size) {
    const execution_id = [...note_preload_queue].at(-1);
    note_preload_queue.delete(execution_id);
    note_preloads_running += 1;
    const reading = read_note_texts(room.value.id, execution_id);
    note_preloads.set(execution_id, reading);
    // A failed read is forgotten: opening the row reads again and reports any failure there.
    reading.catch(() => { if (note_preloads.get(execution_id) === reading) note_preloads.delete(execution_id); })
      .finally(() => { note_preloads_running -= 1; run_note_preloads(); });
  }
}
/** Execution ids whose working notes are unfolded; folded by default to the latest note. */
function toggle_working_notes(execution_id) {
  const open = new Set(open_working_notes.value);
  if (!open.delete(execution_id)) open.add(execution_id);
  open_working_notes.value = open;
}
const wants_working_notes = item => item.retry || open_working_notes.value.has(item.execution_id);
watch(() => free_busy.value.filter(wants_working_notes)
  .map(item => `${item.execution_id}:${item.notes}`).join(), () => {
  const room_id = room.value.id;
  for (const item of free_busy.value.filter(wants_working_notes)) {
    if (item.notes <= (execution_notes.value.get(item.execution_id)?.length || 0)) continue;
    load_notes(item.execution_id).then(error => {
      if (error && room.value.id === room_id && open_working_notes.value.has(item.execution_id)) bridge.notify("error", error);
    });
  }
}, { immediate: true });
/** Sources nearly every card has; the header names only the rare ones (user 2026-11-21, #6448). */
// "external": a group window's message from the chat group; its sender's name already says where it came from.
const QUIET_SOURCES = new Set(["user", "cli", "api", "auto", "external"]);
/** The execution that delivered an answer, when the room still lists it. */
function answer_execution(message) {
  return executions_by_answer.value.get(message.id);
}
/**
 * Which line a card's work belongs to (user 2026-11-20, "多线开发"): the main line is the speaking order the host or the
 * owner set (relay steps, members in turn); a branch is work the owner or host named a member for directly, alongside it.
 * The host's own cards are marked as the host's. Returns the badges for the card header and the class for its edge.
 */
function line_marks(author, execution, kind = "", at = null) {
  // One way to say "the host" on every card (user 2026-11-21): a host note is marked 主持 as well.
  const host = host_at(at) === author || kind === "moderation";
  const line = execution?.line;
  const badges = [];
  if (host) badges.push({ key: "host", label: t('主持'), title: t('主持人：接收未点名的消息并分派工作') });
  if (execution?.followup_of) {
    badges.push({ key: "followup", label: t('续报'), title: t('执行 #{value1} 留下的后台任务在它结束后才回报，这是成员接着交来的结果', { value1: execution.followup_of }) });
  }
  if (execution?.scheduled) {
    badges.push({ key: "scheduled", label: t('定时回报'), title: t('主持人在自己的软件里设的定时到点后，自己起了一轮交来的结果') });
  }
  if (line?.kind === "main") {
    badges.push({ key: "main", label: line.by === "user" ? t('主线 · 第 {value1} 位', { value1: line.step }) : t('主线 · 第 {value1} 棒', { value1: line.step }),
      title: t('按发言顺序推进的主线') });
  } else if (line?.kind === "branch") {
    badges.push({ key: "branch", label: t('支线'), title: line.by === "user" ? t('用户直接点名，不占发言顺序，与主线并行') : t('主持人直接点名，不占发言顺序，与主线并行') });
  }
  return { badges, edge: line?.kind === "branch" ? "is-branch-line" : host ? "is-host-line" : "" };
}
const dispatches = computed(() => new Map((room.value.free?.dispatches || []).map((item) => [item.message_id, item])));
/** What becomes of a host dispatch once its members end (user 2026-11-20), shown on the dispatch message itself. */
function dispatch_badges(message_id) {
  const dispatch = dispatches.value.get(message_id);
  if (!dispatch) return [];
  const marks = {
    relay: { label: t('接力，最后交回主持'), title: t('按顺序一棒接一棒，最后一棒做完交回主持人') },
    handoff: { label: t('做完交回主持'), title: t('派出的成员都结束后（含失败）唤醒主持人，由它决定下一步') },
    direct: { label: t('做完直接给你'), title: t('成员的回答直接给你，不再交回；失败时仍交回主持人') },
    detach: { label: t('后台，不交回'), title: t('后台进行，谁也不等它；做完不交回，失败时通知主持人') },
  };
  // `goes`: where the work goes next, shown after where the card came from (user 2026-11-21).
  const badges = [{ key: "dispatch", goes: true, ...marks[dispatch.mode] }];
  if (dispatch.detached.length) {
    badges.push({ key: "detached", goes: true, label: t('另有后台：{value1}', { value1: dispatch.detached.map((name) => bridge.display_name(name)).join('、') }),
      title: t('这些成员在后台进行，做完不交回') });
  }
  return badges;
}
/** How long the working card has run or waited, with the retry attempt when it is being redelivered. */
function working_elapsed(message, now, { show_replaced = false } = {}) {
  const spent = format_elapsed(Math.max(0, now - message.created_at));
  const text = message.waiting ? t('手动启动{value1}', { value1: message.created_at ? t(' · 已等 {value1}', { value1: spent }) : '' })
    : message.queued ? t('已等 {value1}', { value1: spent }) : t('已用 {value1}', { value1: spent });
  if (show_replaced && message.replaced && !message.attempt) return t('重试 · {value1}', { value1: text });
  return text + (message.attempt ? t(' · 第 {value1}/{value2} 次重试', { value1: message.attempt, value2: MAX_DELIVERY_RETRIES }) : '');
}
/** Hover text for a host failure wake-up card, naming the failed run it replaced. */
function replaced_title(replaced) {
  const elapsed = replaced.created_at && replaced.finished_at ? format_elapsed(Math.max(0, replaced.finished_at - replaced.created_at)) : "";
  if (elapsed && replaced.result) return t('上次执行 #{id} 耗时 {elapsed} 后失败，已自动重试：{reason}', { id: replaced.id, elapsed, reason: replaced.result });
  if (elapsed) return t('上次执行 #{id} 耗时 {elapsed} 后失败，已自动重试', { id: replaced.id, elapsed });
  if (replaced.result) return t('上次执行 #{id} 失败，已自动重试：{reason}', { id: replaced.id, reason: replaced.result });
  return t('上次执行 #{id} 失败，已自动重试', { id: replaced.id });
}
/**
 * The working card's one status line: the phase while output keeps coming, a warning only after a long silence.
 * Silence while a command runs is expected, so it is named as such instead of a possible hang.
 */
function working_status(message, now) {
  if (message.stale) return { text: message.text, live: false, warning: true };
  // Data shown after the page was hidden or offline may be old; silence counts only up to when it was last current.
  const observed = view.value.observed_until ? Math.min(now, Math.floor(view.value.observed_until / 1000)) : now;
  const silent = Math.max(0, observed - (message.activity_at || message.created_at));
  // Paused from the private chat: its software is stopped on purpose, so the silence is no hang.
  if (message.paused) return { text: message.text, live: false };
  if (message.queued) return { text: message.text, live: true };
  if (!message.working || !shows_progress(message) || silent < STALL_SECONDS) return { text: message.text, live: message.working };
  if (message.activity === "command") return { text: t('命令已运行 {value1}', { value1: format_elapsed(silent) }), live: true };
  if (message.activity === "waiting") return { text: t('正在等待后台任务，已 {value1}', { value1: format_elapsed(silent) }), live: true };
  // Deep reasoning reports nothing until it ends; only a much longer silence there suggests a hang.
  if (message.activity === "thinking" && silent < THINKING_STALL_SECONDS) return { text: t('正在执行，已 {value1}无中间输出', { value1: format_elapsed(silent) }), live: true };
  return { text: t('已 {value1}无输出，可能卡住', { value1: format_elapsed(silent) }), live: false, warning: true };
}
// A relay stopped at a user gate takes the owner's next unaddressed message as the owner's step.
const relay_waits_owner = computed(() => free.value && Boolean(room.value?.speaking_order?.sequence?.waiting_user));
/** Says in the note line who the draft will reach: the @mentioned members, else the host. */
const recipient_hint = computed(() => {
  // MOSS's room has one member and it is MOSS: no host or member names, only whether it is free (#15332 suggestion 3).
  if (is_moss.value || is_group_window.value) {
    const busy = (room.value?.free?.queued_messages?.busy_members || []).length;
    // The prompt already says 给 MOSS 发消息; the line below speaks only when sending would queue (#15598).
    return busy ? t('{value1} 正忙，这条先排队；可在排队项上插话或打断', { value1: t("MOSS") }) : "";
  }
  if (composer_mode.value === "image" && !host_request.value) {
    if (media_job.value?.running) return t("正在生成图片，完成后作为附件发到房间，不唤醒成员");
    return t("API 生图（{model}）· 生成结果作为附件发到房间，不唤醒成员", { model: media_params.value.model || image_settings.value?.model || t("默认") });
  }
  if (composer_mode.value === "video" && !host_request.value) {
    if (media_job.value?.running) return t("正在生成视频，完成后作为附件发到房间，不唤醒成员");
    return t("API 视频生成（{model}）· 生成结果作为附件发到房间，不唤醒成员", { model: media_params.value.model || video_settings.value?.model || t("默认") });
  }
  // Until the room is read its members are unknown, not absent: say nothing rather than "只作留言" (#16982).
  if (!Array.isArray(room.value?.members)) return "";
  const named_group = (aliases) => aliases.some((alias) => MENTION_PATTERN(alias).test(draft_prose.value));
  if (free.value && named_group(SEQUENTIAL_ALIASES)) return t('依次发给 {value1}，前一位结束后下一位开始', { value1: in_turn(free_members.value).map((member) => bridge.display_name(member.name)).join(" → ") });
  if (free.value && named_group(ALL_ALIASES)) return t('发给 {value1}', { value1: free_members.value.map((member) => bridge.display_name(member.name)).join("、") });
  const found = bridge.mentioned_members(text.value, free_members.value.map((member) => member.name));
  const named = free_members.value.filter((member) => found.has(member.name));
  // Who is at work right now decides what sending does (user 2026-11-23, #8182): say it before the owner sends.
  const queue = room.value?.free?.queued_messages;
  const busy = new Set(queue?.busy_members || []);
  const names = (members) => members.map((member) => bridge.display_name(member.name)).join("、");
  if (named.length && free.value) {
    const waiting = named.filter((member) => busy.has(member.name));
    const ready = named.filter((member) => !busy.has(member.name));
    if (!ready.length) return t('{value1} 正忙，这条先排队；可在排队项上插话或打断', { value1: names(waiting) });
    if (waiting.length) return t('立即发给 {value1}；{value2} 正在工作，那份先排队', { value1: names(ready), value2: names(waiting) });
    if (busy.size) return t('立即发给 {value1}，与正在进行的工作并行（支线）', { value1: names(ready) });
    const host_name = free_host.value?.name;
    const includes_host = Boolean(host_name) && named.some((member) => member.name === host_name);
    if (named.length > 1) {
      return host_name && !includes_host
        ? t('同时发给 {value1}，各自回答，不经主持人', { value1: names(named) })
        : t('同时发给 {value1}，各自回答', { value1: names(named) });
    }
    if (includes_host) {
      return free_members.value.length === 1
        ? t('发给 {value1}', { value1: names(named) })
        : t('直接发给主持人 {value1}', { value1: names(named) });
    }
    return host_name
      ? t('直接发给 {value1}，不经主持人', { value1: names(named) })
      : t('发给 {value1}', { value1: names(named) });
  }
  if (named.length) return t('直接提问 {value1}，不计讨论轮次；同一成员完成当前执行后回答', { value1: names(named) });
  if (free_members.value.length === 1) return t('发给 {value1}', { value1: bridge.display_name(free_members.value[0].name) });
  if (relay_waits_owner.value && free_host.value) return t('接力在等你回答上方的问题卡；这条消息只发给主持人 {value1}', { value1: bridge.display_name(free_host.value.name) });
  if (free_host.value && free.value && queue?.busy) return t('房间正忙，这条排队后交给主持人 {value1}；@ 空闲成员可立即并行开工', { value1: bridge.display_name(free_host.value.name) });
  // An idle room: say what the plain message does and the other ways to send it (user 2026-11-23, #8189).
  if (free_host.value && free.value) return t('发给主持人 {value1} 分派；@ 成员直接交给它，或用 @全体成员、@全体依次', { value1: bridge.display_name(free_host.value.name) });
  return free_host.value ? t('发给主持人 {value1}；@ 其他成员让它们发言', { value1: bridge.display_name(free_host.value.name) }) : t('未 @ 任何成员：只作留言，不会唤醒 AI');
});
/** Project files picked after @: their @path stays in the draft, and they also show as cards and go out as a trailing line of paths (code-quoted, so they never wake a member). */
const file_refs = ref([]);
// Each room keeps its unsent file cards and quoted passages while another room is open, as its text is kept (app.js
// `room_composer_drafts`), until this page closes. The store outlives this view, which unmounts while no room is open
// (the new-room panel), so the open room's cards are set aside on unmount and taken back on mount.
function stash_room_quotes(room_id) {
  if (room_id && (file_refs.value.length || file_preview.excerpts.length)) room_quotes.set(room_id, { refs: file_refs.value, excerpts: file_preview.excerpts });
  else if (room_id) room_quotes.delete(room_id);
}
let quotes_room_id = "";
watch(() => room.value?.id, (next, previous) => {
  stash_room_quotes(previous || quotes_room_id);
  quotes_room_id = next || "";
  const kept = next && room_quotes.get(next);
  if (kept) room_quotes.delete(next);
  file_refs.value = kept?.refs || [];
  file_preview.excerpts = kept?.excerpts || [];
}, { immediate: true });
onBeforeUnmount(() => { stash_room_quotes(quotes_room_id || room.value?.id); quotes_room_id = ""; file_preview.excerpts = []; });
// Deleting a card's @path from the text drops the card too, so it is not sent. Cards for files in other project
// directories have no @ text and stay until removed; a room switch swaps text and cards together, so it is skipped.
watch([text, () => room.value?.id], ([next_text, next_room], [, previous_room]) => {
  if (next_room !== previous_room || !file_refs.value.length) return;
  const kept = file_refs.value.filter((ref) => ref.absolute || next_text.includes(`@${ref.path}`) || next_text.includes(`@./${ref.path}`));
  if (kept.length !== file_refs.value.length) file_refs.value = kept;
});
const file_refs_line = () => file_refs.value.length
  ? t('引用文件：{value1}', { value1: file_refs.value.map((ref) => `\`${ref.path}${ref.kind === "directory" ? "/" : ""}\``).join("、") }) : "";
// Passages quoted from the file preview ("添加到对话") wait as cards and go out after the text, each as a quote with its comment.
const excerpts = computed(() => file_preview.excerpts);
// Visual panels may hand their result to this composer only where the reader can send.
watch(() => !view.value.share && !view.value.destroying.includes(view.value.room?.id), (writable) => { file_preview.visual_results = writable; }, { immediate: true });
onBeforeUnmount(() => { file_preview.visual_results = false; });
const visible_attachments = computed(() => bridge.visible_attachment_drafts(text.value, view.value.attachment_drafts));
const has_draft = computed(() => Boolean(text.value.trim() || visible_attachments.value.length || file_refs.value.length || excerpts.value.length));
const EMPTY_MEDIA_PARAMS = Object.freeze({});
const DEFAULT_IMAGE_MAX_PIXELS = 8294400;
const MEDIA_POLL_MS = 3000;
const composer_media_scope = computed(() => JSON.stringify([view.value.file_cache_scope, room.value?.id]));
const media_draft = computed(() => composer_media_drafts.value.get(composer_media_scope.value));
const composer_mode = computed(() => media_draft.value?.mode || "text");
const media_params = computed(() => media_draft.value?.[composer_mode.value] || EMPTY_MEDIA_PARAMS);
const media_key_for = (scope, mode) => JSON.stringify([scope, mode]);
const media_key = computed(() => media_key_for(composer_media_scope.value, composer_mode.value));
const media_job = computed(() => composer_media_jobs.value.get(media_key.value));
const media_discard = ref(null);
const visible_media_jobs = computed(() => {
  if (!media_can_manage.value || view.value.query || view.value.source_filter) return [];
  const messages = view.value.messages;
  return MEDIA_MODES.flatMap(mode => {
    const key = media_key_for(composer_media_scope.value, mode);
    const job = composer_media_jobs.value.get(key);
    return job && !messages.some(message => media_message_matches(job, message)) ? [{ key, job }] : [];
  }).sort((left, right) => (left.job.created_at || "").localeCompare(right.job.created_at || ""));
});

function media_message_matches(job, message) {
  return Boolean((job.message_submission_id && job.message_submission_id === message.submission_id)
    || (job.published_id && job.published_id === message.id));
}

function media_display_request(mode, args, action) {
  const meta = { ...args, mode, action };
  return Object.fromEntries(MEDIA_DISPLAY_FIELDS.filter(field => meta[field] !== undefined).map(field => [field, meta[field]]));
}

function media_message_items(message) {
  return (message.attachments || []).filter(file => /^(image|video)\//.test(file.content_type || "") && !file.cleared_at)
    .map(file => ({ id: file.id, file, reveal: media_reveals.value.has(file.id) }));
}

function remember_media_references(job) {
  if (!job.references?.length || media_published_references.value.has(job.message_submission_id)) return;
  const snapshots = media_published_references.value;
  snapshots.set(job.message_submission_id, job.references);
  if (snapshots.size <= MAX_MEDIA_REFERENCE_SNAPSHOTS) return;
  const oldest = snapshots.keys().next().value;
  for (const item of snapshots.get(oldest)) URL.revokeObjectURL(item.src);
  snapshots.delete(oldest);
}

function open_media_reference(item) {
  if (item.src) bridge.preview_media_reference(item);
}

function open_media_item({ item }) {
  if (item?.file) void act("preview_attachment", item.file);
}
function release_media_reveal(item) {
  if (item) media_reveals.value.delete(item.id);
}

function pending_media_items(job) {
  const format = job.media_request?.output_format || job.request?.output_format || "png";
  const type = job.mode === "video" ? "video/mp4" : "image/" + (format === "svg" ? "svg+xml" : format);
  return (job.attachment_ids || []).map(id => ({
    id, ...(job.publishing ? { loading: true } : { file: { room_id: room.value.id, id, content_type: type } }),
  }));
}

function media_job_status(job) {
  if (job.publishing || job.published_id) return "publishing";
  if (job.running) return "running";
  return job.attachment_ids?.length ? "partial" : "failed";
}
const has_media_job = mode => composer_media_jobs.value.has(media_key_for(composer_media_scope.value, mode));
function media_mode_status(mode) {
  const job = composer_media_jobs.value.get(media_key_for(composer_media_scope.value, mode));
  if (!job) return "";
  return job.running ? "running" : "pending";
}
const media_controls = computed(() => !is_moss.value && !is_group_window.value);
const media_connected = computed(() => Boolean(view.value.launch.available || view.value.launch.remote));
const media_settings = computed(() => Object.fromEntries(["image", "video", "model"].map(mode =>
  [mode, cached_media_settings(view.value.file_cache_scope, mode)])));
const image_settings = computed(() => media_settings.value.image);
const video_settings = computed(() => media_settings.value.video);
const media_can_manage = computed(() => Boolean(view.value.access?.can_manage));
const media_token = computed(() => media_can_manage.value && room.value?.id
  ? localStorage.getItem(`discuss-access:${room.value.id}`) || "" : "");
const media_allowed = computed(() => media_controls.value && media_connected.value && media_can_manage.value);
const media_blocked_hint = computed(() => !media_connected.value ? t("电脑端服务未连接，暂不可用")
  : !media_can_manage.value ? t("仅房主本人可在此生成图片或视频") : "");

function service_method(mode, value, label, icon, desc) {
  const enabled = room_models.value?.[`${mode}_generation`] && (mode !== "image" || room_image_mode(room_models.value) !== "codex");
  const configured = media_settings.value[mode]?.configured ?? room_models.value?.[`${mode}_configured`];
  const has_job = mode !== "model" && media_can_manage.value && has_media_job(mode);
  const hint = has_job ? "" : media_blocked_hint.value || (!enabled ? t("请点“设置”在协作设置中启用")
    : !configured ? t("未填接口密钥，请点“设置”完成配置") : "");
  return { value, label, icon, desc, disabled: Boolean(hint), hint };
}

// Each method's `desc` says who does the work, how long it tends to take and whose allowance it uses: the panel shows it
// under the cards, so the owner knows what pressing send will set off.
const media_methods = computed(() => {
  const mode = composer_mode.value;
  const host = { value: "host", label: t("由主持人判断"), short: t("主持人判断"), icon: "i-lucide-crown" };
  if (mode === "image") {
    const available = room_models.value?.native_image_configured || room.value?.members?.some(member =>
      member.status === "active" && member.access !== "external" && adapter_capabilities(room_models.value?.participants?.[member.name]?.adapter).native_image_gen);
    const hint = !available ? t("本机未配置支持订阅生图的软件") : "";
    return [{ ...host, desc: t("主持人看描述决定谁来画、怎么画；会唤醒成员，通常要等几分钟。") },
      { value: "subscription", label: t("订阅生图"), icon: "i-lucide-image", disabled: Boolean(hint), hint,
        desc: t("成员用自己软件的生图能力画，用该成员的订阅额度，通常要等几分钟。") },
      service_method(mode, "service", t("API 生图"), "i-lucide-cloud", t("直接调用生图接口，按接口账号计费，不唤醒成员，通常更快。"))];
  }
  if (mode === "video") return [{ ...host, desc: t("主持人看描述决定用代码制作还是视频模型；会唤醒成员。") },
    { value: "code", label: t("AI 代码制作"), icon: "i-lucide-code-xml",
      desc: t("成员写动画代码并渲染成视频，适合讲解和图文动效，用成员的额度，通常要等几分钟。") },
    service_method(mode, "service", t("视频模型"), "i-lucide-clapperboard", t("直接调用视频模型接口，按接口账号计费，不唤醒成员。"))];
  if (mode === "model") return [{ ...host, desc: t("主持人看描述和参考附件决定建模方式；会唤醒成员。") },
    { value: "blender", label: t("Blender CLI 建模"), icon: "i-lucide-square-terminal", desc: t("成员写 Blender 脚本建模，适合规则形体，用成员的额度。") },
    { value: "parametric", label: t("参数化模型"), icon: "i-lucide-ruler", desc: t("成员按尺寸参数生成模型，之后改尺寸方便，用成员的额度。") },
    service_method(mode, "tripo", "Tripo", "i-lucide-box", t("成员调用 Tripo 从描述或参考图生成，按次扣 Tripo 积分。"))];
  return [];
});
// The method last chosen for each mode is kept in this browser and offered again in every room; a first use starts with
// the host deciding. A video or image task already tracked here keeps the service, so its result can still be published.
const MEDIA_METHOD_STORAGE = "discuss-media-method:";
const remembered_media_methods = ref(Object.fromEntries(["image", "video", "model"].map(mode =>
  [mode, localStorage.getItem(MEDIA_METHOD_STORAGE + mode) || ""])));
const default_media_method = computed(() => has_media_job(composer_mode.value) ? "service"
  : remembered_media_methods.value[composer_mode.value] || "host");
const media_method = computed(() => media_methods.value.find(item =>
  item.value === (media_params.value.method || default_media_method.value) && !item.disabled) || media_methods.value[0]);

function set_media_params(params) {
  const mode = composer_mode.value;
  if (params.method && params.method !== media_params.value.method) {
    remembered_media_methods.value = { ...remembered_media_methods.value, [mode]: params.method };
    localStorage.setItem(MEDIA_METHOD_STORAGE + mode, params.method);
  }
  set_media_draft({ [mode]: params });
}
/** The draft goes to the host as a request instead of calling a media service. */
const host_request = computed(() => Boolean(media_method.value && media_method.value.value !== "service"));

async function open_media_settings(mode) {
  await act("tab", "overview");
  await nextTick();
  document.getElementById(`room-media-${mode}`)?.scrollIntoView({ block: "center" });
}
const media_attachments = computed(() => visible_attachments.value.map(file => ({
  ...file, content_type: file.content_type || (file.preview_url ? "image/*" : ""),
})));
const composer_send_ready = computed(() => host_request.value ? Boolean(text.value.trim() || visible_attachments.value.length) : composer_mode.value === "text" ? has_draft.value
  : media_can_manage.value && !media_job.value
    && Boolean(media_prompt() && media_method.value?.value === "service"));
const media_send_label = computed(() => host_request.value ? (composer_send_ready.value ? t("发送给主持人") : t("请输入描述或添加参考附件")) : media_job.value?.partial ? t("发布已生成附件")
  : media_job.value?.message_submission_id ? t("重试发布媒体")
    : media_job.value?.request ? t("继续查询媒体任务") : t("生成媒体"));
const composer_has_picture_draft = computed(() => media_attachments.value.some(item => item.content_type.startsWith("image/")));
const composer_placeholder = computed(() => {
  if (composer_mode.value === "model") return t("描述你想生成的模型，或添加参考附件…");
  if (composer_mode.value === "image")
    return composer_has_picture_draft.value ? t("描述你想如何修改或融合图片…") : t("描述你想生成的画面…");
  if (composer_mode.value === "video")
    return composer_has_picture_draft.value ? t("描述参考图中的动作与镜头运动…") : t("描述你想生成的视频画面与镜头运动…");
  return relay_waits_owner.value ? t("接力在等你回答问题卡…")
    : is_group_window.value ? t("给 MOSS 发指令（默认不发群）")
      : is_moss.value ? t("给 MOSS 发消息") : t("发消息到 # {value1}", { value1: room.value.title });
});

function set_media_draft(patch) {
  composer_media_drafts.value.set(composer_media_scope.value, { ...media_draft.value, ...patch });
}

function select_composer_mode(mode) {
  set_media_draft({ mode });
}

watch([composer_media_scope, composer_mode, media_connected], () => {
  if (!media_connected.value || ![...MEDIA_MODES, "model"].includes(composer_mode.value)) return;
  void read_media_settings(bridge, view.value.file_cache_scope, composer_mode.value).catch(() => {});
}, { immediate: true });
watch(() => file_preview.focus_composer, () => nextTick(() => prompt.value?.textareaRef?.focus()));
// Editing a queued message takes it off the queue into the composer; the caret goes to its end so typing continues it.
watch(() => view.value.queued_taken, (count) => count && nextTick(() => {
  const area = prompt.value?.textareaRef;
  area?.focus();
  area?.setSelectionRange(area.value.length, area.value.length);
}));
// A message taken back, or a queued message being edited, comes back with its excerpts written out after the text; they
// become cards again, so the text stays the owner's own and the notes go out as notes once more.
watch(() => view.value.composer_restored, (count) => {
  if (!count) return;
  const restored = take_excerpts(text.value);
  if (!restored.excerpts.length) return;
  text.value = restored.text;
  file_preview.excerpts = [...file_preview.excerpts, ...restored.excerpts];
});
/** Drop one excerpt from the draft. */
function remove_excerpt(excerpt) { file_preview.excerpts = file_preview.excerpts.filter((item) => item.id !== excerpt.id); }
// The excerpt whose comment is being edited in the composer's excerpt list.
const editing_excerpt = ref(0);
/** In a discussion, an @mention of an active member is a direct question: it wakes that member outside turns, rounds and limits. */
const mention_pool = computed(() => [...(mention_all.value ? [...ALL_ALIASES, ...SEQUENTIAL_ALIASES].map((name) => ({ name })) : []), ...free_members.value]);
/** A draft @mentions a member only outside code and quotes. */
const MENTION_PATTERN = (name) => new RegExp(`(^|[\\s(（，,。；;：:、])@${name}(?![\\w-])`, "u");
const draft_prose = computed(() => text.value.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").replace(/^>.*$/gm, ""));
const SCHEDULER_LABELS = { jev: "TypeSafe Jev", decisions: "OpenAI Decisions" };
const excerpt_recipient = computed(() => {
  if (composer_blocked.value || room.value?.archived || composer_mode.value !== "text") return "";
  const names = free_members.value.map(member => member.name);
  const addressed = bridge.mentioned_members(text.value, names).size > 0
    || [...ALL_ALIASES, ...SEQUENTIAL_ALIASES].some(name => MENTION_PATTERN(name).test(draft_prose.value));
  const member = diff_excerpt_recipient(excerpts.value, addressed);
  return names.includes(member) ? member : "";
});

function mention_excerpt_recipient() {
  if (!excerpt_recipient.value) return;
  text.value = "@" + mention_handle(excerpt_recipient.value) + " " + text.value;
  nextTick(() => prompt.value?.textareaRef?.focus());
}

/** Draft a review request without sending it or replacing an existing draft. */
function reissue_proposal(report, paths) {
  if (composer_blocked.value || !view.value.access?.can_manage) return;
  select_composer_mode("text");
  const request = t('请基于工作区最新版本重出提案。冲突文件如下。');
  const files = paths.map(path => `> ${JSON.stringify(path)}`).join('\n');
  text.value = `@${mention_handle(report.member)} ${request}\n\n${files}${text.value ? `\n\n${text.value}` : ''}`;
  nextTick(() => prompt.value?.textareaRef?.focus());
}
/** What the runner can do with how an execution reached its member's software: stop it, see its progress. */
const capabilities = (item) => item.capabilities || null;
/** Whether the runner can show this work's progress; until it reports, the page assumes it can. */
const shows_progress = (item) => capabilities(item)?.progress !== false;
/**
 * A voided execution as it really went: stopped once the runner ended its process; still stopping until it reports;
 * voided only, when it works in a window or App the runner cannot stop (`.dev/docs/Design_适配能力.md`).
 */
/** A stop's recorded reason as the card says it; records made before the wording changed keep their old text. */
const stop_reason_text = (result) => result === "用户立即发送" ? t("已打断：你立即发送了新消息，它会连同这条一起处理") : result;
/** The execution behind a stopped or skipped card, when the room still lists it. */
function voided_execution(message) {
  return message.cancelled_execution || executions_by_id.value.get(message.execution_id) || null;
}
/** Seconds an ended execution ran, or null while it has not ended. */
const execution_seconds = (execution) => execution.finished_at ? Math.max(0, execution.finished_at - execution.created_at) : null;
function stop_state(execution) {
  const label = bridge.stop_label(execution);
  const name = bridge.display_name(execution.member);
  // A late answer shows the member did finish the turn; it stays out of the transcript and AI reads.
  if (execution.late_answer) return { label, note: t('{value1} 之后仍交来了回答，未采纳：不进入记录，其他 AI 读不到。', { value1: name }) };
  if (execution.stop_result === "unconfirmed") return { label, note: t('本机尚未确认进程结束，可能仍在生成；网站不再接受本次回答。') };
  // A turn the runner could not stop but saw end (in its window or on its own) reads as stopped.
  if (execution.stop_result !== "stopped" && (execution.stop_result === "unstoppable" || capabilities(execution)?.stoppable === false)) return { label, note: t('{value1} 在自己的窗口或 App 里，本机停不了，可能仍在生成；要立即中断，请到它的窗口或 App 里手动停止。', { value1: name }) };
  return { label, note: label === t('正在停止') ? t('等待本机服务结束进程。') : "" };
}
// The runner retries a delivery that did not take this many times (runner/free_runner.mjs MAX_DELIVERY_RETRIES).
const MAX_DELIVERY_RETRIES = 3;
/** Long reasoning or a long reply can be silent for minutes; beyond this the card only warns, never stops. */
const STALL_SECONDS = 180;
/** Thinking emits no events until it ends (gpt xhigh was seen silent for 4 min), so it warns only after this long. */
const THINKING_STALL_SECONDS = 600;
const FREE_REQUEST_LABELS = { pending: [t('等待中'), "neutral"], delivering: [t('投递中'), "info"], completed: [t('已回答'), "success"],
  cancelled: [t('已取消'), "neutral"], failed: [t('失败'), "error"] };
const REQUEST_CANCEL_REASONS = { user_stop: t('用户停止'), member_away: t('成员暂离'), member_removed: t('成员移除'), rerouted: t('改派'), no_reply: t('未回复'), archived: t('房间归档') };
/** Each user message in a free room shows what happened to its request for every named member. */
const request_badges = stable_computed(() => {
  const badges = new Map();
  const source = room.value.free;
  if (!source) return badges;
  const executions = new Map((source.executions || []).map((execution) => [execution.id, execution]));
  const failures = new Map((source.executions || []).map((execution) => [execution.id, execution.result]));
  for (const request of source.requests || []) {
    // A request voided after reaching the software reads as its stop really went; one never delivered was only cancelled.
    const voided = request.status === "cancelled" && executions.get(request.execution_id)?.capabilities ? executions.get(request.execution_id) : null;
    // An external member's computer turned the request down or let it wait out: the other side did not agree.
    let [label, color] = declined(request) ? [t('对方未同意'), "warning"] : voided ? [stop_state(voided).label, "neutral"] : FREE_REQUEST_LABELS[request.status];
    const execution = executions.get(request.execution_id);
    // The request stays delivering until answered; the runner's delivery report (capabilities) says it reached the software.
    const delivered = request.status === "delivering" && (execution?.status === "started" || Boolean(execution?.capabilities));
    if (delivered) label = t('处理中');
    if (request.status === "pending" && (source.executions || []).some((item) => item.member === request.member && ["dispatched", "started"].includes(item.status))) label = t('等待中：等当前执行结束');
    const title = declined(request) ? (request.external_outcome === "timeout" ? t('对方电脑在时限内没有确认唤醒') : t('对方电脑拒绝了这次唤醒'))
      : request.status === "failed" ? failures.get(request.execution_id) || t('执行失败') : REQUEST_CANCEL_REASONS[request.cancel_reason] || request.cancel_reason || "";
    const answer_execution = (source.executions || []).find((item) => item.answer_id === request.answer_id);
    const answer_label = request.answer_id ? (answer_execution && answer_execution.request_message_id !== request.message_id
      ? t('在 #{id} 一并回答', { id: request.answer_id }) : t('查看回答 #{id}', { id: request.answer_id })) : "";
    badges.set(request.message_id, [...(badges.get(request.message_id) || []),
      { key: request.id, label: `${bridge.display_name(request.member)} · ${label}`, status: label.split("：")[0], color, title, delivering: request.status === "delivering" && !delivered, answer_id: request.answer_id, answer_label }]);
  }
  for (const { message, members } of view.value.recipient_previews || []) {
    if (badges.has(message.id)) continue;
    const status = FREE_REQUEST_LABELS.pending[0];
    badges.set(message.id, members.map(member => ({ key: member.id, label: `${bridge.display_name(member.name)} · ${status}`, status })));
  }
  return badges;
});
// How long a finished execution's card waits for its file changes; a runner that never reports them (no git there, or
// it stopped) leaves no placeholder behind.
const TALLY_WAIT_SECONDS = 60;
const tally_now = ref(Math.floor(Date.now() / 1000));
let tally_timer = 0;
/** Attach each terminal execution to its answer, or to the original request when it has no answer. */
const execution_reports = stable_computed(() => {
  const reports = new Map();
  if (!room.value.free) return reports;
  for (const execution of all_executions.value) {
    if (!["completed", "failed", "cancelled"].includes(execution.status)) continue;
    const changes = (execution.changes || []).filter((path) => execution.edited?.includes(path));
    const proposal = is_share.value ? null : execution.proposal;
    const change_count = execution.proposal ? proposal?.count || 0 : execution.change_summary?.count ?? changes.length;
    // The runner counts the changed files once the member's software has exited, seconds after the answer: a member
    // that edited files holds the card's place meanwhile, so the list does not appear from nothing (user 2026-11-19, #5665).
    const tallying = !execution.proposal && execution.status === "completed" && execution.edits > 0 && execution.changes_recorded === false
      && Math.max(tally_now.value, Math.floor(Date.now() / 1000)) - execution.finished_at < TALLY_WAIT_SECONDS;
    // An observer that looked and found nothing leaves no message, only this line on the card it was asked about.
    const no_finding = execution.status === "completed" && execution.result === "no_finding";
    if (execution.status === "completed" && !change_count && !execution.denials?.length && !tallying && !no_finding) continue;
    // A failed free-room execution keeps its own card in the slot it worked in, and so does a delivered one that was voided.
    if (execution.status === "failed" || (execution.status === "cancelled" && execution.capabilities)) continue;
    const message_id = execution.answer_id || execution.request_message_id;
    const report = { ...execution, proposal, changes, change_count, tallying, no_finding, label: execution.status === "cancelled" ? bridge.stop_label(execution) : { completed: t('已完成'), failed: t('失败') }[execution.status] };
    reports.set(message_id, [...(reports.get(message_id) || []), report]);
  }
  return reports;
});
// A placeholder still shown is looked at again when its wait is over.
watch(execution_reports, (reports) => {
  window.clearTimeout(tally_timer);
  if (![...reports.values()].some((list) => list.some((report) => report.tallying))) return;
  tally_timer = window.setTimeout(() => { tally_now.value = Math.floor(Date.now() / 1000); }, TALLY_WAIT_SECONDS * 1000);
}, { immediate: true });
/** A user's message is waiting for the host while it is at or after the relay hold. */
const waits_for_host = (message) => message.author === "用户" && room.value?.held_since > 0 && message.id >= room.value.held_since;
/** Smart scheduling's recommendations count down from when the room view arrived; an expired open one disappears. */
const recommendation_clock = ref(Date.now());
const recommendation_received = ref(Date.now());
watch(() => room.value.free?.recommendations, () => { recommendation_received.value = recommendation_clock.value = Date.now(); });
const adopting = ref(0);
const recommendations = stable_computed(() => {
  const rows = new Map();
  if (!free.value) return rows;
  const elapsed = Math.floor((recommendation_clock.value - recommendation_received.value) / 1000);
  const routes = new Map((room.value.free?.requests || []).filter((request) => request.purpose === "route").map((request) => [request.message_id, request]));
  for (const item of room.value.free?.recommendations || []) {
    const remaining = item.expires_in - elapsed;
    // Only an open fallback shows here; an applied decision is shown by its decision card.
    if (item.status !== "open" || remaining <= 0) continue;
    const host_busy = ["pending", "delivering"].includes(routes.get(item.message_id)?.status);
    rows.set(item.message_id, { ...item, remaining, host_busy, label: SCHEDULER_LABELS[item.provider] || item.provider,
      can_adopt: item.status === "open" && view.value.access?.can_manage && !room.value.archived });
  }
  return rows;
});
// Tick only while an open recommendation is counting down.
let recommendation_timer;
watch(() => recommendations.value.size > 0, (counting_down) => {
  window.clearInterval(recommendation_timer);
  recommendation_timer = counting_down
    ? window.setInterval(() => { recommendation_clock.value = Date.now(); }, 1000)
    : undefined;
}, { immediate: true });
onBeforeUnmount(() => window.clearInterval(recommendation_timer));
/** Adopt with the chosen timing; a finished host leaves only "ask now", sent as mode after. */
/** A scheduler call's milliseconds: sub-second calls stay in milliseconds, longer ones use the shared format; missing timing stays empty. */
function format_ms(ms) {
  if (ms == null) return "";
  return ms < 1000 ? t('{value1}毫秒', { value1: ms }) : ms < 10_000 ? t('{value1}秒', { value1: (ms / 1000).toFixed(1) }) : format_elapsed(Math.round(ms / 1000));
}
/** In a discussion, each smart-scheduling decision shows under the message it followed. */
const scheduler_decisions = stable_computed(() => {
  const rows = new Map();
  for (const item of all_decisions.value) {
    // A skip asked the model nothing (no confidence, nothing applied, no question), so there is no decision to show.
    if (item.confidence === null && !item.applied && !item.detail?.length && item.texts?.label?.template !== "没有模型判断：{value1}") continue;
    rows.set(item.after_message_id, [...(rows.get(item.after_message_id) || []),
      { ...item, provider_label: SCHEDULER_LABELS[item.provider] || item.provider, duration: format_ms(item.detail?.[0]?.duration_ms),
        title: `${SCHEDULER_LABELS[item.provider] || item.provider}${item.confidence === null ? "" : t('，置信度 {value1}', { value1: Number(item.confidence).toFixed(2) })}` }]);
  }
  return rows;
});
/** A missing mark or a request entering delivery is not a scheduling outcome. */
const routing_messages = stable_computed(() => {
  const messages = new Set([...(room.value.scheduler_routing || []), ...(view.value.routing_previews || [])]);
  for (const decision of all_decisions.value) messages.delete(decision.after_message_id);
  for (const request of room.value.free?.requests || []) {
    if (request.purpose === "route" && ["cancelled", "failed"].includes(request.status) && request.cancel_reason !== "rerouted") messages.delete(request.message_id);
  }
  return messages;
});
/** The host's own plans stand beside the decisions, under the message they followed. */
const host_arrangements = stable_computed(() => {
  const rows = new Map();
  if (view.value.query) return rows;
  for (const item of all_arrangements.value) {
    rows.set(item.after_message_id, [...(rows.get(item.after_message_id) || []),
      { ...item, label: item.turns.map((turn) => bridge.display_name(turn.expert)).join(" → ") }]);
  }
  return rows;
});
function adopt(message_id, mode) {
  adopting.value = 0;
  act("adopt_recommendation", { message_id, mode });
}
/** Format recorded seconds consistently; missing timing is never estimated. */
function format_elapsed(seconds) {
  if (seconds == null) return "—";
  seconds = Math.floor(seconds);
  if (seconds < 60) return t('{value1}秒', { value1: seconds });
  if (seconds < 3600) return t('{value1}分{value2}秒', { value1: Math.floor(seconds / 60), value2: String(seconds % 60).padStart(2, "0") });
  return t('{value1}小时{value2}分{value3}秒', { value1: Math.floor(seconds / 3600), value2: Math.floor((seconds % 3600) / 60), value3: String(seconds % 60).padStart(2, "0") });
}
/** The host's arrangement time: from the answer it followed to the moment the plan was saved. */
function arrangement_seconds(plan, anchor) {
  const seconds = Math.round((new Date(plan.created_at) - new Date(anchor.created_at)) / 1000);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : null;
}
/** A reply's recorded time: the discussion turn's timing, or in a free room the execution that delivered it. */
function message_elapsed(message) {
  if (message.elapsed_seconds != null) return message.elapsed_seconds;
  // Read every execution, not the reports: a clean completion earns no report card but still has its time.
  const execution = executions_by_answer.value.get(message.id);
  return execution?.created_at && execution.finished_at ? Math.max(0, execution.finished_at - execution.created_at) : null;
}

const blank = (match) => " ".repeat(match.length);
/**
 * Paint the @mentions that will wake a member, and the files' [图片 #n] tags, behind the transparent editor text; code
 * and quotes do not count as mentions.
 */
const mention_mirror = computed(() => token_mirror(text.value, view.value.attachment_drafts, mention_spans(text.value)));
function mention_spans(value) {
  if (!value.includes("@")) return [];
  // Masking keeps every offset, so matches in the masked copy point at the same characters of the draft.
  const masked = value.replace(/```[\s\S]*?```/g, blank).replace(/`[^`\n]*`/g, blank).replace(/^>.*$/gm, blank);
  const names = free_members.value.map((member) => member.name);
  // Longest handle first, and a span already highlighted is not highlighted again by a shorter handle inside it.
  const handles = mention_pool.value.flatMap(({ name }) => names.includes(name) ? bridge.mention_handles(name, names) : [name])
    .sort((left, right) => right.length - left.length);
  const taken = [...masked.matchAll(FILE_MENTION_PATTERN)].map((match) => [match.index + match[1].length, match.index + match[0].length]);
  for (const name of handles) for (const match of masked.matchAll(new RegExp(MENTION_PATTERN(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).source, "gu"))) {
    const span = [match.index + match[1].length, match.index + match[0].length];
    if (!taken.some(([start, end]) => span[0] < end && start < span[1])) taken.push(span);
  }
  return taken.map(([start, end]) => [start, end, "channel-mention"]);
}
const mirror = ref(null);
/** Keep the painted copy at the editor's scroll position. */
function sync_mirror() {
  if (mirror.value && prompt.value?.textareaRef) mirror.value.scrollTop = prompt.value.textareaRef.scrollTop;
}
// Text measured to find how far the browser insets a textarea's text on each side (iOS WebKit has used 3px).
const INSET_SAMPLE = "MMMMMMMMMMMMMMMMMMMM";
const MAX_TEXT_INSET = 8;
/**
 * The textarea's own inset of its text on each side, measured: an unwrapped probe scrolls exactly as wide as the text
 * plus both insets. A mirror narrower or wider than the transparent text wraps a character apart and the caret lands
 * beside the painted word (user 2026-11-17, iPhone); the fixed 3px guess in channel.css stays when this cannot tell.
 */
function measure_text_inset(editor) {
  const style = getComputedStyle(editor);
  const shared = { position: "absolute", visibility: "hidden", left: "-9999px", top: "0", font: style.font, letterSpacing: style.letterSpacing, whiteSpace: "pre" };
  const probe = document.createElement("textarea"), text = document.createElement("span");
  probe.setAttribute("wrap", "off");
  Object.assign(probe.style, shared, { width: "20px", height: "40px", padding: "0", border: "0", overflow: "scroll" });
  probe.value = text.textContent = INSET_SAMPLE;
  Object.assign(text.style, shared);
  document.body.append(probe, text);
  const inset = (probe.scrollWidth - text.getBoundingClientRect().width) / 2;
  probe.remove(); text.remove();
  // scrollWidth is whole pixels, so a browser without an inset can measure a fraction below zero.
  return inset > -1 && inset <= MAX_TEXT_INSET ? Math.max(0, Math.round(inset)) : null;
}
watch(mirror, (element) => {
  const editor = prompt.value?.textareaRef;
  const inset = element && editor ? measure_text_inset(editor) : null;
  if (inset !== null) element.style.insetInline = `${inset}px`;
});
// Creating the watch evaluates the mirror, which reads mention declarations further down; wait until setup has run them.
onMounted(() => watch(mention_mirror, () => nextTick(sync_mirror), { flush: "post" }));

const mention_context = ref(null);
/** @全体成员 (or @all) names every member a free-room message can reach, offered once there is more than one; smart scheduling decides whether they answer at once or in turn. */
const ALL_MENTION = "全体成员";
const ALL_ALIASES = [ALL_MENTION, "all"];
/** @全体依次 (or @all-seq) answers one after another in the room's speaking order without smart scheduling. */
const SEQUENTIAL_MENTION = "全体依次";
const SEQUENTIAL_ALIASES = [SEQUENTIAL_MENTION, "all-seq"];
// Outside Chinese the menu shows and inserts the English aliases, which the server reads the same way.
const GROUP_MENTIONS = {
  [ALL_MENTION]: { label: t("全体成员"), handle: locale.startsWith("zh") ? ALL_MENTION : "all", search: "all 同时", icon: "i-lucide-users" },
  [SEQUENTIAL_MENTION]: { label: t("全体依次"), handle: locale.startsWith("zh") ? SEQUENTIAL_MENTION : "all-seq", search: "all-seq 顺序 依次", icon: "i-lucide-list-ordered" },
};
/** The order the server asks members in: the room's default speaking order. */
const in_turn = (members) => {
  const rank = room.value.speaking_order?.default || [];
  const place = (name) => rank.includes(name) ? rank.indexOf(name) : rank.length;
  return [...members].sort((left, right) => place(left.name) - place(right.name));
};
const mention_all = computed(() => free.value && free_members.value.length > 1);
const mention_index = ref(null);
const mention_list = ref(null);
let mention_composing = false;
/** Members follow the room's speaking order, as on the room page; letters also find a display name by its pinyin ("oub" for 欧包). */
const mention_members = computed(() => {
  if (mention_context.value?.command) return [];
  const names = [...(mention_all.value ? Object.keys(GROUP_MENTIONS) : []), ...in_turn(free_members.value).map(member => member.name)];
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  const by_pinyin = PINYIN_QUERY.test(query);
  return names.filter(name => (GROUP_MENTIONS[name] ? `${name} ${GROUP_MENTIONS[name].label} ${GROUP_MENTIONS[name].search}` : `${name} ${bridge.display_name(name)}`).toLocaleLowerCase().includes(query)
    || (by_pinyin && !GROUP_MENTIONS[name] && pinyin_match(bridge.display_name(name), query)));
});
/**
 * Files under the room's project directory follow the members. A bare @ lists the project root, a keyword searches
 * names across the whole project on the paired computer, and a "/" browses that folder one level at a time.
 */
const MENTION_FILE_LIMIT = 50;
const MENTION_SEARCH_DELAY_MS = 150;
const project_directory = computed(() => view.value.launch?.room_models?.room_id === room.value?.id ? view.value.launch.room_models?.project_directory || "" : "");
const mention_results = ref({});
const mention_folder = computed(() => {
  const query = mention_context.value?.query;
  if (query == null || mention_context.value.command || !project_directory.value) return null;
  const slash = query.lastIndexOf("/");
  if (slash < 0 && query) return { key: `find:${query.toLocaleLowerCase()}`, search: query, filter: "" };
  const path = slash < 0 ? "" : query.slice(0, slash).split("/").filter((part) => part && part !== ".").join("/");
  return { key: `dir:${path}`, path, filter: query.slice(slash + 1).toLocaleLowerCase() };
});
/**
 * A search also finds names in the room's other project directories (`root` > 0). Such an entry is referenced by its
 * full path, which cannot be typed after @, so it is picked whole as a card and never browsed.
 */
function in_extra_directory(entry) {
  const directory = entry.root ? view.value.launch.room_models?.extra_directories?.[entry.root - 1] : "";
  if (!directory) return entry;
  const separator = directory.includes("\\") ? "\\" : "/";
  return { ...entry, path: `${directory.replace(/[\\/]+$/, "")}${separator}${entry.path.split("/").join(separator)}`, absolute: true };
}
let mention_search_timer = 0;
let mention_pending = "";
// Keys read since the popup opened. Older results stay on screen while they are read again, so the popup keeps its
// height instead of growing once the files arrive.
const mention_fresh = new Set();
/** Read one folder or search into the results; `delay` waits for a pause in typing. */
function load_mention_folder(folder, delay = 0) {
  const { key } = folder;
  const room_id = room.value.id;
  mention_fresh.add(key);
  mention_pending = key;
  if (!(key in mention_results.value)) mention_results.value = { ...mention_results.value, [key]: null };
  mention_search_timer = setTimeout(async () => {
    mention_pending = "";
    let entries = [];
    try {
      const result = await bridge.read_room_files(room_id, folder.path || "", 0, folder.search || "");
      if (["directory", "search"].includes(result.kind)) entries = result.entries.filter((entry) => entry.kind !== "unavailable").map(in_extra_directory);
    } catch { /* An unreadable folder or failed search simply offers no files. */ }
    if (room.value?.id === room_id && key in mention_results.value) mention_results.value = { ...mention_results.value, [key]: entries };
  }, delay);
}
watch(() => mention_folder.value?.key, (key) => {
  clearTimeout(mention_search_timer);
  // A lookup cancelled before it started is forgotten, so returning to it reads again instead of loading forever.
  if (mention_pending) {
    mention_fresh.delete(mention_pending);
    if (mention_results.value[mention_pending] === null) {
      const { [mention_pending]: _cancelled, ...kept } = mention_results.value;
      mention_results.value = kept;
    }
    mention_pending = "";
  }
  const folder = mention_folder.value;
  // Searching walks the whole project, so it waits for a pause in typing; a folder is read at once.
  if (key && !mention_fresh.has(key)) load_mention_folder(folder, folder.search ? MENTION_SEARCH_DELAY_MS : 0);
});
// Read again each time the popup opens so new files appear.
watch(() => !!mention_context.value, (open) => { if (!open) mention_fresh.clear(); });
// Another room's files never show; its project root is read ahead so the first @ opens at full height.
watch([() => room.value?.id, project_directory], () => {
  mention_results.value = {};
  mention_fresh.clear();
  if (project_directory.value && !mention_context.value) {
    load_mention_folder({ key: "dir:", path: "", filter: "" });
    mention_fresh.clear();
  }
}, { immediate: true });
const mention_files = computed(() => {
  const folder = mention_folder.value;
  return (folder && mention_results.value[folder.key] || [])
    .filter((entry) => entry.name !== ".git" && entry.name.toLocaleLowerCase().includes(folder.filter)).slice(0, MENTION_FILE_LIMIT);
});
/** The file group's heading names where its entries come from: the project root, a search, or the folder being browsed. */
const mention_files_group = computed(() => {
  const folder = mention_folder.value;
  return !folder ? "" : folder.search ? t('项目文件 · 搜索结果') : folder.path ? t('项目文件 · {value1}/', { value1: folder.path }) : t('项目文件');
});
const mention_files_loading = computed(() => !!mention_folder.value && mention_results.value[mention_folder.value.key] === null);
/** Inside a folder, its first option references the folder itself; the others browse or pick its entries. */
const mention_folder_self = computed(() => {
  const folder = mention_folder.value;
  if (!folder?.path || folder.filter || !mention_results.value[folder.key]) return [];
  return [{ key: `self:${folder.path}`, self: true, entry: { kind: "directory", name: folder.path.split("/").at(-1), path: folder.path } }];
});
/**
 * A "/" opening the draft offers the platform's saved workflows. Picking one only prefills a request to the host, who
 * enables it and brings its members; that needs the owner's per-room "主持人完整权限".
 */
const room_models = computed(() => view.value.launch?.room_models?.room_id === room.value?.id ? view.value.launch.room_models : null);
const room_workflow = computed(() => room_models.value ? active_workflow(room_models.value.workflow, room.value?.free?.members) : null);
const can_pick_workflow = computed(() => !is_group_window.value && free.value && !room.value?.archived && view.value.access?.can_manage && (view.value.launch.available || view.value.launch.remote));
const workflow_blocked = computed(() => !free_members.value.some((member) => member.role === "host" && member.access === "runner")
  ? t('需要一位由本机唤醒的 AI 主持人')
  : !host_allowed(room_models.value, 'workflows') ? t('需先在电脑上的“成员与设置 → 协作设置”勾选主持人权限“工作流”') : "");
const project_workflows = computed(() => room_models.value?.project_workflows || view.value.launch.project_workflows || []);
const global_workflows = computed(() => view.value.launch.workflows || []);
/**
 * The blank room's workflow choice (#24780): only in an ordinary room the user manages whose history is read and truly
 * empty, with no workflow enabled yet. Until the room's settings are first read it shows placeholders, but only when the
 * library already lists workflows; a room whose settings could not be read keeps the plain empty state.
 */
const quick_start = computed(() => {
  if (!can_pick_workflow.value || is_moss.value || room.value?.system_kind || room.value?.message_count !== 0) return null;
  const models = room_models.value;
  if (!models || models.error) return null;
  const first_read = models.loading && !models.participants;
  // The room's own setting decides: a workflow stays enabled while all its members are away, and picking another would replace it.
  if (!first_read && models.workflow?.enabled) return null;
  const items = [...project_workflows.value.map((item) => ({ scope: "project", ...item })), ...global_workflows.value.map((item) => ({ scope: "global", ...item }))];
  return first_read ? (global_workflows.value.length ? { items: [], loading: true } : null) : { items, loading: false };
});
function workflow_insertion(workflow) {
  const matching = [...project_workflows.value, ...global_workflows.value].filter((item) => item.id === workflow.id);
  return slash_insertion(workflow.id, matching.length > 1 ? workflow : undefined);
}
const workflow_options = computed(() => {
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  const project_list = project_workflows.value.map((item) => ({ scope: "project", ...item }));
  const global_list = global_workflows.value.map((item) => ({ scope: "global", ...item }));
  const multi_roots = (room_models.value?.project_roots?.length || view.value.launch.project_roots?.length || 0) > 1;
  const is_enabled = (item) => {
    const active = room_workflow.value;
    if (!active || active.id !== item.id) return false;
    const active_scope = active.scope || "global";
    const item_scope = item.scope || "global";
    if (active_scope !== item_scope) return false;
    return item_scope !== "project" || active.project_id === item.project_id;
  };
  const matches = (item) => !item.disabled && `${item.id} ${item.label} ${item.description || ""} ${item.project_name || ""}`.toLocaleLowerCase().includes(query);
  // A workflow that cannot run here stays listed with its reason, but cannot be picked.
  const to_option = (item, group) => {
    const problem = workflow_problem(item);
    const key = item.scope === "project" ? `workflow:project:${item.project_id || ""}:${item.id}` : `workflow:global:${item.id}`;
    return {
      key,
      workflow: item,
      group,
      project_badge: item.scope === "project" && multi_roots && item.project_name ? item.project_name : "",
      enabled: is_enabled(item),
      broken: Boolean(problem),
      disabled: problem || workflow_blocked.value,
    };
  };
  return [
    ...project_list.filter(matches).map((item) => to_option(item, t("本项目工作流"))),
    ...global_list.filter(matches).map((item) => to_option(item, t("全局工作流"))),
  ];
});
/**
 * Platform skills a user may call with an unaddressed "/". Picking one only inserts `$id` (rendered as a skill tag, see markdown.mjs) and adds no
 * wording of its own: what to do is the user's to write. It brings no member.
 */
const PLATFORM_SKILL_COMMANDS = [
  { id: "workflow-creator", label: t('新建 / 修改工作流'), search: "workflow creator 新建 创建 修改 工作流",
    description: t('请主持人按 workflow-creator 技能写工作流'), prompt: "$workflow-creator " },
  { id: "experience-summary", label: t('总结经验'), search: "experience summary 总结 经验 复盘",
    description: t('请主持人把这个房间的做法总结成经验或工作流，后面可写方向'), prompt: "$experience-summary " },
];
const can_call_skill = computed(() => free.value && !room.value?.archived && free_members.value.some((member) => member.role === "host"));
/**
 * Built-in modes come first in "/": they change how the room moves forward, unlike workflows and skills. Picking one
 * only writes its command into the draft; sending it is the owner's decision, and the website checks it again.
 */
const can_use_modes = computed(() => !is_group_window.value && free.value && !room.value?.archived && view.value.access?.can_manage);
const mode_options = computed(() => {
  // Modes are only recognised as the start of a message.
  if (!can_use_modes.value || mention_context.value?.start) return [];
  const goal = ["active", "paused"].includes(room.value?.goal_state?.goal?.status) ? room.value.goal_state.goal : null;
  const session = ["active", "paused"].includes(room.value?.session?.status) ? room.value.session : null;
  const host_ready = free_members.value.some((member) => member.role === "host" && member.access === "runner");
  const blocked = !host_ready ? t('需要一位由本机唤醒的 AI 主持人') : "";
  const items = goal ? [
    goal.status === "active" ? { command: "/goal pause", label: t('暂停 Goal'), description: t('房间空闲时不再唤醒主持人') }
      : { command: "/goal resume", label: t('继续 Goal'), description: t('继续推进，房间空闲时唤醒主持人') },
    { command: "/goal edit ", label: t('修改 Goal 目标'), description: t('在后面写新的目标') },
    { command: "/goal clear", label: t('结束 Goal'), description: t('主持人不再自动推进，记录保留') },
  ] : session ? [
    session.status === "active" ? { command: "/discuss pause", label: t('暂停讨论'), description: t('停止讨论中的执行，继续后由主持人重新安排') }
      : { command: "/discuss resume", label: t('继续讨论'), description: t('由主持人检查队列并继续') },
    { command: "/discuss stop", label: t('结束讨论'), description: t('记录与结论保留') },
  ] : [
    { command: "/goal ", label: "Goal", description: blocked || t('设定目标，主持人持续推进；房间空闲时自动接着做'), disabled: blocked },
    { command: "/discuss ", label: t('讨论'), description: blocked || t('主持人安排成员轮流发言，到上限或结束时停止'), disabled: blocked },
  ];
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  return items.filter((item) => `${item.command} ${item.label} goal discuss 目标 讨论`.toLocaleLowerCase().includes(query))
    .map((item) => ({ key: `mode:${item.command}`, mode: item, group: t('模式') }));
});
const skill_options = computed(() => {
  if (!can_call_skill.value) return [];
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  return PLATFORM_SKILL_COMMANDS.filter((item) => `${item.id} ${item.label} ${item.search}`.toLocaleLowerCase().includes(query))
    .map((item) => ({ key: `skill:${item.id}`, skill: item, group: t('平台技能') }));
});
/** The sub-workflows of the workflow in use; like a platform skill, picking one only inserts its `/id` for the host. */
const sub_workflow_options = computed(() => {
  const workflow = room_workflow.value;
  if (!can_call_skill.value || !workflow?.sub_workflows?.length) return [];
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  return workflow.sub_workflows.filter((item) => `${item.id} ${item.label} ${item.description || ""}`.toLocaleLowerCase().includes(query))
    .map((item) => ({ key: `sub-workflow:${item.id}`, group: t('工作流「{value1}」的子工作流', { value1: workflow.label }),
      skill: { ...item, prompt: slash_insertion(item.id) } }));
});
const member_skill_catalog = ref({});
const skill_member = computed(() => mention_context.value?.member || "");
let skill_read_version = 0;
watch([() => room.value?.id, skill_member], async ([room_id, name], [previous_room]) => {
  const version = ++skill_read_version;
  if (room_id !== previous_room) member_skill_catalog.value = {};
  if (!name || member_skill_catalog.value[name]?.available) return;
  if (!view.value.access?.can_manage || !(view.value.launch.available || view.value.launch.remote)) {
    member_skill_catalog.value = { ...member_skill_catalog.value, [name]: { available: false, reason: t('连接成员所在电脑后可读取技能') } };
    return;
  }
  member_skill_catalog.value = { ...member_skill_catalog.value, [name]: null };
  try {
    const catalog = await bridge.read_member_skills(room_id, name);
    if (version === skill_read_version) member_skill_catalog.value = { ...member_skill_catalog.value, [name]: catalog };
  } catch (error) {
    if (version !== skill_read_version) return;
    member_skill_catalog.value = { ...member_skill_catalog.value, [name]: { available: false, reason: t('技能列表未载入，重新输入 / 可重试') } };
    bridge.notify("error", error.message);
  }
});
const member_skills_loading = computed(() => !!skill_member.value && !member_skill_catalog.value[skill_member.value]);
const member_skill_options = computed(() => {
  const query = mention_context.value?.query.toLocaleLowerCase() || "";
  return (member_skill_catalog.value[skill_member.value]?.skills || [])
    .filter(skill => `${skill.id} ${skill.label} ${skill.description}`.toLocaleLowerCase().includes(query))
    .map(skill => ({ key: `member-skill:${skill.id}`, skill, group: t('{value1} 的技能', { value1: bridge.display_name(skill_member.value) }) }));
});
const member_skills_empty = computed(() => member_skill_catalog.value[skill_member.value]?.reason || t('没有匹配的本机技能'));
const mention_options = computed(() => skill_member.value ? member_skill_options.value : mention_context.value?.command ? [...mode_options.value, ...(can_pick_workflow.value ? workflow_options.value : []), ...sub_workflow_options.value, ...skill_options.value] : [
  ...mention_members.value.map((name) => ({ key: `member:${name}`, name, group: t('成员') })),
  ...mention_folder_self.value.map((option) => ({ ...option, group: mention_files_group.value })),
  ...mention_files.value.map((entry) => ({ key: `file:${entry.path}`, entry, group: mention_files_group.value })),
]);
/** A "/" whose typed text matches nothing is ordinary prose (e.g. "/task-ledger，后续…"), so the menu steps aside. */
const mention_open = computed(() => !!mention_context.value && !(mention_context.value.command && mention_context.value.query
  && !mention_options.value.length && !member_skills_loading.value));
const mention_heading = computed(() => skill_member.value ? t('{value1} 的本机技能', { value1: bridge.display_name(skill_member.value) }) : mention_context.value?.command ? t('选择模式、工作流或技能') : project_directory.value ? t('选择成员或文件') : t('选择成员'));
/** Until the user moves the selection, a bare @ selects the host, who takes unaddressed messages; otherwise the first. */
const mention_default = computed(() => {
  const host = !mention_context.value?.query && !mention_context.value?.command && free_members.value.find((member) => member.role === "host");
  return Math.max(0, host ? mention_options.value.findIndex((option) => option.name === host.name) : 0);
});
const mention_active = computed(() => mention_options.value[Math.min(mention_index.value ?? mention_default.value, mention_options.value.length - 1)]);
watch([() => room.value?.id, () => view.value.tab], () => { mention_context.value = null; });

/** A path starting with a member's handle would wake that member, so it is written as ./path instead. */
function file_handle(path) {
  const names = free_members.value.map((member) => member.name);
  const handles = mention_pool.value.flatMap(({ name }) => names.includes(name) ? bridge.mention_handles(name, names) : [name]);
  return handles.some((handle) => MENTION_PATTERN(handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(`@${path}`)) ? `./${path}` : path;
}

/** Locate an @ token at a collapsed caret, excluding email addresses, code and quotes. */
function find_mention(value, start, end = start) {
  if (start !== end) return null;
  const prefix = value.slice(0, start);
  const match = prefix.match(/(?:^|[\s(（，,。；;：:、])@([^\s@`，,。；;：:、()（）]*)$/u);
  if (!match) return null;
  const prose = prefix.replace(/```[\s\S]*?```/g, "");
  const line = prose.split("\n").at(-1);
  if (prose.includes("```") || /^\s*>/.test(line) || line.replace(/`[^`]*`/g, "").includes("`")) return null;
  // Only the text before the caret is the query: text already written after it is never replaced.
  return { start: start - match[1].length - 1, end: start, query: match[1] };
}

/**
 * Locate a "/" command at the start of the draft, after whitespace, or right after a member's @handle ("@Claude/"),
 * so paths such as a/b or @src/ never trigger it. `glued` marks the last case: picking an option first adds the space.
 */
function find_command(value, start, end = start) {
  if (start !== end || !(can_use_modes.value || can_pick_workflow.value || can_call_skill.value)) return null;
  const match = value.slice(0, start).match(/(?:^|\s|(@[^\s@/]+))\/([^\s/]*)$/u);
  if (!match) return null;
  const command_start = start - match[2].length - 1;
  const before = value.slice(0, command_start).trimEnd();
  const names = free_members.value.map(member => member.name);
  const mentioned = bridge.mentioned_members(before, names);
  const member = names.find(name => mentioned.has(name) && bridge.mention_handles(name, names).some(handle => before.endsWith(`@${handle}`)));
  if (match[1] && !member) return null;
  return { start: command_start, end: start, query: match[2], command: true, member, glued: Boolean(match[1]) };
}

/**
 * Replace part of the draft through the browser's own editing, so Ctrl+Z / Ctrl+Y can undo and redo it;
 * falls back to a plain assignment where insertText is unavailable. Leaves the caret after the inserted text.
 */
async function replace_draft(start, end, insertion) {
  const editor = prompt.value?.textareaRef;
  editor?.focus();
  editor?.setSelectionRange(start, end);
  const native = !!editor && (insertion ? document.execCommand("insertText", false, insertion) : document.execCommand("delete"));
  if (!native) text.value = text.value.slice(0, start) + insertion + text.value.slice(end);
  await nextTick();
  editor?.focus();
  editor?.setSelectionRange(start + insertion.length, start + insertion.length);
}

// A room dragged from the sidebar onto the messages or the composer puts a reference to it at the composer's caret, with
// its id so the host can send to it directly. The sidebar's pointer drag announces itself (web/app.js announce_room_drag).
const conversation = ref(null);
const room_drop = ref(null);
function room_drag({ detail }) {
  const editor = prompt.value?.textareaRef;
  const over = detail.phase !== "cancel" && !detail.touch && detail.id !== room.value?.id && editor && !editor.disabled
    && Boolean(conversation.value?.contains(document.elementFromPoint(detail.x, detail.y)));
  room_drop.value = over && detail.phase === "move" ? { id: detail.id, title: detail.title } : null;
  if (!over || detail.phase !== "drop") return;
  const insertion = `${t("[房间 {title} #{id}]", { title: reference_name(detail.title), id: detail.id })} `;
  replace_draft(editor.selectionStart, editor.selectionEnd, insertion);
}
onMounted(() => window.addEventListener("codiscuss:room-drag", room_drag));
onBeforeUnmount(() => window.removeEventListener("codiscuss:room-drag", room_drag));

// A member row dragged from the speaking order (SpeakingOrder.vue) drops its `[成员 名称]` anywhere on the messages or
// the composer, as a room does; over the message box itself the browser's own drop puts it at the drop point.
const member_dragged = ref(null), member_drop = ref(false);
function member_drag({ detail }) { member_dragged.value = detail; if (!detail) member_drop.value = false; }
onMounted(() => window.addEventListener("codiscuss:member-drag", member_drag));
onBeforeUnmount(() => window.removeEventListener("codiscuss:member-drag", member_drag));
function member_drag_over(event) {
  const editor = prompt.value?.textareaRef;
  if (!member_dragged.value || !editor || editor.disabled) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  member_drop.value = event.target !== editor;
}
function member_drag_leave(event) {
  if (!conversation.value?.contains(event.relatedTarget)) member_drop.value = false;
}
function member_drop_here(event) {
  const editor = prompt.value?.textareaRef;
  member_drop.value = false;
  if (!member_dragged.value || !editor || editor.disabled || event.target === editor) return;
  event.preventDefault();
  replace_draft(editor.selectionStart, editor.selectionEnd, `${event.dataTransfer.getData("text/plain")} `);
}

/** Where the replacement ends: also swallow one space after the token when the insertion already ends with one. */
const replace_end = (end, insertion) => insertion.endsWith(" ") && text.value[end] === " " ? end + 1 : end;

/** Read the native caret after typing or moving through the existing draft. */
function update_mention(event) {
  const editor = prompt.value?.textareaRef;
  if (event.target !== editor || mention_composing) return;
  if (event.type === "keyup" && !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const context = find_command(editor.value, editor.selectionStart, editor.selectionEnd)
    || find_mention(editor.value, editor.selectionStart, editor.selectionEnd);
  if (context?.query !== mention_context.value?.query || context?.start !== mention_context.value?.start) mention_index.value = null;
  mention_context.value = context;
}

/** What @ inserts for a member: its on-screen nickname when that names it alone, otherwise its member name. */
const mention_handle = (name) => GROUP_MENTIONS[name] ? GROUP_MENTIONS[name].handle : bridge.mention_handles(name, free_members.value.map((member) => member.name))[0];
/** Replace just the active token and leave the caret ready for the next word. */
async function select_mention(option) {
  if (!mention_context.value || mention_context.value.composing || !mention_options.value.some((item) => item.key === option.key)) return;
  let { start, end } = mention_context.value;
  if (mention_context.value.glued) {
    // "@Claude/" picked an option: separate the command from the mention so the message reads "@Claude /…".
    await replace_draft(start, start, " ");
    start += 1;
    end += 1;
  }
  if (option.mode) return pick_mode(option, start, end);
  if (option.workflow) return pick_workflow(option, start, end);
  if (option.skill) return pick_skill(option, start, end);
  const { entry } = option;
  // A folder opens its contents in the popup (paths with spaces cannot be typed after @, so those are picked whole);
  // a picked file or folder keeps its @path in the text and also becomes a card above the editor.
  const browse = entry?.kind === "directory" && !option.self && !entry.absolute && !/\s/.test(entry.path);
  // A file in another project directory leaves no @ text: its card carries the full path.
  const insertion = !entry ? `@${mention_handle(option.name)} ` : entry.absolute ? ""
    : `@${file_handle(entry.path)}${entry.kind === "directory" ? "/" : ""}${browse ? "" : " "}`;
  if (entry && !browse && !file_refs.value.some((ref) => ref.path === entry.path)) file_refs.value = [...file_refs.value, { path: entry.path, name: entry.name, kind: entry.kind, absolute: Boolean(entry.absolute) }];
  mention_context.value = null;
  await replace_draft(start, replace_end(end, insertion), insertion);
  mention_context.value = null;
  const editor = prompt.value?.textareaRef;
  if (browse && editor) {
    mention_index.value = null;
    mention_context.value = find_mention(editor.value, editor.selectionStart);
  }
}

/**
 * Replace the typed "/…" with the workflow's `/id`, which asks the host to enable it, leaving the caret after it for
 * the task. Enabling another workflow replaces the current one; the members the old one brought stay as ordinary members.
 */
async function pick_workflow(option, start, end) {
  mention_context.value = null;
  if (option.enabled) return bridge.notify("info", t('本房间已启用工作流「{value1}」', { value1: option.workflow.label }));
  if (option.disabled) return bridge.notify("warning", option.disabled);
  await replace_draft(start, replace_end(end, " "), workflow_insertion(option.workflow));
  mention_context.value = null;
}


/** Write the mode's command in place of the typed "/…"; one that needs text after it keeps the caret there. */
async function pick_mode(option, start, end) {
  mention_context.value = null;
  if (option.mode.disabled) return bridge.notify("warning", option.mode.disabled);
  const { command } = option.mode;
  await replace_draft(start, replace_end(end, " "), command);
  mention_context.value = null;
}

/** Replace the "/command" with the skill's request to the host, leaving the caret after it for the user's details. */
async function pick_skill(option, start, end) {
  mention_context.value = null;
  const { prompt: request } = option.skill;
  await replace_draft(start, replace_end(end, " "), request);
  mention_context.value = null;
}

/** Keep suggestion keys local to the editor; modified Enter is left to the editor. */
function mention_keydown(event) {
  if (event.target !== prompt.value?.textareaRef || !mention_open.value || event.isComposing || event.keyCode === 229) return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key === "Escape") mention_context.value = null;
  else if (["ArrowDown", "ArrowUp"].includes(event.key) && mention_options.value.length) {
    const direction = event.key === "ArrowDown" ? 1 : -1;
    mention_index.value = (mention_options.value.indexOf(mention_active.value) + direction + mention_options.value.length) % mention_options.value.length;
    nextTick(() => mention_list.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }));
  } else if (["Enter", "Tab"].includes(event.key) && mention_active.value) select_mention(mention_active.value);
  else if (["Enter", "Tab"].includes(event.key) && member_skills_loading.value) { /* Wait for the catalog, never send its unfinished slash. */ }
  else return;
  event.preventDefault();
  event.stopPropagation();
}

let composition_start = 0;
/**
 * Search while an input method is still composing: the pinyin typed so far ("han'c") is the query, so 寒潮 is found
 * before it is committed. Keys still belong to the input method, and picking waits for the committed text.
 */
function mention_composition(event) {
  const editor = prompt.value?.textareaRef;
  if (event.target !== editor) return;
  if (event.type === "compositionstart") {
    mention_composing = true;
    composition_start = editor.selectionStart;
    return;
  }
  if (event.type === "compositionupdate") {
    const draft = editor.value.slice(0, composition_start) + (event.data || "").replace(/['\s]/g, "");
    const context = find_command(draft, draft.length) || find_mention(draft, draft.length);
    if (context?.query !== mention_context.value?.query) mention_index.value = null;
    mention_context.value = context && { ...context, composing: true };
    return;
  }
  mention_composing = false;
  update_mention(event);
}

/** The autocomplete never moves focus away from the draft. */
function keep_mention_focus(event) { event.preventDefault(); }

const MIRROR_STYLES = ["boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textIndent", "textTransform", "wordSpacing", "tabSize"];
/** Top of the line holding `index`, measured from the textarea's border edge, by laying the text out in a hidden copy. */
function caret_line_top(editor, index) {
  const mirror = document.createElement("div");
  const style = getComputedStyle(editor);
  for (const key of MIRROR_STYLES) mirror.style[key] = style[key];
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px", whiteSpace: "pre-wrap", overflowWrap: "break-word", wordBreak: style.wordBreak });
  mirror.textContent = editor.value.slice(0, index);
  const marker = mirror.appendChild(document.createElement("span"));
  marker.textContent = "​";
  document.body.appendChild(mirror);
  const top = marker.offsetTop;
  mirror.remove();
  return top - editor.scrollTop;
}

/**
 * The popup sits above the line being typed, not above the whole composer: with a long draft and the phone keyboard
 * up, the space above the composer is only a row or two. On the first line it stays above the composer as before.
 */
const mention_anchor = computed(() => {
  const start = mention_context.value?.start;
  const box = prompt.value?.$el;
  const editor = prompt.value?.textareaRef;
  if (start == null || !box || !editor) return box;
  return {
    contextElement: box,
    getBoundingClientRect() {
      const outer = box.getBoundingClientRect();
      const field = editor.getBoundingClientRect();
      const first_line = parseFloat(getComputedStyle(editor).paddingTop) || 0;
      const line = caret_line_top(editor, start);
      const top = line <= first_line ? outer.top : Math.min(Math.max(field.top + line, field.top), field.bottom);
      return new DOMRect(outer.left, top, outer.width, outer.bottom - top);
    },
  };
});

/**
 * Clip the text under `root` to about `limit` characters while keeping valid markup. Unless `exact`, end at a sentence
 * boundary when one falls late enough, and mark a cut mid-sentence with an ellipsis.
 */
function clip_text(root, limit, exact = false) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest('.katex-mathml') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const characters = [...nodes.map((node) => node.textContent).join("").trimEnd()];
  if (characters.length <= limit) return;
  const prefix = characters.slice(0, limit).join("");
  const boundary = exact ? null : [...prefix.matchAll(/[。！？；]\s*|[.!?;](?:\s|$)|\n/gu)].at(-1);
  const boundary_end = boundary ? boundary.index + boundary[0].length : 0;
  const natural_end = exact || [...prefix.slice(0, boundary_end)].length >= limit * MESSAGE_PREVIEW_BOUNDARY_SHARE;
  let remaining = exact ? prefix.length : natural_end ? boundary_end : prefix.length;
  for (const node of nodes) {
    if (remaining > node.textContent.length) { remaining -= node.textContent.length; continue; }
    const range = document.createRange();
    const formula = node.parentElement?.closest('.katex');
    const row = node.parentElement?.closest('tr');
    if (row?.previousElementSibling) range.setStartBefore(row);
    else if (row) range.setStartAfter(row);
    else if (formula) range.setStartAfter(formula.closest('.katex-display') || formula);
    else range.setStart(node, remaining);
    range.setEnd(root, root.childNodes.length);
    range.deleteContents();
    if (!natural_end && !formula && !row) node.textContent += "…";
    return;
  }
}

/**
 * Keep the part of one block that fits in `room` px, in whole rows, lines or list items. False when too little of it
 * would show to tell the reader anything; the excerpt then ends before the block (user 2026-11-20, #6101: one table row
 * with a scrollbar under a cut heading did not help decide whether to expand).
 */
/** Keep a block whole but show only its first `room` pixels in the excerpt. */
function clip_preview(block, room) {
  block.classList.add("is-preview-clipped");
  block.style.setProperty("--preview-clip-height", `${Math.round(room)}px`);
  return true;
}

function clip_block(block, area, room) {
  const lines = Math.floor(room / MESSAGE_LINE_PX);
  const tag = block.tagName;
  // A visual or a table cut by the fold stays whole and only shows its top, clipped at the fold and fading out, so the
  // excerpt reads as the top of the expanded answer (user 2026-11-27, #14284/#14894). Tables come wrapped in their scroll
  // region; matching only a bare TABLE dropped every cut table and ended the excerpt before it.
  if (block.hasAttribute("data-visual-slot")) {
    if (room < MESSAGE_VISUAL_PART_MIN_PX) return false;
    return clip_preview(block, room);
  }
  if (block.classList.contains("markdown-table")) {
    const table = block.querySelector("table");
    const rows = table ? [...table.querySelectorAll("tr")] : [];
    const first_body = rows.findIndex((row) => row.parentElement.tagName !== "THEAD");
    if (first_body < 0) return false;
    // Show at least the head and one whole row.
    const least = estimated_table_rows(table, area.width).slice(0, first_body + 1).reduce((sum, height) => sum + height, MESSAGE_FONT_PX);
    if (room < least) return false;
    return clip_preview(block, room);
  }
  if (tag === "TABLE") {
    // Rows are as tall as their longest cell wraps, so they are added up one by one rather than counted.
    const rows = [...block.querySelectorAll("tr")], heights = estimated_table_rows(block, area.width);
    const body = rows.filter((row) => row.parentElement.tagName !== "THEAD");
    let used = MESSAGE_FONT_PX, fit = 0;
    rows.forEach((row, index) => { if (row.parentElement.tagName === "THEAD") used += heights[index]; });
    for (const row of body) {
      used += heights[rows.indexOf(row)];
      if (used > room) break;
      fit += 1;
    }
    if (fit < MESSAGE_PREVIEW_PART_MIN_ROWS) return false;
    for (const row of body.slice(fit)) row.remove();
    return true;
  }
  if (tag === "PRE") {
    const code = block.querySelector("code") || block;
    const fit = lines - 2; // A code block's padding and margins take about two lines.
    if (fit < MESSAGE_PREVIEW_PART_MIN_LINES) return false;
    clip_text(code, code.textContent.split("\n").slice(0, fit).join("\n").length, true);
    return true;
  }
  if (tag === "UL" || tag === "OL") {
    let used = 22, kept = 0;
    for (const item of block.children) {
      used += estimated_blocks_height(item, area.width - 30) + 4;
      if (used > room) break;
      kept += 1;
    }
    if (!kept) return false;
    for (const item of [...block.children].slice(kept)) item.remove();
    return true;
  }
  if (tag === "P" || tag === "BLOCKQUOTE") {
    if (lines < MESSAGE_PREVIEW_PART_MIN_LINES) return false;
    clip_text(block, characters_within(block.textContent, lines * (tag === "P" ? area.width : area.width - 35)));
    return true;
  }
  return false;
}

/**
 * Put back the rows an excerpt cut from its last table, hidden: a table's columns are as wide as all its rows need, so
 * without them the table changed width on expanding (user 2026-11-18, #4885).
 */
function keep_table_columns(fragment, html) {
  const tables = fragment.querySelectorAll("table");
  if (!tables.length) return;
  const source = document.createElement("template");
  source.innerHTML = html;
  const whole = source.content.querySelectorAll("table")[tables.length - 1];
  const clipped = tables[tables.length - 1], shown = clipped.querySelectorAll("tr").length;
  const rows = [...whole.querySelectorAll("tr")];
  if (rows.length <= shown) return;
  for (const row of rows.slice(shown)) row.classList.add("markdown-folded-row");
  clipped.replaceWith(whole);
}

/**
 * Fold a message too tall for this screen: keep whole blocks from its start while they fit the excerpt's height, then
 * whatever part of the next block can still be read on its own, so the excerpt never ends inside a structure.
 */
function build_answer_preview(message, area) {
  const full = { truncated: false, html: message.rendered_text };
  if (message.kind === "receipt") return full;
  const template = document.createElement("template");
  template.innerHTML = message.rendered_text;
  const height = estimated_blocks_height(template.content, area.width);
  if (height <= area.limit) return full;
  const parts = [...template.content.childNodes].filter((node) => node.nodeType === Node.ELEMENT_NODE || node.textContent.trim());
  const part_height = (node) => node.nodeType === Node.ELEMENT_NODE ? estimated_block_height(node, area.width) : estimated_text_height(node.textContent, area.width);
  let used = 0, index = 0;
  for (; index < parts.length; index += 1) {
    const next = part_height(parts[index]);
    if (used + next > area.keep_height) break;
    used += next;
  }
  if (index >= parts.length) return full;
  const cut = parts[index];
  const partial = cut.nodeType === Node.ELEMENT_NODE && (clip_block(cut, area, area.keep_height - used)
    || (used < area.keep_height / 2 && clip_block(cut, area, area.keep_height * MESSAGE_PREVIEW_STRETCH - used)));
  const range = document.createRange();
  if (partial) range.setStartAfter(cut); else range.setStartBefore(cut);
  range.setEnd(template.content, template.content.childNodes.length);
  range.deleteContents();
  // A heading left last would introduce nothing.
  let kept = [...template.content.children];
  while (kept.length > 1 && /^H[1-6]$/.test(kept.at(-1).tagName)) { kept.at(-1).remove(); kept = [...template.content.children]; }
  if (!template.content.textContent.trim()) {
    // The first block alone is taller than the excerpt and cannot be clipped whole: fall back to characters.
    template.innerHTML = message.rendered_text;
    clip_text(template.content, characters_within(template.content.textContent, area.keep_height / MESSAGE_LINE_PX * area.width));
  }
  keep_table_columns(template.content, message.rendered_text);
  // Keep shared blocks (especially live visual slots) in the DOM across both states.
  const complete = document.createElement("template");
  complete.innerHTML = message.rendered_text;
  const excerpt = [...template.content.children];
  for (const [position, block] of [...complete.content.children].entries()) {
    const folded = excerpt[position];
    if (!folded) block.classList.add("answer-full-only");
    else if (folded.classList.contains("is-preview-clipped")) {
      block.classList.add("is-preview-clipped");
      block.style.setProperty("--preview-clip-height", folded.style.getPropertyValue("--preview-clip-height"));
    } else if (!folded.isEqualNode(block)) {
      const short_block = folded.cloneNode(true);
      short_block.classList.add("answer-folded-only");
      block.before(short_block);
      block.classList.add("answer-full-only");
    }
  }
  return { truncated: true, html: complete.innerHTML };
}

/** Merge execution cards without adding them to message counts, references or round navigation. */
const transcript_messages = computed(() => view.value.source_filter ? free_layout.value.filter(matches_filter) : free_layout.value);
/** Card kinds the header filter offers, each recognised from how the transcript shows it. */
const CARD_KINDS = {
  working: (item) => Boolean(item.slot_card && item.working),
  // Failed cards, a message whose request failed, and refused operations reported under a message.
  failed: (item) => Boolean(item.failure) || (!item.slot_card && ((request_badges.value.get(item.id) || []).some((badge) => badge.color === "error")
    || (execution_reports.value.get(item.id) || []).some((report) => report.denials?.length))),
  stopped: (item) => Boolean(item.cancelled_turn || item.cancelled_execution) || Boolean(!item.slot_card && item.withdrawn),
  arrangement: (item) => Boolean(item.arrangement),
  scheduler: (item) => !item.slot_card && (scheduler_decisions.value.has(item.id) || routing_messages.value.has(item.id) || recommendations.value.has(item.id)),
  changes: (item) => !item.slot_card && (execution_reports.value.get(item.id) || []).some((report) => report.change_count),
};
/** Leave the filter and scroll the full transcript to this card, or to the message it shows under. */
async function locate(item) {
  const target = item.slot_card ? layout_anchors.get(item.id) : item.id;
  await act("filter", { query: "", mention: false, host: false, authors: [], kinds: [] });
  await nextTick();
  // Marked where the jump lands, which may be after earlier cards render: near the end the transcript cannot scroll the
  // card to the top, and without a mark the jump looked like it had only gone to the bottom.
  located_id = target;
  if (target == null) return;
  locating_label.value = "";
  locating.value = target;
  clearTimeout(locating_timer);
  locating_timer = setTimeout(() => { locating.value = null; locating_label.value = ""; }, LOCATE_GIVE_UP_MS);
  jump_to(target);
}
const QUIET_MEMBER_SOURCES = new Set(["goal", "room_link", "room_relay_sent", "host_action", "notice"]);
/** Latest card representing one member's speech in the full layout: ongoing execution first, then latest speech or wake-up, else fallback card. */
function latest_member_card(name) {
  const items = free_layout.value;
  const live = items.findLast((item) => item.slot_card && item.author === name && !item.queued && !item.failure && !item.cancelled_turn && !item.cancelled_execution && !item.arrangement);
  if (live) return live;
  const speech = items.findLast((item) => (!item.slot_card && item.author === name && !item.withdrawn && !item.relay_room && !QUIET_MEMBER_SOURCES.has(item.source))
    || (item.slot_card && item.author === name && item.queued && !item.compact_queue));
  if (speech) return speech;
  return items.findLast((item) => item.slot_card && item.author === name && !item.arrangement) || null;
}
/** Jump to one member's latest speech (including an ongoing work card), clearing any active filter first. */
async function locate_member(name) {
  if (!name) return;
  if (view.value.query || view.value.source_filter) {
    await act("filter", { query: "", mention: false, host: false, authors: [], kinds: [] });
    await nextTick();
  }
  awaiting_member_locate = null;
  const target = latest_member_card(name);
  if (!target) {
    if (view.value.has_earlier && bridge.load_earlier_messages) {
      awaiting_member_locate = name;
      locating_label.value = t('正在查找 {value1} 的最新发言…', { value1: bridge.display_name(name) });
      locating.value = name;
      clearTimeout(locating_timer);
      locating_timer = setTimeout(() => { awaiting_member_locate = null; locating.value = null; locating_label.value = ""; }, LOCATE_GIVE_UP_MS);
      try {
        while (awaiting_member_locate === name && view.value.has_earlier) {
          const first = view.value.messages[0]?.id;
          await bridge.load_earlier_messages({ bulk: true });
          await nextTick();
          if (awaiting_member_locate === name && latest_member_card(name)) return locate_member(name);
          if (first === view.value.messages[0]?.id) break;
        }
      } catch (error) { if (awaiting_member_locate === name) notify_history_error(error); }
      if (awaiting_member_locate !== name) return;
      awaiting_member_locate = null;
      locating.value = null;
      locating_label.value = "";
      clearTimeout(locating_timer);
      if (view.value.has_earlier) return;
    }
    bridge.notify("info", t('{value1} 在本房间还没有发言', { value1: bridge.display_name(name) }));
    return;
  }
  if (reader_scrolling.value) release_reader();
  glide.stop();
  moved_by_hand = true;
  follow_tail.value = false;
  located_id = target.id;
  locating_label.value = typeof target.id === "number" ? "" : t('正在定位到 {value1}…', { value1: bridge.display_name(name) });
  locating.value = target.id;
  clearTimeout(locating_timer);
  locating_timer = setTimeout(() => { locating.value = null; locating_label.value = ""; }, LOCATE_GIVE_UP_MS);
  jump_to(target.id);
}
/** Where reading was (and which tab, when not here) before a `#123` reference showed its message in place; the return pill goes back. */
const peek_origin = ref(null);
let peek_serial = 0;
onBeforeUnmount(() => { peek_serial += 1; });
watch(() => room.value?.id, () => { peek_serial += 1; peek_origin.value = null; }, { flush: "sync" });
watch(() => view.value.tab, (tab) => { if (tab !== "discussion") peek_serial += 1; }, { flush: "sync" });
/** Show one message in place in the full transcript, keeping the first origin while the reader follows further references.
 * `way_back: false` shows it without the 返回原位置 pill (the room switch already has its own way back). */
async function peek_message(id, from_tab = null, { way_back = true } = {}) {
  const mine = ++peek_serial;
  const still_here = () => mine === peek_serial && view.value.tab === (from_tab || "discussion");
  const back_to_tab = from_tab && from_tab !== "discussion" ? () => act("tab", from_tab) : null;
  // Message numbers are shared by all rooms: a `#123` quoted from another room is not here; ask which room holds it.
  if (!view.value.messages.some((message) => message.id === id)) {
    const room_id = room.value?.id;
    try { await bridge.request(`/api/rooms/${room_id}/messages/${id}`); }
    catch (error) {
      if (!still_here()) return;
      let place = null;
      try { place = await bridge.request(`/api/search?message=${id}`); } catch { /* Not in any room this reader may open: say why below. */ }
      if (!still_here()) return;
      if (place?.room_id && place.room_id !== room_id) {
        const origin = peek_origin.value;
        const filter = { query: view.value.query || "", options: view.value.query_options || null, mention: Boolean(view.value.mention_only), host: Boolean(view.value.host_only),
          authors: [...(view.value.authors || [])], kinds: [...(view.value.card_kinds || [])] };
        emit("open-room-message", { room_id: place.room_id, message_id: id,
          from: { room_id, title: room.value?.title || "", tail: origin ? origin.tail : follow_tail.value, anchor: origin ? origin.anchor : active_message.value,
            back_to_tab: origin ? origin.back_to_tab : back_to_tab, filter } });
        return;
      }
      bridge.notify("warning", t('无法定位 #{value1}：{value2}',{ value1: id, value2: error.message }));
      return;
    }
    if (!still_here()) return;
  }
  if (back_to_tab) {
    await act("tab", "discussion");
    await nextTick();
    if (peek_serial !== mine || view.value.tab !== "discussion") return;
  }
  if (!peek_origin.value && way_back) peek_origin.value = { tail: follow_tail.value, anchor: active_message.value, back_to_tab };
  if (view.value.query || view.value.source_filter) {
    await act("filter", { query: "", mention: false, host: false, authors: [], kinds: [] });
    await nextTick();
  }
  located_id = id;
  locating_label.value = "";
  locating.value = id;
  clearTimeout(locating_timer);
  locating_timer = setTimeout(() => { locating.value = null; locating_label.value = ""; }, LOCATE_GIVE_UP_MS);
  jump_to(id);
}
/** Folded notices and rolled-back records show one line each; their `#123` opens the full text in place. */
const opened_folded = ref(new Set());
function toggle_folded(id) {
  const next = new Set(opened_folded.value);
  if (!next.delete(id)) next.add(id);
  opened_folded.value = next;
}
/** Go back to where reading was before the peek, then to the tab it came from. */
function return_from_peek() {
  const origin = peek_origin.value;
  peek_origin.value = null;
  if (!origin) return;
  if (origin.tail || origin.anchor == null) return_to_latest();
  else jump_to(origin.anchor);
  origin.back_to_tab?.();
}
/** The find bar's current match: bring its row on screen, keeping the find bar's filter and leaving no way-back pill. */
function show_match(id) {
  located_id = id;
  locating_label.value = "";
  locating.value = id;
  clearTimeout(locating_timer);
  locating_timer = setTimeout(() => { locating.value = null; locating_label.value = ""; }, LOCATE_GIVE_UP_MS);
  jump_to(id, { keep_focus: true });
}
defineExpose({ locate_member, peek_message, show_match });
let located_id = null;
let awaiting_member_locate = null;
// The message a locate is still heading for, shown over the transcript until it lands; a jump that never lands stops covering it after a while.
const locating = ref(null);
const locating_label = ref("");
const LOCATE_GIVE_UP_MS = 30000;
let locating_timer = 0;
onBeforeUnmount(() => clearTimeout(locating_timer));
const LOCATE_FLASH_MS = 1600;
let located_flash_timer = 0;
/** Briefly outline the card a locate landed on; an attribute, so the card's memoized render does not reset it. */
function flash_located(card) {
  clearTimeout(located_flash_timer);
  for (const previous of transcript.value?.querySelectorAll("[data-located]") || []) previous.removeAttribute("data-located");
  void card.offsetWidth;
  card.setAttribute("data-located", "");
  located_flash_timer = setTimeout(() => card.removeAttribute("data-located"), LOCATE_FLASH_MS);
}
/** Whether the message renders as an ordinary message card, which carries its own locate button. */
function sent_summary(message) {
  const relation = message.relay_sent_relation === 'child' ? t('子房间') : message.relay_sent_relation === 'parent' ? t('父房间') : null;
  const args = { host: message.relay_sent_host, relation, title: message.relay_sent_title ?? t('已删除的房间'), id: message.relay_sent_message_id };
  // relay_sent_state follows a queued message to its delivery and to the other host's reply.
  const state = message.relay_sent_state;
  if (!relation) return unrelated_sent_summary(message, state, args);
  if (state === 'replied') return args.id ? t('主持人 {host} 向{relation}「{title}」发送了消息 #{id}（已回复）', args) : t('主持人 {host} 向{relation}「{title}」发送了消息（已回复）', args);
  if (state === 'cancelled') return t('主持人 {host} 向{relation}「{title}」发送了消息（已取消）', args);
  if (state === 'queued') return t('主持人 {host} 向{relation}「{title}」发送了消息（排队中）', args);
  if (state === 'delivered' && !message.relay_sent_interrupted) return args.id ? t('主持人 {host} 向{relation}「{title}」发送了消息 #{id}（已送达）', args) : t('主持人 {host} 向{relation}「{title}」发送了消息（已送达）', args);
  if (message.relay_sent_queued_id && !state) return t('主持人 {host} 向{relation}「{title}」发送了消息（已排队）', args);
  if (message.relay_sent_interrupted) return args.id ? t('主持人 {host} 向{relation}「{title}」立即发送了消息 #{id}', args) : t('主持人 {host} 向{relation}「{title}」立即发送了消息', args);
  return args.id ? t('主持人 {host} 向{relation}「{title}」发送了消息 #{id}', args) : t('主持人 {host} 向{relation}「{title}」发送了消息', args);
}
/** The same line for a room that is neither parent nor child: any room of the site may be sent to, so no relation is named. */
function unrelated_sent_summary(message, state, args) {
  if (state === 'replied') return args.id ? t('主持人 {host} 向房间「{title}」发送了消息 #{id}（已回复）', args) : t('主持人 {host} 向房间「{title}」发送了消息（已回复）', args);
  if (state === 'cancelled') return t('主持人 {host} 向房间「{title}」发送了消息（已取消）', args);
  if (state === 'queued' || (message.relay_sent_queued_id && !state)) return t('主持人 {host} 向房间「{title}」发送了消息（排队中）', args);
  if (state === 'delivered') return args.id ? t('主持人 {host} 向房间「{title}」发送了消息 #{id}（已送达）', args) : t('主持人 {host} 向房间「{title}」发送了消息（已送达）', args);
  return args.id ? t('主持人 {host} 向房间「{title}」发送了消息 #{id}', args) : t('主持人 {host} 向房间「{title}」发送了消息', args);
}
/** The sending host's identity for the sent card's avatar and name colour; the row records the host by display name. */
function sent_identity(message) {
  const identity = bridge.identities[message.relay_sent_host]
    || Object.values(bridge.identities).find(item => item.label === message.relay_sent_host);
  return identity?.style === "user" ? undefined : identity;
}
const sent_expanded = (id) => expanded_answers.value.has(id);
/** Where the message went, as the badge beside the host's name; it opens that room. */
function sent_target_label(message) {
  const title = message.relay_sent_title ?? t('已删除的房间');
  return message.relay_sent_relation === 'child' ? t('发往子房间「{title}」', { title })
    : message.relay_sent_relation === 'parent' ? t('发往父房间「{title}」', { title }) : t('发往房间「{title}」', { title });
}
/** Delivery state on the right of the sent card, with the number the message got in the other room. */
function sent_state_label(message) {
  const id = message.relay_sent_message_id;
  const state = message.relay_sent_state;
  if (state === 'replied') return t('已回复');
  if (state === 'cancelled') return t('已取消');
  if (state === 'queued' || (message.relay_sent_queued_id && !state)) return t('排队中');
  if (state === 'delivered' || message.relay_sent_interrupted || id) return id ? t('已送达 #{id}', { id }) : t('已送达');
  return '';
}
async function open_sent_room(message, target = message.relay_sent_message_id) {
  await act('room', message.relay_sent_room);
  if (view.value.room?.id === message.relay_sent_room && target) await locate({ id: target });
}
// The record that MOSS starts a fresh session here (new brain or new software, #15576): a thin centred line, not a card.
// Marked by its template, so the wording can change without the page losing it.
const SESSION_TEMPLATE = "MOSS 从这里开始新会话（{software}）";
function session_divider(message) {
  return message.texts?.template === "steward_session" || message.texts?.text?.template === SESSION_TEMPLATE;
}
/** Where the child room's result stands, once the program tracks it (sent by MOSS); nothing for a plain relay. */
function report_label(message) { return report_state_label(message.relay_report_state, is_moss.value); }
function plain_card(message) {
  return !message.arrangement && !["room_link", "room_relay_sent", "host_action", "notice"].includes(message.source) && !message.cancelled_turn && !message.cancelled_execution
    && !(message.slot_card && !message.failure) && !message.withdrawn;
}
/** The header filter: a card shows when any checked speaker or card kind matches it. */
function matches_filter(item) {
  if (view.value.card_kinds.some((kind) => CARD_KINDS[kind]?.(item))) return true;
  // A speaker filter also keeps that member's own working, failed and stopped cards.
  if (view.value.authors.includes(item.author)) return true;
  // The host view follows whoever hosted at that point; a failed card sits under the message its work began at.
  const host = host_at(item.slot_card ? item.layout_after : item.id);
  if (view.value.host_only && host && item.author === host) return true;
  if (item.slot_card) return false;
  // The host view also carries the program's notices to the host and Goal progress.
  if (view.value.host_only && (item.kind === "moderation" || ["notice", "goal", "host_action"].includes(item.source))) return true;
  return view.value.mention_only && [...new Set(["用户", bridge.display_name("用户")])].some((handle) => (item.text || "").includes(`@${handle}`));
}
/** A discussion opened mid-room shows the topic where it began (or at the end before anyone answers); otherwise it stays on top. */
const topic_anchor = stable_computed(() => {
  const started = Date.parse(room.value?.session?.created_at || "");
  if (!started) return null;
  const messages = transcript_messages.value;
  if (!messages.some((message) => !message.slot_card && Number(message.id) <= room.value.session.started_message_id)) return null;
  let index = messages.findIndex((message) => !message.slot_card && Date.parse(message.created_at) >= started);
  // Working cards trailing the history already belong to this discussion.
  if (index < 0) index = messages.findLastIndex((message) => !message.slot_card) + 1;
  if (index === 0) return null;
  return index < messages.length ? messages[index].id : "end";
});
/** A concluded latest discussion leaves its end card right after its last message, once the room is back to free collaboration. */
const end_anchor = stable_computed(() => {
  const session = room.value?.session;
  if (session?.status !== "concluded") return null;
  if (view.value.has_earlier && view.value.messages[0]?.id > session.ended_message_id) return null;
  const messages = transcript_messages.value;
  const index = messages.findIndex((message) => !message.slot_card && Number(message.id) > session.ended_message_id);
  return index < 0 ? "end" : messages[index].id;
});
/** Notices waking the host after its own failure, by message id: the notice itself stays hidden while the failed card remains and the wake-up follows below it. */
const failure_wakes = computed(() => new Map(all_failure_wakes.value.map((wake) => [wake.message_id, wake.execution_id])));
/** Timed checks the host answered without dispatching, by notice id → answer: the answer folds into the check's line. */
const quiet_checkins = computed(() => {
  if (view.value.query || view.value.source_filter) return new Map();
  const by_id = new Map(view.value.messages.map((message) => [message.id, message]));
  return new Map(all_quiet_checkins.value
    .filter((check) => by_id.has(check.message_id) && by_id.has(check.answer_id))
    .map((check) => [check.message_id, by_id.get(check.answer_id)]));
});
const folded_checkin_answers = computed(() => new Set([...quiet_checkins.value.values()].map((answer) => answer.id)));
/** Failed free-room executions, shaped like working cards so a failure stays where its work was shown. */
const free_failures = computed(() => {
  if (view.value.query) return [];
  const names = new Map((room.value.free?.members || []).map((member) => [member.id, member.name]));
  // A host failure whose wake-up has started keeps its own card (duration, reason, process notes); the wake-up follows below.
  const followed = new Set(all_executions.value.map((execution) =>
    execution.replaces_execution_id || failure_wakes.value.get(execution.request_message_id)).filter(Boolean));
  return all_executions.value.filter((execution) => execution.status === "failed")
    .map((execution) => ({ id: `failed-${execution.id}`, author: execution.member || names.get(execution.member_id) || t('成员'), slot_card: true, created_at: execution.created_at,
      execution_id: execution.id, request_message_id: execution.request_message_id, layout_after: execution.layout_after,
      layout_at: execution.layout_at, discussion_request: execution.requests?.find((request) => request.discussion_session_id),
      marks: line_marks(execution.member || names.get(execution.member_id), execution, "", execution.layout_after),
      failure: { ...execution, followed: followed.has(execution.id), elapsed_seconds: execution.finished_at ? Math.max(0, execution.finished_at - execution.created_at) : null } }))
    .concat(undeliverable_requests());
});
/** Pending requests the local service cannot deliver, because it could not take over the member's session; the reason sits under the message. */
function undeliverable_requests() {
  const blocked = new Map((room.value.free?.members || []).filter((member) => member.adopt_error).map((member) => [member.id, member]));
  return visible_pending_requests(room.value.free?.requests, (request) => request.status === "pending" && blocked.has(request.member_id))
    .map((request) => {
      const queued_at = request.layout_at ?? request.created_at;
      return { id: `undeliverable-${request.id}`, author: blocked.get(request.member_id).name, slot_card: true, undeliverable: true,
        created_at: queued_at, request_message_id: request.message_id, layout_after: request.layout_after ?? request.message_id, layout_at: queued_at,
        failure: { role: blocked.get(request.member_id).role, result: blocked.get(request.member_id).adopt_error } };
    });
}
/** Group loaded runs at their first row, but identify them by their tail when an older page extends them. */
function contiguous_runs(messages, includes) {
  const runs = new Map(), hidden = new Map();
  let start = null;
  for (const message of messages) {
    if (!includes(message)) { start = null; continue; }
    if (start === null) { start = message.id; runs.set(start, []); }
    runs.get(start).push(message);
    if (start !== message.id) hidden.set(message.id, start);
  }
  return { runs, hidden };
}
const rewound_runs = stable_computed(() => contiguous_runs(view.value.messages, (message) => message.withdrawn === "rewound"));
// A known check-in notice is not a plain notification, even if only one side of the pair is loaded.
const checkin_notices = computed(() => new Map(all_quiet_checkins.value.map(({ message_id, answer_id }) => [message_id, answer_id])));
const checkin_hosts = computed(() => new Map([...quiet_checkins.value].map(([notice, answer]) => [answer.id, notice])));
const notice_runs = stable_computed(() => contiguous_runs(view.value.messages,
  (message) => message.source === "notice" && !session_divider(message) && !checkin_notices.value.has(message.id) && !failure_wakes.value.has(message.id)));
const open_notice_groups = ref(new Set());
function toggle_notice_group(id) {
  const next = new Set(open_notice_groups.value);
  if (!next.delete(id)) next.add(id);
  open_notice_groups.value = next;
}

function clipped_run(id) {
  return !view.value.query && view.value.has_earlier && view.value.messages[0]?.id === id;
}

function run_count(run, id) {
  return clipped_run(id) ? "\u2265" + run.length : run.length;
}

function fold_target(id) {
  return rewound_runs.value.hidden.get(id) ?? notice_runs.value.hidden.get(id) ?? checkin_hosts.value.get(id)
    ?? (failure_wakes.value.has(id) ? 'failed-' + failure_wakes.value.get(id) : undefined);
}

function toggle_rewound(id) {
  const next = new Set(expanded_rewinds.value);
  if (!next.delete(id)) next.add(id);
  expanded_rewinds.value = next;
}

/**
 * One rule places every card, whatever its kind (working, failed, stopped, answer, arrangement, missed turn): it shows
 * under the top-level message at or before `layout_after`, the room's latest message when its request was made, and
 * cards under the same message follow the order their work started (`layout_at`). Both are fixed when the request is
 * made, so a card keeps its place once shown, and nothing nests under another card: an older nesting would pull later
 * work up above what the user posted meanwhile. Kinds differ only in how a card looks.
 */
/** Slot card id → id of the message it shows under; filled with the layout, read when locating a filtered card. */
const layout_anchors = new Map();
/** Predict the same original message for every recipient before a queued interjection is saved. */
function interjection_parent(preview, messages) {
  const targets = preview.interjection_to;
  if (!targets?.length) return null;
  const free_state = room.value.free;
  const parents = targets.map(name => {
    const execution = free_state?.members?.find(member => member.name === name)?.execution;
    if (!execution || !["dispatched", "started"].includes(execution.status)) return null;
    const report = executions_by_id.value.get(execution.id);
    const requests = report?.requests || [];
    return messages.find(message => (message.author === "用户" || message.host_dispatch) && (message.id === report?.request_message_id
      || requests.some(request => request.message_id === message.id)))?.id;
  });
  return parents[0] && parents.every(parent => parent === parents[0]) ? parents[0] : null;
}
/** Match the saved badge for a local preview sent to only some of the original recipients. */
function preview_interjection_targets(preview, parent) {
  if (!parent) return [];
  const original = new Set((room.value.free?.requests || []).filter(request => request.message_id === parent.id
    && (parent.author === "用户" ? request.created_by === "user" : request.created_by === "host" && request.purpose === "ask"))
    .map(request => request.member));
  const targets = preview.interjection_to;
  return targets.length < original.size && targets.every(name => original.has(name)) ? targets : [];
}

function interjection_label(message) {
  const targets = message.interjection_targets || [];
  return targets.length ? t("插话 → {members}", { members: targets.map(name => bridge.display_name(name)).join("、") }) : t("插话");
}
/** Find the last loaded root at or before the card's persisted anchor. */
function root_at_or_before(roots, after) {
  let low = 0, high = roots.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (roots[middle] <= after) low = middle + 1;
    else high = middle;
  }
  return roots[low - 1];
}
const free_layout = computed(() => {
  // On a live page the trigger may still be cached from before it finished; a fresh page also has its quiet marker.
  const quiet_proactive = is_moss.value ? new Set(all_executions.value.filter(item => item.status === "completed" && !item.answer_id)
    .map(item => item.request_message_id)) : new Set();
  const messages = view.value.messages.filter((message) => !rewound_runs.value.hidden.has(message.id) && !notice_runs.value.hidden.has(message.id)
    && !(proactive_requests.value.has(message.id) && (message.texts?.quiet || quiet_proactive.has(message.id)))
    && !(message.source === "notice" && failure_wakes.value.has(message.id)) && !folded_checkin_answers.value.has(message.id));
  // Work on a taken-back message is no longer shown; a failure there is dropped too.
  const taken_back = new Set(view.value.messages.filter((message) => message.withdrawn).map((message) => message.id));
  const slots = new Map();
  const executions = executions_by_id.value;
  // Top-level messages in id order, filled while the messages are placed.
  const root_ids = [];
  const record = typeof debug_log === "function" ? (item, after, reason, anchor) =>
    debug_log("card-layout", { card: item.id, execution: item.execution_id, requestMessage: item.request_message_id,
      after, at: item.layout_at, anchor, reason }) : null;
  const place = (item) => {
    if (!item.execution_id && !item.cancelled_turn && !item.arrangement && !item.undeliverable && !item.queued) return false;
    const after = item.arrangement?.after_message_id ?? item.cancelled_turn?.after_message_id ?? item.layout_after;
    if (item.withdrawn || taken_back.has(item.request_message_id)) { record?.(item, after, "withdrawn"); return false; }
    if (after == null) { record?.(item, after, "no-anchor"); return false; }
    // Before the first loaded message, the card shows once that part of the history is loaded.
    const anchor = after === 0 ? 0 : root_at_or_before(root_ids, after);
    if (anchor === undefined) { record?.(item, after, "anchor-not-loaded"); return false; }
    slots.set(anchor, [...(slots.get(anchor) || []), item]);
    record?.(item, after, "attached", anchor);
    return true;
  };
  const roots = messages.filter((message) => {
    if (place(message)) return false;
    root_ids.push(message.id);
    return true;
  });
  free_failures.value.forEach(place);
  if (!view.value.query) {
    for (const plan of all_arrangements.value) place({ id: plan.key || `plan-${plan.id}`, slot_card: true,
      arrangement: plan, layout_at: new Date(plan.created_at).getTime() / 1000 });
    for (const turn of all_cancelled_turns.value) place({ id: `cancelled-${turn.key || turn.id}`, author: turn.expert,
      slot_card: true, cancelled_turn: turn, execution_id: turn.execution_id, marks: line_marks(turn.expert, executions.get(turn.execution_id)),
      layout_at: turn.layout_at ?? new Date(turn.created_at).getTime() / 1000 });
    const missed = new Set(all_cancelled_turns.value.map((turn) => turn.execution_id));
    for (const execution of executions.values()) {
      if (execution.status !== "cancelled" || execution.answer_id || missed.has(execution.id)) continue;
      // Work that reached the member's software keeps a card where it worked once voided; work never delivered leaves none.
      const request = execution.requests?.find((item) => item.discussion_session_id);
      if (request || execution.capabilities) place({ id: `stopped-${execution.id}`, author: execution.member,
        slot_card: true, cancelled_execution: execution, execution_id: execution.id, request_message_id: execution.request_message_id,
        layout_after: execution.layout_after, layout_at: execution.layout_at, discussion_request: request, marks: line_marks(execution.member, execution) });
    }
  }
  free_queued.value.forEach(place);
  const tail = free_working.value.map((item) => ({ ...without_progress(item), slot_card: true })).filter((item) => !place(item));
  const is_pending = (item) => Boolean(item.queued || item.undeliverable);
  const by_start = (left, right) => ((left.layout_at ?? 0) - (right.layout_at ?? 0))
    || (Number(is_pending(left)) - Number(is_pending(right)))
    || ((left.execution_id || 0) - (right.execution_id || 0));
  const ordered = [];
  layout_anchors.clear();
  // Each card remembers the message it shows under, so a filtered card can lead back to its place in the full transcript.
  const by_id = new Map(messages.map(message => [message.id, message]));
  const supplements = new Map();
  const pending = (sending_previews.value || []).map((preview, index) => {
    const parent_id = interjection_parent(preview, messages);
    return { id: `sending-${preview.id}`, author: preview.author, created_at: preview.created_at, preview, index,
      interjection_parent_id: parent_id, interjection_targets: preview_interjection_targets(preview, by_id.get(parent_id)) };
  });
  for (const item of [...roots, ...pending]) {
    if (!by_id.has(item.interjection_parent_id)) continue;
    const siblings = supplements.get(item.interjection_parent_id) || [];
    siblings.push(item);
    supplements.set(item.interjection_parent_id, siblings);
  }
  const visit_slots = (anchor) => (slots.get(anchor) || []).sort(by_start).forEach((item) => {
    layout_anchors.set(item.id, anchor);
    visit_message(item);
  });
  const visit_message = (item) => {
    ordered.push(item);
    const children = supplements.get(item.id) || [];
    children.filter((child) => !child.interjection_restarted).forEach(visit_message);
    visit_slots(item.id);
    children.filter((child) => child.interjection_restarted).forEach(visit_message);
  };
  visit_slots(0);
  roots.filter((item) => !by_id.has(item.interjection_parent_id)).forEach(visit_message);
  return [...ordered, ...tail, ...pending.filter(item => !by_id.has(item.interjection_parent_id))];
});
const window_focus = ref(null); // null follows the newest rows
const window_height = ref(0);
const row_heights = new Map();
const row_measurements = new Map();
let row_width = "";
let row_heights_stale = false;
const height_revision = ref(0);
const window_offsets = computed(() => {
  height_revision.value;
  const offsets = [0], positions = new Map();
  for (const message of transcript_messages.value) {
    positions.set(message.id, offsets.length - 1);
    offsets.push(offsets.at(-1) + (row_heights.get(message.id) ?? ESTIMATED_ROW_HEIGHT));
  }
  return { offsets, positions };
});

/** Find the row at a pixel offset in the measured/estimated history. */
function row_at(offsets, pixel) {
  let low = 0, high = offsets.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle + 1] <= pixel) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, offsets.length - 2);
}
const SHARE_RENDER_BATCH = 12;
const share_limit = ref(SHARE_RENDER_BATCH);
const gesture_window = shallowRef(null);
let drawn_history = null;
const settled_window = stable_computed(() => {
  if (is_share.value) return { start: 0, end: Math.min(share_limit.value, transcript_messages.value.length), before: 0, after: 0 };
  const { offsets, positions } = window_offsets.value;
  const count = offsets.length - 1;
  if (!count) return { start: 0, end: 0, before: 0, after: 0 };
  const height = window_height.value || ESTIMATED_ROW_HEIGHT * 3;
  const focus = positions.get(window_focus.value);
  const top = focus == null ? Math.max(0, offsets[count] - height) : offsets[focus];
  const margin = height * WINDOW_OVERSCAN;
  const start = Math.max(0, row_at(offsets, top - margin), (focus ?? count - 1) - Math.floor(WINDOW_MAX_ROWS / 2));
  const bottom = focus == null ? top + height : Math.max(top + height, offsets[focus + 1]);
  const end = Math.min(count, Math.max(start + 1, row_at(offsets, bottom + margin) + 1), start + WINDOW_MAX_ROWS);
  return { start, end, before: Math.max(0, offsets[start]), after: Math.max(0, offsets[count] - offsets[end]) };
});

const render_window = computed(() => gesture_window.value?.range ?? settled_window.value);
const top_topic_visible = computed(() => gesture_window.value?.topic
  ?? (!view_query.value && !view_source_filter.value && !topic_anchor.value && !view.value.has_earlier && render_window.value.start === 0));
const drawn_rewinds = computed(() => gesture_window.value?.rewinds ?? rewound_runs.value);
const drawn_notices = computed(() => gesture_window.value?.notices ?? notice_runs.value);
const drawn_checkins = computed(() => gesture_window.value?.checkins ?? quiet_checkins.value);

const before_window = ref(null);
const after_window = ref(null);
let awaiting_jump = null;
let earlier_loading = null;
let earlier_intent = false;
let prepend_anchor = null;
let webkit_shift = null;
const history_errors = new WeakSet();

function notify_history_error(error) {
  if (history_errors.has(error)) return;
  if (error && typeof error === "object") history_errors.add(error);
  bridge.notify("error", error?.message ?? String(error));
}

/** Sample the displayed row before Vue patches in the earlier page. */
function visible_anchor() {
  const element = transcript.value;
  if (!element?.clientHeight) return null;
  const top = reading_top(element);
  const rows = element.querySelectorAll("[data-transcript-row]");
  const row = [...rows].find((item) => item.getBoundingClientRect().bottom > top);
  if (!row) return null;
  const id = row_id(row.dataset.transcriptRow);
  const card = card_element(element, id) ?? row;
  return { id, top: card.getBoundingClientRect().top };
}

watch([() => view.value.messages, current_room_id, view_query, view_source_filter], ([messages, id, query, filter], [previous, old_id, old_query, old_filter]) => {
  if (is_share.value || id !== old_id || query !== old_query || filter !== old_filter) return;
  const previous_first = previous?.[0]?.id;
  if (previous_first == null || !(messages[0]?.id < previous_first)
      || !messages.some((message) => message.id === previous_first)
      || (follow_tail.value && !earlier_loading?.from_transcript)) return;
  prepend_anchor ??= visible_anchor();
  if (!prepend_anchor) return;
  follow_tail.value = false;
  window_focus.value = fold_target(prepend_anchor.id) ?? prepend_anchor.id;
  if (reader_busy()) { mark_reader_scroll(); return; }
  nextTick(restore_prepend);
});

/** Restore before tracking reads the new scroll geometry, including at scrollTop=0 and on WebKit. */
function restore_prepend() {
  const anchor = prepend_anchor, element = transcript.value;
  if (!anchor || !element || reader_busy()) return;
  prepend_anchor = null;
  earlier_intent = false;
  const id = CSS.escape(String(fold_target(anchor.id) ?? anchor.id));
  const row = element.querySelector('[data-transcript-row="' + id + '"]');
  const card = card_element(element, anchor.id) ?? row;
  if (card) scroll_by_drift(element, card.getBoundingClientRect().top - anchor.top);
  reading_position?.mark();
  track_scroll();
}

/** Request one older page, shared by the transcript and quick navigation. */
function read_earlier(from_transcript = false) {
  if (!view.value.has_earlier || view.value.loading_earlier || earlier_loading || !bridge.load_earlier_messages) return;
  const job = { from_transcript };
  earlier_loading = job;
  Promise.resolve(bridge.load_earlier_messages()).catch((error) => {
    if (earlier_loading === job) notify_history_error(error);
  }).finally(() => nextTick(() => { if (earlier_loading === job) earlier_loading = null; }));
}

function maybe_load_earlier(element) {
  const margin = Math.max(LOAD_EARLIER_MARGIN, Math.round(element.clientHeight * 2.5));
  if (!earlier_intent || element.scrollTop > margin || prepend_anchor) return;
  earlier_intent = false;
  read_earlier(true);
}
/** Keep a mounted leading row at its actual offset; use the frozen estimates only inside a spacer. */
function gesture_leading_row(rows, range, offsets, top, first, last) {
  if (top >= first && top < last) {
    const index = rows.findIndex((row) => row.getBoundingClientRect().bottom > top);
    if (index >= 0) return { start: range.start + index, before: range.before + rows[index].getBoundingClientRect().top - first };
  }
  const above = top < first;
  const edge = above ? range.start : range.end;
  const edge_top = above ? first : last;
  const pixel = offsets[edge] + top - edge_top;
  const start = row_at(offsets, pixel);
  return { start, before: Math.max(0, range.before + edge_top - first + offsets[start] - offsets[edge]), pixel };
}

/** Fill an exposed spacer without mounting anything above the first row the reader can see. */
function track_webkit_gesture(element) {
  if (SCROLL_ANCHORING || is_share.value || !reader_scrolling.value || !drawn_history || !after_window.value) return;
  const { range, history, offsets } = drawn_history;
  const rows = [...element.querySelectorAll("[data-transcript-row]")];
  if (!rows.length || rows.length !== range.end - range.start) return;
  const top = reading_top(element), bottom = element.getBoundingClientRect().bottom;
  const first = rows[0].getBoundingClientRect().top;
  const last = after_window.value.getBoundingClientRect().top;
  if ((top >= first || range.start === 0) && (bottom <= last || range.end >= history.length)) return;
  const { start, before, pixel } = gesture_leading_row(rows, range, offsets, top, first, last);
  const end_pixel = pixel == null ? offsets[range.end] + bottom - last : pixel + bottom - top;
  const end = Math.min(history.length, Math.max(start + 1, row_at(offsets, end_pixel) + 1), start + WINDOW_MAX_ROWS);
  if (start === range.start && end === range.end) return;
  // Rows mounted above an exposed spacer take their estimated places, but their real heights differ (an action line is
  // ~40px against the 200px estimate), so the card the reader saw below the spacer moved by the difference. Mid-fling that
  // threw the page 150–350px back every few frames and an upward swipe got nowhere (2026-11-28 recording, #15517). The
  // spacer above takes the difference instead: scrollTop stays the fling's, and that card stays where it was.
  const kept = top < first && start < range.start && end > range.start ? rows[0] : null;
  const next = { ...drawn_history, range: { start, end, before, after: offsets.at(-1) - offsets[end] } };
  gesture_window.value = next;
  nextTick(() => {
    if (kept?.isConnected && gesture_window.value === next) {
      const pixel = device_pixel();
      const moved = Math.round((kept.getBoundingClientRect().top - first) / pixel) * pixel;
      const adjusted = Math.max(0, before - moved);
      if (adjusted !== before) gesture_window.value = { ...next, range: { ...next.range, before: adjusted } };
    }
    // Check the next frame in case shorter actual rows leave more of the viewport to fill.
    queue_track_scroll();
  });
}

/** Retarget only when the reader nears the edge of the overscan, so ordinary scrolls keep the DOM intact. */
function track_window(element, near_end) {
  if (is_share.value || (!SCROLL_ANCHORING && reader_busy())) return;
  const { start, end } = render_window.value;
  if (near_end && !reader_busy()) { window_focus.value = null; return; }
  const top = reading_top(element);
  const first = before_window.value?.getBoundingClientRect().bottom ?? top;
  const last = after_window.value?.getBoundingClientRect().top ?? top;
  const height = element.clientHeight;
  if ((!start || top - first > height) && (end === transcript_messages.value.length || last - top > height * 2)) return;
  const { offsets } = window_offsets.value;
  // Inside the window, real DOM positions are more accurate than estimates for newly mounted rows.
  const rows = [...element.querySelectorAll("[data-transcript-row]")];
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  const row = rows[low];
  if (row && top >= first) {
    shift_window(element, row_id(row.dataset.transcriptRow), top - row.getBoundingClientRect().top, false);
    return;
  }
  const pixel = top < first ? offsets[start] + top - first : offsets[end] + top - last;
  const index = row_at(offsets, pixel);
  shift_window(element, transcript_messages.value[index]?.id ?? null, pixel - offsets[index], true);
}

/** Replace estimated heights without moving the reader's anchor on browsers without native anchoring. */
function shift_window(element, id, inside, estimated) {
  if (window_focus.value === id) return;
  window_focus.value = id;
  if (SCROLL_ANCHORING || id == null) return;
  const shift = { id, inside, estimated };
  webkit_shift = shift;
  nextTick(() => {
    if (webkit_shift !== shift) return;
    webkit_shift = null;
    if (element !== transcript.value || reader_busy()) return;
    const row = element.querySelector('[data-transcript-row="' + CSS.escape(String(shift.id)) + '"]');
    if (row) {
      const rect = row.getBoundingClientRect();
      const pixels = shift.estimated ? Math.max(0, Math.min(shift.inside, rect.height - device_pixel())) : shift.inside;
      scroll_by_drift(element, rect.top + pixels - reading_top(element));
    }
    reading_position?.mark();
    track_scroll();
  });
}
// The reader's own scrolling owns the position: a finger on the transcript, and the scroll events of their drag, wheel or
// momentum until SCROLL_SETTLE_MS after the last. Meanwhile the page writes no scrollTop (on iOS one written into a touch
// scroll also lands on the main thread's older offset, and the page jumps back). WebKit only fills newly visible spacers;
// incoming history is drawn when the reader stops, with the position kept in
// the same frame. A tap scrolls nothing and holds nothing back.
let last_scroll_at = 0;
let reader_input_at = 0;
let unmarked_scroll_at = 0;
let written_top = null;
let touch_active = false;
// When the finger last went down or moved, and whether this touch has scrolled (a tap has not).
let touch_at = 0;
let touch_scrolled = false;
let touch_y = null;
// A finger resting this long (ms) without moving no longer holds the page: iOS may send no touchend after a long-press
// selection, and the hold would never end.
const TOUCH_HOLD_MS = 5000;
const reader_scrolling = ref(false);
let settle_timer = 0;
// Follows to the end and position keeps that waited for the reader to stop.
let follow_pending = false;
let keep_pending = false;
// The leading pad absorbs less than one device pixel, or one CSS pixel on whole-CSS-pixel scrollers.
let anchor_pad = 0;
/** Whether the reader is scrolling the transcript (or has a finger on it): the page must not move it now. */
function reader_busy() {
  const now = performance.now();
  return (touch_active && now - touch_at < TOUCH_HOLD_MS) || (last_scroll_at !== 0 && now - last_scroll_at < SCROLL_SETTLE_MS);
}
/**
 * Write the transcript's scroll position, marked as the page's own so its scroll event is not taken for the reader's,
 * and take the reading position there at once (a jump, a follow to the end, a kept position all start from it).
 */
function write_scroll(element, top) {
  element.scrollTop = top;
  written_top = own_top = element.scrollTop;
  reading_position?.mark();
  debug_log?.("scroll-write", { target: top, actual: element.scrollTop, anchor: active_message.value,
    send: sent_position?.id, jump: jump_target.value, manual: moved_by_hand });
}
// The last position the page wrote, kept until a scroll of someone else's: its scroll event records no reading position.
let own_top = null;
/** One of the reader's scroll events: hold the page back until they stop. */
function mark_reader_scroll() {
  last_scroll_at = performance.now();
  if (touch_active) { touch_scrolled = true; touch_at = last_scroll_at; }
  if (!reader_scrolling.value) {
    reader_scrolling.value = true;
    transcript.value?.setAttribute("data-reader-scrolling", "");
  }
  arm_settle();
}
/** Check back once the reader may have stopped; whatever waited runs then. */
function arm_settle() {
  if (!settle_timer) settle_timer = setTimeout(settle_reader, SCROLL_SETTLE_MS);
}
/** Once the reader has stopped, draw what came in meanwhile and run the follows and keeps that waited. */
function settle_reader() {
  settle_timer = 0;
  const left = SCROLL_SETTLE_MS - (performance.now() - last_scroll_at);
  if (reader_busy()) { settle_timer = setTimeout(settle_reader, Math.max(left, 50)); return; }
  release_reader();
}
/** End the hold now: the reader stopped, tapped something, or the page has to move (sending, another room). */
function release_reader() {
  clearTimeout(settle_timer);
  settle_timer = 0;
  last_scroll_at = 0;
  const element = transcript.value;
  if (prepend_anchor || gesture_window.value) {
    prepend_anchor = visible_anchor() ?? prepend_anchor;
    if (prepend_anchor) window_focus.value = fold_target(prepend_anchor.id) ?? prepend_anchor.id;
    gesture_window.value = null;
  }
  if (reader_scrolling.value) {
    reader_scrolling.value = false;
    element?.removeAttribute("data-reader-scrolling");
    // Relayed images wait for this before taking their size (web/app.js load_relay_media).
    element?.dispatchEvent(new Event("reader-settled"));
  }
  reading_position?.settle();
  if (follow_pending) { follow_pending = false; follow_messages(); }
  if (keep_pending) keep_reading();
  apply_row_measurements();
  if (element?.clientHeight) nextTick(() => {
    if (prepend_anchor) restore_prepend();
    else { keep_reading(); track_scroll(); }
  });
}
// Unlike incoming activity, a changed display preference must refresh even a held scroll snapshot.
watch(display_timezone, () => {
  if (reader_scrolling.value || gesture_window.value) release_reader();
});

/**
 * The transcript's v-memo: while the reader scrolls it stays as drawn, so nothing arriving (messages, progress, reports,
 * a timer tick) re-renders it or changes a height under their finger.
 */
let held_memo = null;
let held_range = null;
function transcript_memo(memo) {
  const { start, end } = render_window.value;
  const range = [transcript_messages.value[start]?.id, transcript_messages.value[end - 1]?.id];
  if (!SCROLL_ANCHORING && !is_share.value) {
    const gesture = gesture_window.value;
    if (reader_scrolling.value && held_memo && (!gesture || gesture === drawn_history)) return held_memo;
    drawn_history = gesture ?? { range: render_window.value, history: transcript_rows.value,
      offsets: window_offsets.value.offsets, topic: top_topic_visible.value,
      rewinds: rewound_runs.value, notices: notice_runs.value, checkins: quiet_checkins.value };
  } else if (!is_share.value && reader_scrolling.value && held_memo
      && (prepend_anchor || range.every((id, index) => id === held_range[index]))) return held_memo;
  held_range = range;
  return held_memo = memo;
}
/**
 * Where the browser does not keep the reading position (WebKit), scroll by however far the content under the reading
 * line was pushed, so what the reader sees stays put. While the reader scrolls it waits; following the end is left to
 * the end's own follow.
 */
function keep_reading() {
  const element = transcript.value;
  if (SCROLL_ANCHORING || !element || !reading_position || follow_tail.value || toggle_hold || prepend_anchor || webkit_shift) return;
  if (reader_busy() || glide.isAnimating()) { keep_pending = true; if (reader_busy()) arm_settle(); return; }
  keep_pending = false;
  scroll_by_drift(element, reading_position.drift());
}
/** Split a measured drift into a device-pixel scroll and a leading pad, without leaving a pad for a clamped scroll. */
function scroll_by_drift(element, drift) {
  if (!drift) return;
  const pixel = device_pixel(), base = element.scrollTop, room = visual_tail_room(element);
  const desired = base + drift - anchor_pad;
  let tried_pad = false;
  for (const step of pixel < 1 ? [pixel, 1] : [pixel]) {
    // A value already on the grid must not leave a full step of pad due to floating-point noise.
    const target = Math.ceil(desired / step - DEVICE_GRID_EPSILON) * step;
    const pad = Math.max(0, target - desired);
    if (target < 0 || target - base > Math.max(-base, room + pad - anchor_pad) + pixel * DEVICE_GRID_EPSILON) break;
    element.style.setProperty("--preload-pad", `${pad}px`);
    tried_pad = true;
    write_scroll(element, target);
    const actual = element.scrollTop, error = Math.abs(actual - target);
    // Some high-DPR engines still quantize scrollTop to whole CSS pixels. Retry on that grid before treating it as clamped.
    if (step < 1 && Number.isInteger(actual) && !Number.isInteger(target) && error > DEVICE_GRID_EPSILON && error < 1) continue;
    if (error <= (step === pixel ? pixel / 2 : DEVICE_GRID_EPSILON)) { anchor_pad = pad; return; }
    break;
  }
  if (tried_pad) element.style.setProperty("--preload-pad", `${anchor_pad}px`);
  write_scroll(element, Math.max(0, Math.min(base + room, Math.round((base + drift) / pixel) * pixel)));
}
/** Apply measurements after user scrolling, keeping spacer estimates stable during a gesture. */
function apply_row_measurements() {
  if (reader_busy() || (!row_heights_stale && !row_measurements.size)) return;
  let changed = row_heights_stale;
  if (row_heights_stale) {
    const element = transcript.value;
    if (!element?.clientHeight || !element.clientWidth) return;
    row_heights_stale = false;
    row_heights.clear();
    row_measurements.clear();
    for (const row of element.children) {
      if (row.dataset.transcriptRow != null) row_measurements.set(row_id(row.dataset.transcriptRow), row.getBoundingClientRect().height);
    }
  }
  for (const [id, height] of row_measurements) {
    if (height === row_heights.get(id)) continue;
    row_heights.set(id, height);
    changed = true;
  }
  row_measurements.clear();
  if (changed) height_revision.value += 1;
}
const row_id = (id) => /^\d+$/.test(id) ? Number(id) : id;
/** Defer width invalidation until the current gesture has released its window estimates. */
function sync_row_width(element) {
  const width = `${element.getBoundingClientRect().width}/${element.clientWidth}`;
  if (width === row_width) return;
  row_width = width;
  row_heights_stale = true;
}
const resize_rows = new ResizeObserver((entries) => {
  const element = transcript.value;
  if (!element?.clientHeight || !element.clientWidth) return;
  sync_row_width(element);
  for (const { target } of entries) {
    // The room or filter may have changed between notification and delivery.
    if (target.parentElement !== element) continue;
    row_measurements.set(row_id(target.dataset.transcriptRow), target.getBoundingClientRect().height);
  }
  apply_row_measurements();
});
onMounted(() => { if (!is_share.value && transcript.value) resize_rows.observe(transcript.value); });
// Vue `<script setup>` only registers camelCase `v*` bindings as template directives (`v-measure-row`).
const vMeasureRow = {
  mounted: (element) => { if (!is_share.value) resize_rows.observe(element); },
  unmounted: (element) => resize_rows.unobserve(element),
};
onBeforeUnmount(() => resize_rows.disconnect());
/**
 * Scroll events from the reader, told apart from the offsets the page writes and from scrolls nobody asked for (the
 * browser's own anchoring, a clamp): the reader's come with a finger down, soon after a drag, wheel or scroll key, or
 * continue a scroll of theirs (momentum).
 */
function note_scroll() {
  const ours = transcript.value?.scrollTop === written_top;
  written_top = null;
  if (ours) return;
  own_top = null;
  const now = performance.now();
  if (touch_active || now - reader_input_at < READER_INPUT_MS || (reader_scrolling.value && now - last_scroll_at < SCROLL_SETTLE_MS)) mark_reader_scroll();
  else unmarked_scroll_at = now;
}
/** Split continuous history at local calendar boundaries; a working card stays in the day of the card above it. */
const transcript_rows = stable_computed(() => {
  const rows = [];
  let last_day = "";
  for (const message of transcript_messages.value) {
    let divider = "";
    if (!message.slot_card || !rows.length || view_source_filter.value) {
      const date = new Date(message.slot_card ? (message.created_at ?? 0) * 1000 : message.created_at);
      const day = calendar_day(date);
      if (last_day !== day) divider = format_date(date, { month: "long", day: "numeric", weekday: "long" });
      last_day = day;
    }
    rows.push({ message, divider, day: last_day });
  }
  return rows;
});
/** Reuse the working row when it takes over a queued request. */
function transcript_key(message) {
  const rewind = drawn_rewinds.value.runs.get(message.id), notice = drawn_notices.value.runs.get(message.id);
  if (rewind) return 'rewind-' + rewind.at(-1).id;
  if (notice) return 'notice-' + notice.at(-1).id;
  const send_key = message_send_key(message);
  if (send_key) return `sending-${send_key}`;
  const source = message.work_message_id || message.request_message_id;
  return (message.queued || message.working) && source ? ['work', source, message.member_id].join('-') : message.id;
}
const mounted_rows = stable_computed(() => (gesture_window.value?.history ?? transcript_rows.value)
  .slice(render_window.value.start, render_window.value.end));
/** The sending card sits outside the day groups, so it carries its own divider when it opens a new day. */
function next_day_label(created_at, last_day) {
  if (!created_at) return "";
  const date = new Date(created_at);
  return last_day === calendar_day(date) ? "" : format_date(date, { month: "long", day: "numeric", weekday: "long" });
}
function pending_media_day(index) {
  const previous = index && visible_media_jobs.value[index - 1].job.created_at;
  return next_day_label(visible_media_jobs.value[index].job.created_at,
    previous ? calendar_day(new Date(previous)) : transcript_rows.value.at(-1)?.day);
}

/** Preserve room-wide round boundaries while navigating filtered history. */
const navigation_groups = computed(() => {
  const groups = [];
  for (const message of transcript_messages.value) {
    if (message.slot_card || message.arrangement || message.author === "系统" || ["goal", "room_link", "room_relay_sent", "host_action", "notice"].includes(message.source)) continue;
    const candidate = bridge.round_groups(room.value)?.findLast((item) => item.start_id <= message.id);
    const round = candidate && (candidate.end_id == null || message.id <= candidate.end_id) ? candidate : null;
    const number = round?.number || 0;
    const key = round?.key || "ungrouped";
    if (groups.at(-1)?.key !== key) {
      const label = number ? t('第 {value1} 轮', { value1: number }) : t('未分组');
      const progress = round ? t('{value1}/{value2} 人已发言', { value1: round.opinions ?? round.speakers.length, value2: round.participants ?? Object.keys(room.value.experts).length }) : t('尚无参与专家的观点');
      groups.push({ key, number, label, description: `${label} · ${round?.completed ? t('已完成') : progress}`, messages: [] });
    }
    groups.at(-1).messages.push(message);
  }
  return groups;
});

// Concluded sessions keep their historical labels; later collaboration is outside their end boundary.
const message_round_labels = stable_computed(() => new Map(navigation_groups.value.filter((group) => group.number).flatMap((group) => group.messages.map((message) => [message.id, group.label]))));

/** Keep each round number beside its messages and preserve keyboard order. */
const navigation_sections = computed(() => {
  let index = 0;
  return navigation_groups.value.map((group) => ({
    number: group.number, count: group.messages.length,
    entries: [
      { key: `round-${group.messages[0].id}`, round: true, number: group.number, message: group.messages[0], label: group.description, index: index++ },
      ...group.messages.map((message) => ({ key: `message-${message.id}`, round: false, message,
        label: t('{value1} · {value2} 的发言 #{value3}', { value1: group.label, value2: message_name(message), value3: message.id }), index: index++ })),
    ],
  }));
});
const navigation_entries = computed(() => navigation_sections.value.flatMap((section) => section.entries));
/** Work in progress is not a message yet; it gets a lit tick after the messages until its answer lands. */
const navigation_working = computed(() => transcript_messages.value.filter((item) => item.slot_card && item.working && !item.failure && !item.retry));

// Match the gap between .channel-map-round elements in channel.css.
const NAV_ROUND_GAP = 6;
const NAV_OVERSCAN_ROWS = 5;
const NAV_INITIAL_HEIGHT = 320;
let nav_earlier_until = 0, nav_measured = false;
const nav_scroll = ref(0), nav_height = ref(0);
const nav_layout = computed(() => {
  let top = 0;
  return navigation_sections.value.map((section, index, sections) => {
    const working = index === sections.length - 1 ? navigation_working.value : [];
    const count = section.count + working.length;
    const group = { ...section, top, count, working, first_index: section.entries[0].index };
    top += count * NAV_ENTRY_HEIGHT + NAV_ROUND_GAP;
    return group;
  });
});

/** Only the visible ticks get buttons; grid rows keep the full navigation range scrollable. */
const nav_windows = computed(() => nav_layout.value.map((section) => {
  const tab_stop = active_message.value ?? view.value.messages[0]?.id;
  const active = section.entries.find((item) => !item.round && item.message.id === tab_stop);
  const start = Math.max(0, Math.floor((nav_scroll.value - NAV_EDGE_INSET - section.top) / NAV_ENTRY_HEIGHT) - NAV_OVERSCAN_ROWS);
  const end = Math.min(section.count, Math.ceil((nav_scroll.value + (nav_height.value || NAV_INITIAL_HEIGHT) - section.top) / NAV_ENTRY_HEIGHT) + NAV_OVERSCAN_ROWS);
  const entries = end > start ? [section.entries[0], ...section.entries.slice(start + 1, end + 1)] : [];
  if (active && !entries.includes(active)) entries.push(active);
  return { ...section, entries,
    visible_working: end > start ? section.working.slice(Math.max(0, start - section.entries.length + 1), Math.max(0, end - section.entries.length + 1)) : [] };
}));
/** Both viewport sizes come from the same completed layout, before publishing either one to Vue. */
function update_room_viewports(entries) {
  let height = nav_height.value, column = fold_column;
  for (const entry of entries) {
    if (entry.target === message_map.value) {
      const content_height = entry.contentRect.height;
      height = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? (content_height ? content_height + 2 * NAV_EDGE_INSET : 0));
    }
    if (entry.target === transcript.value && entry.contentRect.width > 0) column = entry.contentRect.width;
  }
  const initial_style = !fold_style_key && column > 0 && read_fold_style();
  if (column !== fold_column || initial_style) {
    fold_column = column;
    update_fold_area(!initial_style);
  }
  nav_height.value = height;
  if (!nav_measured && height > 0) {
    nav_measured = true;
    void reveal_reading_position();
  }
}
const viewport_observer = new ResizeObserver(update_room_viewports);
watch([message_map, transcript], (targets, previous) => {
  if (targets[0] !== previous[0]) { nav_scroll.value = 0; nav_height.value = 0; nav_measured = false; }
  targets.forEach((target, index) => {
    if (target === previous[index]) return;
    if (previous[index]) viewport_observer.unobserve(previous[index]);
    if (target) viewport_observer.observe(target, { box: index === 0 ? "border-box" : "content-box" });
  });
}, { flush: "post" });
onBeforeUnmount(() => viewport_observer.disconnect());

/** Use the same viewport for mouse scrolling, touch scrubbing and keyboard jumps. */
function sync_navigation_scroll() {
  const nav = message_map.value;
  if (nav) nav_scroll.value = nav.scrollTop;
}

/** Jump to a work-in-progress card even when its slot is not mounted. */
function jump_to_working(item) {
  jump_to(item.id);
}

/** The glass top bar overlays the transcript, so readable content starts below it. */
function reading_top(element) {
  return element.getBoundingClientRect().top + (parseFloat(getComputedStyle(element).getPropertyValue("--channel-topbar-height")) || 0);
}

// Keep the mounted card list until a node is added or removed.
let card_list = null;
let card_observer = null;
/** The transcript's message cards in document order. */
function message_nodes(element) {
  if (card_observer?.element !== element) {
    card_observer?.disconnect();
    card_list = null;
    card_observer = Object.assign(new MutationObserver(() => { card_list = null; }), { element });
    card_observer.observe(element, { childList: true, subtree: true });
  }
  // Pending records are changes the observer callback has not seen yet in this task.
  if (card_observer.takeRecords().length || !card_list) card_list = [...element.querySelectorAll('[data-message-id]')];
  return card_list;
}
onBeforeUnmount(() => card_observer?.disconnect());

/** Polling follows new messages only while the reader is near the end. */
function track_scroll() {
  const element = transcript.value;
  // Mid-glide the distance to the end is the glide's, not the reader's; following stays on.
  if (!element || !element.clientHeight || glide.isAnimating() || (follow_frame && !reader_busy()) || toggle_hold || webkit_shift) return;
  track_webkit_gesture(element);
  if (prepend_anchor) return;
  maybe_load_earlier(element);
  // After a resize the cards have rewrapped; until the reading position is restored this scrollTop is not the reader's.
  if (reading_position?.stale()) return;
  if (SCROLL_ANCHORING || !reader_busy()) window_height.value = element.clientHeight;
  release_visual_tail_space(element);
  const destination = follow_destination(element);
  send_clipped.value = element.scrollHeight - element.clientHeight - destination > 1;
  const distance = destination - element.scrollTop - visual_tail_space;
  const near_end = !visual_tail_space && distance < FOLLOW_TAIL_THRESHOLD;
  if (!near_end && follow_tail.value && !moved_by_hand && !reader_busy() && performance.now() < settle_until && jump_target.value == null && awaiting_jump == null) {
    queue_follow_scroll();
    return;
  }
  // A share is growing downward in local batches, not receiving new replies. Do not follow its temporary bottom.
  follow_tail.value = near_end && (!is_share.value || share_limit.value >= transcript_messages.value.length);
  track_window(element, near_end);
  const bounds = element.getBoundingClientRect();
  const top = reading_top(element);
  const messages = message_nodes(element);
  const target = jump_target.value != null && messages.find((item) => Number(item.dataset.messageId) === jump_target.value);
  if (target && target.getBoundingClientRect().bottom > top && target.getBoundingClientRect().top < bounds.bottom) {
    active_message.value = jump_target.value;
    return;
  }
  jump_target.value = null;
  // At the end the last cards never reach the reading line, so the newest message is where the reader is.
  if (near_end) {
    active_message.value = navigation_groups.value.at(-1)?.messages.at(-1)?.id ?? null;
    return;
  }
  // Cards run top to bottom, so a binary search finds the first one reaching the reading line in a few measurements.
  let low = 0, high = messages.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (messages[middle].getBoundingClientRect().bottom > top + READING_OFFSET) high = middle;
    else low = middle + 1;
  }
  active_message.value = messages[low] ? Number(messages[low].dataset.messageId) : null;
}

// Scroll events can outnumber frames; measuring once per frame keeps the reading position current without stalling the scroll.
let scroll_frame = 0;
function schedule_track_scroll() {
  note_scroll();
  queue_track_scroll();
}
function queue_track_scroll() {
  if (!scroll_frame) scroll_frame = requestAnimationFrame(() => { scroll_frame = 0; track_scroll(); });
}
onBeforeUnmount(() => cancelAnimationFrame(scroll_frame));

// Rotation and window resizes rewrap every card; reopen the message being read, or the end while following it.
let reading_position = null;
onMounted(() => {
  const element = transcript.value;
  if (!element) return;
  reading_position = keep_reading_position(element, {
    reading_top: () => reading_top(element), stick_bottom: () => false, after_restore: track_scroll,
    can_write: () => !reader_busy(),
    take_resize: () => {
      if (toggle_hold) { toggle_hold.align_notes?.(); return true; }
      if (!follow_tail.value && !glide.isAnimating()) return false;
      follow_resized_transcript(element);
      queue_track_scroll();
      return true;
    },
    ignore_scroll: () => own_top !== null && element.scrollTop === own_top,
  });
});
onBeforeUnmount(() => reading_position?.disconnect());
onBeforeUnmount(() => clearTimeout(settle_timer));

// The transcript's scroll position while it glides to a newly sent message; a later retarget keeps its velocity.
const glide = useSpring(0, SEND_SPRING);
let follow_frame = 0;
let glide_top = null;
/** Refreshes, row resize and the spring can all land in the same frame. */
function queue_follow_scroll(value = null) {
  if (value !== null) glide_top = value;
  if (follow_frame) return;
  follow_frame = requestAnimationFrame(() => {
    follow_frame = 0;
    const element = transcript.value, spring_top = glide_top;
    glide_top = null;
    if (!element || !follow_tail.value || prepend_anchor || toggle_hold) return;
    if (reader_busy()) { follow_pending = true; arm_settle(); return; }
    const animating = glide.isAnimating();
    if (animating && spring_top === null) return;
    // A resized transcript can clamp the browser to its new end before the spring gets there.
    const target = animating ? Math.max(0, Math.min(spring_top, element.scrollHeight - element.clientHeight)) : follow_destination(element);
    if (Math.abs(element.scrollTop - target) > device_pixel()) write_scroll(element, target);
    track_scroll();
  });
}
onBeforeUnmount(() => cancelAnimationFrame(follow_frame));
glide.on("change", (value) => { if (glide.isAnimating()) queue_follow_scroll(value); });

/** A resize must update the same destination as a send, without jumping ahead of its active glide. */
function follow_resized_transcript(element) {
  if (!follow_tail.value || toggle_hold) return;
  if (reader_busy()) { follow_pending = true; arm_settle(); return; }
  const destination = follow_destination(element);
  if (glide.isAnimating()) glide.set(destination);
  else queue_follow_scroll();
}
// The end can move while the glide runs (the scheduler's "analysing" card giving way to its decision, an image taking its
// size); a glide that stopped short of it left the page above the end and turned following off (2026-11-20 recording).
glide.on("animationComplete", () => {
  const element = transcript.value;
  const bottom = element && follow_destination(element);
  if (element && follow_tail.value && Math.abs(element.scrollTop - bottom) > device_pixel()) queue_follow_scroll();
  else reading_position?.mark();
  track_scroll();
});

/** Reveal saved messages without interrupting a reader of earlier records; `smooth` glides there on the send spring. */
async function follow_messages(smooth = false) {
  await nextTick();
  const element = transcript.value;
  if (prepend_anchor) return;
  // A reader scrolling near the end is still scrolling: the follow waits until they stop (release_reader). Only the glide
  // of their own send goes at once.
  if (follow_tail.value && element && smooth !== true && reader_busy()) { follow_pending = true; arm_settle(); }
  else if (follow_tail.value && element) {
    if (window_focus.value != null) {
      window_focus.value = null;
      await nextTick();
      if (element !== transcript.value || !follow_tail.value) return;
      if (before_window.value?.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom) {
        write_scroll(element, Math.max(0, follow_destination(element) - element.clientHeight));
      }
    }
    set_visual_tail_space(0);
    const bottom = follow_destination(element);
    // Only the initial send starts a glide. Follow updates may retarget it while it is in motion.
    if ((smooth === true || glide.isAnimating()) && !reduce_send_motion.matches && document.documentElement.dataset.motion !== "off") {
      if (!glide.isAnimating()) glide.jump(element.scrollTop);
      glide.set(bottom);
    } else queue_follow_scroll();
  }
  track_scroll();
}
watch([() => view.value.messages, free_working, free_failures], () => follow_messages(), { immediate: true });
const send_entries = new Map();
const saved_send_keys = new Map();
const reduce_send_motion = matchMedia("(prefers-reduced-motion: reduce)");
const message_send_key = (message) => message.preview?.id || saved_send_keys.get(message.id)
  || (message.author === "用户" ? message.submission_id : null);
// Rendered like a saved message, so the card keeps its height when the saved copy replaces it.
// Each file's `[图片 #n]` / `[文件 #n]` is tinted whole, as the saved card will link it once the files are uploaded.
/** While the sending card's files upload: how many are in of how many; null once they all are (or there are none). */
const sending_uploads = computed(() => {
  const files = view.value.sending_preview?.files || [];
  const done = files.filter((file) => file.uploaded).length;
  const current = files.find((file) => !file.uploaded);
  return current ? { done, total: files.length, id: current.id, image: Boolean(current.preview_url) } : null;
});
/** The sending card's status while its files upload; an image shows its own percent on its thumbnail, other files here. */
function sending_upload_text(percent, phase) {
  const { done, total, image } = sending_uploads.value;
  if (image && total === 1) return t('发送中…');
  if (image || percent === null) return t('正在上传附件 {value1}/{value2}…', { value1: done, value2: total });
  if (phase === "compress") return t('正在压缩视频 {percent}%…', { percent });
  return total === 1 ? t('正在上传附件 {percent}%…', { percent }) : t('正在上传附件 {current}/{total} · {percent}%…', { current: done + 1, total, percent });
}
/**
 * The sending card's text, laid out as the saved card will be: images its placeholders name sit in the same grid, from
 * this browser's own copies (2026-11-26: two images showed on two lines, then side by side once saved).
 */
function sending_html(preview) {
  const files = preview.files.map((file, index) => ({ id: file.id, room_id: "", file_name: file.name, content_type: file.preview_url ? file.content_type || "image/png" : file.content_type || "application/octet-stream",
    size: file.size, number: preview.attachment_start + index, local_url: file.preview_url, ...(file.width ? { width: file.width, height: file.height } : {}) }));
  const inlined = new Set();
  const html = bridge.link_attachment_placeholders(bridge.render_room_markdown(preview.text, { local_file_links: true }), files, inlined);
  sending_inlined.set(preview, inlined);
  return html;
}
// The images each sending card shows in its text grid, so the list below leaves them out.
const sending_inlined = new WeakMap();
const sending_listed = (card) => card.files.filter((file) => file.preview_url && !sending_inlined.get(card)?.has(file.id));
/** Paint only the new card. Its full layout height is already reserved, even during the reveal. */
function paint_send_entry(entry) {
  const card = entry.card;
  if (!card) return;
  const remaining = 1 - Math.max(0, Math.min(1, entry.progress));
  const inset = card.classList.contains("channel-interjection");
  const offset = SEND_RISE * remaining * (inset ? -1 : 1);
  if (remaining) card.dataset.entryOffset = offset;
  else delete card.dataset.entryOffset;
  Object.assign(card.style, {
    opacity: remaining ? 1 - remaining : "",
    transform: remaining ? `translateY(${offset}px)` : "",
    clipPath: remaining && inset ? `inset(${-offset}px -16px ${remaining * 100}% -16px)` : "",
  });
}

/** Bind the current preview or saved card to the existing spring, before the browser paints it. */
function bind_send_entry(row, { value: key }) {
  const entry = send_entries.get(key);
  if (!entry) return;
  const card = row.querySelector(".channel-message");
  if (entry.card === card) return;
  entry.card = card;
  paint_send_entry(entry);
}
const vSendEntry = { mounted: bind_send_entry, updated: bind_send_entry };

function start_send_entry(id) {
  if (reduce_send_motion.matches || document.documentElement.dataset.motion === "off") return;
  const entry = { progress: 0, card: null, animation: null };
  send_entries.set(id, entry);
  entry.animation = animate(0, 1, { ...SEND_SPRING,
    onUpdate: (progress) => { entry.progress = progress; paint_send_entry(entry); },
    onComplete: () => { entry.progress = 1; paint_send_entry(entry); send_entries.delete(id); },
  });
}

function stop_send_entries() {
  for (const entry of send_entries.values()) {
    entry.animation?.stop();
    entry.progress = 1;
    paint_send_entry(entry);
  }
  send_entries.clear();
}
reduce_send_motion.addEventListener("change", stop_send_entries);
onBeforeUnmount(() => {
  reduce_send_motion.removeEventListener("change", stop_send_entries);
  stop_send_entries();
});

// Watch the published views synchronously: a fast receipt may replace the preview before it ever paints.
watch(view, (current, previous) => {
  if (current.room?.id !== previous?.room?.id) {
    stop_send_entries();
    saved_send_keys.clear();
    return;
  }
  const before = previous.sending_previews || [];
  const pending = current.sending_previews || [];
  if (before.length || pending.length) {
    const keys = new Map([...before, ...pending].map(card => [card.id, card.id]));
    const receipts = new Map([...before, ...pending].filter(card => card.saved_id).map(card => [card.saved_id, card.id]));
    for (const message of current.messages) {
      const id = receipts.get(message.id) || keys.get(message.submission_id);
      if (id) saved_send_keys.set(message.id, id);
    }
  }
  const added = pending.filter(card => !before.some(old => old.id === card.id));
  for (const card of added) start_send_entry(card.id);
  const id = added.at(-1)?.id;
  if (!id) return;
  follow_tail.value = true;
  moved_by_hand = false;
  sent_position = { id };
  gesture_window.value = null;
  prepend_anchor = null;
  // The glide is queued before release_reader's track_scroll: run first, that check found the new card already pushing
  // the end more than FOLLOW_TAIL_THRESHOLD away and turned following off, so the send never reached the end (#17032).
  follow_messages(true);
  // Sending is the reader's own move to the end; a scroll of theirs still settling no longer holds the transcript.
  release_reader();
}, { flush: "sync" });
// Filters compare by content: sending resets them to fresh empty lists, which is no change, and treating it as one put the
// transcript back to its newest cards and refilled it, so the page collapsed and jumped after every send.
watch([() => view.value.room?.id, () => view.value.query, () => view.value.source_filter, () => (view.value.authors || []).join(","), () => (view.value.card_kinds || []).join(",")], () => {
  jump_align_token += 1;
  jump_target.value = null;
  active_message.value = null;
  locating.value = null;
  locating_label.value = "";
  reset_preview();
  follow_tail.value = true;
  sent_position = null;
  window_focus.value = null;
  row_heights.clear();
  row_measurements.clear();
  row_heights_stale = false;
  height_revision.value += 1;
  earlier_loading = null;
  earlier_intent = false;
  nav_earlier_until = 0;
  gesture_window.value = null;
  drawn_history = null;
  prepend_anchor = null;
  webkit_shift = null;
  awaiting_jump = awaiting_member_locate = null;
  settle_until = performance.now() + ROOM_SETTLE_MS;
  moved_by_hand = false;
  unmarked_scroll_at = 0;
  anchor_pad = 0;
  transcript.value?.style.removeProperty("--preload-pad");
  // Another room or filter opens its newest window without inheriting the previous scroll hold.
  release_reader();
});
watch(() => view.value.tab, (tab) => {
  reset_preview();
  if (tab === "discussion") follow_messages();
});
// Each room keeps its reading place while another room is open, MOSS's windows included (#24119): the card on the
// reading line and how far its top sits from that line. A room left at its end reopens at its end as before.
const room_reading = new Map();
const pending_reading = ref(null);
watch(() => view.value.room?.id, (next, previous) => {
  const element = transcript.value;
  if (previous && element) {
    const id = active_message.value;
    const card = !follow_tail.value && typeof id === "number" ? card_element(element, id) : null;
    if (card) room_reading.set(previous, { id, offset: card.getBoundingClientRect().top - reading_top(element) });
    else room_reading.delete(previous);
  }
  pending_reading.value = room_reading.get(next) || null;
}, { flush: "sync" });
watch(() => Boolean(pending_reading.value && !view.value.messages_loading && view.value.messages.length), async (ready) => {
  if (!ready) return;
  const spot = pending_reading.value;
  pending_reading.value = null;
  await nextTick();
  void jump_to(spot.id, { keep_focus: true, offset: spot.offset });
});
watch(() => view.value.room?.id, () => {
  expanded_answers.value.clear();
  expanded_rewinds.value = new Set();
  open_notice_groups.value = new Set();
  opened_folded.value = new Set();
});

/** Hold the card top on expansion and the clicked control on collapse. */
async function toggle_answer(message, event) {
  const control = event.currentTarget;
  const card = control.closest('[data-message-id]');
  const collapsing = expanded_answers.value.has(message.id);
  const anchor = collapsing ? control : card;
  const top = anchor.getBoundingClientRect().top;
  const hold = { card };
  follow_tail.value = false;
  toggle_hold = hold;
  glide.stop();
  release_reader();
  window_focus.value = fold_target(message.id) ?? message.id;
  if (collapsing) expanded_answers.value.delete(message.id);
  else expanded_answers.value.add(message.id);
  reset_preview();
  await nextTick();
  if (toggle_hold !== hold) return;
  const drift = anchor.getBoundingClientRect().top - top;
  if (anchor.isConnected && drift) write_scroll(transcript.value, transcript.value.scrollTop + drift);
  await new Promise(requestAnimationFrame);
  if (toggle_hold !== hold) return;
  toggle_hold = null;
  track_scroll();
}

/** Locate either a normal message card or a slot card (working, queued, failed, stopped) in the rendered transcript. */
function card_element(element, id) {
  if (!element || id == null) return null;
  if (typeof id === "string") {
    const escaped = CSS.escape(id);
    return element.querySelector(`[id="execution-${escaped}"], [id="${escaped}"]`);
  }
  return element.querySelector(`[data-message-id="${id}"]`);
}

/** Mount the target directly, even if it is far from the current viewport. */
/** Bring message `id` on screen and focus it; `keep_focus` leaves focus where it is (the find bar keeps its box). */
async function jump_to(id, { keep_focus = false, offset = READING_OFFSET } = {}) {
  const token = ++jump_align_token;
  awaiting_jump = null;
  const requested = id;
  if (!view.value.messages.some((message) => message.id === id) && !window_offsets.value.positions.has(id)
      && typeof id === "number" && bridge.load_messages_until) {
    close_preview();
    awaiting_jump = id;
    try { await bridge.load_messages_until(id, () => awaiting_jump === id && token === jump_align_token); }
    catch (error) { if (awaiting_jump === id && token === jump_align_token) notify_history_error(error); }
    if (awaiting_jump !== id || token !== jump_align_token) return;
    awaiting_jump = null;
    await nextTick();
  }
  if (token !== jump_align_token) return;
  clear_locating(requested);
  id = fold_target(id) ?? id;
  if (!window_offsets.value.positions.has(id)) return;
  open_jump_group(requested, id);
  if (is_share.value) share_limit.value = Math.max(share_limit.value, window_offsets.value.positions.get(id) + 1);
  gesture_window.value = null;
  prepend_anchor = null;
  webkit_shift = null;
  if (reader_scrolling.value) release_reader();
  glide.stop();
  moved_by_hand = true;
  follow_tail.value = false;
  window_focus.value = id;
  await nextTick();
  if (token !== jump_align_token) return;
  const element = transcript.value;
  const row = element?.querySelector('[data-transcript-row="' + CSS.escape(String(id)) + '"]');
  const nested = requested !== id ? row?.querySelector('[data-message-id="' + CSS.escape(String(requested)) + '"]') : null;
  const message = nested ?? card_element(element, id) ?? row;
  if (!message) { debug_log?.("jump", { message: id, phase: "missing" }); return; }
  close_preview();
  reader.state.following = false;
  // Clearing a filter turns on following the end; left on, the next re-render pulled the transcript back to the bottom.
  follow_tail.value = false;
  jump_target.value = typeof id === "number" ? id : null;
  if (typeof id === "number") active_message.value = id;
  const align = () => {
    const target_top = reading_top(element) + offset;
    const max_scroll = Math.max(0, element.scrollHeight - element.clientHeight);
    const next = Math.max(0, Math.min(max_scroll, element.scrollTop + message.getBoundingClientRect().top - target_top));
    if (Math.abs(next - element.scrollTop) > device_pixel()) write_scroll(element, next);
  };
  align();
  // Layout can settle after mounting nearby rows; re-align unless the reader has moved on.
  const realign = (remaining) => requestAnimationFrame(() => {
    if (token !== jump_align_token || !message.isConnected || reader_busy()) return;
    align();
    track_scroll();
    if (remaining > 1) realign(remaining - 1);
  });
  realign(4);
  debug_log?.("jump", { message: id, phase: "landed", actual: element.scrollTop });
  if (typeof id === "number" && !keep_focus) message.focus({ preventScroll: true });
  if (located_id === requested) { located_id = null; flash_located(message); }
  track_scroll();
}
let jump_align_token = 0;

function clear_locating(id) {
  if (locating.value !== id) return;
  locating.value = null;
  locating_label.value = "";
  clearTimeout(locating_timer);
}

function open_jump_group(requested, host) {
  const rewinds = rewound_runs.value.runs.get(host);
  const notices = notice_runs.value.runs.get(host);
  if (rewinds) expanded_rewinds.value = new Set([...expanded_rewinds.value, rewinds.at(-1).id]);
  if (notices || quiet_checkins.value.has(host)) {
    open_notice_groups.value = new Set([...open_notice_groups.value, notices?.at(-1).id ?? host]);
  }
  if (requested !== host && (rewinds || notices)) opened_folded.value = new Set([...opened_folded.value, requested]);
}

// A share page's reader starts from how the room began, not from its latest message.
let share_opened = false;
watch(() => Boolean(view.value.share && view.value.messages.length && !view.value.messages_loading), (ready) => {
  if (!ready || share_opened) return;
  share_opened = true;
  follow_tail.value = false;
  nextTick(() => { if (transcript.value) write_scroll(transcript.value, 0); track_scroll(); });
}, { flush: "post" });

// A share already has the full record. Mount from the start in bounded chunks and never evict old rows,
// so browser search, copy and printing can see the whole record once mounting finishes.
let cancel_share_render = null;
function schedule_share_render() {
  if (!is_share.value || cancel_share_render || share_limit.value >= transcript_messages.value.length) return;
  const append = () => {
    cancel_share_render = null;
    if (!is_share.value) return;
    share_limit.value += SHARE_RENDER_BATCH;
    nextTick(schedule_share_render);
  };
  if (window.requestIdleCallback) {
    const handle = window.requestIdleCallback(append, { timeout: SCROLL_SETTLE_MS });
    cancel_share_render = () => window.cancelIdleCallback(handle);
  } else {
    const frame = requestAnimationFrame(append);
    cancel_share_render = () => cancelAnimationFrame(frame);
  }
}
watch([is_share, () => transcript_messages.value.length], schedule_share_render, { flush: "post" });
onMounted(schedule_share_render);
onBeforeUnmount(() => cancel_share_render?.());

/** An inline fold button activates with Space or Enter, unlike the other transcript scroll keys. */
function activates_inline_toggle(event) {
  return event.type === "keydown" && (event.key === " " || event.key === "Enter")
    && Boolean(event.target.closest?.(".channel-inline-html-toggle"));
}

/** Any manual scroll (wheel, touch drag, scroll keys, scrollbar) turns read-aloud following off; only its button turns it back on. */
function stop_following(event) {
  if (activates_inline_toggle(event)) return;
  if (event.type === "pointerdown" || event.type === "touchmove") toggle_hold = null;
  if (event.type !== "keydown" || ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) moved_by_hand = true;
  // A drag, a wheel turn, a scroll key or a press on the scrollbar: the scroll events right after it are the reader's. A
  // finger that moved is scrolling even with no scroll event: at the very top it only stretches the page (iOS bounce).
  if (event.type === "touchmove") {
    touch_at = performance.now();
    const y = event.touches?.[0]?.clientY;
    if (!touch_scrolled || (y != null && touch_y != null && y > touch_y + 2)) earlier_intent = true;
    if (y != null) touch_y = y;
    mark_reader_scroll();
    if (transcript.value) maybe_load_earlier(transcript.value);
  }
  if ((event.type === "wheel" && event.deltaY < 0) || (event.type === "pointerdown" && event.target === event.currentTarget)
      || (event.type === "keydown" && ["ArrowUp", "PageUp", "Home"].includes(event.key))) {
    earlier_intent = true;
    // Wheel and keys can hit the top of a short transcript without emitting a scroll event.
    if (transcript.value) maybe_load_earlier(transcript.value);
  }
  if (event.type === "touchmove" || event.type === "wheel" || (event.type === "pointerdown" && event.target === event.currentTarget)
      || (event.type === "keydown" && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))) reader_input_at = performance.now();
  if (!reader.state.following) return;
  if (event.type === "keydown" && !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
  if (event.type === "pointerdown" && event.target !== event.currentTarget) return;
  reader.state.following = false;
}

/** Manual scrolling resumes tracking the message at the viewport's upper edge; it also takes over from a glide. */
function resume_tracking(event) {
  if (activates_inline_toggle(event)) return;
  const is_scroll_input = event.type !== "keydown" || ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key);
  if (is_scroll_input) {
    debug_log?.("manual", { input: event.type, send: sent_position?.id, anchor: active_message.value, actual: transcript.value?.scrollTop });
    sent_position = null;
    moved_by_hand = true;
    // The reader's own scroll ends a fold control's hold: it pulled the card back to its place on every frame, against the
    // swipe (user 2026-11-22, a scheduler card opened on the phone and scrolled down).
    toggle_hold = null;
    if (transcript.value) release_visual_tail_space(transcript.value);
  }
  glide.stop();
  touch_active = event.type === "touchstart";
  if (touch_active) { touch_at = performance.now(); touch_scrolled = false; touch_y = event.touches?.[0]?.clientY ?? null; }
  // Scrolling by hand drops a jump still waiting for its card.
  clear_locating(awaiting_jump ?? awaiting_member_locate);
  awaiting_jump = awaiting_member_locate = null;
  jump_align_token += 1;
  if (is_scroll_input) jump_target.value = null;
}

/**
 * Lifting a finger that scrolled starts the momentum, whose scroll events carry the hold on until they stop. A tap scrolled
 * nothing: on iOS it also stops a running momentum, so the reader has stopped and what waited goes now.
 */
function end_touch() {
  touch_active = false;
  touch_y = null;
  if (!touch_scrolled) { release_reader(); return; }
  last_scroll_at = performance.now();
  arm_settle();
}

/** Handle wheel, touch and scroll-key inputs forwarded out of a sandboxed inline visual frame. */
function on_visual_input(event) {
  const input = event.detail;
  if (!input) return;
  if (input.type === "touchend" || input.type === "touchcancel") { end_touch(); return; }
  const synthetic = input.type === "wheel"
    ? { type: "wheel", deltaY: input.deltaY }
    : input.type === "keydown"
      ? { type: "keydown", key: input.key, target: event.target }
      : { type: input.type, touches: input.y != null ? [{ clientY: input.y }] : [] };
  if (input.type === "wheel" || input.type === "touchstart" || input.type === "keydown") resume_tracking(synthetic);
  if (input.type === "wheel" || input.type === "touchmove" || input.type === "keydown") stop_following(synthetic);
  if ((input.type === "wheel" || input.type === "keydown") && performance.now() - unmarked_scroll_at < SCROLL_SETTLE_MS) mark_reader_scroll();
}

/** One Tab stop enters the map; arrow keys can inspect every compact tick. */
async function navigate_by_key(event, index) {
  const positions = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: navigation_entries.value.length - 1 };
  if (!Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  const target = Math.max(0, Math.min(positions[event.key], navigation_entries.value.length - 1));
  const entry = navigation_entries.value[target];
  if (target === 0 && (event.key === "Home" || index === 0)) read_earlier();
  await show_navigation_entry(entry);
  message_map.value?.querySelector('[data-nav-index="' + target + '"]')?.focus({ preventScroll: true });
}

/** Reveal an entry by scrolling only the fixed navigation window. */
function reveal_navigation_entry(entry) {
  const nav = message_map.value;
  if (!nav || !nav_height.value || !entry) return;
  const bounds = nav.getBoundingClientRect();
  const position = entry.getBoundingClientRect();
  if (position.top < bounds.top + NAV_EDGE_INSET) nav.scrollTop += position.top - bounds.top - NAV_EDGE_INSET;
  else if (position.bottom > bounds.bottom - NAV_EDGE_INSET) nav.scrollTop += position.bottom - bounds.bottom + NAV_EDGE_INSET;
}

/** Follow actual reading changes without undoing independent wheel browsing. */
async function reveal_reading_position() {
  await nextTick();
  const entry = navigation_entries.value.find((item) => !item.round && item.message.id === active_message.value);
  await show_navigation_entry(entry);
}
watch(active_message, reveal_reading_position);

/** Scroll an unmounted tick into the navigation window before focusing it. */
async function show_navigation_entry(entry) {
  const nav = message_map.value;
  if (!nav?.clientHeight || !entry) return;
  const selector = '[data-nav-index="' + entry.index + '"]';
  if (!nav.querySelector(selector)) {
    const group = nav_layout.value.find(({ entries }) => entry.index >= entries[0].index && entry.index <= entries.at(-1).index);
    if (!group) return;
    nav.scrollTop = group.top + Math.max(0, entry.index - group.entries[0].index - 1) * NAV_ENTRY_HEIGHT;
    sync_navigation_scroll();
    await nextTick();
  }
  const button = nav.querySelector(selector);
  reveal_navigation_entry(entry.round ? button?.parentElement.querySelector('[data-jump-id]') : button);
  sync_navigation_scroll();
}

/** Keyboard previews use the entry's visible position after revealing it. */
function focus_preview(item, event) {
  if (navigation_scrub || !event.currentTarget.matches(":focus-visible")) return;
  navigation_keyboard.value = true;
  const anchor = item.round ? event.currentTarget.parentElement.querySelector('[data-jump-id]') : event.currentTarget;
  reveal_navigation_entry(anchor);
  show_preview(item, event);
}

/** Touch scrubbing: the finger previews the tick beneath it at once; the scrub, not the button click, decides the jump. */
function start_scrub(event) {
  suppress_navigation_click = false;
  if (!["touch", "pen"].includes(event.pointerType) || navigation_scrub) return;
  event.preventDefault();
  suppress_navigation_click = true;
  navigation_keyboard.value = false;
  navigation_scrub = { pointer: event.pointerId, start_x: event.clientX, start_y: event.clientY, x: event.clientX, y: event.clientY, moved: false, key: null };
  navigation_scrub.frame = requestAnimationFrame(scrub_frame);
  scrub_to();
}

/** Follow the finger; edge auto-scroll waits for real movement so a tap near an end stays a tap. */
function move_scrub(event) {
  const scrub = navigation_scrub;
  if (scrub?.pointer !== event.pointerId) return;
  scrub.x = event.clientX;
  scrub.y = event.clientY;
  scrub.moved ||= Math.hypot(scrub.x - scrub.start_x, scrub.y - scrub.start_y) > NAV_TOUCH_SLOP;
  scrub_to();
}

/** Sliding sideways out of the map hides the preview, and releasing there cancels the jump. */
function scrub_outside() {
  const bounds = message_map.value.getBoundingClientRect();
  return navigation_scrub.x < bounds.left - NAV_SCRUB_CANCEL || navigation_scrub.x > bounds.right + NAV_SCRUB_CANCEL;
}

/** Preview the message tick nearest the finger's height within the visible map. */
function scrub_to() {
  const nav = message_map.value;
  const scrub = navigation_scrub;
  if (!nav || !scrub) return;
  if (scrub_outside()) {
    scrub.key = null;
    preview_open.value = false;
    return;
  }
  const bounds = nav.getBoundingClientRect();
  const y = Math.max(bounds.top + NAV_EDGE_INSET, Math.min(scrub.y, bounds.bottom - NAV_EDGE_INSET));
  let nearest = null;
  let distance = Infinity;
  for (const entry of nav.querySelectorAll('[data-jump-id]')) {
    const position = entry.getBoundingClientRect();
    const gap = Math.abs((position.top + position.bottom) / 2 - y);
    if (gap < distance) [nearest, distance] = [entry, gap];
  }
  const key = nearest && `message-${nearest.dataset.jumpId}`;
  if (!key || (key === scrub.key && preview_open.value)) return;
  const item = navigation_entries.value.find((entry) => entry.key === key);
  if (!item) return;
  if (scrub.key && scrub.key !== key) {
    try { navigator.vibrate?.(NAV_HAPTIC_MS); } catch { /* Haptics are optional; iOS Safari has none. */ }
  }
  scrub.key = key;
  show_preview(item, { currentTarget: nearest });
}

/** Holding near either end scrolls the map, faster the closer the finger gets. */
function scrub_frame() {
  const scrub = navigation_scrub;
  if (!scrub) return;
  const nav = message_map.value;
  if (nav && scrub.moved && !scrub_outside()) {
    const bounds = nav.getBoundingClientRect();
    const up = Math.min(1, Math.max(0, 1 - (scrub.y - bounds.top) / NAV_SCRUB_EDGE));
    const down = Math.min(1, Math.max(0, 1 - (bounds.bottom - scrub.y) / NAV_SCRUB_EDGE));
    const before = nav.scrollTop;
    nav.scrollTop += (down - up) * NAV_SCRUB_SPEED;
    if (up > 0 && nav.scrollTop <= 1 && !scrub.read_earlier) { scrub.read_earlier = true; read_earlier(); }
    if (nav.scrollTop !== before) scrub_to();
  }
  scrub.frame = requestAnimationFrame(scrub_frame);
}

/** Release jumps to the previewed message; a cancelled pointer or a sideways exit only closes the preview. */
function end_scrub(event) {
  const scrub = navigation_scrub;
  if (scrub?.pointer !== event.pointerId) return;
  const target = event.type === "pointerup" && scrub.key && preview_open.value ? navigation_entries.value.find((entry) => entry.key === scrub.key) : null;
  debug_log?.("navigation", { input: "scrub", message: target?.message.id, cancelled: !target });
  stop_scrub();
  close_preview();
  if (target) jump_to(target.message.id);
}

/** Stop scrubbing when it ends, the layout changes, or the view unmounts. */
function stop_scrub() {
  if (navigation_scrub) cancelAnimationFrame(navigation_scrub.frame);
  navigation_scrub = null;
}

/** A stationary pointer must not replace a keyboard preview; touch previews come from scrubbing. */
function hover_preview(item, event) {
  if (["touch", "pen"].includes(event.pointerType)) return;
  if (event.type === "pointerenter" && navigation_keyboard.value) return;
  navigation_keyboard.value = false;
  if (preview_entry.value !== item.key || !preview_open.value) show_preview(item, event);
}

/** Keep short taps and keyboard activation as jumps; consume the click after a hold. */
function activate_navigation(item, event) {
  if (suppress_navigation_click && event.detail !== 0) {
    suppress_navigation_click = false;
    event.preventDefault();
    return;
  }
  debug_log?.("navigation", { input: event.detail === 0 ? "keyboard" : "click", message: item.message.id });
  jump_to(item.message.id);
}

/** Keep the native touch menu from interrupting an active navigation preview. */
function navigation_context_menu(event) {
  if (navigation_scrub) event.preventDefault();
}

/** Native wheel scrolling changes only the navigation, with no queued animation. */
function browse_navigation(event) {
  if (!event.deltaX && !event.deltaY) return;
  nav_earlier_until = event.deltaY < 0 ? performance.now() + SCROLL_SETTLE_MS : 0;
  track_navigation_scroll();
  navigation_keyboard.value = false;
  close_preview();
}

/**
 * The preview is fixed outside the transcript, so a wheel over it scrolled nothing and kept it open. A room opened under a
 * resting pointer pops the preview there, and scrolling up looked blocked (user #22882). The wheel closes it and scrolls
 * the transcript as the reader's own scroll. The native scroll is cancelled: once the closed card lets the pointer through,
 * Chrome scrolled the transcript too, unmarked as the reader's, so it was pulled back or moved twice.
 */
function scroll_past_preview(event) {
  close_preview();
  const element = transcript.value;
  if (!element || !event.deltaY) return;
  event.preventDefault();
  resume_tracking(event);
  stop_following(event);
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
  element.scrollBy({ top: event.deltaY * unit });
}

/** Only user wheel events enable paging on the next navigation scroll, not programmatic reveals. */
function track_navigation_scroll() {
  sync_navigation_scroll();
  if (message_map.value && nav_scroll.value <= 1 && performance.now() < nav_earlier_until) {
    nav_earlier_until = 0;
    read_earlier();
  }
}

/** Sending a failed card again is a send: the transcript returns to the end, as a fresh send does. */
function retry_failed_send(id) {
  act("retry_sending", id);
  return_to_latest();
}

/** Return to the newest record and resume following newly arriving messages. */
function return_to_latest() {
  if (is_share.value) share_limit.value = transcript_messages.value.length;
  peek_origin.value = null;
  sent_position = null;
  send_clipped.value = false;
  close_preview();
  if (toggle_hold?.inline) toggle_hold = null;
  reader.state.following = false;
  jump_target.value = null;
  follow_tail.value = true;
  gesture_window.value = null;
  prepend_anchor = null;
  awaiting_jump = null;
  jump_align_token += 1;
  follow_messages();
}

/** Move the shared preview toward the entry without resetting a moving spring. */
async function show_preview(item, event) {
  const message = item.message;
  const entry = event.currentTarget.getBoundingClientRect();
  const nav = message_map.value.getBoundingClientRect();
  const width = Math.min(PREVIEW_WIDTH, innerWidth - PREVIEW_INSET * 2);
  const left = nav.right + PREVIEW_GAP;
  preview_left.value = snap_in_viewport(left, PREVIEW_INSET, innerWidth - width - PREVIEW_INSET);
  preview_message.value = message.id;
  // The card under the pointer is rendered now, so clicking it jumps at once.
  preview_entry.value = item.key;
  preview_is_round.value = item.round;
  preview_open.value = true;
  await nextTick();
  if (!preview_open.value || preview_entry.value !== item.key) return;
  preview_size.value = Math.round(preview_content.value.scrollHeight + PREVIEW_PADDING);
  const midpoint = (Math.max(entry.top, nav.top + NAV_EDGE_INSET) + Math.min(entry.bottom, nav.bottom - NAV_EDGE_INSET)) / 2;
  const top = midpoint - preview_size.value / 2;
  preview_top.value = snap_in_viewport(top, PREVIEW_INSET, innerHeight - preview_size.value - PREVIEW_INSET);
  const snap = preview_visibility.get() === 0;
  preview_y[snap ? "jump" : "set"](preview_top.value);
  preview_height[snap ? "jump" : "set"](preview_size.value);
}

/** Leaving the navigation and its adjoining preview releases the same spring. */
function close_preview(event) {
  if (event?.relatedTarget?.closest?.('.channel-message-map, .channel-nav-preview')) return;
  preview_open.value = false;
}

/** A new layout or message set invalidates the previous floating coordinates. */
function reset_preview() {
  stop_scrub();
  preview_open.value = false;
  preview_visibility.jump(0);
  preview_message.value = null;
}

/** Reflow changes message heights; keep tail following and the current tick in sync. */
async function refresh_layout() {
  reset_preview();
  topic_card?.measure();
  await follow_messages();
  await reveal_reading_position();
}

/**
 * Nearby ticks respond by distance; the actual reading position stays distinct. A plain inline style animated by the CSS
 * transition (channel.css, NAV_SPRING as a linear() curve): a motion component per message cost a layout read on mount
 * and a JS-driven paint every frame while the reading tick moved during scrolling.
 */
function tick_state(item, index) {
  const distance = preview_index.value < 0 ? Infinity : Math.abs(index - preview_index.value);
  const influence = Math.max(0, 1 - distance / NAV_HOVER_REACH);
  const current = active_message.value === item.message.id;
  const selected = distance === 0 || (current && preview_index.value < 0);
  const base = NAV_TICK_WIDTH;
  return {
    transform: `scaleX(${selected ? NAV_ACTIVE_WIDTH / base : current ? NAV_READING_WIDTH / base : 1 + influence * NAV_HOVER_EXTENSION / base})`,
    height: `${selected ? NAV_ACTIVE_HEIGHT : NAV_TICK_HEIGHT}px`,
    opacity: selected ? NAV_ACTIVE_OPACITY : current ? NAV_READING_OPACITY : NAV_TICK_OPACITY + influence * NAV_HOVER_OPACITY,
  };
}

watch(preview_open, (open) => {
  if (document.documentElement.dataset.motion === "off") preview_visibility.jump(open ? 1 : 0);
  else preview_visibility.set(open ? 1 : 0);
});
onMounted(() => window.addEventListener("resize", refresh_layout));
onBeforeUnmount(() => window.removeEventListener("resize", refresh_layout));

// Nuxt UI measures the editor on every keystroke by shrinking it to one row first; the transcript grows for that moment
// and its scrollTop is clamped, so with a multi-line draft the cards dropped a line on each keystroke. Keep the offset.
let held_scroll = null;
function hold_transcript() { held_scroll = transcript.value?.scrollTop ?? null; }
function release_transcript() {
  const element = transcript.value;
  if (held_scroll !== null && element && element.scrollTop !== held_scroll) write_scroll(element, held_scroll);
  held_scroll = null;
}


/** Re-fits the editor rows when its width changes; Nuxt UI only measures on mount and on input, so a draft measured while the column was narrow stays too tall. */
function fit_editor() {
  const editor = prompt.value?.textareaRef;
  if (!editor) return;
  editor.rows = 1;
  const style = getComputedStyle(editor);
  const lines = (editor.scrollHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight);
  editor.rows = Math.min(Math.max(Math.floor(lines), 1), EDITOR_MAX_ROWS);
}
let editor_width = 0;
const editor_observer = new ResizeObserver(([entry]) => {
  if (Math.round(entry.contentRect.width) === editor_width) return;
  editor_width = Math.round(entry.contentRect.width);
  fit_editor();
});
onMounted(() => prompt.value?.textareaRef && editor_observer.observe(prompt.value.textareaRef));
onBeforeUnmount(() => editor_observer.disconnect());
// The composer floats over the transcript's lower edge; the transcript keeps its height clear below the last card, and
// a taller or shorter composer (lines, files, notes cleared on send) keeps the latest card in view while the page follows
// the end. Written straight to the element inside the observer, which runs after layout and before paint: no Vue
// re-render of the room, and padding and scroll change in the same frame, so sending does not flash.
const composer_dock = ref(null);
// The room kept below the last card goes by whole steps: a composer a pixel or two taller or shorter (font rounding, a
// hint line, the browser's toolbars on a phone) changes nothing, where an exact copy moved the cards with every pixel.
const COMPOSER_ROOM_STEP = 24;
let composer_height = -1;
const dock_observer = new ResizeObserver(([entry]) => {
  // The question card floats: the dock stays see-through down to the card's lower edge and turns solid only below it.
  const card = entry.target.querySelector(".question-card");
  const float = card ? Math.ceil(card.getBoundingClientRect().bottom - entry.target.getBoundingClientRect().top) : 0;
  entry.target.style.setProperty("--channel-float-height", `${float}px`);
  const height = Math.ceil(entry.target.offsetHeight / COMPOSER_ROOM_STEP) * COMPOSER_ROOM_STEP;
  if (height === composer_height) return;
  composer_height = height;
  entry.target.parentElement?.style.setProperty("--channel-composer-height", `${height}px`);
  if (transcript.value) follow_resized_transcript(transcript.value);
});
onMounted(() => composer_dock.value && dock_observer.observe(composer_dock.value));
/** On a phone the comment sheet is at least as tall as the composer, so it covers it whole (two input boxes never show at once). */
function docked_sheet_style() {
  const dock = composer_dock.value;
  if (!dock) return {};
  const float = parseFloat(dock.style.getPropertyValue("--channel-float-height")) || 0;
  return { minHeight: `${dock.offsetHeight - float}px` };
}
// Cards that fill in after the messages (run reports, scheduler cards, process notes, a card measured once it nears the
// screen) make the transcript taller without changing the messages, so a room just opened ended short of its end
// (2026-11-16: 70–357px measured on first opening a room). While following the end, any growth of a message group
// lands there again. Reading earlier cards where the browser does not keep the position (WebKit), growth above the
// reading line (an image taking its size, a report filling in) is offset by hand (keep_reading). Neither moves the page
// while the reader scrolls: a snap to the end during a swipe's momentum fought the reader and jumped the page
// (2026-11-17 recording); both run once they stop (release_reader). A send glide keeps its course, retargeted to the
// end as it moves, so it lands at the end rather than where the end was when it set out.
const growth_observer = new ResizeObserver(() => {
  const element = transcript.value;
  if (!element) return;
  if (toggle_hold) { toggle_hold.align_notes?.(); return; }
  if (glide.isAnimating()) { if (follow_tail.value) glide.set(follow_destination(element)); return; }
  if (!follow_tail.value) { keep_reading(); return; }
  follow_resized_transcript(element);
});
const group_observer = new MutationObserver(() => {
  growth_observer.disconnect();
  for (const group of transcript.value?.children || []) growth_observer.observe(group);
});
onMounted(() => {
  if (!transcript.value) return;
  for (const group of transcript.value.children) growth_observer.observe(group);
  group_observer.observe(transcript.value, { childList: true });
});
onBeforeUnmount(() => { group_observer.disconnect(); growth_observer.disconnect(); });
// `?scrolldebug` captures the browser decisions that do not appear in the room's server events.
onMounted(() => {
  let enabled = false;
  try { enabled = sessionStorage.getItem("scrolldebug") === "1"; } catch { /* Storage may be unavailable. */ }
  if (!enabled || !transcript.value) return;
  const element = transcript.value, lines = [], previous = new Map();
  const panel = Object.assign(document.createElement("aside"), { id: "scrolldebug" });
  const output = document.createElement("pre");
  const copy = Object.assign(document.createElement("button"), { type: "button", textContent: t('复制浏览器调试记录') });
  panel.className = "channel-debug";
  panel.append(copy, output);
  copy.addEventListener("click", () => act("copy", lines.join("\n")));
  let frame = 0;
  debug_log = (event, data) => {
    const detail = JSON.stringify(data);
    const key = debug_repeat_key(event, data);
    const signature = event === "follow" ? `${data.message}:${data.reason}` : detail;
    if (key && previous.get(key) === signature) return;
    if (key) {
      previous.delete(key);
      previous.set(key, signature);
      if (previous.size > DEBUG_LINE_LIMIT) previous.delete(previous.keys().next().value);
    }
    lines.push(`${performance.now().toFixed(0)}ms ${data.room ?? room.value.id} ${event} ${detail}`);
    if (lines.length > DEBUG_LINE_LIMIT) lines.shift();
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; output.textContent = lines.join("\n"); });
  };
  document.body.append(panel);
  const stop = observe_debug(element);
  const stop_room = watch(() => room.value.id, () => { previous.clear(); debug_log("viewport", debug_viewport(element)); });
  const stop_annotations = watch(() => file_preview.excerpts.map(excerpt => excerpt.id), (next, prior) => {
    const added = next.filter(id => !prior.includes(id)), removed = prior.filter(id => !next.includes(id));
    if (added.length || removed.length) debug_log("annotation-draft", { added, removed });
  });
  cleanup_debug = () => { stop_room(); stop_annotations(); stop(); cancelAnimationFrame(frame); panel.remove(); debug_log = null; };
});
const DEBUG_LINE_LIMIT = 240;
let cleanup_debug = null;
onBeforeUnmount(() => cleanup_debug?.());

/** Suppress repeated layout decisions while the reader follows a changing transcript. */
function debug_repeat_key(event, data) {
  if (event === "follow") return `follow:${data.send}`;
  if (event === "card-layout") return `layout:${data.card}`;
  if (event === "card-hidden") return `hidden:${data.request ?? data.card}`;
  return null;
}

/** Report browser viewport geometry in CSS pixels, including visual viewport scaling on touch devices. */
function debug_viewport(element) {
  const viewport = window.visualViewport;
  return { width: window.innerWidth, height: window.innerHeight, visualWidth: viewport?.width, visualHeight: viewport?.height,
    visualScale: viewport?.scale, devicePixelRatio: window.devicePixelRatio, transcriptHeight: element.clientHeight,
    contentHeight: element.scrollHeight };
}

/** Observe writes, native scroll, annotation input and diagnostic events while the panel is open. */
function observe_debug(element) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const viewport = () => debug_log("viewport", debug_viewport(element));
  const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  let last = element.scrollTop, written = null;
  Object.defineProperty(element, "scrollTop", { configurable: true, get() { return native.get.call(this); }, set(target) {
    const before = native.get.call(this);
    native.set.call(this, target);
    const actual = native.get.call(this);
    if (Math.abs(actual - before) >= 0.5) {
      written = actual;
      debug_log("scroll-set", { before, target, actual, anchor: active_message.value, manual: moved_by_hand });
    }
  } });
  element.addEventListener("scroll", () => {
    const actual = element.scrollTop;
    if (Math.abs(actual - last) >= 0.5 && actual !== written) debug_log("browser-scroll", { before: last, actual, manual: moved_by_hand });
    last = actual;
    written = null;
  }, { passive: true, signal });
  for (const type of ["focusin", "keydown", "compositionstart", "compositionend", "submit", "input"]) {
    document.addEventListener(type, record_annotation, { capture: true, signal });
  }
  document.addEventListener("discuss:browser-debug", ({ detail }) => debug_log(detail.event, detail.data), { signal });
  window.addEventListener("resize", viewport, { signal });
  window.visualViewport?.addEventListener("resize", viewport, { signal });
  const resize = new ResizeObserver(viewport);
  resize.observe(element);
  viewport();
  return () => { listeners.abort(); resize.disconnect(); delete element.scrollTop; };
}

/** Record annotation actions and IME state without capturing a key, selection, or comment. */
function record_annotation(event) {
  const form = event.target.closest?.("form.selection-comment");
  if (!form || (event.type === "keydown" && !["Enter", "Escape"].includes(event.key))) return;
  const { width, height } = form.getBoundingClientRect();
  debug_log("annotation", { phase: event.type, action: event.type === "keydown" ? event.key : undefined,
    composing: event.isComposing, source: form.classList.contains("file-comment") ? "file" : "message",
    entry: form.classList.contains("is-inline") ? "list" : form.classList.contains("excerpt-edit") ? "mark" : "selection",
    docked: form.classList.contains("is-docked"), width, height });
}
onBeforeUnmount(() => dock_observer.disconnect());
onBeforeUnmount(stop_scrub);

const COPY_FEEDBACK_MS = 2000;
const launch_copied = ref("");
let launch_copy_timer;
/** Clear the composer copy feedback when it expires or the arrangement changes. */
function reset_launch_copy() {
  clearTimeout(launch_copy_timer);
  launch_copied.value = "";
}
/** Confirm the copy only after the clipboard write succeeds for this member in this room. */
async function copy_launch(name) {
  const room_id = room.value.id;
  reset_launch_copy();
  if (!await act("copy_member_launch", name)) return;
  if (room.value?.id !== room_id) return;
  launch_copied.value = name;
  launch_copy_timer = setTimeout(reset_launch_copy, COPY_FEEDBACK_MS);
}
/** Copy a seat's invitation link; the copied feedback shares the launch instruction's slot, keyed by the member's name. */
async function copy_seat_link(member) {
  const room_id = room.value.id;
  reset_launch_copy();
  if (!await copy_seat(bridge, room_id, member.id) || room.value?.id !== room_id) return;
  launch_copied.value = member.name;
  launch_copy_timer = setTimeout(reset_launch_copy, COPY_FEEDBACK_MS);
}
watch([() => room.value?.id, () => speaking_turn.value?.id], reset_launch_copy);
onBeforeUnmount(reset_launch_copy);

/** The user message a free-room execution was working on, when the owner can see it in the loaded history. */
function request_message(report) {
  if (!view.value.access?.can_manage) return null;
  const request = report.requests?.find((item) => item.discussion_session_id);
  const id = request ? request.source_message_id : report.request_message_id;
  return view.value.messages.find((message) => message.id === id && !message.withdrawn && (!request || message.author === "用户"));
}
function failed_request_message(report) {
  return report.status === "failed" ? request_message(report) : null;
}
/** A failed execution still holding its requests can be sent again as is; discussion turns are rearranged by the host instead. */
function can_retry(report) {
  return Boolean(view.value.access?.can_manage && !report.followed && report.requests?.length && !report.requests.some((request) => request.discussion_session_id));
}
/** Explain the next action for classified failures; the original reason remains visible. */
function failure_advice(report) {
  return ({
    quota: t('额度已用尽，请等待重置或改派其他成员。'),
    auth: t('登录已失效，请在本机重新登录后再试。'),
    output_truncated: t('输出达到上限，请缩短要求的输出或拆分任务。'),
    compaction_failed: t('上下文压缩失败，请缩短输入或拆分任务后再试。'),
    policy_blocked: t('安全策略拒绝，请核对请求内容与服务许可要求，不要原样重试。'),
    region_blocked: t('当前网络出口地区不被支持，请检查代理。'),
  })[report.failure_class] || '';
}
/** Put the original text back in the input for the user to send again; a named request keeps its @member. */
function resend_failed(report) {
  const original = request_message(report);
  if (!original) return;
  const request = (room.value.free?.requests || []).find((item) => report.request_ids?.includes(item.id));
  const member = request
    ? (request.purpose === "ask" ? request.member : "")
    : (report.requests?.some((item) => item.purpose === "ask") ? report.member : "");
  const label = member ? bridge.display_name(member) : "";
  const names = new Set(free_members.value.map((item) => item.name));
  if (member) names.add(member);
  const addressed = label && bridge.mentioned_members(original.text, [...names]).has(member);
  const rebuilt = label && !addressed ? `@${label} ${original.text}` : original.text;
  const draft = text.value.trim();
  text.value = draft && draft !== rebuilt.trim() ? `${text.value.trimEnd()}\n${rebuilt}` : rebuilt;
  prompt.value?.textareaRef?.focus();
}

/** Reuse the existing original-record actions in the message overflow menu; where retract and edit take the toolbar, reply moves here. */
function message_actions(message) {
  return [[
    ...(intervention_note(message) !== undefined ? [{ label: t('补充撤回或改派原因'), icon: "i-lucide-pencil", onSelect: () => open_intervention(message) }] : []),
    ...(can_take_back(message) || has_private_chat(message) ? [{ label: t('回复'), icon: "i-lucide-corner-up-left", onSelect: () => reply_to(message) }] : []),
    ...(narrow.value && speech_ready.value && !view.value.share && message.kind !== "receipt" && editing.value.id !== message.id ? [reader.state.message_id === message.id
      ? { label: t('停止朗读'), icon: "i-lucide-square", onSelect: () => reader.stop() }
      : { label: t('朗读'), icon: "i-lucide-volume-2", onSelect: () => reader.start(message.id) }] : []),
    ...(message.text && !message.withdrawn ? [{ label: t('复制正文'), icon: "i-lucide-copy", onSelect: () => act("copy", message.text) }] : []),
    // A share page has no address for one message.
    ...(view.value.share ? [] : [{ label: t('复制原文链接'), icon: "i-lucide-link", onSelect: () => copy_message(message) }]),
    ...(can_branch(message) && message.author !== "用户" ? [{ label: t('从这里分支'), icon: "i-lucide-git-branch", onSelect: () => act("fork_room", message.id) }] : []),
  ]];
}

/** An answer from an execution opens that execution in the private chat; the key takes the reply slot, and reply moves into the menu. */
const has_private_chat = (message) => Boolean(view.value.access?.can_manage && answer_execution(message) && editing.value.id !== message.id);

/** Retract, edit and branch work only on visible free-room history no discussion reaches: a discussion's host reads messages itself.
 * A group window's record is what the group said and is not rewritten here (#15906 §8.2). */
const can_branch = (message) => free.value && view.value.access?.can_manage && !message.withdrawn && !is_group_window.value
  && !(room.value.session?.started_message_id >= message.id)
  && !(room.value.discussions || []).some((item) => ["active", "paused"].includes(item.status) || item.started_message_id >= message.id);
/** The owner may take back their own message unless the room is archived. */
const can_take_back = (message) => can_branch(message) && !message.relay_room && message.author === "用户" && !room.value.archived;
/** Use the actual latest message and the known request range, not the current search page. */
const can_retract = (message) => can_take_back(message) && bridge.can_retract_message(message, room.value);

const NO_EDIT = { id: 0, text: "", plan: null, error: "", restore_files: false };
const editing = ref(NO_EDIT);

// The member whose stop key was pressed, so only that working card shows the stop in progress.
const stopping_member = ref(null);
async function detach_execution(message) {
  const execution_id = message.execution_id;
  if (detaching_executions.value.has(execution_id)) return;
  detaching_executions.value.add(execution_id);
  if (!await act("detach_execution", { room_id: room.value.id, execution_id })) detaching_executions.value.delete(execution_id);
}

const intervention = shallowRef(null);
const intervention_text = ref("");
const intervention_pending = reactive(new Map());
function intervention_note(message, execution = false) {
  if (!can_manage.value || is_share.value) return undefined;
  const id = execution ? message.execution_id : message.id;
  const notes = room.value.intervention_notes?.[execution ? "executions" : "messages"];
  return notes?.[id] ?? (execution ? voided_execution(message)?.intervention_reason : message.intervention_reason);
}
function open_intervention(message, execution = false) {
  const note = intervention_note(message, execution);
  if (note === undefined) return;
  const id = execution ? message.execution_id : message.id;
  const key = `${room.value.id}:${execution ? "execution" : "message"}:${id}`;
  intervention.value = { room_id: room.value.id, key, target: execution ? { execution_id: id } : { message_id: id }, note };
  intervention_text.value = note;
}
async function save_intervention() {
  const edit = intervention.value, reason = intervention_text.value.trim();
  if (!edit || !reason || intervention_pending.has(edit.key)) return;
  intervention_pending.set(edit.key, true);
  try {
    await bridge.save_intervention_reason(edit.room_id, edit.target, reason);
    if (intervention.value === edit && intervention_text.value.trim() === reason) intervention.value = null;
  } catch (error) { bridge.notify("error", error.message); }
  finally { intervention_pending.delete(edit.key); }
}
watch(() => room.value.id, () => { intervention.value = null; });

async function stop_member(message) {
  stopping_member.value = message.member_id;
  try {
    await act("change_member", { member_id: message.member_id, name: message.author, action: "interrupt" });
  }
  finally { stopping_member.value = null; }
}

const NO_ITEMS = Object.freeze([]);
// The message whose retract is on its way, so its button shows progress at once instead of after the site answers.
const retracting_id = ref(0);
async function retract(id) {
  retracting_id.value = id;
  try {
    await act("retract_message", id);
  } finally { retracting_id.value = 0; }
}
/**
 * Everything a saved message card shows, read here in the transcript's render. The card's slots are run by the chat,
 * tooltip and menu components, which would otherwise track every reactive value the slots read and re-render all cards
 * on each room refresh; reading only this plain object, a card re-renders only when one of its `deps` changes.
 */
// Tooltips and the "more" menu cost most of a card's mount, and a long room mounts hundreds of cards. A card gets them
// once a mouse enters it (only a mouse shows tooltips) or its menu is first opened; until then its keys are bare buttons.
// The tooltips close as the pointer leaves their key and let the pointer through: one over the next key in the column
// took the hover off the card, which hid the keys, so clicking that key did nothing.
const KEY_TIP_UI = { content: "channel-key-tip" };
const armed_cards = reactive(new Set());
const menu_open_id = ref(0);
/** Renders its slot as is: the stand-in for a tooltip on a card no mouse has entered. */
const BareSlot = (_props, { slots }) => slots.default?.();
function arm_card(id, event) {
  if (event.pointerType === "mouse") armed_cards.add(id);
}
/** Mount the card's menu and open it: the first tap on its key, by touch or keyboard. */
function open_card_menu(id) {
  armed_cards.add(id);
  menu_open_id.value = id;
}
function message_card(message) {
  const execution = answer_execution(message);
  const reports = execution_reports.value.get(message.id);
  const edited = editing.value.id === message.id;
  const waits = waits_for_host(message);
  const expanded = expanded_answers.value.has(message.id);
  const preview = answer_preview(message);
  const body_html = preview?.html ?? message.rendered_text;
  // A folded excerpt runs the visuals it keeps too; one cut by the fold shows its top (user 2026-11-27, #14284).
  const visuals = message.visual_blocks;
  // Images drawn in the text belong to it: left out of the list below, even when a folded preview has cut them off.
  const inline_ids = message.inline_images || [];
  const card = {
    message, identity_version: view.value.admin?.identity_version, narrow: narrow.value, reading: reader.state.message_id === message.id,
    attachments: inline_ids.length ? message.attachments.filter((file) => !inline_ids.includes(file.id)) : message.attachments, body_html, visuals,
    can_branch: can_branch(message), can_take_back: can_take_back(message), can_retract: can_retract(message), retracting: retracting_id.value === message.id, private_chat: has_private_chat(message),
    editing: edited, editing_plan: edited && editing.value.plan, editing_error: edited && editing.value.error, editing_pending: edited && is_running("rewind_and_send"),
    round_label: message_round_labels.value.get(message.id), expanded, preview,
    marks: excerpt_marks.value.get(message.id) || NO_ITEMS, waits, speaking_expert: waits ? speaking_turn.value?.expert : null,
    badges: request_badges.value.get(message.id) || NO_ITEMS, elapsed: message_elapsed(message), model: execution?.model || "", effort: execution?.effort || "", // Kept as text: the cards compare their inputs by identity, and a refreshed execution is a new object.
    usage: execution?.usage ? JSON.stringify(execution.usage) : "",
    recommendation: recommendations.value.get(message.id), adopting: adopting.value === message.id,
    execution_id: execution?.id, execution_started_at: execution?.created_at, execution_finished_at: execution?.finished_at,
    delivered_files: execution?.delivered_files, notes_count: execution?.notes, steps: execution?.steps,
    reports: reports || NO_ITEMS,
    report_messages: reports ? view.value.messages : null,
    armed: armed_cards.has(message.id), menu_open: menu_open_id.value === message.id, locate: view_source_filter.value,
    // Only the owner rates a host dispatch.
    rate_dispatch: Boolean(message.host_dispatch && view.value.access?.can_manage && !is_share.value),
    intervention_note: intervention_note(message),
    mute: mute_state(message), scheduled_duty: scheduled_duty(message),
    experience_intent: intent_lines.value.get(message.execution_id),
    experience_outputs: experience_outputs.value.get(message.request_message_id) || NO_ITEMS,
    channel_out: channel_out_label(message)[0], channel_out_title: channel_out_label(message)[1],
  };
  // Set after the dependencies are read: a fresh object each time would re-render every card; its text and edge stand in for it.
  // A follow-up's answer says so even once its execution has left the recent list.
  const line = line_marks(message.author, execution || (message.followup_of || message.scheduled ? { followup_of: message.followup_of, scheduled: message.scheduled } : null), message.kind, message.id);
  if (message.background_supplement) line.badges.push({ key: "background-supplement", label: t('后台补充') });
  line.badges.push(...dispatch_badges(message.id));
  card.deps = [display_timezone(), ...Object.values(card), ...line.badges.map((badge) => badge.label), line.edge];
  card.line = line;
  card.actions = message_actions(message);
  card.report_rows = card.reports.map((report) => ({
    report,
    completed: report.status === "completed",
    failed: Boolean(failed_request_message(report)),
  }));
  return card;
}
/**
 * Each message's card, kept until something it read changes: a computed tracks exactly what message_card reads. The
 * transcript re-renders shown cards when a new history window mounts; rebuilding
 * cards there cost ~300ms a slice, while a kept card keeps its `deps`, so its MemoBlock is skipped outright.
 */
const card_cache = new Map();
watch(() => room.value?.id, () => card_cache.clear());
function cached_card(message) {
  let entry = card_cache.get(message.id);
  if (entry?.message !== message) {
    entry = { message, card: computed(() => message_card(message)) };
    card_cache.set(message.id, entry);
  }
  return entry.card.value;
}
/** Open the message for editing and read what sending the edit would take back. */
async function start_edit(message) {
  editing.value = { ...NO_EDIT, id: message.id, text: message.text };
  try {
    const plan = await bridge.rewind_plan(message.id);
    if (editing.value.id === message.id) editing.value = { ...editing.value, plan };
  } catch (error) { if (editing.value.id === message.id) editing.value = { ...editing.value, error: error.message }; }
}
function cancel_edit() { editing.value = NO_EDIT; }
/** Rewind to just before the message with the plan read on opening, then send the edited text in its place. */
async function submit_edit() {
  const { id, text: edited, plan, restore_files } = editing.value;
  if (!plan || !edited.trim() || is_running("rewind_and_send")) return;
  follow_tail.value = true;
  if (await act("rewind_and_send", { message_id: id, revision: plan.revision, text: edited.trim(), restore_files })) {
    cancel_edit();
  }
}
/** What the rewind does, in one line: how much it takes back and whose session goes back; members left as they were need no mention. */
function rewind_summary(plan, restore_files) {
  const names = (session) => plan.members.filter((member) => member.session === session).map((member) => bridge.display_name(member.name)).join("、");
  return [t('将回退 {value1} 条记录（含这条），进行中的工作会停止', { value1: plan.messages }),
    names("cut") && t('{value1} 的会话退回到这条消息之前', { value1: names("cut") }),
    names("fresh") && t('{value1} 的会话会按回退后的记录重新构建', { value1: names("fresh") }),
    names("kept") && t('{value1} 的会话在其自己的窗口中，无法由本机回退', { value1: names("kept") }),
    !restore_files && t('成员已改动的文件不会撤销')].filter(Boolean).join("；") + "。";
}

/** Select the shared reply target and focus the library's chat editor. */
async function reply_to(message) { await act("reply", message); prompt.value?.textareaRef?.focus(); }
/** A `#123` written in a card's text opens message 123's original text, as the card's own `#id` does. */
// How long after a fold control is pressed its card is held in place: long enough for the content to render and any
// open/close transition to finish.
const TOGGLE_HOLD_MS = 700;
let toggle_hold = null;
/**
 * Pressing a fold control (anything with aria-expanded) changes only what lies below it: the card holding the control
 * keeps its place on screen, so the room grows or shrinks downward. Without this, following the end of the room
 * scrolled to the new bottom and the card above the control moved up instead (user 2026-11-17). Working notes expand
 * above their button, which stays under the pointer. The answer's own
 * "展开全文" keeps its own handling (toggle_answer).
 */
function keep_toggle_place(event) {
  const control = event.target.closest?.("[aria-expanded]") ?? event.target
    .closest?.(".channel-working-notes:not(.is-open) .channel-working-latest")
    ?.querySelector(".channel-working-count[aria-expanded='false']");
  const element = transcript.value;
  if (!control || !element?.contains(control) || control.classList.contains("channel-answer-toggle")) return;
  const card = control.closest("[data-message-id], .channel-message, .channel-schedule-card, .channel-working-strip") || control;
  const inline_toggle = control.classList.contains("channel-inline-html-toggle");
  const working_notes_toggle = control.classList.contains("channel-working-count");
  const anchor = working_notes_toggle ? control : inline_toggle ? control.closest(".channel-message-visual") || control : card;
  let top = anchor.getBoundingClientRect().top;
  follow_tail.value = false;
  glide.stop();
  release_reader();
  if (inline_toggle) {
    // Reserve the missing range before removing the frame. Otherwise the browser can clamp scrollTop in that layout.
    const panel_id = control.getAttribute("aria-controls");
    const panel = panel_id && document.getElementById(panel_id);
    if (panel && element.scrollTop > 0) {
      const removed_height = panel.getBoundingClientRect().height + parseFloat(getComputedStyle(panel).marginTop);
      const missing_space = Math.ceil(removed_height - visual_tail_room(element));
      if (missing_space > 0) set_visual_tail_space(visual_tail_space + missing_space);
    }
  }
  const until = performance.now() + TOGGLE_HOLD_MS;
  const align = () => {
    // Layout scroll events can still carry the input timestamp from before the click. Yield to new input at its source.
    if (!anchor.isConnected) { toggle_hold = null; return; }
    const drift = anchor.getBoundingClientRect().top - top;
    if (Math.abs(drift) >= 0.5) {
      const desired = element.scrollTop + drift;
      if (inline_toggle && drift > 0) {
        const missing_space = Math.ceil(drift - visual_tail_room(element));
        if (missing_space > 0) set_visual_tail_space(visual_tail_space + missing_space);
      }
      write_scroll(element, desired);
      // Don't chase lost scroll range if later content makes it available again.
      if (!inline_toggle && Math.abs(element.scrollTop - desired) >= 0.5
          && (element.scrollTop === 0 || element.scrollTop >= element.scrollHeight - element.clientHeight - 0.5)) {
        top = anchor.getBoundingClientRect().top;
      }
    }
  };
  // Notes can arrive after the click. Correct their group resize before paint, as well as on the regular hold frames.
  const hold = toggle_hold = { card, inline: inline_toggle, align_notes: working_notes_toggle ? align : null };
  const step = () => {
    if (toggle_hold !== hold) return;
    align();
    if (toggle_hold !== hold) return;
    if (performance.now() < until) requestAnimationFrame(step);
    else { toggle_hold = null; track_scroll(); }
  };
  requestAnimationFrame(step);
}

function open_message_ref(event) {
  const reference = event.target.closest("[data-message-ref]");
  if (reference) emit("detail", Number(reference.dataset.messageRef));
  const file = event.target.closest("[data-project-file]");
  if (file && !view.value.share) open_project_file(file.dataset.projectFile, file.hasAttribute("data-local-file-link"));
}

/** A "引用文件" chip opens its file in the preview: a relative path in the main project directory, a full path in whichever room directory holds it. */
function open_project_file(path, local_link) {
  const directories = [project_directory.value, ...(room_models.value?.extra_directories || []).map(item => typeof item === "string" ? item : item?.path)].filter(Boolean);
  const slashes = value => value.replace(/\\/g, "/");
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path);
  const absolute = windows || path.startsWith("/");
  const compare = value => windows ? value.toLowerCase() : value;
  const normalized = slashes(path);
  const roots = directories.map(directory => slashes(directory).replace(/\/+$/, "") + "/");
  const root = absolute ? roots.findIndex(prefix => compare(normalized).startsWith(compare(prefix))) : project_directory.value ? 0 : -1;
  if (root < 0 || !directories[root]) return void bridge.notify("warning", t("找不到 {value1} 所在的项目目录", { value1: path }));
  const relative = absolute ? normalized.slice(roots[root].length) : path;
  if (local_link && (!relative || relative.endsWith("/"))) return void bridge.notify("warning", t("只能预览普通文件"));
  file_preview.open?.(relative, directories[root], root, local_link ? { local_link: true } : null);
}

/** Remove UI-only attachment placeholders from the model prompt. */
function media_prompt() {
  return view.value.attachment_drafts.reduce((draft, file) => file.placeholder
    ? draft.replaceAll(file.placeholder, "") : draft, text.value).trim();
}

/** Resolve selected composer images through the existing attachment upload lifecycle. */
async function media_input(mode, files, params, room_id) {
  const { attachment_roles = {}, custom_size: _custom_size, ...options } = params;
  if (mode === "image" && files.length) {
    if (options.output_format === "svg") delete options.output_format;
    delete options.svg_model;
    delete options.svg_reasoning_effort;
  }
  if (!files.length) return { args: mode === "image" ? { ...options, action: "generate" } : options, draft_ids: [] };
  const selected = mode === "video" ? files.slice(0, 1) : files;
  const draft_ids = selected.map(file => file.id);
  const ids = await bridge.upload_composer_media_inputs(room_id, draft_ids);
  const inputs = ids.map(attachment_id => ({ attachment_id }));
  if (mode === "video") return { args: { ...options, input_reference: inputs[0] }, draft_ids };
  const images = [];
  const roles = {};
  selected.forEach(({ id }, index) => {
    const role = selected.length > 1 ? attachment_roles[id] : null;
    if (role === "mask" || role === "markup") roles[role] = inputs[index];
    else images.push(inputs[index]);
  });
  return { args: { ...options, action: "edit", images, ...roles }, draft_ids };
}

/** Submit once and poll short operations. A lost receipt keeps the original request and submission ID. */
async function generate_media(job, connection, computer, key) {
  const call = (action, fields) => {
    if (bridge.snapshot().file_cache_scope !== computer) throw new Error(t("请切回原电脑继续媒体任务。"));
    return bridge.local_request(action, { ...fields, ...connection });
  };
  const query = async () => {
    try { return await call("media-job", { job_id: job.job_id }); }
    catch (error) {
      if ([404, 409].includes(error.status)) mark_media_unconfirmed(job);
      throw error;
    }
  };
  let state;
  if (job.job_id) state = await query();
  else {
    try { state = await call(`${job.mode}-generate`, job.request); }
    catch (error) {
      if ([400, 401, 403, 422, 429].includes(error.status)) job.initial_rejected = true;
      else if (error.status === 409) mark_media_unconfirmed(job);
      throw error;
    }
  }
  job.job_id = state.job_id;
  store_media_job(key, job);
  while (state.status === "running") {
    await new Promise(resolve => setTimeout(resolve, MEDIA_POLL_MS));
    state = await query();
  }
  return state;
}

/** Stop retrying a missing or conflicting task without assuming it was never charged. */
function mark_media_unconfirmed(job) {
  job.terminal = true;
  job.unconfirmed = true;
}

/** Capture the source and an immutable submission before any potentially billable operation. */
async function prepare_media_job(mode, room_id, params, images, prompt_text) {
  const max_pixels = image_settings.value?.limits?.max_pixels ?? DEFAULT_IMAGE_MAX_PIXELS;
  if (mode === "image" && max_pixels < DEFAULT_IMAGE_MAX_PIXELS && (!params.size || params.size === "auto"))
    throw new Error(t("此房间的生图像素受限，请在媒体参数中指定尺寸。"));
  const { args, draft_ids } = await media_input(mode, images, params, room_id);
  return { mode, draft_ids, request: { ...args, prompt: prompt_text, async: true, submission_id: crypto.randomUUID() } };
}

/** Retain good uploads when a later upload fails, but wait for the user to publish the partial result. */
async function collect_media_result(job, connection, computer, key) {
  const { status, result, error } = await generate_media(job, connection, computer, key);
  const files = job.mode === "image" ? result?.images : [result?.video];
  const ids = (files || []).map(file => file?.attachment_id).filter(Boolean);
  const reason = error || t("媒体生成结果未确认，请勿直接重试");
  if (status === "completed" || ids.length) release_media_inputs(job, connection.room_id);
  if (status === "failed" && !ids.length) {
    job.terminal = true;
    store_media_job(key, job);
  }
  if (!ids.length || (status !== "completed" && status !== "failed")) throw new Error(reason);
  job.attachment_ids = ids;
  job.message_submission_id = `media-${job.request.submission_id}`;
  job.partial = status === "failed";
  if (job.partial) job.error = error || reason;
  store_media_job(key, job);
  if (job.partial) bridge.notify("warning", t("已保留 {count} 张图片。其余图片未能保存：{reason}", { count: ids.length, reason }));
  return !job.partial;
}

function release_media_inputs(job, room_id) {
  if (job.draft_ids?.length) bridge.release_composer_media_inputs(room_id, job.draft_ids);
  job.draft_ids = [];
}

/** Reuse the persisted message submission ID, including when the previous post's receipt was lost. */
async function publish_media_job(job, connection, computer) {
  const { room_id, token } = connection;
  if (bridge.snapshot().file_cache_scope !== computer) throw new Error(t("请切回原电脑发布生成结果。"));
  const result = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/messages`, {
    author: "用户", submitted_by: "用户", kind: "chat", no_wake: true, text: job.request.prompt,
    media_request: job.media_request,
    attachment_ids: job.attachment_ids, submission_id: job.message_submission_id, ...(job.reply_to ? { reply_to: job.reply_to } : {}),
  }, token);
  return result.message?.id;
}

/** Journal before either write, and leave the last valid state available after a network failure. */
async function run_composer_media(job, connection, computer, key) {
  try {
    store_media_job(key, job);
    if (!job.message_submission_id && !await collect_media_result(job, connection, computer, key)) {
      composer_media_jobs.value.set(key, { ...job, running: false });
      return;
    }
    for (const id of job.attachment_ids) media_reveals.value.add(id);
    remember_media_references(job);
    composer_media_jobs.value.set(key, { ...job, publishing: true });
    const published_id = await publish_media_job(job, connection, computer);
    if (composer_media_jobs.value.has(key)) composer_media_jobs.value.set(key, { ...job, published_id, publishing: true });
    if (bridge.snapshot().room?.id === connection.room_id) void act("refresh");
  } catch (error) {
    if (job.initial_rejected || job.unconfirmed) {
      job.terminal = true;
      try { store_media_job(key, job); } catch { /* Leave the failure visible when storage is unavailable. */ }
    }
    composer_media_jobs.value.set(key, { ...job, error: error.message, running: false, publishing: false });
    bridge.notify("error", error.message);
  }
}

/** Keep the placeholder until the same published message appears in the transcript snapshot. */
watch([() => view.value.messages, composer_media_scope], ([messages, scope]) => {
  for (const mode of MEDIA_MODES) {
    const key = media_key_for(scope, mode);
    const job = composer_media_jobs.value.get(key);
    if (job && messages.some(message => media_message_matches(job, message))) remove_media_job(key);
  }
}, { flush: "post" });

function composer_media_connection() {
  return { site: view.value.room_site, room_id: room.value.id, token: media_token.value };
}

/** Snapshot a request and reserve its attachment uploads before detaching the draft. */
async function send_media() {
  if (!composer_send_ready.value || media_job.value) return;
  const key = media_key.value, mode = composer_mode.value;
  const { method: _method, ...draft_params } = media_params.value;
  const max_n = draft_params.output_format === "svg" ? 1 : image_settings.value?.limits?.max_n ?? 10;
  const params = mode === "image" ? { ...draft_params, n: Math.min(draft_params.n ?? 1, max_n) } : draft_params;
  const connection = composer_media_connection(), computer = view.value.file_cache_scope;
  const files = media_attachments.value, images = files.filter(file => file.content_type.startsWith("image/"));
  const prompt_text = media_prompt(), reply_to = view.value.reply_to;
  const selected = mode === "video" ? images.slice(0, 1) : images;
  const action = selected.length ? "edit" : "generate";
  const defaults = mode === "image" ? image_settings.value : video_settings.value;
  const media_request = media_display_request(mode, {
    model: defaults?.model, size: defaults?.size, ...params,
  }, action);
  const roles = mode === "image" && selected.length > 1 ? params.attachment_roles || {} : {};
  const references = bridge.snapshot_media_references(selected.map(file => file.id), roles);
  const job = { mode, media_request, references, prompt_text, reply_to, created_at: new Date().toISOString(), running: true };
  const preparation = prepare_media_job(mode, connection.room_id, params, images, prompt_text);
  composer_media_jobs.value.set(key, job);
  if (files.length) void act("remove_attachment", files.map(file => file.id));
  text.value = "";
  if (reply_to) void act("cancel_reply");
  if (!follow_tail.value) follow_tail.value = true;
  void follow_messages();
  try {
    Object.assign(job, await preparation);
    await run_composer_media(job, connection, computer, key);
  } catch (error) {
    composer_media_jobs.value.set(key, { ...job, terminal: true, error: error.message, running: false });
    bridge.notify("error", error.message);
  }
}

/** Resume the same request unless a definitive failure permits deliberate regeneration. */
function resume_media_card(key) {
  const prior = composer_media_jobs.value.get(key);
  if (!media_can_manage.value || prior?.running || !prior?.request || prior.unconfirmed) return;
  const job = { ...prior, error: "", running: true };
  if (job.terminal && !job.message_submission_id) {
    Object.assign(job, { terminal: false, initial_rejected: false, job_id: null,
      request: { ...job.request, submission_id: crypto.randomUUID() } });
  }
  composer_media_jobs.value.set(key, job);
  void run_composer_media(job, composer_media_connection(), view.value.file_cache_scope, key);
}

/** Restore each pending mode independently. A saved publication always waits for an explicit send. */
function restore_composer_media() {
  if (!media_controls.value || !media_can_manage.value || composer_blocked.value || !room.value?.id) return;
  const scope = composer_media_scope.value, computer = view.value.file_cache_scope;
  const connection = { site: view.value.room_site, room_id: room.value.id, token: media_token.value };
  for (const mode of MEDIA_MODES) {
    const key = media_key_for(scope, mode);
    const existing = composer_media_jobs.value.get(key);
    const job = existing || saved_media_job(key, mode);
    if (!job) continue;
    if (!media_draft.value?.mode) set_media_draft({ mode });
    if (job.running || !job.request) continue;
    if (job.message_submission_id || job.terminal || !media_connected.value) {
      if (!existing) composer_media_jobs.value.set(key, job);
      continue;
    }
    composer_media_jobs.value.set(key, { ...job, running: true });
    if (!job.media_request) job.media_request = media_display_request(mode, job.request, job.request.action || (job.request.input_reference ? "edit" : "generate"));
    void run_composer_media({ ...job, running: true }, connection, computer, key);
  }
}

watch([composer_media_scope, media_can_manage, media_token, media_connected, composer_blocked], restore_composer_media, { immediate: true });

/** Stop tracking this draft's media task without touching the room or re-running generation. */
function discard_composer_media(key) {
  const job = composer_media_jobs.value.get(key);
  if (!job || job.running) return;
  try {
    remove_media_job(key);
    release_media_inputs(job, room.value.id);
    media_published_references.value.delete(job.message_submission_id);
    for (const reference of job.references || []) URL.revokeObjectURL(reference.src);
    for (const id of job.attachment_ids || []) media_reveals.value.delete(id);
  } catch (error) { bridge.notify("error", error.message); }
}

/** Ask before abandoning a request that may already have reached the media provider. */
function request_discard_media(key) {
  const job = composer_media_jobs.value.get(key);
  if (!job || job.running) return;
  if (job.request && !job.message_submission_id && (!job.terminal || job.unconfirmed)) {
    media_discard.value = { key, submission_id: job.request.submission_id };
    return;
  }
  discard_composer_media(key);
}

function confirm_discard_media() {
  const pending = media_discard.value;
  media_discard.value = null;
  if (pending && pending.submission_id === composer_media_jobs.value.get(pending.key)?.request?.submission_id) discard_composer_media(pending.key);
}

/** Format a media request for the host, keeping the description and attachment references intact. */
function host_media_text(description) {
  const { size, seconds, split } = media_params.value;
  const fields = {
    method: media_method.value.label, description: description.trim(),
    size: size ? size.replace("x", "×") : t("默认"),
  };
  if (composer_mode.value === "model") {
    return t("请生成三维模型。生成方式：{method}；拆分部件：{split}。{description}", {
      ...fields, split: split ? t("是") : t("否"),
    });
  }
  if (composer_mode.value === "image") {
    const { quality, output_format, background, complexity, n } = media_params.value;
    const levels = { low: t("低"), medium: t("中"), high: t("高") };
    return t("请生成图片。生成方式：{method}；尺寸：{size}；画质：{quality}；格式：{format}；背景：{background}；复杂度：{complexity}；数量：{count}。{description}", {
      ...fields, quality: quality || t("默认"), format: output_format ? output_format.toUpperCase() : t("默认"),
      background: background === "transparent" ? t("透明") : background === "opaque" ? t("不透明") : t("默认"),
      complexity: levels[complexity] || t("默认"), count: n > 1 ? n : 1,
    });
  }
  return t("请生成视频。生成方式：{method}；分辨率：{size}；时长：{seconds}。{description}", {
    ...fields, seconds: seconds ? t("{seconds} 秒", { seconds }) : t("默认"),
  });
}

/** Send the shared draft through the established idempotent controller. */
async function send() {
  if (composer_blocked.value || !composer_send_ready.value) return;
  mention_context.value = null;
  const requested = host_request.value;
  if (!requested && composer_mode.value !== "text") return send_media();
  const recipient = requested ? free_host.value?.name : undefined;
  if (requested && !recipient) return bridge.notify("warning", t("请先为房间指定主持人"));
  const draft = text.value;
  const extra = [file_refs_line(), excerpts_markdown(excerpts.value)].filter(Boolean).join("\n\n");
  if (extra) text.value = draft.trim() ? `${draft.trimEnd()}\n\n${extra}` : extra;
  if (requested) text.value = host_media_text(text.value);
  const sent_text = text.value;
  // The cards leave the composer with the text at once, as the message goes out; a failed send brings them back.
  const sent_refs = file_refs.value, sent_excerpts = file_preview.excerpts;
  if (extra) { file_refs.value = []; file_preview.excerpts = []; }
  const queued_before = view.value.queueing_previews.length;
  const sending = act("send", recipient);
  const accepted = text.value !== sent_text;
  if (accepted) {
    // A queued send adds no card to the transcript, but sending is still the reader's move to the end (user #16071).
    if (view.value.queueing_previews.length === queued_before) follow_tail.value = true;
    else return_to_latest();
  }
  const sent = await sending;
  // Nothing was sent (another action was still running): the cards return and the text loses what they added. A send
  // that failed keeps everything in its failed card instead.
  if ((requested || extra) && !accepted && !sent && text.value === sent_text) {
    text.value = draft;
    file_refs.value = [...sent_refs, ...file_refs.value];
    file_preview.excerpts = [...sent_excerpts, ...file_preview.excerpts];
  }
}

let last_escape = 0;
/**
 * Two Esc presses within a moment take back the latest own message, like its card's 撤回, and fill the text back in.
 * Only from an empty composer (or the page while the composer is locked for sending), so a draft is never at stake;
 * the site refuses once a member started on the message, and says so.
 */
function retract_shortcut(event) {
  if (view.value.share) return;
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
  const from_composer = event.target === prompt.value?.textareaRef || event.target === document.body;
  if (!from_composer || has_draft.value) { last_escape = 0; return; }
  if (event.timeStamp - last_escape > RETRACT_ESCAPE_WINDOW_MS) { last_escape = event.timeStamp; return; }
  last_escape = 0;
  event.preventDefault();
  // Called directly: the send in flight holds the shared action lock, and the controller waits for it to be saved.
  bridge.execute("retract_latest");
}
onMounted(() => window.addEventListener("keydown", retract_shortcut));
onBeforeUnmount(() => window.removeEventListener("keydown", retract_shortcut));

/** The chat prompt ignores empty text, so attachment-only drafts send on Enter here. */
function attachment_shortcut(event) {
  // An Enter already used to pick a suggestion (which may have just added a file card) must not also send.
  if (event.defaultPrevented || !ENTER_SENDS || event.key !== "Enter" || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.isComposing || text.value.trim()) return;
  if (!visible_attachments.value.length && !file_refs.value.length && !excerpts.value.length) return;
  event.preventDefault();
  event.stopPropagation();
  send();
}

/** Handle files chosen from the composer's own file input, anchored on the button so iOS Safari places its menu there. */
function pick_attachments(event) {
  const input = event.target;
  if (input?.files?.length) bridge.add_attachments(input.files, prompt.value?.textareaRef);
  if (input) input.value = "";
}

/** Copy a durable reference to the original record. */
function copy_message(message) { act("copy", `${view.value.room_site}/r/${room.value.id}/messages/${message.id}`); }

</script>

<template>
  <!-- One root element: the workspace hides this tab with v-show, which a fragment root would ignore. -->
  <section ref="conversation" class="channel-conversation" :class="{ 'is-filtered': view.query || view.source_filter }" role="tabpanel" :aria-label="t('消息')"
    @dragover="member_drag_over" @dragleave="member_drag_leave" @drop="member_drop_here">
    <div v-if="room_drop" class="channel-room-drop" aria-hidden="true"><span><UIcon name="i-lucide-hash" />{{ t('松开以引用房间「{title}」', { title: room_drop.title }) }}</span></div>
    <div v-else-if="member_drop && member_dragged" class="channel-room-drop" aria-hidden="true"><span><UIcon name="i-lucide-user" />{{ t('松开以引用成员「{name}」', { name: member_dragged.name }) }}</span></div>
  <ExternalMemberDialog v-model:open="pending_seat_open" :member="pending_seat" />
    <div v-if="view.query || view.source_filter" class="channel-filter-summary"><span class="channel-filter-description">{{ [view.query && `“${view.query}”`, [view.host_only && t('主持人'), ...view.authors.map((name) => bridge.display_name(name)), view.mention_only && `@${bridge.display_name('用户')}`, view.card_kinds.length && t('{value1} 类卡片', { value1: view.card_kinds.length })].filter(Boolean).join('、')].filter(Boolean).join(' · ') }}</span><span class="channel-filter-count" role="status">
      <span :class="{ invisible: !view.messages_loading }" :aria-hidden="!view.messages_loading">{{ t('正在筛选…') }}</span>
      <span :class="{ invisible: view.messages_loading }" :aria-hidden="view.messages_loading">{{ t('{value1} 条结果', { value1: view.source_filter ? transcript_messages.length : view.total }) }}</span></span><UButton :label="t('清除筛选')" size="xs" variant="link" color="neutral" @click="search = ''; act('filter', { query: '', mention: false, host: false, authors: [], kinds: [] })" /></div>
    <nav v-if="navigation_sections.length || navigation_working.length" ref="message_map" class="channel-message-map" :style="{ '--nav-entry-height': `${NAV_ENTRY_HEIGHT}px` }" :aria-label="t('发言快速导航')" @scroll.passive="track_navigation_scroll" @wheel.stop.passive="browse_navigation" @pointerleave="close_preview" @focusout="close_preview" @keydown.esc.stop="close_preview" @contextmenu="navigation_context_menu" @pointerdown="start_scrub" @pointermove="move_scrub" @pointerup="end_scrub" @pointercancel="end_scrub">
      <div class="channel-map-track">
        <div v-for="section in nav_windows" :key="section.top" class="channel-map-round" :style="{ '--round-message-count': section.count }">
          <button v-for="item in section.entries" :key="item.key" :data-nav-index="item.index" :style="item.round ? undefined : { gridRow: item.index - section.first_index }" v-memo="[item.message, item.label, item.index, active_message === item.message.id, item.message.id === (active_message || view.messages[0]?.id), preview_index < 0 ? -1 : Math.min(Math.abs(item.index - preview_index), NAV_HOVER_REACH), preview_open && preview_entry === item.key]" type="button" class="channel-navigation-entry" :class="item.round ? 'channel-round-range' : 'channel-message-jump'" :data-author="item.round ? undefined : item.message.relay_room ? 'relay' : bridge.identities[item.message.author]?.style" :data-jump-id="item.round ? undefined : item.message.id" :data-round-jump="item.round ? item.label : undefined" :aria-label="item.label" :tabindex="!item.round && item.message.id === (active_message || view.messages[0]?.id) ? 0 : -1" :aria-current="!item.round && active_message === item.message.id ? 'location' : undefined" :aria-describedby="preview_open && preview_entry === item.key ? 'channel-navigation-preview' : undefined" @pointerenter="hover_preview(item, $event)" @pointermove="hover_preview(item, $event)" @focus="focus_preview(item, $event)" @keydown="navigate_by_key($event, item.index)" @click="activate_navigation(item, $event)">
            <span v-if="item.round" class="channel-round-number" aria-hidden="true">{{ item.number || '' }}</span>
            <span v-else class="channel-jump-tick" aria-hidden="true" :style="tick_state(item, item.index)"></span>
          </button>
          <button v-for="item in section.visible_working" :style="{ gridRow: section.count - section.working.length + section.working.indexOf(item) + 1 }" :key="`working-${item.id}`" type="button" tabindex="-1" class="channel-navigation-entry channel-message-jump channel-working-jump" :data-author="bridge.identities[item.author]?.style" :aria-label="t('{value1} 正在处理', { value1: bridge.display_name(item.author) })" :title="t('{value1} 正在处理', { value1: bridge.display_name(item.author) })" @click="jump_to_working(item)">
            <span class="channel-jump-tick" aria-hidden="true"></span>
          </button>
        </div>
      </div>
    </nav>
    <Teleport to="body">
      <motion.div v-if="preview" id="channel-navigation-preview" class="channel-nav-preview" role="tooltip" :aria-hidden="!preview_open" :inert="!preview_open" :data-open="preview_open" :style="{ left: preview_left, y: preview_y, x: preview_x, opacity: preview_opacity, height: preview_height, '--preview-gap': `${PREVIEW_GAP}px` }" @wheel="scroll_past_preview" @pointerleave="close_preview" @focusout="close_preview" @keydown.esc.stop="close_preview">
        <div ref="preview_content" class="channel-nav-preview-content">
          <h3 v-if="preview_is_round" class="channel-nav-preview-round">{{ preview_round }}</h3>
          <div class="channel-nav-preview-header">
            <UAvatar :src="message_identity(preview)?.icon" :icon="preview.relay_room && !message_identity(preview)?.icon ? 'i-lucide-link' : undefined" :text="message_identity(preview)?.initials || '?'" :alt="message_name(preview)" size="sm" class="channel-avatar" :class="message_identity(preview)?.style" />
            <strong>{{ message_name(preview) }}<template v-if="preview.relay_room"> · {{ relay_label(preview) }}</template></strong><span>#{{ preview.id }}</span>
          </div>
          <div class="channel-nav-preview-meta">{{ preview_round }} · <template v-if="!preview.relay_room">{{ bridge.sources[preview.source] }} · </template> {{ short_clock_time(preview.created_at) }}<span v-if="preview.kind === 'moderation'"> {{ t('· 主持人') }}</span><span v-else-if="preview.kind === 'receipt'"> {{ t('· 运行回执') }}</span></div>
          <div class="channel-nav-preview-text markdown-body" v-html="preview.summary ? preview.rendered_summary : preview.rendered_text"></div>
        </div>
      </motion.div>
    </Teleport>
    <div v-if="listen_here && !listen_here.touch" class="channel-offer-marks" :style="{ left: `${listen_here.left}px`, top: `${listen_here.top}px` }">
      <button type="button" class="channel-listen-mark" :title="t('把选中的文字作为注释添加到对话')" @mousedown.prevent @click="start_quote"><UIcon name="i-lucide-message-square-quote" />{{ t('添加到对话') }}</button>
      <button v-if="listen_here.speech" type="button" class="channel-listen-mark" :title="t('从选中处开始朗读')" :aria-label="t('从选中处开始朗读')" @mousedown.prevent @click="listen_from_selection"><UIcon name="i-lucide-headphones" />{{ t('听当前') }}</button>
    </div>
    <form v-if="quoting" v-float-box class="selection-comment" :class="{ 'is-docked': quoting.touch }" :style="quoting.touch ? docked_sheet_style() : { left: `${quoting.left}px`, top: `${quoting.top}px` }" @submit.prevent="submit_quote">
      <textarea ref="quote_input" v-model="quote_comment" rows="1" :placeholder="t('添加批注（可选）')" :aria-label="t('注释的批注（可选）')" enterkeyhint="send" @keydown="quote_keydown"></textarea>
      <div class="selection-comment-actions">
        <button type="button" class="selection-comment-cancel" :aria-label="t('取消添加')" :title="t('取消')" @click="cancel_quote"><UIcon name="i-lucide-x" /></button>
        <button type="submit" class="selection-comment-send channel-primary-button channel-round-button channel-send" :aria-label="t('添加到对话')" :title="t('添加到对话（Enter）')"><UIcon name="i-lucide-arrow-up" /></button>
      </div>
    </form>
    <ExcerptEditCard v-if="mark_editing" :key="mark_editing.excerpt.id" :class="{ 'is-docked': mark_editing.touch }" :comment="mark_editing.excerpt.comment" :removable="!mark_editing.touch" :context="mark_editing.touch ? mark_context(mark_editing.excerpt) : ''" :style="mark_editing.touch ? docked_sheet_style() : { left: `${mark_editing.left}px`, top: `${mark_editing.top}px` }" @save="save_mark" @cancel="close_mark" @remove="remove_mark" />
    <!-- A locate far back waits for the earlier cards to render; the end of the room stays covered meanwhile so it is not taken for the result. -->
    <div v-if="locating !== null" class="channel-locating" role="status"><UIcon name="i-lucide-loader" class="animate-spin" />{{ locating_label || t('正在定位到 #{value1}…', { value1: locating }) }}</div>
    <div v-if="view.loading_earlier && locating === null" class="channel-history-loading" role="status">
      <UIcon name="i-lucide-loader" class="animate-spin" aria-hidden="true" />
      <span>{{ t('正在读取更早的消息…') }}</span>
    </div>
    <div ref="transcript" v-memo="transcript_memo([display_timezone(), fold_area, expanded_rewinds.size, opened_folded, open_notice_groups, quiet_checkins, notice_runs, mounted_rows, render_window, top_topic_visible, view.has_earlier, view.messages_loading, view.messages_failure, sending_previews, failed_sends, visible_media_jobs, message_round_labels, free, session, can_manage, expanded_answers.size, reader.state.message_id, room.title, view.query, view.source_filter, view.authors, view.card_kinds, topic_anchor, end_anchor, request_badges, execution_reports, recommendations, adopting, mute_open, mute_sending, muted_answers.size, proactive_requests.size, scheduler_decisions, host_arrangements, is_running('rewind_and_send'), is_running('skip_turn'), is_running('pause_discussion'), is_running('retry_delivery'), open_working_notes, editing, rewound_runs, retracting_id, armed_cards.size, menu_open_id, stopping_member, late_answers, has_draft, view.sending_message, routing_messages, speaking_turn, free_shape, excerpt_marks, room.intervention_notes, owner_experience])" class="channel-transcript" :aria-label="t('聊天记录')" @click.capture="keep_toggle_place" @click="open_message_ref" @scroll="schedule_track_scroll" @wheel.passive="resume_tracking($event); stop_following($event)" @touchstart.passive="resume_tracking" @touchmove.passive="stop_following" @touchend.passive="end_touch" @touchcancel.passive="end_touch" @pointerdown="stop_following" @keydown="resume_tracking($event); stop_following($event)" @codiscuss-visual-input="on_visual_input">
      <div ref="before_window" aria-hidden="true" :style="{ height: render_window.before + 'px', overflowAnchor: 'none' }" />
      <div v-if="top_topic_visible && !is_moss && !is_group_window" class="channel-message-group channel-topic-group"><TopicCard :ref="(card) => topic_card = card" @edit="emit('edit')" /></div>
      <div v-for="{ message, divider } in mounted_rows" :key="transcript_key(message)" v-measure-row v-send-entry="message_send_key(message)" :data-sending-id="message.preview?.id" :data-transcript-row="message.id" class="channel-message-group transcript-row" :class="{ 'transcript-row-windowed': !is_share }">
        <USeparator v-if="divider" :label="divider" class="channel-date-divider" />
        <DiscussionEndCard v-if="message.id === end_anchor && !view_query && !view_source_filter" />
        <TopicCard v-if="message.id === topic_anchor && !view_query && !view_source_filter" :ref="(card) => topic_card = card" @edit="emit('edit')" />
        <!-- A free-room working card holds the slot its answer will take. -->
        <template v-if="message.preview">
          <template v-for="card in [message.preview]" :key="card.id">
            <UChatMessage :id="message.index === 0 ? 'channel-sending-message' : undefined" :data-author="bridge.identities[card.author]?.style" role="user" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message channel-sending-message" :class="{ 'channel-interjection': message.interjection_parent_id }" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
              <template #body>
                <div class="channel-message-byline">
                  <UAvatar :src="bridge.identities[card.author]?.icon" :text="bridge.identities[card.author]?.initials || '?'" :alt="bridge.display_name(card.author)" size="md" class="channel-avatar" :class="bridge.identities[card.author]?.style" />
                  <div class="channel-message-meta">
                    <div class="channel-message-author"><strong>{{ bridge.display_name(card.author) }}</strong><UBadge v-if="message.interjection_parent_id" size="xs" color="neutral" variant="soft" class="channel-source">{{ interjection_label(message) }}</UBadge></div>
                  </div>
                  <div class="channel-message-provenance channel-message-facts"><time>{{ short_clock_time(card.created_at) }}</time><span class="channel-sending-status" role="status"><UploadPercent v-if="message.index === 0 && !card.waiting && !card.saved_id && !card.retrying && sending_uploads" :id="sending_uploads.id" v-slot="{ percent, phase }">{{ sending_upload_text(percent, phase) }}</UploadPercent><template v-else>{{ card.saved_id ? `#${card.saved_id}` : card.retrying ? t('网络不稳，第 {value1} 次重试…', { value1: card.retrying }) : t('发送中…') }}</template></span></div>
                </div>
                <QuestionAnswerCard v-if="card.question_answer" :answer="card.question_answer" />
                <div v-else class="channel-answer"><div class="channel-message-text markdown-body" v-html="sending_html(card)"></div></div>
                <!-- The files show at once from this browser's own copy while they upload. -->
                <div v-if="sending_listed(card).length" class="message-attachments">
                  <span v-for="file in sending_listed(card)" :key="file.preview_url" class="attachment-image is-uploading"><img :src="file.preview_url" :alt="file.name"><AttachmentUploadRing :id="file.id" pending :done="file.uploaded || Boolean(card.saved_id)" /></span>
                </div>
                <div v-if="card.files.some((file) => !file.preview_url)" class="channel-message-provenance">{{ t('附件：{value1}', { value1: card.files.filter((file) => !file.preview_url).map((file) => file.name).join('、') }) }}</div>
              </template>
            </UChatMessage>
            <SchedulerDecision v-if="card.routing && !card.waiting && !card.retrying && card.files.every(file => !file.id || file.uploaded)" :free="free" />
          </template>
        </template>
        <ScheduleCard v-else-if="message.arrangement" icon="i-lucide-list-ordered" plain :title="t('主持人创建的发言安排')" :label="t('主持人安排')" :toggle-label="t('展开或收起各专家的任务')">
          <template #text>{{ t('主持人安排：{value1}', { value1: host_arrangements.get(message.arrangement.after_message_id)?.find((plan) => plan.id === message.arrangement.id)?.label }) }}<small v-if="message.arrangement.after_message_id">{{ t('耗时 {value1}', { value1: format_elapsed(arrangement_seconds(message.arrangement, view.messages.find((item) => item.id === message.arrangement.after_message_id))) }) }}</small></template>
          <p v-for="turn in message.arrangement.turns" :key="`${message.id}-${turn.expert}-${turn.question}`"><span>{{ bridge.display_name(turn.expert) }}：{{ turn.question }}</span></p>
        </ScheduleCard>
        <div v-else-if="session_divider(message)" class="channel-session-divider" role="separator" :aria-label="message.text || t('MOSS 从这里开始新会话')"><span>{{ message.text || t("MOSS 从这里开始新会话") }}</span></div>
        <GoalNoticeCard v-else-if="message.source === 'goal'" :message="message" />
        <!-- In MOSS's room a delegation reads as the piece of work: the child room's title, where it stands, its conclusion,
             one way in (the result once there is one); the request itself folds below (#15598). Other rooms keep the relay line. -->
        <section v-else-if="message.source === 'room_relay_sent' && is_moss" class="channel-delegation" :aria-label="message.relay_sent_title || t('已删除的房间')">
          <header>
            <UIcon name="i-lucide-send" class="channel-delegation-icon" />
            <strong><bdi dir="auto">{{ moss_window_name(room_of(message.relay_sent_room)) || message.relay_sent_title || t('已删除的房间') }}</bdi></strong>
            <UBadge v-if="room_of(message.relay_sent_room)?.system_kind === 'steward_group'" size="xs" color="neutral" variant="soft" class="channel-source" :title="message.relay_sent_speak ? t('群里的 MOSS 可以把回答发到群里') : t('群里的 MOSS 只办事并回报，回答不发到群里')">{{ relay_mode(message.relay_sent_speak) }}</UBadge>
            <span class="channel-relay-report" :data-state="report_tone(delegation_state(message))">{{ report_state_label(delegation_state(message)) }}</span>
            <UButton v-if="message.relay_sent_title && !view.share" size="xs" variant="link" :label="message.relay_report_message_id ? t('查看结果') : t('打开房间')" @click.stop="open_sent_room(message, message.relay_report_message_id || undefined)" />
          </header>
          <p v-if="message.relay_report_summary" class="channel-delegation-summary">{{ message.relay_report_summary }}</p>
          <details class="channel-delegation-request"><summary>{{ t('委派内容') }}</summary><div class="markdown-body" v-html="message.rendered_text"></div></details>
        </section>
        <!-- The host's message to another room reads as that host's message card, mirroring the incoming relay card in a
             neutral tone (user #25522): the host left nothing else here, so a bare event line hid what was said. -->
        <UChatMessage v-else-if="message.source === 'room_relay_sent'" :id="String(message.id)" :data-message-id="message.id" :data-author="sent_identity(message)?.style" role="assistant" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message channel-relay-sent-message" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body><template v-for="preview in [answer_preview(message)]" :key="message.id">
            <div class="channel-message-byline">
              <UAvatar :src="sent_identity(message)?.icon" :icon="sent_identity(message)?.icon ? undefined : 'i-lucide-send'" :text="sent_identity(message)?.initials || '?'" :alt="message.relay_sent_host" size="md" class="channel-avatar" :class="sent_identity(message)?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ message.relay_sent_host }}</strong><UBadge :disabled="!message.relay_sent_title || view.share" as="button" type="button" size="xs" color="neutral" variant="soft" class="channel-source channel-relay-source" :title="message.relay_sent_title ? sent_summary(message) : t('该房间已删除')" @click="message.relay_sent_title && !view.share && open_sent_room(message)">{{ sent_target_label(message) }}</UBadge></div>
              </div>
              <div class="channel-message-provenance channel-message-facts"><span v-if="report_label(message)" class="channel-relay-report" :data-state="message.relay_report_state">{{ report_label(message) }}</span><span v-else-if="sent_state_label(message)" class="channel-relay-report">{{ sent_state_label(message) }}</span><time :title="format_datetime(message.created_at)">{{ short_clock_time(message.created_at) }}</time></div>
            </div>
            <div class="channel-answer" :class="sent_expanded(message.id) ? 'answer-expanded' : 'answer-folded'">
              <div :id="`channel-answer-${message.id}`" class="channel-message-text markdown-body" v-html="preview.html"></div>
              <UButton v-if="preview.truncated" :label="sent_expanded(message.id) ? t('收起') : t('展开全文')" :trailing-icon="sent_expanded(message.id) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" variant="link" color="neutral" size="xs" class="channel-answer-toggle" :aria-label="`${sent_expanded(message.id) ? t('收起回答') : t('展开完整回答')} #${message.id}`" :aria-expanded="sent_expanded(message.id)" :aria-controls="`channel-answer-${message.id}`" @click="toggle_answer(message, $event)" />
            </div>
            <!-- What the child room sent back, under the message that asked for it; the program delivers it, not the child's host. -->
            <p v-if="message.relay_report_summary" class="channel-relay-sent-report"><span>{{ t('结论：{summary}', { summary: message.relay_report_summary }) }}</span>
              <UButton v-if="message.relay_sent_title && message.relay_report_message_id && !view.share" size="xs" variant="link" :label="t('查看结果')" @click.stop="open_sent_room(message, message.relay_report_message_id)" /></p>
          </template></template>
        </UChatMessage>
        <!-- Unlinking removes the link, so its cards (and the 已解除 card itself) have no room to open. -->
        <ScheduleCard v-else-if="message.source === 'room_link'" class="channel-room-link" icon="i-lucide-link" plain :expandable="false" :label="t('关联房间')">
          <template #text>{{ message.text }}</template>
          <template #actions><template v-if="message.link_room"><UButton v-if="message.link_title !== null" size="xs" variant="link" :label="t('打开房间')" @click="act('room', message.link_room)" /><small v-else>{{ t('该房间已删除') }}</small></template></template>
        </ScheduleCard>
        <ScheduleCard v-else-if="message.source === 'host_action'" class="channel-host-action" icon="i-lucide-crown" plain fold :label="t('主持人操作')">
          <template #text>{{ message.text }}</template>
          <p>{{ message.text }}</p>
        </ScheduleCard>
        <template v-else-if="message.source === 'notice' && (drawn_checkins.has(message.id) || drawn_notices.runs.get(message.id)?.length > 1 || clipped_run(message.id) && drawn_notices.runs.has(message.id))">
          <template v-for="group in [drawn_notices.runs.get(message.id)?.at(-1).id ?? message.id]" :key="group">
            <div class="channel-schedule-card is-skipped" :class="{ 'is-open': open_notice_groups.has(group) }" :aria-label="drawn_checkins.has(message.id) ? t('定时检查') : t('程序通知主持人')">
              <UIcon name="i-lucide-bell" class="channel-schedule-icon" />
              <span class="channel-schedule-text">
                <template v-if="drawn_checkins.has(message.id)"><span class="channel-checkin-line">{{ t('定时检查 · {value1}：{value2}', { value1: bridge.display_name(drawn_checkins.get(message.id).author), value2: drawn_checkins.get(message.id).text.replace(/^定时检查[：:]\s*/, '') }) }}</span></template>
                <template v-else><span class="channel-checkin-line">{{ t('{value1} 条程序通知：{value2}', { value1: run_count(drawn_notices.runs.get(message.id), message.id), value2: drawn_notices.runs.get(message.id).map((item) => item.text).join('；') }) }}</span></template>
              </span>
              <span class="channel-schedule-actions" />
              <button type="button" class="channel-schedule-toggle" :aria-expanded="open_notice_groups.has(group)" :aria-label="drawn_checkins.has(message.id) ? t('展开或收起主持人的检查回复') : t('展开或收起各条程序通知')" @click="toggle_notice_group(group)"><UIcon name="i-lucide-chevron-down" /></button>
              <div v-if="open_notice_groups.has(group)" class="channel-schedule-detail">
                <template v-if="drawn_checkins.has(message.id)">
                  <p>{{ message.text }}</p>
                  <p class="channel-checkin-answer" :data-message-id="drawn_checkins.get(message.id).id">{{ drawn_checkins.get(message.id).text }}</p>
                </template>
                <template v-else>
                  <ul class="channel-withdrawn-list">
                    <li v-for="item in drawn_notices.runs.get(message.id)" :key="item.id" :data-message-id="item.id">
                      <span class="channel-withdrawn-text" :title="item.text">{{ item.text }}</span>
                      <UButton :label="`#${item.id}`" size="xs" variant="link" color="neutral" :aria-label="t('查看程序通知原文 #{value1}', { value1: item.id })" :aria-expanded="opened_folded.has(item.id)" @click="toggle_folded(item.id)" />
                      <div v-if="opened_folded.has(item.id)" class="markdown-body channel-withdrawn-full" v-html="bridge.render_room_markdown(item.text)"></div>
                    </li>
                  </ul>
                </template>
              </div>
            </div>
          </template>
        </template>
        <ScheduleCard v-else-if="message.source === 'notice'" icon="i-lucide-bell" plain fold :label="t('程序通知主持人')">
          <template #text>{{ message.text }}</template>
          <p class="channel-checkin-answer">{{ message.text }}</p>
        </ScheduleCard>
        <!-- MOSS's scheduled or proactive trigger is the program speaking, not a member: a dashed event row without an
             avatar, like the other program notices (user 2026-12-04 #25788). -->
        <ScheduleCard v-else-if="message.source === 'system' && message.author === '系统'" :icon="message.texts?.template === 'steward_scheduled' ? 'i-lucide-alarm-clock' : 'i-lucide-bell'" plain fold :label="message.texts?.template === 'steward_scheduled' ? t('定时汇报') : t('主动汇报')">
          <template #text>{{ message.text }}</template>
          <p class="channel-checkin-answer">{{ message.text }}</p>
        </ScheduleCard>
        <!-- Stopped, voided or skipped work keeps the member's ordinary message card (avatar, name, time), with a stop badge
             in the name row and the reason as its text, so it reads as that member's turn that was cut short (user
             2026-11-18, replacing the 11-17 one-line event card). -->
        <UChatMessage v-else-if="message.cancelled_turn || message.cancelled_execution" :id="message.id" :data-author="bridge.identities[message.author]?.style" role="assistant" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message is-voided" :class="message.marks?.edge" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body><template v-for="run in [voided_execution(message)]" :key="message.id">
            <div class="channel-message-byline">
              <UAvatar :src="bridge.identities[message.author]?.icon" :text="bridge.identities[message.author]?.initials || '?'" :alt="bridge.display_name(message.author)" size="md" class="channel-avatar" :class="bridge.identities[message.author]?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ bridge.display_name(message.author) }}</strong><UBadge v-for="badge in message.marks?.badges || []" :key="badge.key" size="xs" color="neutral" variant="soft" class="channel-source channel-line-badge" :title="badge.title">{{ badge.label }}</UBadge></div>
                <span v-if="run?.model || run?.effort" class="channel-message-provenance channel-message-model" :title="[run.model, run.effort].filter(Boolean).join(' · ')"><bdi v-if="run.model" class="channel-model-id">{{ run.model }}</bdi><span v-if="run.effort" class="channel-model-effort">{{ run.model ? ` · ${run.effort}` : run.effort }}</span></span>
              </div>
              <!-- How this one went, at the right (user 2026-11-21, #6823): state, time, one number (the execution when it
                   started, else the arrangement it was never delivered for), duration. -->
              <div class="channel-message-provenance channel-message-facts"><UPopover v-if="!message.cancelled_turn && run && stop_state(run).note">
                <button type="button" class="channel-source channel-stop-state-button" :aria-label="stop_state(run).label"><UIcon name="i-lucide-circle-stop" />{{ stop_state(run).label }}<UIcon name="i-lucide-info" /></button>
                <template #content><p class="channel-stop-state-detail">{{ stop_state(run).note }}</p></template>
              </UPopover><UBadge v-else size="xs" color="warning" variant="soft" class="channel-source" :icon="message.cancelled_turn ? 'i-lucide-skip-forward' : 'i-lucide-circle-stop'">{{ message.cancelled_turn ? t('已跳过') : stop_state(message.cancelled_execution).label }}</UBadge><time v-if="run" :title="format_datetime(run.created_at * 1000)">{{ short_clock_time(run.created_at * 1000) }}</time><span v-if="run">{{ t('执行 #{value1}', { value1: run.id }) }}</span><span v-else-if="message.cancelled_turn">{{ t('安排 #{value1}', { value1: message.cancelled_turn.display_id || message.cancelled_turn.id }) }}</span><span v-if="run && execution_seconds(run) !== null" class="channel-message-elapsed">{{ t('耗时 {value1}', { value1: format_elapsed(execution_seconds(run)) }) }}</span></div>
            </div>
            <div class="channel-message-text channel-stop-reason" role="status"><span>{{ message.cancelled_turn ? t('本次发言已被跳过或取消，未回答。') : stop_reason_text(message.cancelled_execution.result) || t('本次执行已作废，未回答。') }}</span>
              <UButton v-if="intervention_note(message, true) !== undefined" size="xs" variant="link" :label="t('补记原因')" @click="open_intervention(message, true)" />
            </div>
            <p v-if="intervention_note(message, true)" class="channel-intervention-note">{{ t('介入原因：{reason}', { reason: intervention_note(message, true) }) }}</p>
            <template v-if="run?.late_answer">
              <details v-if="run.late_answer && can_manage" class="channel-receipt" @toggle="load_late_answer(run.id, $event)">
                <summary :aria-label="t('查看 {value1} 未采纳的回答', { value1: bridge.display_name(run.member) })">{{ t('未采纳的回答') }}</summary>
                <div class="channel-message-text channel-late-answer">
                  <template v-if="late_answers.get(run.id)">{{ late_answers.get(run.id).text }}</template>
                  <div v-else-if="late_answers.get(run.id) === null" class="flex min-h-[1lh] items-center" role="status" :aria-label="t('正在读取…')">
                    <USkeleton class="h-3 w-2/3" aria-hidden="true" />
                  </div>
                </div>
              </details>
            </template>
            <LiveClock v-if="run?.notes || run?.steps" v-slot="{ note_map }"><ExecutionNotes :count="run.notes || 0" :steps="run.steps || 0" :run-id="run.id" :read-segments="read_run_segments" :notes="note_map.get(run.id)" :load="() => load_notes(run.id)" :preload="(near) => preload_notes(run.id, near)" /></LiveClock>
          </template></template>
        </UChatMessage>
        <LiveClock v-else-if="message.slot_card && message.queued && message.compact_queue" v-slot="{ now }">
          <ScheduleCard :id="`execution-${message.id}`" icon="i-lucide-clock" plain :expandable="false" :label="t('排队中')"
            :title="t('已等 {value1}', { value1: format_elapsed(Math.max(0, now - Math.floor(message.created_at))) })">
            <template #text><span class="channel-checkin-line">{{ t('{member} 排队中：做完当前这件后接 #{message}', { member: bridge.display_name(message.author), message: message.request_message_id }) }}</span></template>
          </ScheduleCard>
        </LiveClock>
        <!-- Work in progress is a compact card: who and how long, the stage as the main line with the stop key at its end, -->
        <!-- and the notes below as a subordinate thread, folded to the latest note with the count after it. -->
        <div v-else-if="message.slot_card && !message.failure && !message.retry" :id="`execution-${message.id}`" class="channel-working-strip" :class="message.marks?.edge" :data-author="bridge.identities[message.author]?.style">
          <div class="channel-working-head">
            <!-- The same byline as the answered card: name, tags and model at the left; start time and time used at the right. -->
            <div class="channel-message-byline">
              <UAvatar :src="bridge.identities[message.author]?.icon" :text="bridge.identities[message.author]?.initials || '?'" :alt="bridge.display_name(message.author)" size="md" class="channel-avatar" :class="bridge.identities[message.author]?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ bridge.display_name(message.author) }}</strong><UBadge v-for="badge in message.marks?.badges || []" :key="badge.key" size="xs" color="neutral" variant="soft" class="channel-source channel-line-badge" :title="badge.title">{{ badge.label }}</UBadge><UTooltip v-if="message.background" :text="t('后台进行：主持人没有等它，接着在做别的')"><UIcon name="i-lucide-split" class="channel-working-background" role="img" :aria-label="t('后台进行：主持人没有等它')" /></UTooltip></div>
                <span v-if="message.model || message.effort" class="channel-message-provenance channel-message-model" :title="[message.model, message.effort].filter(Boolean).join(' · ')"><bdi v-if="message.model" class="channel-model-id">{{ message.model }}</bdi><span v-if="message.effort" class="channel-model-effort">{{ message.model ? ` · ${message.effort}` : message.effort }}</span></span>
              </div>
              <div class="channel-message-provenance channel-message-facts"><span v-if="message.replaced && !message.attempt" :title="replaced_title(message.replaced)">{{ t('重试') }}</span><time v-if="message.created_at" :title="format_datetime(message.created_at * 1000)">{{ short_clock_time(message.created_at * 1000) }}</time><LiveClock v-slot="{ now }"><span class="channel-message-elapsed">{{ working_elapsed(message, now) }}</span></LiveClock></div>
            </div>
            <UTooltip v-if="can_manage && shows_progress(message) && message.execution_id" :text="t('私聊：查看它正在做什么')"><UButton icon="i-lucide-message-square" class="channel-private-chat-key channel-corner-key" size="xs" variant="ghost" color="neutral" :aria-label="t('私聊 {value1}：查看本次执行过程', { value1: bridge.display_name(message.author) })" @click="open_private_chat(act, message.author, message.execution_id)" /></UTooltip>
          </div>
          <!-- Private chat, as on the answered card: in the hover column outside the strip with a mouse; on touch screens the
               head-row key above takes the right end. The stop key sits at the status line's right end on every screen. -->
          <template v-if="can_manage && shows_progress(message) && message.execution_id">
            <div class="channel-message-actions"><div class="channel-message-stack"><div class="channel-message-toolbar channel-message-corner">
              <UTooltip :text="t('私聊：查看它正在做什么')"><UButton icon="i-lucide-message-square" class="channel-private-chat-key" size="xs" variant="ghost" color="neutral" :aria-label="t('私聊 {value1}：查看本次执行过程', { value1: bridge.display_name(message.author) })" @click="open_private_chat(act, message.author, message.execution_id)" /></UTooltip>
            </div></div></div>
          </template>
          <div class="channel-working-main">
            <LiveClock :message="message" v-slot="{ now, work }"><span v-for="status in [working_status(work, now)]" :key="message.id" class="channel-working-status" :class="{ 'channel-working-warning': status.warning }" role="status" :title="shows_progress(message) ? (message.waiting ? message.text : status.text) : t('此接入方式看不到进度，可在原窗口查看')">
              <span v-if="message.waiting">{{ message.text }}</span>
              <WorkingText v-else-if="status.live" :text="status.text" :seed="message.author" :beat="work.activity_at" :silent="now - (work.activity_at || message.created_at)" dots :muted="!shows_progress(message)" />
              <span v-else>{{ status.text }}</span>
            </span>
            <!-- Phone only: the time used moves here from the head, so both sides of the strip are two lines (user 2026-11-22, #6945). -->
            <span class="channel-message-provenance channel-working-elapsed" :title="message.replaced && !message.attempt ? replaced_title(message.replaced) : undefined">{{ working_elapsed(message, now, { show_replaced: true }) }}</span></LiveClock>
            <span v-if="can_manage" class="channel-working-actions">
                <UTooltip v-if="message.execution_id && !message.detached" :text="message.detach_blocked ? t('主持人正在安排讨论，转到后台会让讨论停住') : t('不等它，转到后台继续执行')">
                  <span class="inline-flex" :tabindex="message.detach_blocked ? 0 : undefined" :title="message.detach_blocked ? t('主持人正在安排讨论，转到后台会让讨论停住') : undefined"><UButton icon="i-lucide-split" variant="solid" color="neutral" class="channel-stop-button channel-retry-button" :disabled="message.detach_blocked" :aria-label="t('不等它')" @click="detach_execution(message)" /></span>
                </UTooltip>
                <!-- In a discussion, stopping the current speaker skips the turn so the next one speaks. -->
                <template v-if="!message.detached && speaking_turn?.expert === message.author && message.discussion_request">
                  <UTooltip :text="t('暂停讨论')"><UButton icon="i-lucide-pause" variant="solid" color="neutral" class="channel-stop-button channel-retry-button" :aria-label="t('暂停讨论，停止 {value1} 本次发言', { value1: bridge.display_name(message.author) })" :loading="is_running('pause_discussion')" @click="act('pause_discussion')" /></UTooltip>
                  <UTooltip :text="t('停止本次发言，轮到下一位')"><UButton variant="solid" color="neutral" class="channel-stop-button" :aria-label="t('停止 {value1} 本次发言，轮到下一位', { value1: bridge.display_name(message.author) })" :loading="is_running('skip_turn')"
                    @click="act('skip_turn')"><span v-if="!is_running('skip_turn')" class="channel-stop-square" /></UButton></UTooltip>
                </template>
                <UTooltip v-else :text="message.execution_id ? t('停止') : t('执行尚未创建，暂不能停止')"><UButton variant="solid" color="neutral" class="channel-stop-button" :disabled="!message.execution_id" :title="!message.execution_id ? t('执行尚未创建，暂不能停止') : undefined" :aria-label="message.execution_id ? t('停止 {value1} 本次执行', { value1: bridge.display_name(message.author) }) : t('执行尚未创建，暂不能停止')"
                  :loading="is_running('change_member') && stopping_member === message.member_id" @click="stop_member(message)"><span v-if="!(is_running('change_member') && stopping_member === message.member_id)" class="channel-stop-square" /></UButton></UTooltip>
            </span>
          </div>
          <LiveClock :message="message" v-slot="{ work }"><ul v-if="work.tools?.length || background_running(message)" class="channel-working-tools" :aria-label="t('工具调用次数')">
            <li v-for="item in work.tools" :key="`${item.phase}:${item.tool}`"><span>{{ tool_label(item) }} ×</span><span class="channel-working-tool-count" role="img" :aria-label="String(item.count)"><FlipDigit v-for="(digit, index) in String(item.count)" :key="String(item.count).length - index" :digit="digit" /></span></li>
            <!-- Background work shows here only as a count; the list itself is in the private chat (user 2026-11-26, #13168). -->
            <!-- Its digits turn like the tool counts beside it, so the line reads as one set (user 2026-11-26, #13175). -->
            <li v-if="background_running(message)" :title="t('后台还有 {value1} 项工作在运行，明细见私聊', { value1: background_running(message) })"><span>{{ t('后台') }} ×</span><span class="channel-working-tool-count" role="img" :aria-label="String(background_running(message))"><FlipDigit v-for="(digit, index) in String(background_running(message))" :key="String(background_running(message)).length - index" :digit="digit" /></span></li>
          </ul></LiveClock>
          <LiveClock :message="message" v-slot="{ work, note_map }"><div v-if="work.last_note" class="channel-working-notes" :class="{ 'is-open': open_working_notes.has(message.execution_id), 'is-single': work.notes === 1 }">
            <template v-if="open_working_notes.has(message.execution_id)"><p v-for="note in (note_map.get(message.execution_id) || []).slice(0, work.notes - 1)" :key="note.seq">{{ note.text }}</p></template>
            <p class="channel-working-latest" @click="work.notes <= 1 || open_working_notes.has(message.execution_id) || toggle_working_notes(message.execution_id)">
              <span class="channel-working-latest-text">{{ work.last_note }}</span>
              <button v-if="work.notes > 1" type="button" class="channel-working-count" :aria-expanded="open_working_notes.has(message.execution_id)" :aria-label="open_working_notes.has(message.execution_id) ? t('收起过程说明') : t('展开全部 {value1} 段过程说明', { value1: work.notes })" @click.stop="toggle_working_notes(message.execution_id)">{{ t('{value1} 段', { value1: work.notes }) }}<UIcon name="i-lucide-chevron-down" /></button>
            </p>
          </div></LiveClock>
        </div>
        <!-- Waiting to redeliver keeps the full card: the reason and its buttons do not fit one line. -->
        <UChatMessage v-else-if="message.slot_card && !message.failure" :id="`execution-${message.id}`" :data-author="bridge.identities[message.author]?.style" role="assistant" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body>
            <div class="channel-message-byline">
              <UAvatar :src="bridge.identities[message.author]?.icon" :text="bridge.identities[message.author]?.initials || '?'" :alt="bridge.display_name(message.author)" size="md" class="channel-avatar" :class="bridge.identities[message.author]?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ bridge.display_name(message.author) }}</strong></div>
              </div>
              <div class="channel-message-provenance channel-message-facts"><time v-if="message.created_at" :title="format_datetime(message.created_at * 1000)">{{ short_clock_time(message.created_at * 1000) }}</time><LiveClock v-slot="{ now }"><span class="channel-message-elapsed">{{ message.waiting ? t('手动启动{value1}', { value1: message.created_at ? t(' · 已等 {value1}', { value1: format_elapsed(Math.max(0, now - message.created_at)) }) : '' }) : t('已用 {value1}', { value1: format_elapsed(Math.max(0, now - message.created_at)) }) }}</span></LiveClock></div>
            </div>
            <div class="channel-working-row">
              <LiveClock :message="message" v-slot="{ now, work }"><div v-for="status in [working_status(work, now)]" :key="message.id" class="channel-message-text" :class="{ 'channel-working-warning': status.warning }" role="status" :aria-label="`${bridge.display_name(message.author)} ${status.text}`" :title="shows_progress(message) ? undefined : t('此接入方式看不到进度，可在原窗口查看')">
                <span v-if="message.waiting">{{ message.text }}</span>
                <WorkingText v-else-if="status.live" :text="status.text" :seed="message.author" :beat="work.activity_at" :silent="now - (work.activity_at || message.created_at)" dots :muted="!shows_progress(message)" />
                <span v-else>{{ status.text }}</span>
              </div></LiveClock>
            </div>
            <template v-if="message.retry">
              <p class="channel-message-text channel-failure-reason is-warning">{{ message.retry.reason }}</p>
              <div class="channel-failure-actions">
                <LiveClock v-slot="{ now }"><span class="channel-message-provenance">{{ t('{value1}（第 {value2}/{value3} 次）', { value1: message.retry.retry_at > now ? t('{value1} 秒后自动重试', { value1: message.retry.retry_at - now }) : t('正在重试'), value2: message.retry.attempt, value3: MAX_DELIVERY_RETRIES }) }}</span></LiveClock>
                <template v-if="can_manage">
                  <UButton :label="t('立即重试')" icon="i-lucide-rotate-ccw" size="sm" variant="soft" color="primary" :aria-label="t('立即重试 {value1} 的任务', { value1: bridge.display_name(message.author) })"
                    @click="act('retry_delivery', { execution_id: message.execution_id, action: 'retry_now' })" />
                  <UButton :label="t('停止')" icon="i-lucide-circle-stop" size="sm" variant="soft" color="error" :aria-label="t('停止自动重试 {value1} 的任务', { value1: bridge.display_name(message.author) })"
                    @click="act('retry_delivery', { execution_id: message.execution_id, action: 'retry_stop' })" />
                </template>
              </div>
            </template>
            <!-- The same row the answer keeps folded after its result: open while working. -->
            <LiveClock :message="message" v-slot="{ work, note_map }"><ExecutionNotes v-if="work.last_note" live :count="work.notes" :notes="note_map.get(message.execution_id)?.length >= work.notes ? note_map.get(message.execution_id) : [{ seq: work.notes, text: work.last_note }]" /></LiveClock>
          </template>
        </UChatMessage>
        <section v-else-if="message.failure" :id="message.id" class="channel-message channel-failed-execution" :class="message.marks?.edge" :data-author="bridge.identities[message.author]?.style" :aria-label="`${bridge.display_name(message.author)} ${message.undeliverable ? t('无法投递') : t('执行失败')}`">
          <div class="channel-message-byline">
            <UAvatar :src="bridge.identities[message.author]?.icon" :text="bridge.identities[message.author]?.initials || '?'" :alt="bridge.display_name(message.author)" size="md" class="channel-avatar" :class="bridge.identities[message.author]?.style" />
            <div class="channel-message-meta">
              <div class="channel-message-author"><strong>{{ bridge.display_name(message.author) }}</strong><UBadge v-for="badge in message.marks?.badges || []" :key="badge.key" size="xs" color="neutral" variant="soft" class="channel-source channel-line-badge" :title="badge.title">{{ badge.label }}</UBadge></div>
              <span v-if="message.failure.model || message.failure.effort" class="channel-message-provenance channel-message-model" :title="[message.failure.model, message.failure.effort].filter(Boolean).join(' · ')"><bdi v-if="message.failure.model" class="channel-model-id">{{ message.failure.model }}</bdi><span v-if="message.failure.effort" class="channel-model-effort">{{ message.failure.model ? ` · ${message.failure.effort}` : message.failure.effort }}</span></span>
            </div>
            <div v-for="at in [message.slot_card ? message.created_at * 1000 : message.created_at]" :key="message.id" class="channel-message-provenance channel-message-facts"><UBadge :label="message.undeliverable ? t('无法投递') : t('执行失败')" color="error" variant="soft" size="xs" /><time :title="format_datetime(at)">{{ short_clock_time(at) }}</time><span v-if="message.failure.id">{{ t('执行 #{value1}', { value1: message.failure.id }) }}</span></div>
          </div>
          <!-- Same row as the working card it replaced: retry takes the stop button's place. -->
          <div class="channel-working-row">
            <p class="channel-message-text channel-failure-reason">{{ message.failure.result || t('执行失败，未提供原因') }}</p>
            <div v-if="can_retry(message.failure)" class="channel-working-actions">
              <UTooltip :text="t('重试')"><UButton icon="i-lucide-rotate-cw" variant="solid" color="neutral" class="channel-stop-button channel-retry-button" :aria-label="t('把执行 #{value1} 的请求重新派给 {value2}', { value1: message.failure.id, value2: bridge.display_name(message.author) })"
                :loading="is_running('retry_delivery')" @click="act('retry_delivery', { execution_id: message.failure.id, action: 'retry' })" /></UTooltip>
            </div>
          </div>
          <!-- A retried or auto-woken failure stays in place; the new run's own card follows it under the same message. The note sits under
               the reason, full width, so a long reason is not squeezed into half the card beside it. -->
          <p v-if="message.failure.retried || message.failure.followed" class="channel-message-provenance channel-retried-note"><UIcon name="i-lucide-corner-down-right" />{{ message.failure.retried ? t('已重试，新的执行接在下方') : t('已自动唤醒处理，新的执行接在下方') }}</p>
          <p v-if="failure_advice(message.failure)" class="channel-message-text">{{ failure_advice(message.failure) }}</p>
          <LiveClock v-if="message.failure.notes || message.failure.steps || message.failure.elapsed_seconds != null" v-slot="{ note_map }">
            <ExecutionNotes :count="message.failure.notes || 0" :steps="message.failure.steps || 0" :run-id="message.failure.id" :read-segments="read_run_segments" :notes="note_map.get(message.failure.id)" :load="() => load_notes(message.failure.id)" :preload="(near) => preload_notes(message.failure.id, near)">
              <template v-if="message.failure.elapsed_seconds != null">
                <span v-if="message.failure.notes || message.failure.steps" class="channel-run-separator"> · </span>
                <ExecutionDetails v-if="message.failure.id" :run-id="message.failure.id" :read-segments="read_run_segments" :elapsed="message.failure.elapsed_seconds" :started-at="message.failure.created_at" :label="t('耗时 {value1}', { value1: format_elapsed(message.failure.elapsed_seconds) })" class="channel-run-elapsed" />
                <span v-else class="channel-message-elapsed channel-run-elapsed">{{ t('耗时 {value1}', { value1: format_elapsed(message.failure.elapsed_seconds) }) }}</span>
              </template>
            </ExecutionNotes>
          </LiveClock>
          <ExecutionDenials v-if="message.failure.denials?.length" :denials="message.failure.denials" />
        </section>
        <div v-else-if="message.withdrawn" :id="String(message.id)" :data-message-id="message.id" class="channel-withdrawn" :data-author="bridge.identities[message.author]?.style">
          <div class="channel-withdrawn-head">
            <UIcon :name="message.withdrawn === 'retracted' ? 'i-lucide-undo-2' : 'i-lucide-history'" class="channel-withdrawn-icon" />
            <span v-if="message.withdrawn === 'retracted'">{{ t('{value1} 撤回了一条消息', { value1: bridge.display_name(message.author) }) }}</span>
            <template v-else>
              <span>{{ t('已回退 {value1} 条记录', { value1: run_count(drawn_rewinds.runs.get(message.id), message.id) }) }}</span>
              <UButton :label="expanded_rewinds.has(drawn_rewinds.runs.get(message.id)?.at(-1).id) ? t('收起') : t('展开')" :trailing-icon="expanded_rewinds.has(drawn_rewinds.runs.get(message.id)?.at(-1).id) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" size="xs" variant="link" color="neutral" class="channel-withdrawn-toggle" :aria-expanded="expanded_rewinds.has(drawn_rewinds.runs.get(message.id)?.at(-1).id)" :aria-label="expanded_rewinds.has(drawn_rewinds.runs.get(message.id)?.at(-1).id) ? t('收起从 #{value1} 起已回退的记录', { value1: message.id }) : t('展开从 #{value1} 起已回退的记录', { value1: message.id })" @click="toggle_rewound(drawn_rewinds.runs.get(message.id).at(-1).id)" />
            </template>
            <UButton v-if="intervention_note(message) !== undefined" size="xs" variant="link" :label="t('补记原因')" @click="open_intervention(message)" />
          </div>
          <p v-if="intervention_note(message)" class="channel-intervention-note">{{ t('介入原因：{reason}', { reason: intervention_note(message) }) }}</p>
          <ul v-if="message.withdrawn === 'rewound' && expanded_rewinds.has(drawn_rewinds.runs.get(message.id)?.at(-1).id)" class="channel-withdrawn-list">
            <li v-for="item in drawn_rewinds.runs.get(message.id)" :key="item.id" :data-message-id="item.id">
              <strong>{{ bridge.display_name(item.author) }}</strong><span class="channel-withdrawn-text" :title="item.text">{{ item.text }}</span>
              <div class="flex items-center gap-2">
                <UButton :label="`#${item.id}`" size="xs" variant="link" color="neutral" :aria-label="t('查看已回退的原文 #{value1}', { value1: item.id })" :aria-expanded="opened_folded.has(item.id)" @click="toggle_folded(item.id)" />
                <UButton v-if="item.id !== message.id && intervention_note(item) !== undefined" size="xs" variant="link" :label="t('补记原因')" @click="open_intervention(item)" />
              </div>
              <p v-if="item.id !== message.id && intervention_note(item)" class="channel-intervention-note channel-withdrawn-full">{{ t('介入原因：{reason}', { reason: intervention_note(item) }) }}</p>
              <div v-if="opened_folded.has(item.id)" class="markdown-body channel-withdrawn-full" v-html="bridge.render_room_markdown(item.text)"></div>
            </li>
          </ul>
        </div>
        <template v-else>
        <!-- Each card keeps its own render cache and reads only its card object; a room refresh re-renders only the cards whose inputs changed. -->
        <template v-for="card in [cached_card(message)]" :key="message.id">
        <MemoBlock :deps="card.deps">
        <UChatMessage :id="String(message.id)" :data-message-id="message.id" :data-author="message.relay_room ? 'relay' : message_identity(message)?.style" tabindex="-1" @pointerenter="card.armed || arm_card(message.id, $event)" :role="!message.relay_room && message.author === '用户' ? 'user' : 'assistant'" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message" :class="[card.line.edge, { 'channel-interjection': message.interjection_parent_id, 'channel-relay-message': message.relay_room }]" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body>
            <div class="channel-message-byline">
              <UAvatar :src="message_identity(message)?.icon" :icon="message.relay_room && !message_identity(message)?.icon ? 'i-lucide-link' : undefined" :text="message_identity(message)?.initials || '?'" :alt="message_name(message)" size="md" class="channel-avatar" :class="message_identity(message)?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ message_name(message) }}</strong><UBadge v-if="message.external?.owner" size="xs" color="neutral" variant="soft" class="channel-source channel-window-mark" :title="t('你绑定的账号在群里的发言')">{{ t('房主') }}</UBadge><UBadge v-else-if="is_group_window && !message.external && !message.relay_room && message.author === '用户'" size="xs" color="neutral" variant="soft" class="channel-source channel-window-mark" :title="t('房主直接在网页下达的指令，不是群聊发言')">{{ t('房主指令') }}</UBadge><UBadge v-if="message.silent && !card.channel_out" size="xs" color="neutral" variant="soft" class="channel-source channel-window-mark" :title="t('这条回答没有经两步发送，只留在这里，没有发到群里')">{{ t('未发往群') }}</UBadge><UBadge v-if="card.channel_out" size="xs" color="neutral" variant="soft" class="channel-source channel-window-mark" :title="card.channel_out_title">{{ card.channel_out }}</UBadge><UBadge v-if="card.scheduled_duty" size="xs" color="neutral" variant="soft" class="channel-source" :title="t('职责：{text}', { text: card.scheduled_duty })">{{ t('定时汇报') }}</UBadge><UBadge v-if="message.interjection_parent_id && !message.interjection_restarted" size="xs" color="neutral" variant="soft" class="channel-source">{{ interjection_label(message) }}</UBadge><span class="channel-message-round">{{ card.round_label }}</span><UBadge v-for="badge in card.line.badges.filter((item) => !item.goes)" :key="badge.key" size="xs" color="neutral" variant="soft" class="channel-source channel-line-badge" :title="badge.title">{{ badge.label }}</UBadge><UBadge v-if="!QUIET_SOURCES.has(message.source)" size="xs" color="neutral" variant="soft" class="channel-source">{{ bridge.sources[message.source] }}</UBadge><UBadge v-if="message.kind === 'receipt'" size="xs" color="neutral" variant="soft" class="channel-source">{{ t('运行回执') }}</UBadge><UBadge v-if="message.proactive" size="xs" color="neutral" variant="soft" class="channel-source" :title="t('成员在自己的窗口里应用户要求主动发言，不是在回答房间的请求')">{{ t('主动发言') }}</UBadge><UBadge v-if="message.observation" size="xs" color="neutral" variant="soft" class="channel-source" :title="t('旁观席成员的意见：它只读审视决策与改动，不派活')">{{ t('旁观意见') }}</UBadge><UBadge v-if="message.relay_room" :disabled="message.relay_title == null" as="button" type="button" size="xs" color="neutral" variant="soft" class="channel-source channel-relay-source" :title="t('另一房间的主持人经房主凭据在本房间发言；点击打开该房间')" @click="message.relay_title !== null && act('room', message.relay_room)">{{ relay_label(message) }}</UBadge><UBadge v-if="message.relay_room && is_group_window" size="xs" color="neutral" variant="soft" class="channel-source" :title="message.relay?.speak ? t('上级窗口要求 MOSS 把回答发到群里') : t('只办事并回报上级窗口，回答不发到群里')">{{ relay_mode(message.relay?.speak) }}</UBadge><UBadge v-if="message.submitted_by && message.submitted_by !== message.author && !(message.source === 'proxy' && message.submitted_by === '用户') && !message.author?.startsWith('guest:')" size="xs" color="neutral" variant="soft" class="channel-source">{{ t('{value1} 代发', { value1: bridge.display_name(message.submitted_by) }) }}</UBadge><UBadge v-if="message.source === 'auto'" size="xs" color="neutral" variant="soft" class="channel-source" :title="t('成员结束时没有提交回答，本机服务把它最后一段回复收录为本次回答')">{{ t('自动收录') }}</UBadge><UBadge v-for="badge in card.line.badges.filter((item) => item.goes)" :key="badge.key" size="xs" color="neutral" variant="soft" class="channel-source channel-line-badge" :title="badge.title">{{ badge.label }}</UBadge><UBadge v-if="card.waits" size="xs" color="neutral" variant="soft" class="channel-source" :title="card.speaking_expert ? t('{value1} 说完后交给主持人处理', { value1: bridge.display_name(card.speaking_expert) }) : t('等待主持人处理')">{{ t('待主持人处理') }}</UBadge></div>
                <span v-if="card.model || card.effort" class="channel-message-provenance channel-message-model" :title="[card.model, card.effort].filter(Boolean).join(' · ')"><bdi v-if="card.model" class="channel-model-id">{{ card.model }}</bdi><span v-if="card.effort" class="channel-model-effort">{{ card.model ? ` · ${card.effort}` : card.effort }}</span></span>
              </div>
              <div class="channel-message-provenance channel-message-facts"><RequestStatus v-if="card.badges?.length" :badges="card.badges" @locate="(id) => locate({ id })" /><time :title="format_datetime(message.created_at)">{{ short_clock_time(message.created_at) }}</time><UButton :label="`#${message.id}`" color="neutral" variant="link" size="xs" :aria-label="t('查看原文 #{value1}', { value1: message.id })" class="channel-message-id" @click="emit('detail', message.id)" /></div>
            </div>
            <UButton v-if="message.reply_to" :label="t('回复 #{value1}', { value1: message.reply_to })" icon="i-lucide-corner-up-left" variant="link" color="neutral" size="xs" class="channel-message-reference" :aria-label="t('回复 #{value1} 查看原文', { value1: message.reply_to })" @click="emit('detail', message.reply_to)" />
            <details v-if="message.kind === 'receipt'" class="channel-receipt">
              <summary :aria-label="t('查看运行回执 #{value1}', { value1: message.id })">{{ t('运行回执详情') }}</summary>
              <div class="channel-message-text markdown-body" v-html="message.rendered_text"></div>
            </details>
            <form v-else-if="card.editing" class="channel-edit" :aria-label="t('编辑消息 #{value1}', { value1: message.id })" @submit.prevent="submit_edit">
              <textarea v-model="editing.text" rows="3" :maxlength="bridge.max_message_length" :aria-label="t('编辑后的消息')" @keydown.esc.prevent="cancel_edit" @keydown.enter.ctrl.prevent="submit_edit" @keydown.enter.meta.prevent="submit_edit"></textarea>
              <p class="channel-edit-note" :class="{ 'is-error': card.editing_error }" role="status">{{ card.editing_error || (card.editing_plan ? rewind_summary(card.editing_plan, editing.restore_files) : t('正在读取回退范围…')) }}</p>
              <label v-if="card.editing_plan?.execution_ids?.length" class="channel-edit-note">
                <input v-model="editing.restore_files" type="checkbox" :disabled="card.editing_pending">
                {{ t('同时还原被回退执行修改的文件') }}
              </label>
              <div class="channel-edit-actions">
                <UButton :label="t('取消')" size="xs" variant="ghost" color="neutral" aria-expanded="true" @click="cancel_edit" />
                <UButton type="submit" :label="t('回退并发送')" size="xs" color="primary" :disabled="!card.editing_plan" :loading="card.editing_pending" />
              </div>
            </form>
            <QuestionAnswerCard v-else-if="message.question_answer" :answer="message.question_answer" />
            <MediaRequestCard v-else-if="message.media_request" embedded :request="message.media_request"
              :prompt="message.text" :items="media_message_items(message)" :load-source="bridge.open_attachment_url"
              :references="media_published_references.get(message.submission_id) || []"
              @open="open_media_item" @revealed="(index) => release_media_reveal(media_message_items(message)[index])"
              @stage-error="({ index }) => release_media_reveal(media_message_items(message)[index])"
              @open-reference="open_media_reference" />
            <div v-else class="channel-answer" :class="card.expanded ? 'answer-expanded' : 'answer-folded'">
              <MessageVisualBody v-if="card.visuals?.length" :markup="card.body_html" :blocks="card.visuals" :message="message" />
              <div v-else :id="`channel-answer-${message.id}`" class="channel-message-text markdown-body" v-html="card.body_html"></div>
              <button v-for="mark in card.marks" :key="mark.id" type="button" class="excerpt-mark" :style="{ left: `${mark.left}px`, top: `${mark.top}px` }" :title="t('注释 {value1}：点击修改批注', { value1: mark.number })" :aria-label="t('修改注释 {value1} 的批注', { value1: mark.number })" @click="open_mark(mark.id)">{{ mark.number }}</button>
              <UButton v-if="card.preview.truncated" :label="card.expanded ? t('收起') : t('展开全文')" :trailing-icon="card.expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" variant="link" color="neutral" size="xs" class="channel-answer-toggle" :aria-label="`${card.expanded ? t('收起回答') : t('展开完整回答')} #${message.id}`" :aria-expanded="card.expanded" :aria-controls="`channel-answer-${message.id}`" @click="toggle_answer(message, $event)" />
            </div>
            <div v-if="message.summary" class="channel-answer-summary"><small>{{ t('回答摘要') }}<span v-if="message.summary_by && message.summary_by !== message.author"> {{ t('· {value1} 整理', { value1: bridge.display_name(message.summary_by) }) }}</span></small><div class="channel-message-text markdown-body" v-html="message.rendered_summary"></div></div>
            <!-- What the reader takes away (summary, attachments, delivered files), then the run's record as labelled rows:
                 notes and steps, changed files, what ended it, refused operations (user 2026-11-21, #6448). -->
            <div v-if="!message.media_request && card.attachments?.length" v-html="bridge.attachment_markup(card.attachments)"></div>
            <AnswerFiles v-if="!is_share" :staged-only="!card.execution_started_at" :message="message" :room-id="current_room_id" :started-at="card.execution_started_at" :finished-at="card.execution_finished_at" :delivered-files="card.delivered_files" :attachments="card.attachments || []" />
            <AnswerSites :message="message" :room-id="current_room_id" :execution-id="message.execution_id || 0" />
            <!-- How long it took sits with the run's other costs at the foot, not in the head (Fable #17111): on a phone the head's
                 second row then has room for the whole model name. -->
            <!-- The dispatch rating's 👍👎 end the process line rather than take a row of their own (#17214). -->
            <div v-if="card.notes_count || card.steps || card.elapsed !== null" class="channel-run-foot">
              <LiveClock v-slot="{ note_map }">
                <ExecutionNotes :count="card.notes_count || 0" :steps="card.steps || 0" :run-id="card.execution_id" :read-segments="read_run_segments" :notes="note_map.get(card.execution_id)" :load="() => load_notes(card.execution_id)" :preload="(near) => preload_notes(card.execution_id, near)">
                  <template v-if="card.usage"><span v-if="card.notes_count || card.steps" class="channel-run-separator"> · </span><TokenUsage :usage="JSON.parse(card.usage)" :title="t('本轮用量')" compact /></template>
                  <template v-if="card.elapsed !== null">
                    <span v-if="card.notes_count || card.steps || card.usage" class="channel-run-separator"> · </span>
                    <ExecutionDetails v-if="card.execution_id || message.execution_id" :run-id="card.execution_id || message.execution_id" :read-segments="read_run_segments" :elapsed="card.elapsed" :started-at="card.execution_started_at || Date.parse(message.created_at) / 1000 - card.elapsed" :label="t('耗时 {value1}', { value1: format_elapsed(card.elapsed) })" class="channel-run-elapsed" />
                    <span v-else class="channel-message-elapsed channel-run-elapsed">{{ t('耗时 {value1}', { value1: format_elapsed(card.elapsed) }) }}</span>
                  </template>
                </ExecutionNotes>
              </LiveClock>
              <DispatchFeedback v-if="card.rate_dispatch" :message="message" />
            </div>
            <div v-for="{ report, completed, failed } in card.report_rows" :key="report.id" class="channel-execution-report" role="group" :aria-label="t('执行报告 #{value1}', { value1: report.id })">
              <div v-if="report.change_count || report.tallying" class="channel-answer-summary channel-execution-files">
                <small>{{ t('文件改动') }}</small>
                <div class="channel-message-text">
                  <ExecutionChanges v-if="report.change_count" :report="report" :room-id="current_room_id" @reissue="reissue_proposal(report, $event)" />
                  <p v-else class="channel-execution-tallying" role="status"><UIcon name="i-lucide-loader" class="animate-spin" />{{ t('正在统计文件改动…') }}</p>
                </div>
              </div>
              <div v-if="report.status !== 'completed' && (report.result || failed)" class="channel-answer-summary">
                <small>{{ report.label }}</small>
                <div class="channel-message-text">
                  <p v-if="report.result">{{ report.result }}</p>
                  <UButton v-if="failed" :label="t('重发')" icon="i-lucide-rotate-ccw" size="xs" variant="soft" color="neutral" :aria-label="t('把执行 #{value1} 的原消息填回输入框重发', { value1: report.id })" @click="resend_failed(report)" />
                </div>
              </div>
              <div v-if="report.no_finding" class="channel-answer-summary">
                <small>{{ t('旁观') }}</small>
                <div class="channel-message-text"><p>{{ t('{name} 已看，无发现', { name: bridge.display_name(report.member) }) }}</p></div>
              </div>
              <ExecutionDenials v-if="report.denials?.length" :denials="report.denials" :folded="completed" />
            </div>
            <!-- Without a process line the tokens take a labelled row of their own, left-aligned like the rows above (#16077). -->
            <div v-if="card.usage && !card.notes_count && !card.steps && card.elapsed === null" class="channel-answer-summary">
              <small>{{ t("用量") }}</small>
              <div class="channel-message-text"><TokenUsage :usage="JSON.parse(card.usage)" :title="t('本轮用量')" compact /></div>
            </div>
            <DispatchFeedback v-if="card.rate_dispatch && !card.notes_count && !card.steps && card.elapsed === null" :message="message" />
            <p v-if="card.intervention_note" class="channel-intervention-note">{{ t('介入原因：{reason}', { reason: card.intervention_note }) }}</p>
            <div v-if="card.rate_dispatch && message.experience" class="channel-answer-summary channel-dispatch-basis">
              <small>{{ t("派活依据") }}</small>
              <div class="channel-message-text">
                <button type="button" class="channel-dispatch-basis-text" :title="message.experience.text" @click="open_experience(message.experience.id)">{{ message.experience.text }}</button>
                <UButton variant="link" size="xs" color="neutral" :label="t('这条不对')" @click="open_experience(message.experience.id, true)" />
              </div>
            </div>
            <div v-for="intent in card.experience_intent ? [card.experience_intent] : []" :key="intent.id" class="channel-answer-summary channel-intent-line" role="group" :aria-label="t('主持人的意图')">
              <small>{{ intent.kind === "workflow" ? t("想存成工作流") : t("想记下") }}</small>
              <div class="channel-message-text">
                <template v-if="intent.admission">
                  <span v-if="intent.status === 'checking'" class="channel-intent-text" role="status"><UIcon name="i-lucide-loader" class="animate-spin" />{{ experience_status(intent.status) }}</span>
                  <button v-else type="button" class="channel-intent-text channel-dispatch-basis-text" @click="open_experience(intent.decided_at ? intent.entry_id : intent.admission.id)">
                    {{ t("{status} · {text}", { status: experience_status(intent.status), text: intent.text }) }}
                  </button>
                </template>
                <template v-else-if="intent.stage === 'intent' && intent.status === 'working'">
                  <span class="channel-intent-text"><UIcon name="i-lucide-loader" class="animate-spin" />{{ t("后台处理中…") }}</span>
                </template>
                <template v-else-if="intent.stage === 'intent' && intent.status === 'failed'">
                  <span class="channel-intent-text">{{ t("没做成") }}</span>
                  <UButton size="xs" variant="soft" :label="t('重试')" :disabled="intent_busy[intent.id]" @click="answer_intent(intent, 'go')" />
                  <UButton size="xs" color="neutral" variant="ghost" :label="t('不用')" :disabled="intent_busy[intent.id]" @click="answer_intent(intent, 'dismiss')" />
                </template>
                <template v-else-if="intent.stage === 'intent'">
                  <span class="channel-intent-text" :title="intent.text">{{ intent.text }}</span>
                  <UButton size="xs" variant="soft" :label="intent.kind === 'workflow' && intent.complete ? t('采纳') : t('去做')" :disabled="intent_busy[intent.id]" @click="answer_intent(intent, intent.kind === 'workflow' && intent.complete ? 'accept' : 'go')" />
                  <UButton size="xs" color="neutral" variant="ghost" :label="t('不用')" :disabled="intent_busy[intent.id]" @click="answer_intent(intent, 'dismiss')" />
                </template>
                <button v-else-if="intent.decided_at" type="button" class="channel-intent-text channel-dispatch-basis-text" :title="intent.text" @click="intent.entry_id && open_experience(intent.entry_id)">
                  <UIcon name="i-lucide-check" class="channel-intent-done" />{{ t("已采纳：{text}", { text: intent.text }) }}
                </button>
                <button v-else type="button" class="channel-intent-text channel-dispatch-basis-text" @click="open_experience(intent.id)">
                  <UIcon name="i-lucide-check" class="channel-intent-done" />{{ intent.kind === "workflow" ? t("已生成一份工作流草稿 · 去确认") : t("已生成一条经验建议 · 去确认") }}
                </button>
              </div>
            </div>
            <div v-if="card.recommendation" class="channel-recommendation" :class="`is-${card.recommendation.status}`" :aria-label="t('智能调度推荐')" aria-live="polite">
              <template v-for="item in [card.recommendation]" :key="item.message_id">
                <UIcon name="i-lucide-zap" class="channel-recommendation-icon" />
                <span v-if="item.status === 'open'">{{ t('智能调度建议让') }} <strong>{{ bridge.display_name(item.member) }}</strong> {{ t('回答') }}<small :title="t('{value1}，置信度 {value2}', { value1: item.label, value2: Number(item.confidence).toFixed(2) })">{{ t('置信度 {value1} · {value2} 秒', { value1: Number(item.confidence).toFixed(2), value2: item.remaining }) }}</small></span>
                <span v-else-if="item.status === 'waiting'">{{ t('智能调度：主持人答完后请 {value1} 回答', { value1: bridge.display_name(item.member) }) }}</span>
                <span v-else>{{ t('智能调度：{value1}', { value1: item.mode === 'interrupt' ? t('已打断主持人，改由 {value1} 回答', { value1: bridge.display_name(item.member) }) : t('已请 {value1} 回答', { value1: bridge.display_name(item.member) }) }) }}</span>
                <template v-if="item.can_adopt">
                  <UButton v-if="!card.adopting" :label="t('采纳')" icon="i-lucide-check" size="xs" variant="soft" color="primary" :aria-label="t('采纳建议，请 {value1} 回答 #{value2}', { value1: bridge.display_name(item.member), value2: item.message_id })" @click="item.host_busy ? adopting = item.message_id : adopt(item.message_id, 'after')" />
                  <template v-else>
                    <UButton :label="t('打断主持人，改由 {value1} 回答', { value1: bridge.display_name(item.member) })" size="xs" variant="soft" color="warning" @click="adopt(item.message_id, 'interrupt')" />
                    <UButton :label="t('主持人答完后再请 {value1}', { value1: bridge.display_name(item.member) })" size="xs" variant="soft" color="neutral" @click="adopt(item.message_id, 'after')" />
                    <UButton icon="i-lucide-x" :aria-label="t('取消采纳')" size="xs" variant="ghost" color="neutral" @click="adopting = 0" />
                  </template>
                </template>
              </template>
            </div>
            <div v-if="card.scheduled_duty" class="channel-proactive-mute is-done"><UIcon name="i-lucide-alarm-clock" /><span :title="card.scheduled_duty">{{ t("定时汇报 · {text}", { text: card.scheduled_duty }) }}</span></div>
            <div v-if="card.experience_outputs.length && (card.scheduled_duty || message.author !== '用户')" class="channel-answer-summary channel-review-outputs">
              <small>{{ t("本次产出") }}</small>
              <ul class="channel-message-text">
                <li v-for="item in card.experience_outputs" :key="item.id">
                  <button type="button" class="channel-review-row" @click="open_experience(item.decided_at ? item.entry_id || item.id : item.admission?.id || item.id)">
                    <UIcon :name="item.kind === 'workflow' ? 'i-lucide-workflow' : item.kind === 'room_strategy' ? 'i-lucide-door-open' : 'i-lucide-lightbulb'" class="channel-review-kind" :class="item.kind === 'workflow' ? 'is-workflow' : 'is-rule'" />
                    <span class="channel-intent-text" :title="item.text">{{ item.text }}</span>
                    <span class="channel-review-status" :class="`is-${item.status || 'pending'}`">{{ experience_status(item.status) }}</span>
                    <UIcon name="i-lucide-chevron-right" class="channel-review-arrow" />
                  </button>
                </li>
              </ul>
            </div>
            <div v-if="card.mute === 'done'" class="channel-proactive-mute is-done"><UIcon name="i-lucide-bell-off" /><span>{{ t("已记下，同类提醒不再告诉你") }}</span></div>
            <form v-else-if="card.mute === 'open' || card.mute === 'sending'" class="channel-proactive-mute is-open" @submit.prevent="send_mute(message)">
              <UInput v-model="mute_reason" size="sm" autofocus :maxlength="200" :placeholder="t('为什么不用告诉你？一句话即可')" :aria-label="t('不用告诉你的原因')" :disabled="card.mute === 'sending'" @keydown.esc.prevent="mute_open = 0" />
              <UButton type="submit" size="sm" :label="t('确定')" :loading="card.mute === 'sending'" />
              <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" :disabled="card.mute === 'sending'" @click="mute_open = 0" />
            </form>
            <div v-else-if="card.mute" class="channel-proactive-mute"><UButton icon="i-lucide-bell-off" :label="t('这条不用告诉我')" size="xs" color="neutral" variant="link" @click="open_mute(message)" /></div>
            <!-- Inside its own card: between two cards it read as belonging to the next one. -->
            <div v-if="card.locate" class="channel-locate"><UButton :label="t('在原文中定位')" icon="i-lucide-locate" size="xs" color="neutral" variant="link" @click="locate(message)" /></div>
          </template>
          <template #header><div class="channel-message-actions"><div class="channel-message-stack"><div class="channel-message-toolbar">
            <!-- Private chat joins the toolbar group at the end opposite "…": the bottom of the column with a mouse, the left end on touch screens. -->
            <component v-if="card.private_chat" :is="card.armed ? UTooltip : BareSlot" disable-hoverable-content :ui="KEY_TIP_UI" :text="t('私聊：查看这次执行的过程')"><UButton icon="i-lucide-message-square" class="channel-private-chat-key" size="xs" color="neutral" variant="ghost" :aria-label="t('查看 #{value1} 的执行过程', { value1: message.id })" @click="open_private_chat(act, message.author, card.execution_id)" /></component>
            <component :is="card.armed ? UTooltip : BareSlot" disable-hoverable-content :ui="KEY_TIP_UI" v-if="!card.private_chat && !card.can_take_back && !is_share" :text="t('回复')"><UButton icon="i-lucide-corner-up-left" size="xs" color="neutral" variant="ghost" :aria-label="t('回复 #{value1}', { value1: message.id })" @click="reply_to(message)" /></component>
            <component :is="card.armed ? UTooltip : BareSlot" disable-hoverable-content :ui="KEY_TIP_UI" v-if="card.can_retract && !card.editing" :text="t('撤回')"><UButton icon="i-lucide-undo-2" size="xs" color="neutral" variant="ghost" :aria-label="t('撤回 #{value1}', { value1: message.id })" @click="retract(message.id)" :loading="card.retracting" /></component>
            <component :is="card.armed ? UTooltip : BareSlot" disable-hoverable-content :ui="KEY_TIP_UI" v-if="card.can_take_back && !card.editing" :text="t('编辑')"><UButton icon="i-lucide-pencil" size="xs" color="neutral" variant="ghost" :aria-label="t('编辑 #{value1}，回退到它之前重新发送', { value1: message.id })" aria-expanded="false" @click="start_edit(message)" /></component>
            <component :is="card.armed ? UTooltip : BareSlot" disable-hoverable-content :ui="KEY_TIP_UI" v-if="!card.narrow && speech_ready && !is_share && message.kind !== 'receipt' && !card.editing" :text="card.reading ? t('停止朗读') : t('朗读')"><UButton :icon="card.reading ? 'i-lucide-square' : 'i-lucide-volume-2'" size="xs" color="neutral" variant="ghost" :aria-label="card.reading ? t('停止朗读') : t('从 #{value1} 开始朗读', { value1: message.id })" @click="card.reading ? reader.stop() : reader.start(message.id)" /></component>
            <UDropdownMenu v-if="card.armed" :open="card.menu_open" :items="card.actions" :content="{ align: 'start', sideOffset: 5 }" :ui="{ content: 'channel-menu' }" @update:open="(open) => menu_open_id = open ? message.id : 0"><UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('消息 #{value1} 的更多操作', { value1: message.id })" /></UDropdownMenu>
            <UButton v-else icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('消息 #{value1} 的更多操作', { value1: message.id })" aria-haspopup="menu" @click="open_card_menu(message.id)" />
          </div></div></div></template>
        </UChatMessage>
        </MemoBlock>
        </template>
        <!-- Cards without a body of their own carry it right below, ahead of the scheduler's cards. -->
        <div v-if="view_source_filter && !plain_card(message)" class="channel-locate is-outside"><UButton :label="t('在原文中定位')" icon="i-lucide-locate" size="xs" color="neutral" variant="link" @click="locate(message)" /></div>
        <!-- A decision stands between the card that ended the round and the next speaker. -->
        <SchedulerDecision v-if="scheduler_decisions.get(message.id)?.length || (!message.withdrawn && routing_messages.has(message.id))" :decision="scheduler_decisions.get(message.id)?.[0]" :free="free" />
        <SchedulerDecision v-for="decision in scheduler_decisions.get(message.id)?.slice(1) || []" :key="decision.id" :decision="decision" :free="free" />
        </template>
      </div>
      <div ref="after_window" aria-hidden="true" :style="{ height: render_window.after + 'px', overflowAnchor: 'none' }" />
      <!-- Sends that failed stay as cards in their place, any number of them: each sends its message again or drops it.
           They are this page's own (no one else sees them), so a failed card works as a ready-to-send draft. -->
      <div v-for="card in view.failed_sends" :key="card.id" class="channel-message-group">
        <UChatMessage :data-author="bridge.identities[card.author]?.style" role="user" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message channel-sending-message is-failed" :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body>
            <div class="channel-message-byline">
              <UAvatar :src="bridge.identities[card.author]?.icon" :text="bridge.identities[card.author]?.initials || '?'" :alt="bridge.display_name(card.author)" size="md" class="channel-avatar" :class="bridge.identities[card.author]?.style" />
              <div class="channel-message-meta">
                <div class="channel-message-author"><strong>{{ bridge.display_name(card.author) }}</strong></div>
              </div>
              <div class="channel-message-provenance channel-message-facts"><UBadge :label="t('发送失败')" color="error" variant="soft" size="xs" /><time>{{ short_clock_time(card.created_at) }}</time></div>
            </div>
            <div class="channel-answer"><div class="channel-message-text markdown-body" v-html="bridge.render_room_markdown(card.text)"></div></div>
            <div v-if="card.files.some((file) => file.preview_url)" class="message-attachments">
              <span v-for="file in card.files.filter((item) => item.preview_url)" :key="file.preview_url" class="attachment-image"><img :src="file.preview_url" :alt="file.name"></span>
            </div>
            <div v-if="card.files.some((file) => !file.preview_url)" class="channel-message-provenance">{{ t('附件：{value1}', { value1: card.files.filter((file) => !file.preview_url).map((file) => file.name).join('、') }) }}</div>
            <p class="channel-message-text channel-failure-reason" role="alert">{{ card.failed }}</p>
            <div class="channel-failure-actions">
              <UButton :label="t('重新发送')" icon="i-lucide-rotate-ccw" size="sm" variant="soft" color="primary" :aria-label="t('重新发送这条消息')" @click="retry_failed_send(card.id)" />
              <UButton :label="t('放弃')" icon="i-lucide-x" size="sm" variant="soft" color="neutral" :aria-label="t('放弃发送，移除这张卡片')" @click="act('discard_sending', card.id)" />
            </div>
          </template>
        </UChatMessage>
      </div>
      <div v-for="({ key, job }, index) in visible_media_jobs" :key="key" class="channel-message-group transcript-row">
        <USeparator v-if="pending_media_day(index)" :label="pending_media_day(index)" class="channel-date-divider" />
        <UChatMessage role="user" :parts="[]" side="left" variant="naked" color="neutral" class="channel-message"
          :data-author="message_identity({ author: '用户' })?.style"
          :ui="{ header: 'channel-message-header', container: 'channel-message-container', body: 'channel-message-body' }">
          <template #body>
            <MediaRequestCard transcript-shell :mode="job.mode"
              :prompt="job.request?.prompt || job.prompt_text" :request="job.media_request || job.request" :status="media_job_status(job)"
              :error-text="job.error || (job.terminal ? t('媒体任务失败') : '')" :references="job.references"
              :items="pending_media_items(job)" :load-source="bridge.open_attachment_url" @open="open_media_item"
              :author-name="message_name({ author: '用户' })" :avatar-src="message_identity({ author: '用户' })?.icon"
              :avatar-text="message_identity({ author: '用户' })?.initials" :avatar-style="message_identity({ author: '用户' })?.style"
              :time-label="job.created_at && short_clock_time(job.created_at)" :reply-to="job.reply_to || 0"
              :can-retry="!job.running && !job.attachment_ids?.length && Boolean(job.request) && !job.unconfirmed"
              :can-publish="!job.running && Boolean(job.attachment_ids?.length)"
              :status-text="!job.running && !job.partial && job.attachment_ids?.length ? t('重试发布媒体') : ''"
              :can-discard="!job.running" :busy="job.running" @retry="resume_media_card(key)"
              @publish="resume_media_card(key)" @discard="request_discard_media(key)" @open-reply="emit('detail', $event)"
              @open-reference="open_media_reference" />
          </template>
        </UChatMessage>
      </div>
      <div v-if="(topic_anchor === 'end' || end_anchor === 'end') && !view_query && !view_source_filter" class="channel-message-group">
        <TopicCard v-if="topic_anchor === 'end'" :ref="(card) => topic_card = card" @edit="emit('edit')" />
        <DiscussionEndCard v-if="end_anchor === 'end'" />
      </div>
      <div v-if="view.messages_loading && !transcript_messages.length" class="channel-message-group channel-loading-skeleton grid gap-6 py-6" role="status" :aria-label="t('正在读取消息')"><div v-for="row in 3" :key="row" class="grid gap-3"><USkeleton class="h-5 w-28" /><USkeleton class="h-4 w-full" /><USkeleton class="h-4 w-2/3" /></div></div>
      <div v-else-if="view.messages_failure && !transcript_messages.length" class="channel-empty" role="status"><p>{{ view.messages_failure }}</p><UButton :label="t('重新读取消息')" icon="i-lucide-refresh-cw" color="neutral" variant="soft" @click="act('refresh')" /></div>
      <div v-else-if="is_moss && !view_query && !view_source_filter && !view.messages_loading && !transcript_messages.length && !free_working.length && !view.sending_preview && !view.failed_sends.length" class="channel-empty is-moss"><img class="moss-avatar" :class="`is-${moss_picture.state}`" :src="moss_picture.src" :title="moss_picture.title" alt="" /><template v-if="is_private_window"><h2>{{ t("这是你给 MOSS 的私信") }}</h2><p>{{ t("你在各聊天渠道里发给 MOSS 的私信都汇到这里，它和主理人的对话、记忆互不相通；之前渠道里的私信记录留在主理人里。安装、部署和配置请到主理人。") }}</p></template><template v-else><h2>{{ t("我是 MOSS，有什么可以帮你？") }}</h2><p>{{ t("问我各房间现在怎么样、有什么等你处理；平台的安装、部署和配置也可以交给我。") }}</p></template></div>
      <div v-else-if="!transcript_messages.length && !free_working.length && !view.sending_preview && !view.failed_sends.length && !visible_media_jobs.length" class="channel-empty"><UIcon :name="view_query || view_source_filter ? 'i-lucide-search' : 'i-lucide-hash'" /><h2>{{ view_query || view_source_filter ? t('没有找到消息') : room.title }}</h2><p v-if="view_query || view_source_filter">{{ t('试试其他关键词，或清除筛选。') }}</p><p v-else-if="bridge.empty_discussion_message(room)">{{ bridge.empty_discussion_message(room) }}</p><WorkflowQuickStart v-if="quick_start && !view_query && !view_source_filter" :items="quick_start.items" :loading="quick_start.loading" /></div>
      <div ref="transcript_end" aria-hidden="true" style="overflow-anchor: none" />
    </div>
    <!-- Back from the background: the opening load covers the old cards until the room is read again (state.resuming). -->
    <div v-if="view.resuming" class="channel-resume-loading" role="status" :aria-label="t('正在读取消息')"><div class="channel-message-group channel-loading-skeleton grid gap-6 py-6"><div v-for="row in 3" :key="row" class="grid gap-3"><USkeleton class="h-5 w-28" /><USkeleton class="h-4 w-full" /><USkeleton class="h-4 w-2/3" /></div></div></div>
    <!-- The opening load (state.resuming) covers the cards, so nothing to jump to or quote shows over it. -->
    <div v-if="!view.resuming && (listen_here?.touch || reader.state.message_id || peek_origin || props.roomReturn)" class="channel-latest-dock">
      <button v-if="listen_here?.touch" type="button" class="channel-listen-pill" @mousedown.prevent @click="start_quote"><UIcon name="i-lucide-message-square-quote" />{{ t('添加到对话') }}</button>
      <button v-if="listen_here?.touch && listen_here.speech" type="button" class="channel-listen-pill" :aria-label="t('从选中处开始朗读')" @mousedown.prevent @click="listen_from_selection"><UIcon name="i-lucide-headphones" />{{ t('听当前') }}</button>
      <span v-if="reader.state.message_id && reader.state.loading" class="channel-listen-pill" role="status"><UIcon name="i-lucide-loader-circle" class="animate-spin" />{{ t('加载中') }}</span>
      <button v-else-if="reader.state.message_id" type="button" class="channel-listen-pill" :class="{ 'is-on': reader.state.following }" :aria-pressed="reader.state.following" :title="reader.state.following ? t('手动滚动即取消跟随') : t('页面跟随朗读位置滚动')" @click="reader.state.following ? (reader.state.following = false) : reader.follow()"><UIcon name="i-lucide-locate-fixed" />{{ reader.state.following ? t('跟随中') : t('跟随') }}</button>
      <button v-if="reader.state.reading" type="button" class="channel-listen-pill" :aria-label="t('停止朗读')" @click="reader.stop()"><UIcon name="i-lucide-square" />{{ t('停止') }}</button>
      <span v-if="peek_origin" class="channel-listen-pill channel-room-return">
        <button type="button" @click="return_from_peek"><UIcon name="i-lucide-undo-2" />{{ t('返回原位置') }}</button>
        <button type="button" :title="t('关闭返回位置提示')" :aria-label="t('关闭返回位置提示')" @click="peek_origin = null"><UIcon name="i-lucide-x" /></button>
      </span>
      <span v-if="props.roomReturn" class="channel-listen-pill channel-room-return">
        <button type="button" @click="emit('return-room')"><UIcon name="i-lucide-undo-2" />{{ props.roomReturn.title ? t('返回「{title}」', { title: props.roomReturn.title }) : t('返回原房间') }}</button>
        <button type="button" :title="t('关闭返回房间提示')" :aria-label="t('关闭返回房间提示')" @click="emit('dismiss-room-return')"><UIcon name="i-lucide-x" /></button>
      </span>
    </div>
    <div v-if="!view.resuming && transcript_messages.length && (!follow_tail || send_clipped)" class="channel-latest-anchor">
      <UButton icon="i-lucide-arrow-down" color="neutral" variant="outline" :aria-label="t('回到最新消息')" :title="follow_tail && !send_clipped ? t('已在最新消息') : t('回到最新消息')" :disabled="follow_tail && !send_clipped" class="channel-latest-button" @click="return_to_latest" />
    </div>
    <div ref="composer_dock" class="channel-composer-dock"><div v-if="composer_blocked" class="channel-composer-column channel-share-composer" :class="{ 'is-group-window': is_group_window }">
      <UChatPrompt model-value="" disabled :autofocus="false" :rows="1" :placeholder="view.share ? t('这是只读分享，不能在这里发消息') : view.destroying.includes(view.room?.id) ? t('房间正在销毁，不能再发消息') : room?.archived ? t('房间已存档；恢复后才能继续协作') : t('MOSS 群窗口已关闭。')" :aria-label="t('留言正文')" variant="outline" color="neutral" class="channel-composer" :ui="{ base: 'channel-editor', footer: 'channel-composer-footer' }">
        <template #footer>
          <template v-if="view.share">
            <span class="channel-share-stamp"><UIcon name="i-lucide-eye" />{{ t("只读分享 · 生成于 {time}", { time: format_datetime(view.share.exported_at, { hour12: false }) }) }}</span>
            <a class="channel-share-start" :href="view.share.home" target="_blank" rel="noopener noreferrer"><UIcon name="i-lucide-sparkles" />{{ t("用自己的 AI 开一个房间") }}<UIcon name="i-lucide-arrow-up-right" /></a>
          </template>
          <UButton v-else type="button" icon="i-lucide-arrow-up" color="neutral" size="sm" class="channel-primary-button channel-round-button channel-send" :aria-label="t('发送')" disabled />
        </template>
      </UChatPrompt>
      <!-- The same (empty) note line as the other MOSS windows' box, so the box sits at the same height in every window (§12.2). -->
      <div v-if="is_group_window" class="channel-composer-note" aria-hidden="true"></div>
    </div><div v-else class="channel-composer-column" :class="{ 'has-composer-rail': media_controls }" @dragover="bridge.drop_attachments" @dragleave="bridge.drop_attachments" @drop="bridge.drop_attachments" @paste="bridge.paste_attachments" @pointerdown="track_token_tap($event, view.attachment_drafts)" @focusin="snap_caret($event, view.attachment_drafts)" @focusout="cancel_token_tap" @keydown.capture="mention_keydown($event); attachment_shortcut($event); step_over_token($event, view.attachment_drafts)" @cut="select_cut_tokens($event, view.attachment_drafts)" @beforeinput="guard_token_edit($event, view.attachment_drafts)" @input.capture="hold_transcript" @input="release_transcript(); update_mention($event)" @click="snap_caret($event, view.attachment_drafts); update_mention($event)" @keyup="snap_caret($event, view.attachment_drafts); update_mention($event)" @select="update_mention" @compositionstart="cancel_token_tap(); mention_composition($event)" @compositionupdate="mention_composition" @compositionend="mention_composition" @scroll.capture="sync_mirror">
      <UPopover :open="mention_open" :reference="mention_anchor" :content="{ side: 'top', align: 'start', sideOffset: 8, onOpenAutoFocus: keep_mention_focus, onCloseAutoFocus: keep_mention_focus }" :ui="{ content: 'channel-select-menu channel-mention-menu' }" @update:open="!$event && (mention_context = null)">
        <template #content>
          <div class="channel-mention-heading"><span>{{ mention_heading }}</span><small>{{ t('↑↓ 选择 · Enter 确认') }}</small></div>
          <div id="channel-mention-list" ref="mention_list" role="listbox" :aria-label="mention_heading" class="channel-mention-list">
            <template v-for="(option, index) in mention_options" :key="option.key">
            <p v-if="index === 0 || option.group !== mention_options[index - 1].group" role="presentation" class="channel-mention-group">{{ option.group }}</p>
            <button :id="`channel-mention-${index}`" type="button" role="option" :aria-selected="option === mention_active" tabindex="-1" class="channel-mention-option" @pointerdown.prevent @click="select_mention(option)" @pointermove="mention_index = index">
              <template v-if="option.mode">
                <UIcon :name="option.mode.command.startsWith('/goal') ? 'i-lucide-target' : 'i-lucide-messages-square'" class="channel-mention-file-icon" />
                <span :class="{ 'channel-mention-disabled': option.mode.disabled }">{{ option.mode.label }}</span>
                <small :title="option.mode.description">{{ option.mode.description }}</small>
              </template>
              <template v-else-if="option.workflow">
                <UIcon :name="option.broken ? 'i-lucide-triangle-alert' : 'i-lucide-network'" class="channel-mention-file-icon" :class="{ 'channel-mention-broken': option.broken }" />
                <span :class="{ 'channel-mention-disabled': option.disabled && !option.enabled }">{{ option.workflow.label }}</span>
                <b v-if="option.project_badge" class="channel-mention-tag is-project">{{ option.project_badge }}</b>
                <small class="channel-mention-brief" :class="{ 'channel-mention-broken': option.broken }" :title="!option.enabled && option.disabled || option.workflow.description">{{ !option.enabled && option.disabled || option.workflow.description }}</small>
                <b v-if="option.enabled" class="channel-mention-tag">{{ t('已启用') }}</b>
              </template>
              <template v-else-if="option.skill">
                <UIcon name="i-lucide-sparkles" class="channel-mention-file-icon" />
                <span>{{ option.skill.label }}</span>
                <small :title="option.skill.description">{{ option.skill.description }}</small>
              </template>
              <template v-else-if="option.entry">
                <UIcon :name="option.self ? 'i-lucide-folder-check' : option.entry.kind === 'directory' ? 'i-lucide-folder' : 'i-lucide-file-text'" class="channel-mention-file-icon" />
                <span :title="option.entry.path">{{ option.self ? t('引用此文件夹') : `${option.entry.name}${option.entry.kind === 'directory' ? '/' : ''}` }}</span>
                <small v-if="mention_folder?.search" :title="option.entry.path">{{ option.entry.path.split('/').slice(0, -1).join('/') }}</small>
                <UIcon v-if="option.entry.kind === 'directory' && !option.self" name="i-lucide-chevron-right" class="channel-mention-file-icon channel-mention-drill" />
              </template>
              <template v-else>
                <UAvatar v-if="GROUP_MENTIONS[option.name]" :icon="GROUP_MENTIONS[option.name].icon" :alt="option.name" size="xs" class="channel-avatar" />
                <UAvatar v-else :src="bridge.identities[option.name]?.icon" :text="bridge.identities[option.name]?.initials" :alt="bridge.display_name(option.name)" size="xs" :class="['channel-avatar', bridge.identities[option.name]?.style]" />
                <span>{{ GROUP_MENTIONS[option.name] ? GROUP_MENTIONS[option.name].label : bridge.display_name(option.name) }}</span><small>@{{ mention_handle(option.name) }}</small>
              </template>
            </button>
            </template>
            <p v-if="member_skills_loading" class="channel-mention-empty flex items-center gap-2" role="status"><UIcon name="i-lucide-loader-circle" class="size-3 shrink-0 animate-spin" aria-hidden="true" />{{ t('正在读取本机技能…') }}</p>
            <p v-else-if="skill_member && !mention_options.length" class="channel-mention-empty">{{ member_skills_empty }}</p>
            <p v-else-if="mention_files_loading" class="channel-mention-empty flex items-center gap-2" role="status"><UIcon name="i-lucide-loader-circle" class="size-3 shrink-0 animate-spin" aria-hidden="true" />{{ t('正在读取项目目录…') }}</p>
            <p v-else-if="!mention_options.length" class="channel-mention-empty">{{ mention_context?.command ? t('没有匹配的工作流或技能') : project_directory ? t('没有匹配的成员或文件') : t('没有匹配的成员') }}</p>
          </div>
        </template>
      </UPopover>
      <WeixinFailureNotice :room="room" />
      <QuestionCard v-if="room.free?.questions?.length" :questions="room.free.questions" />
      <!-- The queue tray stays tucked behind the box's top edge, not in the float above: detached, it read as a
           second box over the messages (user #15911). -->
      <QueuedMessages v-if="room.free?.queued_messages" :queue="room.free.queued_messages" :room-id="room.id" />
      <div class="composer-card-anchor">
        <ComposerModeSwitch v-if="media_controls" variant="rail" class="composer-media-rail" :model-value="composer_mode" :image-status="media_mode_status('image')" :video-status="media_mode_status('video')" @update:model-value="select_composer_mode" />
        <UChatPrompt ref="prompt" v-model="text" :submit-on-enter="ENTER_SENDS" :enterkeyhint="ENTER_SENDS ? 'send' : 'enter'" :autofocus="false" :rows="1" :maxrows="EDITOR_MAX_ROWS" :placeholder="composer_placeholder" :aria-label="t('留言正文')" role="combobox" aria-autocomplete="list" aria-haspopup="listbox" :aria-expanded="!!mention_context" :aria-controls="mention_context ? 'channel-mention-list' : undefined" :aria-activedescendant="mention_context && mention_active ? `channel-mention-${mention_options.indexOf(mention_active)}` : undefined" variant="outline" color="neutral" class="channel-composer" :class="{ 'has-mentions': mention_mirror, 'is-media-mode': composer_mode !== 'text' }" :ui="{ header: 'channel-composer-header', base: 'channel-editor', footer: 'channel-composer-footer' }" @submit="send">
        <template #header>
          <div v-if="visible_attachments.length || file_refs.length || excerpts.length" class="attachment-drafts">
            <UButton v-if="excerpt_recipient" type="button" size="xs" variant="soft" color="neutral"
              :label="t('点名 {member}', { member: bridge.display_name(excerpt_recipient) })" @click="mention_excerpt_recipient" />
            <UPopover v-if="excerpts.length" v-model:open="excerpt_list_open" :content="{ side: 'top', align: 'start' }" @update:open="editing_excerpt = 0">
              <div class="excerpt-chip" role="button" tabindex="0" :data-stack="excerpts.length > 1 ? Math.min(excerpts.length, 3) : undefined" :title="t('查看注释、修改批注')">
                <UIcon name="i-lucide-message-square-quote" /><span>{{ t('{value1} 条注释', { value1: excerpts.length }) }}</span>
                <button type="button" class="excerpt-chip-clear" :aria-label="t('移除全部注释')" :title="t('移除全部注释')" @click.stop="file_preview.excerpts = []"><UIcon name="i-lucide-x" /></button>
              </div>
              <template #content>
                <ol class="excerpt-list" :aria-label="t('注释')">
                  <li v-for="(excerpt, index) in excerpts" :key="excerpt.id">
                    <span class="excerpt-number">{{ index + 1 }}.</span>
                    <div class="excerpt-item">
                      <small>{{ excerpt.visual_key ? t('交互式可视化 · {value1}', { value1: excerpt_source(excerpt) }) : t('选中文字 · {value1}', { value1: excerpt_source(excerpt) }) }}</small>
                      <p class="excerpt-text">{{ excerpt.text }}</p>
                      <ExcerptEditCard v-if="editing_excerpt === excerpt.id" inline :removable="false" :comment="excerpt.comment"
                        @save="(comment) => { excerpt.comment = comment; editing_excerpt = 0; }" @cancel="editing_excerpt = 0" />
                      <template v-else-if="excerpt.comment"><small>{{ t('批注') }}</small><p class="excerpt-comment">{{ excerpt.comment }}</p></template>
                    </div>
                    <div class="excerpt-actions">
                      <button type="button" :aria-label="t('修改注释 {value1} 的批注', { value1: index + 1 })" :title="t('修改批注')" @click="edit_listed_excerpt(excerpt)"><UIcon name="i-lucide-pencil" /></button>
                      <button type="button" :aria-label="t('移除注释 {value1}', { value1: index + 1 })" :title="t('移除')" @click="remove_excerpt(excerpt)"><UIcon name="i-lucide-trash-2" /></button>
                    </div>
                  </li>
                </ol>
              </template>
            </UPopover>
            <div v-for="ref_item in file_refs" :key="`ref:${ref_item.path}`" class="attachment-draft-file attachment-draft-ref" :title="ref_item.path">
              <span v-if="ref_item.kind === 'file'" v-html="bridge.attachment_file_icon(ref_item.name)"></span>
              <UIcon v-else name="i-lucide-folder" class="attachment-ref-folder" />
              <span class="attachment-name"><span>{{ ref_item.name }}</span><small>{{ ref_item.kind === 'directory' ? t('项目文件夹') : t('项目文件') }} · {{ ref_item.path }}</small></span>
              <button type="button" class="attachment-remove" :aria-label="t('移除 {value1}', { value1: ref_item.path })" @click="file_refs = file_refs.filter((item) => item !== ref_item)"><UIcon name="i-lucide-x" /></button>
            </div>
            <!-- A file over the threshold goes through the cloud space (user 2026-11-28, #16855): its card says so in the same
                 line and its tooltip why, so nothing moves. -->
            <div v-for="file in visible_attachments" :key="file.id" :class="file.preview_url ? 'attachment-draft-image' : 'attachment-draft-file'"
              :title="file.cloud ? t('大文件经你的云空间中转，不占用房间附件额度') : undefined">
              <img v-if="file.preview_url" :src="file.preview_url" :alt="file.file_name" :title="file.file_name">
              <template v-else>
                <span v-html="bridge.attachment_file_icon(file.file_name)"></span>
                <span class="attachment-name"><span :title="file.file_name">{{ file.file_name }}</span><small>{{ bridge.attachment_size(file.size) }}<UploadPercent :id="file.id" v-slot="{ percent, phase, via_cloud }"><template v-if="via_cloud"> · {{ percent === null || percent < 100 ? t('正在通过云盘加速上传 {percent}%', { percent: percent ?? 0 }) : t('已通过云盘加速上传') }}</template><template v-else-if="file.cloud"> · {{ percent === null ? t('经云空间上传') : percent < 100 ? t('上传到云空间 {percent}%', { percent }) : t('已上传到云空间') }}</template><template v-else-if="percent !== null"> · {{ phase === 'compress' ? t('压缩中 {percent}%', { percent }) : percent < 100 ? t('上传中 {percent}%', { percent }) : t('已上传') }}</template></UploadPercent></small></span>
              </template>
              <AttachmentUploadRing v-if="file.preview_url" :id="file.id" />
              <UploadPercent v-else :id="file.id" v-slot="{ percent, phase }">
                <span v-if="percent !== null && percent < 100" class="attachment-draft-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="percent" :aria-label="file.cloud ? t('上传到云空间 {percent}%', { percent }) : phase === 'compress' ? t('压缩中 {percent}%', { percent }) : t('上传中 {percent}%', { percent })"><i :style="{ width: `${percent}%` }" /></span>
              </UploadPercent>
              <button type="button" class="attachment-remove" :aria-label="t('移除 {value1}', { value1: file.file_name })" @click="act('remove_attachment', file.id)"><UIcon name="i-lucide-x" /></button>
            </div>
          </div>
          <GuestPresence variant="bar" />
          <div v-for="unregistered_member in unregistered_members" :key="unregistered_member.name" class="channel-reply-draft channel-queue-hint"><UIcon name="i-lucide-user-round-x" /><span>{{ unregistered_member.access === 'external' ? t('{value1} 待签到：把邀请链接发给对方', { value1: bridge.display_name(unregistered_member.name) }) : t('{value1} 待注册：在其会话中粘贴启动指令', { value1: bridge.display_name(unregistered_member.name) }) }}</span><UButton v-if="view.access?.can_manage && unregistered_member.access === 'external'" :label="t('邀请详情')" size="xs" color="neutral" variant="ghost" @click="pending_seat = unregistered_member; pending_seat_open = true" /><UButton v-if="view.access?.can_manage && unregistered_member.access === 'external'" :icon="launch_copied === unregistered_member.name ? 'i-lucide-check' : 'i-lucide-copy'"  aria-live="polite" size="xs" color="neutral" variant="ghost" class="channel-launch-copy" @click="copy_seat_link(unregistered_member)"><span class="channel-launch-copy-label"><span :class="{ 'is-hidden': launch_copied === unregistered_member.name }">{{ t('复制邀请链接') }}</span><span :class="{ 'is-hidden': launch_copied !== unregistered_member.name }">{{ t('已复制') }}</span></span></UButton><UButton v-if="view.access?.can_manage && unregistered_member.access !== 'external'" :icon="launch_copied === unregistered_member.name ? 'i-lucide-check' : 'i-lucide-copy'"  aria-live="polite" size="xs" color="neutral" variant="ghost" class="channel-launch-copy" @click="copy_launch(unregistered_member.name)"><span class="channel-launch-copy-label"><span :class="{ 'is-hidden': launch_copied === unregistered_member.name }">{{ t('复制启动指令') }}</span><span :class="{ 'is-hidden': launch_copied !== unregistered_member.name }">{{ t('已复制') }}</span></span></UButton></div>
          <div v-if="queue_hint" class="channel-reply-draft channel-queue-hint"><UIcon name="i-lucide-clock" /><span>{{ queue_hint }}</span><UButton v-if="is_manual_member(speaking_member) && view.access?.can_manage" :icon="launch_copied === speaking_member.name ? 'i-lucide-check' : 'i-lucide-copy'"  aria-live="polite" size="xs" color="neutral" variant="ghost" class="channel-launch-copy" @click="copy_launch(speaking_member.name)"><span class="channel-launch-copy-label"><span :class="{ 'is-hidden': launch_copied === speaking_member.name }">{{ t('复制启动指令') }}</span><span :class="{ 'is-hidden': launch_copied !== speaking_member.name }">{{ t('已复制') }}</span></span></UButton></div>
          <div v-if="view.reply_to" class="channel-reply-draft"><UIcon name="i-lucide-corner-up-left" /><span>{{ t('回复 #{value1}', { value1: view.reply_to }) }}</span><UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" :aria-label="t('取消回复')" @click="act('cancel_reply')" /></div>
        </template>
        <div v-if="mention_mirror" ref="mirror" class="channel-editor channel-editor-mirror" aria-hidden="true" v-html="mention_mirror"></div>
        <template #footer>
          <!-- Voice input takes over the whole footer: discard on the left, live levels in the middle, finish where send was. -->
          <template v-if="voice.state.status">
            <UTooltip :text="ENTER_SENDS ? t('取消 · Esc') : t('取消')"><UButton type="button" icon="i-lucide-x" color="neutral" variant="ghost" size="sm" class="channel-voice-button" :aria-label="t('取消语音输入')" @click="voice.cancel()" /></UTooltip>
            <span class="channel-voice-levels" :class="{ 'is-discarding': voice_hold.discard }" role="status" :aria-label="voice.state.status === 'recording' ? t('正在录音 {value1}', { value1: format_voice_time(voice.state.seconds) }) : t('正在识别')">
              <template v-if="voice.state.status === 'recording'"><span class="channel-voice-bars"><i v-for="(level, index) in voice.state.levels" :key="index" :style="{ transform: `scaleY(${0.15 + level * 0.85})` }" /></span><small>{{ format_voice_time(voice.state.seconds) }}</small><small v-if="voice_hold.by" class="channel-voice-hint">{{ voice_hold.discard ? t('松开取消') : voice_hold.by === 'touch' ? t('松开转文字 · 上滑取消') : t('松开空格转文字') }}</small></template>
              <small v-else>{{ voice.state.status === 'starting' ? t('正在打开麦克风…') : t('正在识别…') }}</small>
            </span>
            <UTooltip :text="ENTER_SENDS ? t('完成，转成文字 · Enter') : t('完成，转成文字')"><UButton type="button" icon="i-lucide-check" color="neutral" size="sm" class="channel-primary-button channel-round-button" :aria-label="t('结束录音并转成文字')" :loading="voice.state.status !== 'recording'" @click="voice.toggle()" /></UTooltip>
          </template>
          <template v-else>
            <label class="channel-attach-button"><UIcon name="i-lucide-paperclip" class="size-4" aria-hidden="true" /><input type="file" multiple class="channel-attach-input" :aria-label="t('添加附件')" :title="t('图片、PDF 或其他文件 · 每个最多 {limit} MiB', { limit: view.attachment_limit_mib })" @click="open_attachment_picker" @change="pick_attachments"></label>
            <span v-if="media_controls && composer_mode !== 'text'" class="composer-footer-divider" aria-hidden="true" />
            <ComposerMediaBar v-if="media_controls && composer_mode !== 'text'" :key="media_key" :mode="composer_mode" :params="media_params"
              :image-settings="image_settings" :video-settings="video_settings" :attachments="media_attachments"
              :methods="media_methods" :method="media_method?.value"
              :settings-disabled="!media_allowed || !room_models?.registered" :via-host="host_request"
              :generating="!host_request && Boolean(media_job?.running)"
              @update:params="set_media_params" @open-settings="open_media_settings" />
            <!-- Phones only (the note line under the box carries it on wider screens): the account rings before the voice controls. -->
            <span class="channel-quota-ring"><AccountQuotas ring /></span>
            <UTooltip v-if="speech_ready" :text="broadcast.on.value ? t('关闭语音播报') : t('语音播报：新回复自动朗读摘要')"><UButton type="button" icon="i-lucide-radio" color="neutral" variant="ghost" size="sm" class="channel-voice-button channel-broadcast-button" :class="{ 'is-on': broadcast.on.value }" :aria-pressed="broadcast.on.value" :aria-label="broadcast.on.value ? t('关闭语音播报') : t('开启语音播报')" @click="broadcast.toggle()" /></UTooltip>
            <UTooltip v-if="voice_input_ready" :text="ENTER_SENDS ? t('语音输入 · 也可按住空格说话') : t('按住说话，或轻点开始')"><UButton type="button" icon="i-lucide-mic" color="neutral" variant="ghost" size="sm" class="channel-voice-button channel-voice-mic" :aria-label="t('语音输入')" @pointerdown="voice_press.pointerdown" @click="voice_press.click" @contextmenu.prevent /></UTooltip>
            <UButton type="button" :icon="composer_mode === 'text' || host_request ? 'i-lucide-arrow-up' : media_job?.message_submission_id ? 'i-lucide-check' : media_job?.request ? 'i-lucide-rotate-cw' : 'i-lucide-sparkles'" color="neutral" size="sm" class="channel-primary-button channel-round-button channel-send"
              :aria-label="composer_mode === 'text' ? t('发送') : media_send_label"
              :title="composer_mode === 'text' ? (ENTER_SENDS ? t('发送 Enter · 换行 Shift + Enter') : t('发送')) : media_send_label"
              :loading="!host_request && Boolean(media_job?.running)" :disabled="!composer_send_ready" @click="send" />
          </template>
        </template>
      </UChatPrompt>
      </div>
      <!-- Two ends (#15846, #15859): left, whom this message goes to, giving way first; right, the pinned account limits,
           never cut. The keys moved to the send button's tooltip; the length shows only near the limit. -->
      <div class="channel-composer-note"><span :title="recipient_hint || undefined">{{ recipient_hint }}</span><span v-if="near_length_limit" class="channel-draft-length is-near-limit">{{ text_length }} / {{ bridge.max_message_length }}</span><span class="channel-composer-quota"><AccountQuotas pill /></span></div>
    </div></div>
    <MemberTextDialog :open="Boolean(intervention)" v-model:draft="intervention_text" :title="t('介入原因（选填）')"
      :label="t('介入原因（选填）')" :max="300" :rows="3" :changed="Boolean(intervention_text.trim() && intervention_text.trim() !== intervention?.note)"
      :saving="intervention_pending.has(intervention?.key)" @update:open="!$event && (intervention = null)" @save="save_intervention" />
    <ConfirmDialog :open="Boolean(media_discard)" :title="t('放弃媒体任务')" :confirm-label="t('放弃媒体任务')" danger
      :description="t('这次生成的结果还未确认，可能已计费。放弃只会清除本页的任务记录，不会取消生成，也不会退款。重新生成可能再次计费。')"
      @update:open="!$event && (media_discard = null)" @confirm="confirm_discard_media" />
  </section>
</template>

<style scoped>
.channel-intervention-note { color: var(--ui-text-muted); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.channel-conversation .channel-latest-dock { z-index: 4; flex-wrap: wrap; justify-content: center; margin-inline: 48px; }
/* Back to latest stays near the reading column rather than the window's edge (2026-11-28: at the far right it looked
   stray); it stays put whatever the pills beside it show. */
.channel-latest-anchor { grid-area: 2 / 2 / 3 / 3; align-self: end; justify-self: center; z-index: 4; display: flex; justify-content: flex-end; width: 100%; max-width: var(--channel-reading-width); padding: 0 max(16px, calc(var(--message-inset-end, 16px) - var(--message-action-gap, 0px) - var(--message-action-width, 0px) / 2 - 16px)) 12px 16px; pointer-events: none; }
.channel-latest-anchor > * { pointer-events: auto; }
/* Desktop: the key sat right under the action column and covered the last card's hover keys (2026-12-04), so it moves
   out past the column's right edge when the window has room; a narrow window keeps it at the column's edge. */
@media (min-width: 701px) {
  .channel-latest-anchor { max-width: calc(var(--channel-reading-width) + 64px); padding-right: 8px; }
}
.composer-card-anchor {
  position: relative;
  z-index: 1;
  min-width: 0;
}
.channel-composer.is-media-mode {
  border-color: color-mix(in srgb, var(--channel-accent) 34%, var(--channel-edge-panel, var(--ui-border))) !important;
}
.composer-footer-divider {
  width: 1px;
  height: 14px;
  margin-inline: 2px;
  background: var(--ui-border);
  opacity: .75;
  flex-shrink: 0;
}
.composer-media-job > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.composer-media-job.is-error {
  color: var(--ui-error);
  background: color-mix(in srgb, var(--ui-error) 10%, var(--ui-bg));
}
@media (max-width: 700px) {
  .composer-footer-divider {
    display: none;
  }
}
/* A bright arrow so the key does not read as disabled, lifted clear of the quota line above the composer. */
.channel-latest-anchor { padding-bottom: 16px; }
.channel-latest-anchor :deep(.channel-latest-button) { color: var(--ui-text-highlighted); }
/* Phones: a fingertip-sized key. */
@media (max-width: 700px) {
  .channel-latest-anchor { padding-bottom: 20px; }
  .channel-latest-anchor :deep(.channel-latest-button) { width: 40px; height: 40px; }
  .channel-latest-anchor :deep(.channel-latest-button > [data-slot="leadingIcon"]) { width: 20px; height: 20px; }
}
.channel-filter-summary { gap: 8px; }
.channel-filter-description { flex: 1; min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; block-size: 2lh; }
.channel-filter-count { display: grid; flex: none; inline-size: 13ch; white-space: nowrap; font-variant-numeric: tabular-nums; }
.channel-filter-count > span { grid-area: 1 / 1; text-align: end; overflow: hidden; text-overflow: ellipsis; }
.channel-filter-summary > button { flex: none; white-space: nowrap; }
.channel-filter-count:lang(en) { inline-size: max-content; }
/* Keep any child's trailing margin inside the measured box, independent of card style. */
.channel-message-group.transcript-row { display: flow-root; }
.channel-message-group.transcript-row-windowed :deep([data-message-id]) { content-visibility: visible; }
.channel-free-recipients { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; font-size: 12px; color: var(--ui-text-muted); }
.channel-free-recipients button { min-height: 24px; padding: 0 8px; border: 1px solid transparent; border-radius: 4px; color: var(--ui-text-muted); transition: background .12s, color .12s; }
.channel-free-recipients button:hover { background: var(--channel-ghost-hover); color: var(--ui-text-highlighted); }
.channel-free-recipients button.is-on { border-color: color-mix(in srgb, var(--channel-accent) 40%, transparent); background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--ui-text-highlighted); }
.channel-working-warning { color: var(--ui-warning); }
.channel-working-background { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.channel-working-row { display: flex; align-items: center; gap: 12px; }
.channel-working-row > .channel-message-text { flex: 1; min-width: 0; }
.channel-working-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.channel-stop-button { width: 28px; height: 28px; padding: 0; justify-content: center; border-radius: 999px; background: color-mix(in srgb, var(--ui-error) 55%, #000); color: #f4e7e6; }
.channel-stop-button:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-error) 68%, #000); }
/* A dark red disc reads as a heavy blot on a white card: light uses the pale tint of 全部停止. */
:root[data-theme="channel-light"] .channel-stop-button { background: color-mix(in srgb, var(--ui-error) 12%, transparent); color: var(--ui-error); }
:root[data-theme="channel-light"] .channel-stop-button:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-error) 20%, transparent); }
.channel-retry-button { background: var(--channel-ghost-active); color: var(--ui-text-highlighted); }
.channel-retry-button:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-text) 14%, transparent); }
.channel-stop-square { width: 9px; height: 9px; border-radius: 2px; background: currentColor; }
/* Pressed, the spinner takes the square's place at the centre of the key. */
.channel-stop-button :deep([data-slot="leadingIcon"]) { flex-shrink: 0; width: 14px; height: 14px; }
/* In the one-line strip the stop key shrinks to the row. */
.channel-working-strip .channel-stop-button { width: 24px; height: 24px; }
.channel-working-strip .channel-stop-square { width: 8px; height: 8px; }
@media (pointer: coarse) { .channel-working-strip .channel-stop-button { width: 28px; height: 28px; } }
</style>
