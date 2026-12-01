// A pane counts as read to the end within this distance, and stays at the end after a width change.
const BOTTOM_THRESHOLD = 40;
// Boxes that do not scroll with the content (sticky headers, overlays) cannot mark the reading position.
const DETACHED_POSITIONS = new Set(["sticky", "fixed", "absolute"]);

/** Whether `item` is laid out in the normal block flow, where siblings stack top to bottom. */
function in_flow(item) {
  if (!item.getClientRects().length) return false;
  const style = getComputedStyle(item);
  return !DETACHED_POSITIONS.has(style.position) && style.display !== "inline";
}

/** Pick a child crossing the line, or the nearest below it, without assuming DOM order is visual order. */
function child_in_layout(items, top) {
  let nearest = null, nearest_top = Infinity;
  for (const item of items) {
    if (!in_flow(item)) continue;
    const rect = item.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    if (rect.top <= top) return item;
    if (rect.top < nearest_top) { nearest = item; nearest_top = rect.top; }
  }
  return nearest;
}

/** The first in-flow child of `parent` that reaches below `top`, or null. */
function child_at(parent, top) {
  const items = parent.children;
  if (!items.length) return null;
  const { display, columnCount, columnWidth } = getComputedStyle(parent);
  if (/flex|grid|table/.test(display) || columnCount !== "auto" || columnWidth !== "auto") {
    return child_in_layout(items, top);
  }
  // A transcript holds hundreds of cards; in-flow children stack in order, so a binary search skips those above the line.
  let low = 0, high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    let probe = middle;
    while (probe < high && !in_flow(items[probe])) probe++;
    if (probe < high && items[probe].getBoundingClientRect().bottom <= top) low = probe + 1;
    else high = middle;
  }
  for (let index = low; index < items.length; index++) {
    const item = items[index];
    if (in_flow(item) && item.getBoundingClientRect().bottom > top) return item;
  }
  return null;
}

/** The innermost block that crosses or starts right below the reading line, so long cards anchor on a paragraph. */
function find_anchor(element, top) {
  let found = null;
  for (let parent = element, child = child_at(parent, top); child; parent = child, child = child_at(parent, top)) {
    found = child;
    if (child.getBoundingClientRect().top >= top) break;
  }
  return found;
}

/** Where the reading line falls inside `node`, as a share of its height. */
function share_of(node, top) {
  const rect = node.getBoundingClientRect();
  return (top - rect.top) / (rect.height || 1);
}

/**
 * Keeps a scroll pane on the same content when its size changes (device rotation, window resize, a side panel
 * opening). Rewrapped text changes every block's height, so the old scrollTop would land somewhere else; this records
 * the block at the reading line and how far into it the reader is, and scrolls it back to the line after the resize.
 * A pane read to the end stays at the end: tablets keep a fixed 1440px layout width (web/index.html), so rotating one
 * only changes the height, and a shorter pane would otherwise hide the newest content below the fold.
 *
 * @param {HTMLElement} element The scroll container.
 * @param {object} [options]
 * @param {() => number} [options.reading_top] Viewport y where readable content starts (below an overlaid top bar).
 * @param {() => boolean} [options.stick_bottom] Overrides the pane's own "read to the end" detection.
 * @param {() => void} [options.after_restore] Runs after the position is restored.
 * @param {() => boolean} [options.can_write] False while the reader is scrolling: a restore then waits for `settle`.
 * @param {() => boolean} [options.take_resize] True when the caller handled or took ownership of a resize restore.
 * @param {() => boolean} [options.ignore_scroll] True for a scroll event the page itself wrote (it calls `mark`).
 * @returns {{ stale: () => boolean, drift: () => number | null, mark: () => void, settle: () => void, disconnect: () => void }}
 *   `stale` is true between a resize and its restore, while the pane's scrollTop belongs to the old layout; `drift` is how
 *   far (px, down positive) the content under the reading line has moved on screen since it was last recorded (on each
 *   scroll, or by `mark`).
 */
export function keep_reading_position(element, options = {}) {
  const reading_top = options.reading_top || (() => element.getBoundingClientRect().top);
  const can_write = options.can_write || (() => true);
  let size = "";
  let anchor = null;
  let restore_pending = false;
  const measure = () => {
    const { width, height } = element.getBoundingClientRect();
    return `${width}/${height}/${element.clientWidth}/${element.clientHeight}`;
  };
  const stale = () => Boolean(size) && measure() !== size;
  const live_node = () => anchor?.node && element.contains(anchor.node) && in_flow(anchor.node) ? anchor.node : null;
  const keyed_node = () => {
    const node = anchor?.key && element.querySelector(`[id="${CSS.escape(anchor.key.id)}"]`);
    return node && in_flow(node) ? node : null;
  };

  function record() {
    if (!element.clientHeight || stale()) return;
    const top = reading_top();
    const node = find_anchor(element, top);
    const keyed = node?.closest("[id]");
    const overflow = element.scrollHeight - element.clientHeight;
    anchor = {
      // Content that fits has no end to keep; treating it as read to the end would scroll new results to the bottom.
      bottom: overflow > 0 && overflow - element.scrollTop < BOTTOM_THRESHOLD,
      node, share: node ? share_of(node, top) : 0, offset: node ? node.getBoundingClientRect().top - top : 0,
      // Re-rendering can replace the node; the nearest element with an id (a message card) is found again by id.
      key: keyed && keyed !== element && element.contains(keyed)
        ? { id: keyed.id, offset: keyed.getBoundingClientRect().top - top } : null,
    };
  }

  /** Where the recorded anchor now is relative to where the reader left it (null without one); content above that grew moves it down. */
  function drift() {
    if (!anchor || !element.clientHeight || stale()) return null;
    const top = reading_top();
    const node = live_node();
    if (node) return node.getBoundingClientRect().top - top - anchor.offset;
    const keyed = keyed_node();
    return keyed ? keyed.getBoundingClientRect().top - top - anchor.key.offset : null;
  }

  function restore() {
    if (options.take_resize?.()) { restore_pending = false; return; }
    // A resize while the reader scrolls (a phone's toolbars, the keyboard) waits: a scrollTop written into a running
    // touch scroll lands on the browser's older offset on iOS and throws the page back.
    if (!can_write()) { restore_pending = true; return; }
    restore_pending = false;
    if (options.stick_bottom ? options.stick_bottom() : anchor?.bottom) element.scrollTop = element.scrollHeight;
    else if (anchor) {
      const node = live_node();
      if (node) {
        const rect = node.getBoundingClientRect();
        // A block originally below the reading line keeps its gap instead of scaling that gap with its height.
        const offset = anchor.offset > 0 ? anchor.offset : -anchor.share * rect.height;
        element.scrollTop += rect.top - reading_top() - offset;
      } else {
        // A replacement card can have different content. Don't scale a missing child's location by the whole card.
        const keyed = keyed_node();
        if (keyed) element.scrollTop += keyed.getBoundingClientRect().top - reading_top() - anchor.key.offset;
      }
    }
    options.after_restore?.();
  }

  const observer = new ResizeObserver(() => {
    // A hidden pane (display: none) reports 0; keep the last layout so showing it again restores the place.
    if (!element.clientWidth || !element.clientHeight || measure() === size) return;
    const measured = size;
    size = measure();
    if (measured) restore();
    if (!restore_pending) record();
  });
  // Finding the anchor measures several boxes; once per frame is enough and keeps the scroll itself from stalling. A scroll
  // the page wrote to keep the position records nothing: it marks the position itself, and a change landing before the
  // next frame would otherwise be taken as where the reader left off.
  let frame = 0;
  const schedule_record = () => {
    if (options.ignore_scroll?.()) return;
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; record(); });
  };
  element.addEventListener("scroll", schedule_record, { passive: true });
  observer.observe(element);
  return {
    stale,
    drift,
    mark: record,
    /** Run a restore that waited for the reader to stop scrolling. */
    settle() { if (restore_pending) { restore(); record(); } },
    disconnect() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", schedule_record);
    },
  };
}

const positions = new WeakMap();

/** `v-keep-reading` on a scroll pane: keep its reading position across resizes. */
export const keep_reading = {
  mounted(element) { positions.set(element, keep_reading_position(element)); },
  unmounted(element) { positions.get(element)?.disconnect(); positions.delete(element); },
};
