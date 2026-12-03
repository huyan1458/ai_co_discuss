/**
 * Viewer.js (MIT) for images: the file preview shows a project image inline (MediaViewer.vue), and a message's image
 * attachment opens full screen with the same tools.
 */
import Viewer from "viewerjs";
import { h, render } from "vue";
import PreviewLoading from "./loading/PreviewLoading.vue";
import "viewerjs/dist/viewer.css";
import { t } from './i18n.js';

/**
 * The viewer only looks at an image and saves it (user 2026-11-18, #4516, #4520): zoom in, zoom out, back to fit,
 * rotate left, rotate right, then with `cloud` given save to the cloud space, and save to this device last: cloud on the
 * left, download on the right, as everywhere both appear (user 2026-11-28, #16458, #16858).
 * `source` returns the current `{ url, name }`; nothing is saved before the image has an address.
 */
export function image_toolbar(source, cloud = null) {
  return { zoomIn: 1, zoomOut: 1, reset: 1, rotateLeft: 1, rotateRight: 1, ...(cloud ? { cloud: { show: 1, click: cloud } } : {}), save: { show: 1, click() {
    const { url, name, save } = source();
    if (save) return save();
    if (!url) return;
    const link = document.createElement("a");
    link.href = url;
    link.download = name || "";
    link.click();
  } } };
}

// How often the cloud button's state is read again while the viewer is open: a copy reports its percent, then "已转存到云盘".
const CLOUD_STATE_MS = 1000;
// Two fingers only pinch to zoom: Viewer.js would also turn the image by any small twist of the fingers (rotateOnGesture,
// rotateOnTouch), which tilts it at odd angles; the toolbar still rotates by 90 degrees.
// An image that fits the view stays centered: dragging only pans an image larger than the view, and no edge of it may
// come inside the view's edge (user 2026-11-26, #13732, as the Windows photo viewer); zooming or turning puts it back in
// bounds. Viewer.js passes the image element, which holds the viewer as `viewer`.
export const IMAGE_ZOOM = { zoomRatio: 0.2, minZoomRatio: 0.05, maxZoomRatio: 40, rotateOnGesture: false, rotateOnTouch: false,
  ready() {
    const save = this.viewer.toolbar.querySelector(".viewer-save");
    save?.setAttribute("aria-label", t('保存图片'));
    save?.setAttribute("title", t('保存图片'));
    one_gesture_at_a_time(this.viewer);
  },
  move(event) {
    const bound = bounded(this.viewer, event.detail.x, event.detail.y);
    if (!bound || (bound.x === event.detail.x && bound.y === event.detail.y)) return;
    event.preventDefault();
    // Viewer.js hooks this handler again for the second move, which is already in bounds and goes through.
    this.viewer.moveTo(bound.x, bound.y);
  },
  zoomed() { keep_in_bounds(this.viewer); },
  rotated() { keep_in_bounds(this.viewer); } };

// How far the two fingers must spread or close before a pinch counts, so resting them on the image changes nothing.
const PINCH_START_PX = 8;

/**
 * On a touch screen one gesture does one thing (user 2026-11-18, #4467): one finger drags, two fingers only zoom. Viewer.js
 * zooms around the fingers' current midpoint, so fingers drifting while they pinch also drag the image; here the point
 * between the fingers is fixed when the pinch starts. From the second finger until every finger has lifted the gesture
 * stays a pinch: a finger left on the glass does not drag. One finger, the mouse and the wheel stay with Viewer.js.
 */
function one_gesture_at_a_time(viewer) {
  const fingers = new Map();
  let pinch = null, origin = null;
  const claim = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const spread = () => { const [first, second] = [...fingers.values()]; return Math.hypot(first.x - second.x, first.y - second.y); };

  /** Take the gesture from Viewer.js, undoing what the first finger had dragged before the second one landed. */
  function start_pinch() {
    viewer.pointers = {};
    viewer.action = false;
    viewer.moveTo(origin.x, origin.y);
    const [first, second] = [...fingers.values()], box = viewer.viewer.getBoundingClientRect();
    pinch = { spread: spread(), width: viewer.imageData.width, zooming: false, over: false,
      pivot: { x: (first.x + second.x) / 2 - box.left, y: (first.y + second.y) / 2 - box.top } };
  }
  function moved(event) {
    if (event.pointerType !== "touch" || !fingers.has(event.pointerId)) return;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!pinch) return;
    claim(event);
    if (pinch.over) return;
    const now = spread();
    if (pinch.zooming) viewer.zoomTo(pinch.width * now / (pinch.spread * viewer.imageData.naturalWidth), false, pinch.pivot);
    else if (Math.abs(now - pinch.spread) >= PINCH_START_PX) Object.assign(pinch, { zooming: true, spread: now });
  }
  function lifted(event) {
    if (event.pointerType !== "touch") return;
    if (pinch) { claim(event); pinch.over = true; }
    fingers.delete(event.pointerId);
    if (fingers.size) return;
    pinch = null;
    document.removeEventListener("pointermove", moved, true);
    document.removeEventListener("pointerup", lifted, true);
    document.removeEventListener("pointercancel", lifted, true);
  }
  viewer.canvas.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || !viewer.viewed) return;
    if (pinch) { claim(event); return; }
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (fingers.size === 1) {
      origin = { x: viewer.imageData.x, y: viewer.imageData.y };
      document.addEventListener("pointermove", moved, { capture: true, passive: false });
      document.addEventListener("pointerup", lifted, true);
      document.addEventListener("pointercancel", lifted, true);
      return;
    }
    claim(event);
    start_pinch();
  }, true);
  // Safari also reports a pinch as gesture events, which Viewer.js would zoom by a second time.
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    viewer.viewer.addEventListener(type, (event) => { if (fingers.size) claim(event); }, { capture: true, passive: false });
  }
}

/**
 * Where the image may sit when asked to sit at `x`, `y` (its unrotated top-left inside the view): an axis it fits on
 * stays centered, an axis it overflows keeps both edges at or beyond the view's edges. Null before an image is shown.
 */
function bounded(viewer, x, y) {
  const { imageData, viewerData, initialImageData: initial } = viewer || {};
  if (!imageData || !viewerData || !initial) return null;
  const turned = Math.abs(imageData.rotate || 0) % 180 === 90;
  const [width, height] = turned ? [imageData.height, imageData.width] : [imageData.width, imageData.height];
  // A quarter turn swaps the box around the same center, so the box's top-left sits `shift` from the image's.
  const axis = (position, box, room, center, shift) => box <= room + 1 ? center : Math.min(-shift, Math.max(room - box - shift, position));
  return { x: axis(x, width, viewerData.width, initial.left + (initial.width - imageData.width) / 2, (imageData.width - width) / 2),
    y: axis(y, height, viewerData.height, initial.top + (initial.height - imageData.height) / 2, (imageData.height - height) / 2) };
}

/** Move the image back inside the bounds after a zoom or turn left it elsewhere. */
function keep_in_bounds(viewer) {
  const bound = bounded(viewer, viewer.imageData?.x, viewer.imageData?.y);
  if (bound && (bound.x !== viewer.imageData.x || bound.y !== viewer.imageData.y)) viewer.moveTo(bound.x, bound.y);
}

/** The image's centered position while it fits inside the view (rotation counted), or null when it is larger. */
function centered(viewer) {
  const { imageData, viewerData, initialImageData: initial } = viewer || {};
  if (!imageData || !viewerData || !initial) return null;
  const turned = Math.abs(imageData.rotate || 0) % 180 === 90;
  const [width, height] = turned ? [imageData.height, imageData.width] : [imageData.width, imageData.height];
  if (width > viewerData.width + 1 || height > viewerData.height + 1) return null;
  // Around the spot Viewer.js first placed the image, which leaves room for its own controls.
  return { x: initial.left + (initial.width - imageData.width) / 2, y: initial.top + (initial.height - imageData.height) / 2 };
}

// A local placeholder lets Viewer build its full-screen controls before a relayed image has an address.
const EMPTY_IMAGE = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";
// The step buttons fade out after this long without pointer, wheel or key activity (user 2026-11-26, #13469).
const STEP_IDLE_MS = 2500;
// Film spacing in CSS pixels, gesture intent slop, and the fraction of a pane needed to select it.
const FILM_GAP = 24;
const SWIPE_SLOP = 8;
const SWIPE_SIDEWAYS_RATIO = 1.5;
// Safari's own back and forward gestures start this close to the screen's edges; a swipe starting there is left to it (#24237).
const SYSTEM_EDGE = 24;
const SWIPE_TRAVEL = .55;
const SWIPE_VELOCITY_MAX_AGE = 65;
const FILM_DAMPING_RATIO = .92;
const ATTACHMENT_PREFETCH_LIMIT = 2 * 1024 * 1024;

/** One interruptible filmstrip for the inline and full-screen Viewer.js hosts. */
export function image_strip(host, options) {
  return new ImageStrip(host, options);
}

class ImageStrip {
  // Unit mass, 3.8 Hz and a damping ratio of .92: brisk and nearly critically damped.
  spring = 2 * Math.PI * 3.8;
  hand_spring = this.spring * 4;
  slots = new Map();
  fingers = new Set();
  events = new AbortController();
  motion_observer = null;
  size_observer = null;
  current = -1;
  target = -1;
  position = 0;
  velocity = 0;
  frame = 0;
  last_time = 0;
  idle = 0;
  group;
  drag = null;
  hand = null;
  outgoing = null;
  masked = null;

  constructor(host, options) {
    this.host = host;
    this.options = options;
    const strip = this.strip = document.createElement("div");
    strip.className = "viewer-filmstrip";
    strip.setAttribute("aria-hidden", "true");
    strip.hidden = true;
    this.buttons = [-1, 1].map(step => this.make_button(step));
    host.classList.add("viewer-gallery");
    host.append(strip, ...this.buttons);
    this.bind();
    this.align_controls();
    this.sync();
  }

  make_button(step) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `viewer-step viewer-step-${step < 0 ? "prev" : "next"}`;
    button.title = step < 0 ? t('上一张') : t('下一张');
    button.setAttribute("aria-label", button.title);
    button.addEventListener("click", () => this.go(step), { signal: this.events.signal });
    return button;
  }

  bind() {
    const signal = this.events.signal;
    const pointers = { pointerdown: "pointer_down", pointermove: "pointer_move",
      pointerup: "pointer_end", pointercancel: "pointer_end" };
    for (const [type, method] of Object.entries(pointers)) {
      window.addEventListener(type, event => this[method](event), { capture: true, signal });
    }
    window.addEventListener("keydown", event => this.on_key(event), { capture: true, signal });
    this.host.addEventListener("wheel", () => this.wake(), { passive: true, signal });
    this.host.addEventListener("focusin", () => this.wake(), { signal });
    this.motion_observer = new MutationObserver(() => {
      if (!this.motion_disabled) return;
      if (this.drag) { this.reset(); this.controls(); }
      else if (this.frame) this.settle();
    });
    this.motion_observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion"] });
    this.size_observer = new ResizeObserver(() => this.align_controls());
    this.size_observer.observe(this.host);
  }

  get motion_disabled() { return document.documentElement.dataset.motion === "off"; }

  width() { return Math.max(1, this.host.clientWidth + FILM_GAP); }
  count() { return this.options.gallery()?.count || 0; }
  clamp(index) { return Math.max(0, Math.min(this.count() - 1, index)); }

  wake() {
    this.host.classList.remove("viewer-steps-idle");
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.buttons.some(button => button.matches(":focus-visible") || matchMedia("(hover: hover)").matches && button.matches(":hover"))) this.wake();
      else this.host.classList.add("viewer-steps-idle");
    }, STEP_IDLE_MS);
  }

  controls() {
    this.buttons[0].hidden = this.target <= 0;
    this.buttons[1].hidden = this.target < 0 || this.target >= this.count() - 1;
  }

  /** Viewer.js fits each image above its bottom toolbar and any visible title. */
  align_controls() {
    const viewer = this.options.viewer();
    if (!viewer?.canvas?.clientHeight) return;
    const height = viewer.canvas.clientHeight;
    const limits = [viewer.toolbar, viewer.title]
      .filter(control => control?.offsetHeight > 0)
      .map(control => control.offsetTop);
    const bottom = Math.max(0, height - Math.min(height, ...limits));
    this.host.style.setProperty("--filmstrip-bottom", `${bottom}px`);
  }

  unmask() {
    if (this.masked) this.masked.classList.remove("viewer-filmstrip-masked");
    this.masked = null;
    this.strip.hidden = true;
  }

  release_slot(index) {
    this.slots.get(index)?.drop();
    this.slots.delete(index);
  }

  slot(index) {
    if (index < 0 || index >= this.count() || this.slots.has(index)) return;
    const pane = document.createElement("div"), image = document.createElement("img");
    pane.className = "viewer-filmstrip-pane";
    pane.hidden = true;
    pane.append(image);
    this.strip.append(pane);
    const read = new AbortController();
    this.slots.set(index, { pane, drop() {
      read.abort();
      pane.remove();
    } });
    Promise.resolve().then(() => this.options.preview(index, read.signal)).then(result => {
      if (!result || read.signal.aborted) return;
      pane.classList.toggle("viewer-filmstrip-thumbnail", Boolean(result.thumbnail));
      image.src = result.url || result;
    }).catch(() => {});
  }

  nearby() {
    const visible = Math.round(this.position);
    for (const index of this.slots.keys()) {
      if (Math.abs(index - visible) > 1 && Math.abs(index - this.target) > 1) this.release_slot(index);
    }
    for (const center of [visible, this.target]) for (const step of [-1, 0, 1]) if (center + step !== this.current) this.slot(center + step);
  }

  snapshot() {
    const viewer = this.options.viewer();
    if (!viewer?.viewed || !viewer.image?.naturalWidth || viewer.image.style.visibility === "hidden") return;
    const image = viewer.image.cloneNode(false), box = viewer.canvas.getBoundingClientRect(), host_box = this.host.getBoundingClientRect();
    const pane = document.createElement("div");
    pane.className = "viewer-filmstrip-pane viewer-filmstrip-snapshot";
    image.style.position = "absolute";
    image.style.left = `${box.left - host_box.left}px`;
    image.style.top = `${box.top - host_box.top}px`;
    pane.append(image);
    this.strip.append(pane);
    this.outgoing = { index: this.current, pane };
    this.masked = viewer.canvas;
    this.masked.classList.add("viewer-filmstrip-masked");
  }

  paint() {
    this.nearby();
    const stride = this.width();
    const offset = index => `translate3d(${(index - this.position) * stride}px,0,0)`;
    for (const [index, { pane }] of this.slots) {
      pane.hidden = index === this.outgoing?.index || Math.abs(index - this.position) >= 1.05;
      if (!pane.hidden) pane.style.transform = offset(index);
    }
    if (this.outgoing) this.outgoing.pane.style.transform = offset(this.outgoing.index);
    this.strip.hidden = false;
  }

  stop_frame() {
    cancelAnimationFrame(this.frame);
    this.frame = this.last_time = 0;
  }

  reset() {
    this.stop_frame();
    this.outgoing?.pane.remove();
    this.outgoing = this.drag = this.hand = null;
    this.unmask();
    this.velocity = 0;
    this.position = this.target = this.current;
  }

  sync() {
    const next = this.options.gallery();
    if (this.group !== next?.group || this.current !== (next?.index ?? -1)) {
      this.current = next?.index ?? -1;
      this.group = next?.group;
      this.reset();
      for (const index of this.slots.keys()) this.release_slot(index);
      this.wake();
    }
    this.controls();
    if (this.current >= 0 && this.count() > 1) this.nearby();
  }

  settle() {
    this.stop_frame();
    this.position = this.target;
    this.velocity = 0;
    if (this.target === this.current) { this.reset(); return; }
    // Keep the arriving preview on screen until the real Viewer.js image is ready.
    this.current = this.target;
    this.outgoing?.pane.remove();
    this.outgoing = null;
    if (!this.motion_disabled) this.paint();
    else this.unmask();
    this.options.select(this.current);
  }

  tick(time) {
    this.frame = 0;
    const dt = Math.min((time - (this.last_time || time - 16)) / 1000, .04);
    this.last_time = time;
    const stiffness = this.hand === null ? this.spring : this.hand_spring;
    const damping = this.hand === null ? FILM_DAMPING_RATIO : 1;
    // Substeps keep the spring stable on both touch and desktop refresh rates.
    const steps = Math.ceil(dt * 240), step = dt / steps;
    for (let index = 0; index < steps; index++) {
      this.velocity += (stiffness ** 2 * ((this.hand ?? this.target) - this.position) - 2 * damping * stiffness * this.velocity) * step;
      this.position += this.velocity * step;
    }
    const resting = Math.abs(this.position - (this.hand ?? this.target)) < .001 && Math.abs(this.velocity) < .02;
    if (resting && this.hand === null) { this.settle(); return; }
    this.paint();
    if (resting) this.stop_frame();
    else this.animate();
  }

  animate() {
    if (this.motion_disabled) { if (this.hand === null) this.settle(); return; }
    if (!this.frame) this.frame = requestAnimationFrame(time => this.tick(time));
  }

  go(step) {
    const next = this.clamp(this.target + step);
    if (this.current < 0 || next === this.target || !this.count()) return false;
    if (!this.outgoing && !this.motion_disabled) this.snapshot();
    this.hand = this.drag = null;
    this.target = next;
    this.controls();
    this.wake();
    this.animate();
    return true;
  }

  pointer_down(event) {
    if (!this.host.contains(event.target)) return;
    this.wake();
    if (event.pointerType !== "touch" || !this.options.viewer()?.canvas?.contains(event.target)) return;
    this.fingers.add(event.pointerId);
    if (this.fingers.size > 1) { this.reset(); this.controls(); return; }
    const viewer = this.options.viewer();
    if (this.count() < 2 || !centered(viewer) || viewer.imageData?.ratio > viewer.initialImageData?.ratio + .001) return;
    if (event.clientX < SYSTEM_EDGE || event.clientX > window.innerWidth - SYSTEM_EDGE) return;
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: this.position, active: false, last: this.position, time: event.timeStamp, speed: 0 };
  }

  pointer_move(event) {
    if (this.host.contains(event.target)) this.wake();
    if (event.pointerId !== this.drag?.id) return;
    const dx = event.clientX - this.drag.x, dy = event.clientY - this.drag.y;
    if (!this.drag.active) {
      if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return;
      if (Math.abs(dx) <= SWIPE_SIDEWAYS_RATIO * Math.abs(dy)) { this.drag = null; return; }
      this.drag.start = this.position;
      this.drag.active = true;
      if (!this.outgoing && !this.motion_disabled) this.snapshot();
    }
    const wanted = this.drag.start - dx / this.width(), limit = this.clamp(wanted);
    const excess = wanted - limit;
    this.hand = limit + excess / (3 + 4 * Math.abs(excess));
    const elapsed = (event.timeStamp - this.drag.time) / 1000;
    if (elapsed > 0) this.drag.speed = (this.hand - this.drag.last) / elapsed;
    Object.assign(this.drag, { last: this.hand, time: event.timeStamp });
    this.animate();
  }

  pointer_end(event) {
    this.fingers.delete(event.pointerId);
    if (event.pointerId !== this.drag?.id) return;
    const held = this.drag;
    this.drag = null;
    if (!held.active) return;
    if (event.type === "pointerup") {
      // Where the strip would coast under release damping, with travel limited to one stop per drag.
      const recent = event.timeStamp - held.time < SWIPE_VELOCITY_MAX_AGE;
      const speed = recent ? held.speed : this.velocity;
      const projected = this.hand + speed / (2 * FILM_DAMPING_RATIO * this.spring);
      const base = this.clamp(Math.round(held.start));
      this.target = this.clamp(Math.max(base - 1, Math.min(base + 1, Math.round(base + (projected - base) / SWIPE_TRAVEL))));
    }
    this.hand = null;
    this.controls();
    this.animate();
  }

  on_key(event) {
    if ((event.key !== "ArrowLeft" && event.key !== "ArrowRight") || event.defaultPrevented
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || !this.options.keyboard(event)) return;
    if (event.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=slider], [role=separator]")) return;
    if (this.count() < 2 && !this.options.fullscreen) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.go(event.key === "ArrowLeft" ? -1 : 1);
  }

  ready() {
    this.align_controls();
    if (!this.frame && this.hand === null && this.target === this.current) this.unmask();
  }

  destroy() {
    this.events.abort();
    this.motion_observer.disconnect();
    this.size_observer.disconnect();
    this.host.style.removeProperty("--filmstrip-bottom");
    clearTimeout(this.idle);
    this.reset();
    for (const index of this.slots.keys()) this.release_slot(index);
    this.strip.remove();
    this.buttons.forEach(button => button.remove());
    this.host.classList.remove("viewer-gallery", "viewer-steps-idle");
  }
}

// Attachment previews cap width at 720 (360 for oversized PNGs) and height at 1600.
const THUMBNAIL_WIDTH_CAPS = [360, 720];
const THUMBNAIL_HEIGHT_CAP = 1600;

/** Update the full-screen fit, whose Viewer.js center already accounts for the bottom toolbar and title. */
function fit_attachment(viewer, natural_width, natural_height, thumbnail = false) {
  const { initialImageData: initial, imageData: current, viewerData, options } = viewer;
  const center_x = initial.left + initial.width / 2, center_y = initial.top + initial.height / 2;
  const aspect_ratio = natural_width / natural_height;
  // Only previews at a resize cap are likely to represent a larger original. Ordinary images stay at most 1:1.
  const expand = thumbnail && (THUMBNAIL_WIDTH_CAPS.includes(natural_width) || natural_height === THUMBNAIL_HEIGHT_CAP);
  const fit_width = Math.min(viewerData.width, 2 * center_y * aspect_ratio) * options.initialCoverage;
  const width = expand ? fit_width : Math.min(fit_width, natural_width), height = width / aspect_ratio;
  const x = center_x - width / 2, y = center_y - height / 2;
  const untouched = current.width === initial.width && current.x === initial.x && current.y === initial.y
    && current.rotate === initial.rotate;
  viewer.initialImageData = { ...initial, x, y, left: x, top: y, width, height, aspectRatio: aspect_ratio,
    naturalWidth: natural_width, naturalHeight: natural_height, ratio: width / natural_width };
  if (untouched) viewer.reset();
  else {
    // Keep the on-screen center, scale in CSS pixels and rotation, then rebase both double-click ratios.
    const height = current.width / aspect_ratio;
    const y = current.y + (current.height - height) / 2;
    Object.assign(current, { naturalWidth: natural_width, naturalHeight: natural_height, aspectRatio: aspect_ratio,
      height, y, top: y, ratio: current.width / natural_width, oldRatio: current.oldRatio * current.naturalWidth / natural_width });
    viewer.renderImage();
    keep_in_bounds(viewer);
  }
}

/**
 * Open immediately, resolve the image address in the background, and release the viewer when closed. `files` are the
 * images that can be stepped through, `index` the one shown first; side buttons and the left / right arrow keys step
 * between them (user 2026-11-26, #12354), and on a touch screen a sideways swipe does too while the image fits the view;
 * the side buttons fade out when left idle and come back on any activity (user 2026-11-26, #13469). `load_url(file)`
 * resolves one file's address; `load_thumbnail(file)` its smaller copy's, or "" when it has none: that copy shows first
 * and the original takes its place once read. `cloud`, for a message's images:
 * `{ block(file), save(file), can_load?(file), load?(file), download?(file), notify?(level, msg) }`, where `block` says
 * why "转存到云盘" is greyed out for that image ("" when it is not) or null when there is no such button, and
 * `can_load`/`load` let a remote browser switch to the temporary cloud route. `download` resolves the save URL from the
 * displayed address and re-signs cloud links as downloads.
 */
export function open_image_viewer(files, index, load_url, load_thumbnail = () => Promise.resolve(""), cloud = null) {
  const image = document.createElement("img");
  const source = document.createElement("div"), cover = document.createElement("div");
  source.append(image);
  image.src = EMPTY_IMAGE;
  // `shown_url` is the address on screen (a smaller copy for a moment), `loaded_url` the original, the one saved.
  let closed = false, loaded_url = "", shown_url = "", current = index, reading = 0;
  let showing_thumbnail = false, pending_original = null, loading_via_cloud = false;
  const file_name = () => files[current].file_name || "";
  const title = () => files.length > 1 ? t('{name} · {index}/{total}', { name: file_name(), index: current + 1, total: files.length }) : file_name();
  const can_cloud_load = (file) => Boolean(cloud?.can_load?.(file) && cloud?.load);
  cover.style.cssText = "position:absolute;inset:40px 0 70px;display:flex;justify-content:center;pointer-events:none;z-index:1";
  let strip, cloud_timer = 0, first_hint, cloud_transfer, preload = null, auto_attempted = false;
  let original_read = null, failed_image = false;
  // The button is there for every image or none, so stepping between images never moves the tools.
  const with_cloud = Boolean(cloud) && cloud.block(files[index]) !== null;
  let local_controls = [], local_pending = false;
  function show_local_state() {
    const file = files[current];
    for (const [action, button, label] of local_controls) {
      const blocked = action === "open" && cloud.local_open_blocked?.(file);
      button.disabled = local_pending || !cloud.can_open_local(file) || Boolean(blocked);
      button.title = blocked ? t('可执行文件不能直接打开，请在文件夹中查看') : label;
      button.style.opacity = button.disabled ? ".45" : "";
    }
  }
  function add_local_controls() {
    const toolbar = viewer.toolbar?.querySelector("ul");
    if (!toolbar || !files.some((item) => cloud?.can_open_local?.(item))) return;
    const before = toolbar.querySelector(".viewer-cloud, .viewer-save");
    const actions = [
      ["open", t('在本地打开'), '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'],
      ["reveal", t('在文件夹中显示'), '<path d="M3 18V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2M3 18a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2l2-7H6l-3 7z"/>'],
    ];
    local_controls = actions.map(([action, label, icon]) => {
      const item = document.createElement("li"), button = document.createElement("button");
      button.type = "button";
      button.style.cssText = "position:absolute;inset:0;display:grid;place-items:center";
      button.setAttribute("aria-label", label);
      button.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#e6e8ec" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
      button.onclick = async (event) => {
        event.stopPropagation();
        show_local_state();
        if (button.disabled) return;
        const file = files[current];
        local_pending = true;
        show_local_state();
        try {
          const answer = await cloud.local_open(file, action);
          if (answer.path) file.local_path = answer.path;
        } catch (error) { cloud.notify?.("error", error.message); }
        finally { local_pending = false; show_local_state(); }
      };
      item.append(button);
      toolbar.insertBefore(item, before);
      return [action, button, label];
    });
    show_local_state();
  }
  /** Grey out the cloud button for an image it does not apply to, its tooltip saying why. */
  function show_cloud_state() {
    const control = with_cloud && viewer.toolbar?.querySelector(".viewer-cloud");
    if (!control || closed) return;
    const reason = cloud.block(files[current]) || "";
    const label = reason || t("把 {name} 转存到云盘", { name: file_name() });
    control.setAttribute("aria-label", label);
    control.setAttribute("title", label);
    control.setAttribute("aria-disabled", reason ? "true" : "false");
    control.classList.toggle("is-disabled", Boolean(reason));
  }
  function save_to_cloud() {
    if (closed || cloud.block(files[current])) return;
    cloud.save(files[current]);
    show_cloud_state();
  }
  async function save_attachment(file, displayed_url) {
    try {
      const url = await cloud.download(file, displayed_url);
      if (!url) return;
      const link = document.createElement("a");
      link.href = url;
      link.download = file.file_name || "";
      link.rel = "noopener";
      link.click();
    } catch (error) {
      cloud?.notify?.("error", error?.message || t("图片保存失败，请重试"));
    }
  }
  /** Show full skeleton before any picture arrives, or a compact top bar over a thumbnail while the original loads. */
  function clear_load_hint() {
    first_hint?.(false);
    first_hint = null;
  }

  function finish_cloud_transfer(result) {
    cloud_transfer?.(result);
    cloud_transfer = null;
  }

  function cancel_preload() {
    if (!preload) return;
    preload.onload = preload.onerror = null;
    preload.src = "";
    preload = null;
  }

  function hide_image() {
    if (viewer.image) viewer.image.style.visibility = "hidden";
  }

  function finish_original(url) {
    strip?.ready();
    loaded_url = url;
    pending_original = null;
    showing_thumbnail = false;
    if (viewer.image) viewer.image.style.visibility = "";
    first_hint?.(true);
    first_hint = null;
    finish_cloud_transfer("complete");
    render(null, cover);
  }

  function render_loading(via_cloud) {
    if (closed) return;
    const thumbnail_visible = showing_thumbnail && viewer.viewed && viewer.image?.style.visibility !== "hidden";
    const label = thumbnail_visible
      ? (via_cloud ? t("正在通过云盘加速加载原图…") : t("正在加载原图…"))
      : (via_cloud ? t("正在通过云盘加速打开…") : t("正在载入图片…"));
    render(h(PreviewLoading, { label, cloud: via_cloud, compact: thumbnail_visible,
      class: thumbnail_visible ? "viewer-original-status" : undefined }), cover);
  }
  const viewer = new Viewer(image, { navbar: false, title: [1, title],
    toolbar: image_toolbar(() => ({
      url: loaded_url,
      name: file_name(),
      ...(loaded_url && cloud?.download ? { save: () => save_attachment(files[current], loaded_url) } : {}),
    }), with_cloud ? save_to_cloud : null),
    transition: false, toggleOnDblclick: true, ...IMAGE_ZOOM,
    shown() {
      add_local_controls();
      show_cloud_state();
      if (with_cloud || local_controls.length) cloud_timer = setInterval(() => { show_cloud_state(); show_local_state(); }, CLOUD_STATE_MS);
      viewer.viewer.append(cover);
      strip = image_strip(viewer.viewer, {
        fullscreen: true, viewer: () => viewer, keyboard: () => true,
        gallery: () => ({ group: files, index: current, count: files.length }), select: select_image,
        async preview(index, signal) {
          const file = files[index];
          const thumbnail = await Promise.resolve(load_thumbnail({ ...file, prefetch: true })).catch(() => "");
          if (signal.aborted) return "";
          if (thumbnail) return { url: thumbnail, thumbnail: true };
          // A local/embedded address can be used as is. Prefetch must not take over a message card's read.
          if (!file.url && file.size > ATTACHMENT_PREFETCH_LIMIT) return "";
          return load_url(file, { signal, takeover: false });
        },
      });
    },
    viewed() {
      if (pending_original && pending_original.read === reading && viewer.image?.src === pending_original.url) {
        finish_original(pending_original.url);
      } else if (showing_thumbnail && !loaded_url && shown_url && viewer.image?.src === shown_url) {
        fit_attachment(viewer, viewer.imageData.naturalWidth, viewer.imageData.naturalHeight, true);
        viewer.image.style.visibility = "";
        strip?.ready();
        render_loading(loading_via_cloud);
      } else if (loaded_url && viewer.image?.src === loaded_url) {
        render(null, cover);
      }
    },
    hidden() {
      closed = true;
      clear_load_hint();
      finish_cloud_transfer("cancelled");
      cancel_preload();
      original_read?.abort();
      clearInterval(cloud_timer);
      strip?.destroy();
      render(null, cover);
      viewer.destroy();
    } });
  function select_image(next) {
    if (closed) return;
    current = next;
    hide_image();
    auto_attempted = false;
    failed_image = false;
    clear_load_hint();
    showing_thumbnail = false;
    pending_original = null;
    loaded_url = "";
    shown_url = "";
    show_cloud_state();
    show_local_state();
    load(false);
  }
  function failed(error) {
    if (closed) return;
    clear_load_hint();
    finish_cloud_transfer("failed");
    cancel_preload();
    original_read?.abort();
    reading++;
    pending_original = null;
    loaded_url = "";
    shown_url = "";
    showing_thumbnail = false;
    failed_image = true;
    strip?.ready();
    hide_image();
    const actions = [
      h("button", { type: "button", class: "viewer-retry", onClick: () => load(false) }, t('重新读取图片')),
    ];
    if (can_cloud_load(files[current])) {
      actions.push(h("button", { type: "button", class: "viewer-cloud-load", onClick: () => load(true) }, t('通过云盘打开')));
    }
    render(h("div", { class: "viewer-failed" }, [
      h("p", error.message || t('图片读取失败')),
      h("div", { class: "viewer-failed-actions" }, actions),
    ]), cover);
  }
  /** Put one address on screen, fitted to the view. */
  function show(address) {
    image.src = address;
    image.alt = file_name();
    shown_url = image.src;
    viewer.update();
    viewer.view(0);
  }
  function display_original(address, read) {
    if (closed || read !== reading) return;
    const on_error = () => { if (!closed && read === reading) failed(new Error(t('图片读取失败'))); };
    if (showing_thumbnail && viewer.viewed && viewer.image) {
      const target = viewer.image;
      const on_load = () => {
        if (closed || read !== reading || target !== viewer.image) return;
        fit_attachment(viewer, target.naturalWidth, target.naturalHeight);
        finish_original(target.src);
      };
      if (target.src === new URL(address, location.href).href && target.complete && target.naturalWidth > 0) { on_load(); return; }
      target.addEventListener("load", on_load, { once: true });
      target.addEventListener("error", on_error, { once: true });
      image.src = target.src = address;
      shown_url = target.src;
      return;
    }
    image.src = address;
    pending_original = { read, url: image.src };
    show(address);
    viewer.image?.addEventListener("error", on_error, { once: true });
  }

  function show_original(address, read) {
    if (!showing_thumbnail || /^(blob|data):/i.test(address)) { display_original(address, read); return; }
    const original = preload = new Image();
    original.onload = () => {
      if (preload !== original) return;
      preload = null;
      display_original(address, read);
    };
    original.onerror = () => { if (preload === original && read === reading) failed(new Error(t('图片读取失败'))); };
    original.src = address;
  }

  async function load(via_cloud = false) {
    const read = ++reading, file = files[current];
    clear_load_hint();
    finish_cloud_transfer("cancelled");
    cancel_preload();
    original_read?.abort();
    original_read = via_cloud ? null : new AbortController();
    loaded_url = "";
    pending_original = null;
    loading_via_cloud = via_cloud;
    if (!via_cloud || !viewer.viewed || viewer.image?.style.visibility === "hidden") showing_thumbnail = false;
    render_loading(via_cloud);
    const show_thumbnail = url => {
      if (url && !closed && read === reading && !loaded_url && !pending_original) {
        showing_thumbnail = true;
        show(url);
      }
    };
    let cloud_started = via_cloud ? Date.now() : undefined;
    const on_cloud = (enabled = true) => {
      if (closed || read !== reading || loaded_url || loading_via_cloud === enabled) return;
      auto_attempted = true;
      cloud_started = enabled ? Date.now() : undefined;
      clear_load_hint();
      loading_via_cloud = enabled;
      render_loading(enabled);
    };
    try {
      const on_cloud_transfer = finish => {
        if (closed || read !== reading) { finish("cancelled"); return; }
        auto_attempted = true;
        cloud_transfer = finish;
      };
      const original = via_cloud ? cloud.load(file) : load_url(file, {
        signal: original_read.signal, on_cloud,
        ...(!auto_attempted && can_cloud_load(file) ? { on_cloud_transfer } : {}),
      });
      if (!via_cloud && !failed_image) {
        const preview = load_thumbnail(file);
        if (typeof preview === "string") show_thumbnail(preview);
        else Promise.resolve(preview).then(show_thumbnail).catch(() => {});
      }
      const address = await original;
      if (closed || read !== reading) return;
      if (!via_cloud && cloud?.is_external?.(address)) on_cloud();
      if (!/^(blob|data):/i.test(address)) {
        first_hint = cloud?.first_hint?.(file, () => closed || read !== reading || Boolean(loaded_url),
          { kind: "image", cloud: loading_via_cloud, signal: original_read?.signal, started: cloud_started });
      }
      show_original(address, read);
    } catch (error) { if (read === reading) failed(error); }
  }
  image.alt = file_name();
  viewer.show();
  load();
}

export { Viewer };
