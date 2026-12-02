/**
 * `[图片 #n]` / `[文件 #n]` and dropped room or member references in a composer behave as one token, as a pasted screenshot's placeholder does in Claude Code's
 * prompt: an edit that touches any part of one removes all of it, the caret never stops inside, and the composer's
 * mirror paints it as a tag. The text stays plain text, so sending, drafts and the classic page are unchanged.
 */

/** Let the keyboard retract before the browser anchors its native menu to the file input. */
export function open_attachment_picker(event) {
  const input = event.currentTarget;
  const root = document.documentElement;
  if (!root.style.getPropertyValue("--keyboard-viewport-height") || !input.showPicker) return;
  event.preventDefault();
  document.activeElement?.blur();
  const deadline = performance.now() + 600;
  function open_when_ready() {
    if (!input.isConnected || input.disabled) return;
    if (root.style.getPropertyValue("--keyboard-viewport-height") && performance.now() < deadline) {
      requestAnimationFrame(open_when_ready);
      return;
    }
    input.getBoundingClientRect();
    if (navigator.userActivation?.isActive !== false) input.showPicker();
  }
  requestAnimationFrame(open_when_ready);
}

/**
 * A room or member reference dropped into the composer (`[房间 标题 #编号]`, `[成员 名称]`, or the English `[room …]`,
 * `[member …]`) is a token too (user 2026-11-26, #13309); its name never holds brackets (see `reference_name`).
 */
const REFERENCE = /\[(?:房间|room) [^[\]\n]+ #[0-9a-f]{12}\]|\[(?:成员|member) [^[\]\n]+\]/g;

/** A title or display name made safe to sit inside a reference token: no brackets or line breaks. */
export const reference_name = (name) => String(name || "").replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();

/** `[start, end]` of every draft placeholder and dropped reference present in the text, in order. */
export function token_ranges(text, drafts) {
  const ranges = [...text.matchAll(REFERENCE)].map((match) => [match.index, match.index + match[0].length]);
  for (const { placeholder } of drafts) {
    if (!placeholder) continue;
    for (let at = text.indexOf(placeholder); at >= 0; at = text.indexOf(placeholder, at + 1)) ranges.push([at, at + placeholder.length]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Widen `[start, end]` to every token it touches; a deletion that removes a token takes one following space with it. */
function widen(text, ranges, start, end, deleting) {
  for (const [from, to] of ranges) {
    if (from < end && start < to) {
      start = Math.min(start, from);
      end = Math.max(end, to);
    }
  }
  if (deleting && ranges.some(([from, to]) => from >= start && to === end) && text[end] === " ") end += 1;
  return [start, end];
}

/** Let the native cut copy the whole token, even if the selection only touches part of it. */
export function select_cut_tokens(event, drafts) {
  const area = event.target;
  if (!(area instanceof HTMLTextAreaElement) || area.selectionStart === area.selectionEnd) return;
  const [from, to] = widen(area.value, token_ranges(area.value, drafts), area.selectionStart, area.selectionEnd, false);
  area.setSelectionRange(from, to);
}

// How long a tap past a trailing token keeps correcting iOS Safari if it resets the caret to 0 while the keyboard opens.
const TAP_END_SETTLE_MS = 400;
const TAP_END_FOCUSED_MS = 120;
const TAP_END_MAX_CORRECTIONS = 6;
const TOKEN_RIGHT_TOLERANCE_PX = 2;

let pending_tap_end = null;

/** Cancel any active tap-past-token caret guard (e.g. once typing, key navigation, blur or a new tap starts). */
export function cancel_token_tap() {
  if (!pending_tap_end) return;
  document.removeEventListener("selectionchange", pending_tap_end.on_selection);
  clearTimeout(pending_tap_end.timer);
  pending_tap_end = null;
}

/** The last token range when nothing but horizontal spaces follows it to the end of the text, else null. */
function trailing_token_range(text, drafts) {
  const ranges = token_ranges(text, drafts);
  if (!ranges.length) return null;
  const last = ranges[ranges.length - 1];
  return /^[ \t]*$/.test(text.slice(last[1])) ? last : null;
}

/** Whether a pointer/click event landed to the right of (or below) the mirror's last rendered token. */
function tapped_past_last_token(area, event) {
  if (typeof event?.clientX !== "number" || typeof event?.clientY !== "number") return false;
  if (!event.clientX && !event.clientY && event.detail === 0) return false;
  const mirror = area.parentElement?.querySelector(".channel-editor-mirror");
  if (!mirror) return false;
  mirror.scrollTop = area.scrollTop;
  const tokens = mirror.querySelectorAll(".channel-attachment-token");
  const span = tokens[tokens.length - 1];
  if (!span) return false;
  const rects = span.getClientRects?.();
  const rect = rects?.length ? rects[rects.length - 1] : span.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) return false;
  if (event.clientY > rect.bottom) return true;
  const area_rect = area.getBoundingClientRect();
  const style = getComputedStyle(area);
  const pad_top = parseFloat(style.paddingTop) || 0;
  const line_height = parseFloat(style.lineHeight) || rect.height || 24;
  const on_first_line = rect.top < area_rect.top + pad_top + line_height * 0.75;
  return (event.clientY >= rect.top - 2 || on_first_line) && event.clientX >= rect.right - TOKEN_RIGHT_TOLERANCE_PX;
}

/**
 * Remember a tap that landed past a trailing token (before iOS Safari opens the keyboard and shifts layout), so if
 * WebKit drops the caret to index 0 on focus/click/selectionchange we restore it to the end of the draft.
 */
export function track_token_tap(event, drafts) {
  cancel_token_tap();
  const area = event.target;
  if (!(area instanceof HTMLTextAreaElement) || !trailing_token_range(area.value, drafts)) return;
  if (!tapped_past_last_token(area, event)) return;
  const was_focused = document.activeElement === area;
  const value = area.value;
  const end = value.length;
  let corrections = 0;
  function enforce() {
    if (!pending_tap_end || pending_tap_end.area !== area) return;
    if (document.activeElement !== area || area.value !== value || area.selectionStart !== area.selectionEnd) {
      cancel_token_tap();
      return;
    }
    if (area.selectionStart < end) {
      if (corrections >= TAP_END_MAX_CORRECTIONS) { cancel_token_tap(); return; }
      corrections += 1;
      area.setSelectionRange(end, end);
    }
  }
  const on_selection = () => enforce();
  document.addEventListener("selectionchange", on_selection);
  const timer = setTimeout(cancel_token_tap, was_focused ? TAP_END_FOCUSED_MS : TAP_END_SETTLE_MS);
  pending_tap_end = { area, enforce, on_selection, timer };
}

/**
 * Before an edit lands (`beforeinput`): when it would cut into a token, apply it to the whole token instead. Backspace
 * right after a token, Delete right before it, a selection over part of it, typing or pasting over it all remove it.
 */
export function guard_token_edit(event, drafts) {
  cancel_token_tap();
  const area = event.target;
  if (!(area instanceof HTMLTextAreaElement) || event.isComposing) return;
  const ranges = token_ranges(area.value, drafts);
  if (!ranges.length) return;
  let start = area.selectionStart, end = area.selectionEnd;
  // A collapsed delete (a character, a word, to the line start) first reaches the character beside the caret; when
  // that character is a token's, the token alone goes, which is what the key means next to a tag.
  if (start === end) {
    if (event.inputType.startsWith("delete") && event.inputType.endsWith("Backward")) start = Math.max(0, start - 1);
    else if (event.inputType.startsWith("delete") && event.inputType.endsWith("Forward")) end += 1;
    else if (!event.inputType.startsWith("insert")) return;
  }
  const deleting = event.inputType.startsWith("delete");
  const [from, to] = widen(area.value, ranges, start, end, deleting);
  if (from === start && to === end) return;
  event.preventDefault();
  const inserted = deleting ? "" : ["insertLineBreak", "insertParagraph"].includes(event.inputType) ? "\n"
    : event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
  area.setRangeText(inserted, from, to, "end");
  area.dispatchEvent(new Event("input", { bubbles: true }));
}

/** ← and → step over a whole token instead of into it; with Shift the selection grows by the whole token. */
export function step_over_token(event, drafts) {
  cancel_token_tap();
  if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const area = event.target;
  if (!(area instanceof HTMLTextAreaElement)) return;
  const left = event.key === "ArrowLeft";
  const caret = left ? area.selectionStart : area.selectionEnd;
  const token = token_ranges(area.value, drafts).find(([from, to]) => (left ? to === caret : from === caret));
  if (!token) return;
  event.preventDefault();
  const target = left ? token[0] : token[1];
  if (event.shiftKey) area.setSelectionRange(left ? target : area.selectionStart, left ? area.selectionEnd : target, left ? "backward" : "forward");
  else area.setSelectionRange(target, target);
}

/** A caret put inside a token (a click, Home/End across lines) moves to its nearer edge; a tap past a trailing token lands at the end. */
export function snap_caret(event, drafts) {
  const area = event.target;
  if (!(area instanceof HTMLTextAreaElement) || area.selectionStart !== area.selectionEnd) return;
  if (pending_tap_end?.area === area) {
    pending_tap_end.enforce();
    if (event.type === "click" || event.type === "focusin") requestAnimationFrame(() => pending_tap_end?.area === area && pending_tap_end.enforce());
    return;
  }
  if (event.type === "click" && trailing_token_range(area.value, drafts) && tapped_past_last_token(area, event)) {
    if (area.selectionStart < area.value.length) area.setSelectionRange(area.value.length, area.value.length);
    return;
  }
  const caret = area.selectionStart;
  const ranges = token_ranges(area.value, drafts);
  const token = ranges.find(([from, to]) => from < caret && caret < to);
  if (!token) return;
  const to_end = caret - token[0] >= token[1] - caret;
  const edge = !to_end ? token[0]
    : token === ranges[ranges.length - 1] && /^[ \t]*$/.test(area.value.slice(token[1])) ? area.value.length : token[1];
  area.setSelectionRange(edge, edge);
}

/** Painted copy of the text with tokens as tags (and any extra `[start, end, class]` spans), or "" when there is nothing to paint. */
export function token_mirror(text, drafts, extra = []) {
  const spans = [...token_ranges(text, drafts).map(([from, to]) => [from, to, "channel-mention channel-attachment-token"]), ...extra]
    .sort((a, b) => a[0] - b[0]).filter((span, index, all) => index === 0 || span[0] >= all[index - 1][1]);
  if (!spans.length) return "";
  const escape = (value) => value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
  let html = "", cursor = 0;
  for (const [from, to, name] of spans) {
    html += `${escape(text.slice(cursor, from))}<span class="${name}">${escape(text.slice(from, to))}</span>`;
    cursor = to;
  }
  // The trailing space keeps a final empty line, which the textarea also shows.
  return `${html}${escape(text.slice(cursor))} `;
}
