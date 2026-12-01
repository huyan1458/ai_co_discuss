/**
 * Viewer.js (MIT) for images: the file preview shows a project image inline (MediaViewer.vue), and a message's image
 * attachment opens full screen with the same tools.
 */
import Viewer from "viewerjs";
import { h, render } from "vue";
import PreviewLoading from "./PreviewLoading.vue";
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
    pinch = { spread: spread(), ratio: viewer.imageData.ratio, zooming: false, over: false,
      pivot: { x: (first.x + second.x) / 2 - box.left, y: (first.y + second.y) / 2 - box.top } };
  }
  function moved(event) {
    if (event.pointerType !== "touch" || !fingers.has(event.pointerId)) return;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!pinch) return;
    claim(event);
    if (pinch.over) return;
    const now = spread();
    if (pinch.zooming) viewer.zoomTo(pinch.ratio * now / pinch.spread, false, pinch.pivot);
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
// A one-finger swipe steps when it travels this far sideways, and mostly sideways.
const SWIPE_MIN_PX = 50;
const SWIPE_SIDEWAYS_RATIO = 1.5;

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
  const steps = files.length > 1 ? [-1, 1].map((step) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `viewer-step viewer-step-${step < 0 ? "prev" : "next"}`;
    button.setAttribute("aria-label", step < 0 ? t('上一张') : t('下一张'));
    button.title = button.getAttribute("aria-label");
    button.addEventListener("click", () => go(step));
    return button;
  }) : [];
  let idle_timer = 0, swipe = null, cloud_timer = 0, hint_timer = 0, preload = null, auto_attempted = false;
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
  const touches = new Set();
  /** Show the step buttons again and fade them out after a while without activity; a mouse resting on one keeps them. */
  function wake_steps() {
    if (!steps.length || closed) return;
    viewer.viewer?.classList.remove("viewer-steps-idle");
    clearTimeout(idle_timer);
    idle_timer = setTimeout(() => {
      if (closed) return;
      if (matchMedia("(hover: hover)").matches && steps.some((button) => button.matches(":hover"))) { wake_steps(); return; }
      viewer.viewer?.classList.add("viewer-steps-idle");
    }, STEP_IDLE_MS);
  }
  // On the window in the capture phase: the pinch handling claims touch events further down and stops them there.
  const on_pointer = (event) => {
    if (closed || !viewer.viewer) return;
    if (event.type === "pointermove" || event.type === "pointerdown") {
      if (!viewer.viewer.contains(event.target)) return;
      wake_steps();
      if (event.type === "pointermove" || event.pointerType !== "touch") return;
      touches.add(event.pointerId);
      // Only a lone finger on an image that fits the view swipes: a larger image is being dragged, two fingers pinch.
      swipe = touches.size === 1 && steps.length && centered(viewer) ? { x: event.clientX, y: event.clientY } : null;
      return;
    }
    if (!touches.delete(event.pointerId)) return;
    if (event.type === "pointerup" && swipe && !touches.size) {
      const dx = event.clientX - swipe.x, dy = event.clientY - swipe.y;
      if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > SWIPE_SIDEWAYS_RATIO * Math.abs(dy)) go(dx < 0 ? 1 : -1);
    }
    if (!touches.size) swipe = null;
  };
  const pointer_events = ["pointerdown", "pointermove", "pointerup", "pointercancel"];
  const on_key = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    // Viewer.js would also take the arrow keys; here they only step between the images.
    event.preventDefault();
    event.stopImmediatePropagation();
    go(event.key === "ArrowLeft" ? -1 : 1);
  };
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
    clearTimeout(hint_timer);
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

  function finish_original(url, automatic) {
    loaded_url = url;
    pending_original = null;
    showing_thumbnail = false;
    if (viewer.image) viewer.image.style.visibility = "";
    clear_load_hint();
    render(null, cover);
    if (automatic) cloud?.notify?.("info", t('“{name}”打开较慢，已通过云盘打开', { name: file_name() }));
  }

  function render_loading(via_cloud) {
    if (closed) return;
    const thumbnail_visible = showing_thumbnail && viewer.viewed && viewer.image?.style.visibility !== "hidden";
    render(thumbnail_visible ? null : h(PreviewLoading, { label: via_cloud ? t("正在通过云盘打开…") : t("正在载入图片…") }), cover);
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
      viewer.viewer.append(cover, ...steps);
      for (const type of pointer_events) window.addEventListener(type, on_pointer, true);
      viewer.viewer.addEventListener("wheel", wake_steps, { passive: true });
      wake_steps();
    },
    viewed() {
      if (pending_original && pending_original.read === reading && viewer.image?.src === pending_original.url) {
        finish_original(pending_original.url, pending_original.automatic);
      } else if (showing_thumbnail && !loaded_url && shown_url && viewer.image?.src === shown_url) {
        viewer.image.style.visibility = "";
        render_loading(loading_via_cloud);
      } else if (loaded_url && viewer.image?.src === loaded_url) {
        render(null, cover);
      }
    },
    hidden() {
      closed = true;
      clear_load_hint();
      cancel_preload();
      original_read?.abort();
      clearTimeout(idle_timer);
      clearInterval(cloud_timer);
      for (const type of pointer_events) window.removeEventListener(type, on_pointer, true);
      document.removeEventListener("keydown", on_key, true);
      render(null, cover);
      viewer.destroy();
    } });
  /** Show the image `step` places away; the first and last image have no further step. */
  function go(step) {
    const next = current + step;
    if (closed || next < 0 || next >= files.length) return;
    current = next;
    hide_image();
    auto_attempted = false;
    failed_image = false;
    clear_load_hint();
    showing_thumbnail = false;
    pending_original = null;
    loaded_url = "";
    shown_url = "";
    show_steps();
    show_cloud_state();
    show_local_state();
    wake_steps();
    load(false);
  }
  function show_steps() {
    if (steps.length) { steps[0].hidden = current === 0; steps[1].hidden = current === files.length - 1; }
  }
  function failed(error) {
    if (closed) return;
    clear_load_hint();
    cancel_preload();
    original_read?.abort();
    reading++;
    pending_original = null;
    loaded_url = "";
    shown_url = "";
    showing_thumbnail = false;
    failed_image = true;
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
  function display_original(address, read, automatic) {
    if (closed || read !== reading) return;
    const on_error = () => { if (!closed && read === reading) failed(new Error(t('图片读取失败'))); };
    if (showing_thumbnail && viewer.viewed && viewer.image) {
      const target = viewer.image;
      const on_load = () => { if (!closed && read === reading) finish_original(target.src, automatic); };
      if (target.src === new URL(address, location.href).href && target.complete && target.naturalWidth > 0) { on_load(); return; }
      target.addEventListener("load", on_load, { once: true });
      target.addEventListener("error", on_error, { once: true });
      image.src = target.src = address;
      shown_url = target.src;
      return;
    }
    image.src = address;
    pending_original = { read, url: image.src, automatic };
    show(address);
    viewer.image?.addEventListener("error", on_error, { once: true });
  }

  function show_original(address, read, automatic) {
    if (!showing_thumbnail || /^(blob|data):/i.test(address)) { display_original(address, read, automatic); return; }
    const original = preload = new Image();
    original.onload = () => {
      if (preload !== original) return;
      preload = null;
      display_original(address, read, automatic);
    };
    original.onerror = () => { if (preload === original && read === reading) failed(new Error(t('图片读取失败'))); };
    original.src = address;
  }

  async function load(via_cloud = false, automatic = false) {
    const read = ++reading, file = files[current];
    clear_load_hint();
    cancel_preload();
    original_read?.abort();
    original_read = via_cloud ? null : new AbortController();
    loaded_url = "";
    pending_original = null;
    loading_via_cloud = via_cloud;
    if (!via_cloud || !viewer.viewed || viewer.image?.style.visibility === "hidden") showing_thumbnail = false;
    render_loading(via_cloud);
    if (!via_cloud && !auto_attempted && can_cloud_load(file)) {
      hint_timer = setTimeout(() => {
        if (closed || read !== reading || loaded_url) return;
        auto_attempted = true;
        load(true, true);
      }, cloud.hint_ms);
    }
    const show_thumbnail = url => {
      if (url && !closed && read === reading && !loaded_url && !pending_original) {
        showing_thumbnail = true;
        show(url);
      }
    };
    try {
      const original = via_cloud ? cloud.load(file) : load_url(file, { signal: original_read.signal });
      if (!via_cloud && !failed_image) {
        const preview = load_thumbnail(file);
        if (typeof preview === "string") show_thumbnail(preview);
        else Promise.resolve(preview).then(show_thumbnail).catch(() => {});
      }
      const address = await original;
      if (closed || read !== reading) return;
      if (!via_cloud && cloud?.is_external?.(address)) clear_load_hint();
      show_original(address, read, automatic);
      if (!via_cloud) {
        for (const neighbor of [files[current - 1], files[current + 1]]) {
          if (neighbor?.thumbnail_url) Promise.resolve(load_thumbnail({ ...neighbor, prefetch: true })).then(url => {
            if (url && !url.startsWith("blob:")) new Image().src = url;
          }).catch(() => {});
        }
      }
    } catch (error) { if (read === reading) failed(error); }
  }
  image.alt = file_name();
  show_steps();
  document.addEventListener("keydown", on_key, true);
  viewer.show();
  load();
}

export { Viewer };
