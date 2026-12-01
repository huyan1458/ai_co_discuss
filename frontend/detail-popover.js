/**
 * Shared coordination for compact detail popovers (ExecutionDetails, TokenUsage, ContextMeter, AccountQuotas):
 * 1. Only one detail popover may stay open at a time (including on touch devices where triggers stop click propagation).
 * 2. Inside a room transcript, collision padding stays clear of the floating topbar and composer dock, and initial
 *    side flips to the roomier side before async content loads.
 * 3. Scrolling the owning list closes the open popover instead of leaving it pinned over the topbar or composer.
 */
import { computed, onBeforeUnmount, shallowRef, toValue, watch } from "vue";

const EDGE_GAP = 8;
const SCROLL_CLOSE_PX = 16;
const PREFERRED_MIN_HEIGHT = 220;
const MIN_SAFE_HEIGHT = 96;

const active_popover = shallowRef(null);

/** Nearest scrollable ancestor of `element` (preferring `.channel-transcript`), or null. */
function find_scroll_container(element) {
  if (!element) return null;
  const transcript = element.closest(".channel-transcript");
  if (transcript) return transcript;
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    const scrolls_y = /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight;
    const scrolls_x = /(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth;
    if (scrolls_y || scrolls_x) return node;
  }
  return null;
}

/** Safe viewport rectangle for a popover anchored to `element`, avoiding topbar and composer. */
export function measure_safe_bounds(element) {
  const vw = window.innerWidth, vh = window.innerHeight;
  let top = 0, bottom = vh, left = 0, right = vw;
  if (!element) return { top, bottom, left, right };
  const topbar = element.closest(".channel-main")?.querySelector(":scope > .channel-topbar");
  const topbar_rect = topbar?.getBoundingClientRect();
  if (topbar_rect && topbar_rect.height > 0) top = Math.max(top, topbar_rect.bottom);
  const transcript = element.closest(".channel-transcript");
  if (transcript) {
    const tr = transcript.getBoundingClientRect();
    top = Math.max(top, tr.top);
    bottom = Math.min(bottom, tr.bottom);
    left = Math.max(left, tr.left);
    right = Math.min(right, tr.right);
    const composer = transcript.closest(".channel-conversation")?.querySelector(":scope > .channel-composer-dock");
    const cr = composer?.getBoundingClientRect();
    if (cr && cr.height > 0) bottom = Math.min(bottom, cr.top);
  }
  if (bottom - top < MIN_SAFE_HEIGHT) return { top: 0, bottom: vh, left: 0, right: vw };
  return { top, bottom, left, right };
}

/** Choose 'top' or 'bottom' before mounting so async panels open on the roomier side without jumping. */
export function choose_popover_side(trigger_rect, bounds, preferred_side = "top") {
  if (!trigger_rect || (preferred_side !== "top" && preferred_side !== "bottom")) return preferred_side;
  const above = Math.max(0, trigger_rect.top - (bounds.top + EDGE_GAP));
  const below = Math.max(0, (bounds.bottom - EDGE_GAP) - trigger_rect.bottom);
  if (preferred_side === "top" && above < PREFERRED_MIN_HEIGHT && below > above) return "bottom";
  if (preferred_side === "bottom" && below < PREFERRED_MIN_HEIGHT && above > below) return "top";
  return preferred_side;
}

/** Close whichever detail popover is currently open. */
export function close_detail_popover() {
  active_popover.value = null;
}

/** Bind one detail popover to single-open coordination, safe-area avoidance, and scroll dismissal. */
export function use_detail_popover({ side = "top", align = "start", sideOffset = 6 } = {}) {
  const token = Symbol("detail-popover");
  let trigger = null;
  const layout = shallowRef({
    side: toValue(side),
    padding: { top: EDGE_GAP, right: EDGE_GAP, bottom: EDGE_GAP, left: EDGE_GAP },
  });

  function measure() {
    const bounds = measure_safe_bounds(trigger);
    const vw = window.innerWidth, vh = window.innerHeight;
    const trigger_rect = trigger?.getBoundingClientRect() ?? null;
    layout.value = {
      side: choose_popover_side(trigger_rect, bounds, toValue(side)),
      padding: {
        top: Math.max(EDGE_GAP, Math.round(bounds.top) + EDGE_GAP),
        bottom: Math.max(EDGE_GAP, Math.round(vh - bounds.bottom) + EDGE_GAP),
        left: Math.max(EDGE_GAP, Math.round(bounds.left) + EDGE_GAP),
        right: Math.max(EDGE_GAP, Math.round(vw - bounds.right) + EDGE_GAP),
      },
    };
  }

  function remember_trigger(event) {
    if (!(event?.currentTarget instanceof Element)) return;
    const changed = trigger !== event.currentTarget;
    trigger = event.currentTarget;
    if (changed && open.value) measure();
  }

  const open = computed({
    get: () => active_popover.value === token,
    set: (next) => {
      if (next) {
        measure();
        active_popover.value = token;
      } else if (active_popover.value === token) {
        active_popover.value = null;
      }
    },
  });

  const content = computed(() => ({
    side: layout.value.side,
    align: toValue(align),
    sideOffset,
    collisionPadding: layout.value.padding,
    avoidCollisions: true,
    sideFlip: true,
    hideWhenDetached: true,
  }));

  watch(open, (opened, _prev, on_cleanup) => {
    if (!opened) return;
    const scroller = find_scroll_container(trigger);
    const start_top = scroller ? scroller.scrollTop : 0;
    const start_left = scroller ? scroller.scrollLeft : 0;
    const on_scroll = () => {
      if (Math.abs(scroller.scrollTop - start_top) > SCROLL_CLOSE_PX
          || Math.abs(scroller.scrollLeft - start_left) > SCROLL_CLOSE_PX) {
        open.value = false;
      }
    };
    const on_resize = () => measure();
    scroller?.addEventListener("scroll", on_scroll, { passive: true });
    window.addEventListener("resize", on_resize, { passive: true });
    window.visualViewport?.addEventListener("resize", on_resize, { passive: true });
    on_cleanup(() => {
      scroller?.removeEventListener("scroll", on_scroll);
      window.removeEventListener("resize", on_resize);
      window.visualViewport?.removeEventListener("resize", on_resize);
    });
  });

  onBeforeUnmount(() => {
    if (active_popover.value === token) active_popover.value = null;
  });

  return { open, content, remember_trigger };
}
