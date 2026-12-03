import { createApp } from "vue";
import ui from "@nuxt/ui/vue-plugin";
import App from "./App.vue";
import { i18n_plugin } from "./i18n.js";
import { keep_reading } from "./scroll-anchor.js";
import { float_box } from "./float-box.js";
import "./theme.css";
import "./channel.css";

// `?scrolldebug` turns on the transcript's scroll log for this tab; read now, before opening a room rewrites the address.
try { if (new URLSearchParams(location.search).has("scrolldebug")) sessionStorage.setItem("scrolldebug", "1"); } catch { /* Storage may be unavailable. */ }

/** Mount the channel workspace once over the shared discussion controller. */
function mount_workspace() {
  createApp(App).use(ui).use(i18n_plugin).directive("keep-reading", keep_reading).directive("float-box", float_box).mount("#modern-root");
}

const KEYBOARD_SETTLE_MS = 120;

/**
 * The workspace is one 100dvh screen that scrolls only inside its panes. iOS Safari scrolls the whole page to keep a
 * focused input above the keyboard and, when the input loses focus (the composer locks while sending), keeps that offset
 * after the keyboard closes, leaving the layout shifted up until the next tap. Put the page back once nothing is typing.
 */
function restore_page_scroll() {
  setTimeout(() => {
    const active = document.activeElement;
    if (active?.matches?.("input, textarea, select, [contenteditable='true']")) return;
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  }, KEYBOARD_SETTLE_MS);
}
document.addEventListener("focusout", restore_page_scroll);
window.visualViewport?.addEventListener("resize", restore_page_scroll);

const KEYBOARD_MIN_HEIGHT_PX = 120;

/**
 * The iOS keyboard (and its floating form toolbar) overlays a 100dvh layout instead of shrinking it, so the composer at
 * the bottom ends up behind the toolbar. While the keyboard is open, size the workspace to the visible area and pin it to
 * the top so the composer sits directly above the keyboard; clear the override once the keyboard closes.
 */
let keyboard_free_width = 0;
let keyboard_free_height = 0;

/**
 * Height the visible area would have without the keyboard. Some iOS Safari versions shrink `innerHeight` together with
 * the visual viewport when the keyboard opens, so it alone cannot reveal the keyboard; the tallest visible area seen at
 * the current width can. A width change (rotation) starts the record over.
 */
function keyboard_free_viewport_height(viewport) {
  if (window.innerWidth !== keyboard_free_width) {
    keyboard_free_width = window.innerWidth;
    keyboard_free_height = 0;
  }
  keyboard_free_height = Math.max(keyboard_free_height, window.innerHeight, viewport.height);
  return keyboard_free_height;
}

function fit_workspace_to_keyboard() {
  const viewport = window.visualViewport;
  const root = document.documentElement.style;
  const open_height = keyboard_free_viewport_height(viewport);
  if (viewport.scale > 1.01 || open_height - viewport.height < KEYBOARD_MIN_HEIGHT_PX) {
    root.removeProperty("--keyboard-viewport-height");
    root.removeProperty("--keyboard-inset");
    return;
  }
  root.setProperty("--keyboard-viewport-height", `${Math.round(viewport.height)}px`);
  // Bars fixed to the window's bottom (the docked annotation bar) rise by this much to sit above the keyboard too.
  // Left behind it, the browser pans the visible area down to reveal the focused bar, and the fitted workspace then
  // ends halfway up the screen over an empty band (user 2026-11-20, #6103).
  root.setProperty("--keyboard-inset", `${Math.max(0, Math.round(window.innerHeight - viewport.height))}px`);
  if (window.scrollY) window.scrollTo(0, 0);
}
window.visualViewport?.addEventListener("resize", fit_workspace_to_keyboard);
if (window.visualViewport) keyboard_free_viewport_height(window.visualViewport);

/**
 * With the workspace fitted to the keyboard there is nothing to scroll the page to, yet iOS still scrolls it while typing
 * (the candidate bar changes the keyboard's height, and it keeps the caret in view), shifting the whole layout up and
 * back. Put it back at once whenever that happens.
 */
function keep_page_pinned() {
  if (!document.documentElement.style.getPropertyValue("--keyboard-viewport-height")) return;
  // Android Chrome pans the visible area without scrolling the page, so only the viewport's offset shows it.
  if (window.scrollX || window.scrollY || window.visualViewport?.offsetTop) window.scrollTo(0, 0);
}
window.addEventListener("scroll", keep_page_pinned, { passive: true });
window.visualViewport?.addEventListener("scroll", keep_page_pinned);

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount_workspace);
else mount_workspace();
