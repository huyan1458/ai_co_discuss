<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import UTooltip from "@nuxt/ui/components/Tooltip.vue";
import { t } from "./i18n.js";

const props = defineProps({
  modelValue: { type: String, default: "text" },
  variant: { type: String, default: "rail" },
  imageReady: Boolean,
  imageHint: String,
  imageStatus: { type: String, default: "" },
  videoStatus: { type: String, default: "" },
  disabled: Boolean,
});
const emit = defineEmits(["update:modelValue", "blocked-touch"]);
const slot_el = ref(null);

// Phone (<= 700px) single-shell morphing state: resting 12×42 left wing <-> expanded rightward mode sheet.
const phone_open = ref(false);
const phone_pos = ref(0);
const phone_trigger_el = ref(null);
const phone_wing_el = ref(null);
const phone_content_el = ref(null);
const phone_metrics = ref({
  x0: 6,
  bottom0: 24,
  w0: 12,
  h0: 42,
  x1: 20,
  bottom1: 16,
  w1: 336,
  h1: 224,
});
let phone_resize_observer = null;

// Feel physics models (m·x″ = −k·(x − target) − c·v, no hand-picked durations):
// - Expand: Feel.words("smooth") -> m 1, f 3.2 Hz, ζ 1.0 (k 404.3, c 40.21), critically damped: no overshoot or bounce.
// - Collapse: Feel.words("crisp") -> m 1, f 3.8 Hz, ζ 0.92 (k 570.1, c 43.93), clean settle with floor wall at 0.
// - Slot puck & hover glider: Feel.words("snappy") -> m 1, f 3.4 Hz, ζ 0.82 (k 456.4, c 35.04), tactile detent snap.
// - Pointer pull body (target stays 0 on desktop hover; only eases back after touch): m 1, f 3.6 Hz, ζ 0.95 (k 511.6, c 42.98).
const EXPAND_SPRING = { mass: 1, stiffness: 404.3, damping: 40.21 };
const COLLAPSE_SPRING = { mass: 1, stiffness: 570.1, damping: 43.93 };
// Phone sheet grows ~28x in width, so a critically damped tail would crawl the last 70px for ~300ms.
// f 3.6 Hz, ζ 0.9 (k 511.6, c 40.71): settles in ~0.2s, overshoot 0.15% (< 1px), visually no bounce.
const PHONE_EXPAND_SPRING = { mass: 1, stiffness: 511.6, damping: 40.71 };
const PUCK_SPRING = { mass: 1, stiffness: 456.4, damping: 35.04 };
const PULL_SPRING = { mass: 1, stiffness: 511.6, damping: 42.98 };
const MAX_DT = 1 / 30;
const SUBSTEP = 1 / 240;
const DESKTOP_BUTTON_HEIGHT = 26;
const TOUCH_BUTTON_HEIGHT = 40;
const SLOT_GAP = 3;

const options = computed(() => {
  const img_fallback = props.imageHint || t("未开启，请到顶部“房间”页开启并设置 API 生图");
  return [
    {
      value: "text",
      icon: "i-lucide-message-square",
      menuTitle: t("文字"),
      desc: t("正常发消息、@ 成员对话"),
      ready: !props.disabled,
      hint: "",
      status: "",
    },
    {
      value: "image",
      icon: "i-lucide-image",
      menuTitle: t("生图"),
      desc: props.imageReady ? t("直接生成或修改图片，不唤醒成员") : img_fallback,
      ready: !props.disabled && props.imageReady,
      hint: img_fallback,
      status: props.imageStatus,
    },
    {
      value: "video",
      icon: "i-lucide-clapperboard",
      menuTitle: t("视频生成"),
      desc: t("交给主持人用代码制作，或调用视频模型"),
      ready: !props.disabled,
      hint: "",
      status: props.videoStatus,
    },
    {
      value: "model", icon: "i-lucide-box", menuTitle: t("生成模型"),
      desc: t("选择建模方式与参考素材"), ready: !props.disabled,
    },
  ];
});

const active_index = computed(() => Math.max(0, options.value.findIndex(item => item.value === props.modelValue)));
const active_option = computed(() => options.value[active_index.value] || options.value[0]);
const background_status = computed(() => {
  if (props.imageStatus === "running" || props.videoStatus === "running") return "running";
  if (props.imageStatus || props.videoStatus) return "pending";
  return "";
});

// Interactive expansion state (hover, keyboard focus, or coarse-pointer tap).
const pointer_inside = ref(false);
const focus_inside = ref(false);
const touch_pinned = ref(false);
const touch_button_height = ref(0);
let touch_started = false;
let touch_click = false;
const hovered_index = ref(-1);
const is_expanded = computed(() => pointer_inside.value || focus_inside.value || touch_pinned.value);
const phone_portal_active = computed(() => phone_open.value || phone_pos.value > 0.0005);

// Continuous physical state driven by one shared rAF loop that halts completely at rest.
const morph_pos = ref(0);
const puck_pos = ref(active_index.value);
const hover_pos = ref(active_index.value);
const pull_y = ref(0);

const bodies = {
  morph: { x: 0, v: 0, target: 0 },
  puck: { x: active_index.value, v: 0, target: active_index.value },
  hover: { x: active_index.value, v: 0, target: active_index.value },
  pull: { x: 0, v: 0, target: 0 },
  phone: { x: 0, v: 0, target: 0 },
};

let raf_id = 0;
let last_time = 0;

function motion_off() {
  return typeof document !== "undefined" && document.documentElement.dataset.motion === "off";
}

function step_body(body, spring, dt, floor = null) {
  const force = -spring.stiffness * (body.x - body.target) - spring.damping * body.v;
  body.v += (force / spring.mass) * dt;
  body.x += body.v * dt;
  if (floor !== null && body.x < floor) {
    body.x = floor;
    if (body.v < 0) body.v = 0;
  }
}

function is_settled(body, eps = 0.0012) {
  return Math.abs(body.x - body.target) < eps && Math.abs(body.v) < eps * 4;
}

function sync_refs() {
  morph_pos.value = bodies.morph.x;
  puck_pos.value = bodies.puck.x;
  hover_pos.value = bodies.hover.x;
  pull_y.value = bodies.pull.x;
  phone_pos.value = bodies.phone.x;
  if (!is_expanded.value && morph_pos.value === 0) touch_button_height.value = 0;
  if (!phone_open.value && phone_pos.value === 0) detach_phone_listeners();
}

function tick(now) {
  raf_id = 0;
  if (motion_off()) {
    for (const body of Object.values(bodies)) {
      body.x = body.target;
      body.v = 0;
    }
    sync_refs();
    return;
  }
  const elapsed = last_time ? Math.min(MAX_DT, Math.max(0.001, (now - last_time) / 1000)) : 1 / 60;
  last_time = now;
  let remaining = elapsed;
  const morph_spring = bodies.morph.target > 0.5 ? EXPAND_SPRING : COLLAPSE_SPRING;
  const phone_spring = bodies.phone.target > 0.5 ? PHONE_EXPAND_SPRING : COLLAPSE_SPRING;
  while (remaining > 1e-6) {
    const dt = Math.min(SUBSTEP, remaining);
    step_body(bodies.morph, morph_spring, dt, 0);
    step_body(bodies.puck, PUCK_SPRING, dt);
    step_body(bodies.hover, PUCK_SPRING, dt);
    step_body(bodies.pull, PULL_SPRING, dt);
    step_body(bodies.phone, phone_spring, dt, 0);
    remaining -= dt;
  }
  let moving = false;
  for (const [key, body] of Object.entries(bodies)) {
    if (!is_settled(body, key === "pull" ? 0.02 : 0.0012)) moving = true;
    else {
      body.x = body.target;
      body.v = 0;
    }
  }
  sync_refs();
  if (moving) raf_id = requestAnimationFrame(tick);
  else last_time = 0;
}

function ensure_loop() {
  if (motion_off()) {
    for (const body of Object.values(bodies)) {
      body.x = body.target;
      body.v = 0;
    }
    sync_refs();
    return;
  }
  if (!raf_id && typeof requestAnimationFrame === "function") {
    raf_id = requestAnimationFrame(tick);
  }
}

watch(is_expanded, open => {
  bodies.morph.target = open ? 1 : 0;
  if (!open) {
    hovered_index.value = -1;
    bodies.pull.target = 0;
  }
  ensure_loop();
});

watch(active_index, idx => {
  bodies.puck.target = idx;
  if (hovered_index.value < 0) bodies.hover.target = idx;
  ensure_loop();
});

watch(phone_open, open => {
  bodies.phone.target = open ? 1 : 0;
  ensure_loop();
});

function measure_phone_anchor() {
  if (typeof window === "undefined") return;
  const vw = document.documentElement?.clientWidth || window.innerWidth || 390;
  const vh = window.innerHeight || 844;
  const wing = phone_wing_el.value;
  const rect = wing ? wing.getBoundingClientRect() : null;
  const has_rect = rect && rect.width > 0 && rect.height > 0;
  const x0 = has_rect ? Math.max(0, rect.left) : 6;
  const w0 = has_rect ? rect.width : 12;
  const h0 = has_rect ? rect.height : 42;
  const bottom0 = has_rect ? Math.max(6, vh - rect.bottom) : 24;

  // Move rightward into the reading column while keeping peak ~7.6% spring overshoot strictly inside [0, vw - 6].
  const x1 = Math.min(20, Math.max(14, x0 + 14));
  const safe_max_w = Math.floor((vw - 6 - x0 - (x1 - x0) * 1.08 - w0) / 1.08 + w0);
  const w1 = Math.min(352, Math.max(236, safe_max_w));

  const measured_h = phone_content_el.value ? phone_content_el.value.offsetHeight + 2 : 0;
  const h1 = Math.max(180, Math.min(vh - 24, measured_h || phone_metrics.value.h1 || 224));
  const max_bottom = Math.max(8, vh - h1 - 12);
  const bottom1 = Math.min(max_bottom, Math.max(16, bottom0 - 8));

  // Row centres measured from the sheet's bottom edge, so the wing's dots can travel to their own menu rows.
  const content = phone_content_el.value;
  const rows = content
    ? [...content.querySelectorAll(".mode-menu-item")].map(item => content.offsetHeight - item.offsetTop - item.offsetHeight / 2)
    : [];
  phone_metrics.value = { x0, bottom0, w0, h0, x1, bottom1, w1, h1, rows };
}

function on_phone_viewport_change() {
  if (typeof window === "undefined") return;
  if (window.innerWidth > 700 && props.variant !== "mobile") {
    phone_open.value = false;
    bodies.phone.x = 0;
    bodies.phone.v = 0;
    bodies.phone.target = 0;
    sync_refs();
    return;
  }
  if (phone_portal_active.value) measure_phone_anchor();
}

function on_phone_keydown(event) {
  if (event.key === "Escape" && phone_open.value) {
    event.stopPropagation();
    close_phone_panel(true);
  }
}

function attach_phone_listeners() {
  if (typeof window === "undefined") return;
  window.addEventListener("resize", on_phone_viewport_change, { passive: true });
  window.addEventListener("keydown", on_phone_keydown, true);
  window.visualViewport?.addEventListener("resize", on_phone_viewport_change, { passive: true });
  window.visualViewport?.addEventListener("scroll", on_phone_viewport_change, { passive: true });
}

function detach_phone_listeners() {
  if (phone_resize_observer) {
    phone_resize_observer.disconnect();
    phone_resize_observer = null;
  }
  if (typeof window === "undefined") return;
  window.removeEventListener("resize", on_phone_viewport_change);
  window.removeEventListener("keydown", on_phone_keydown, true);
  window.visualViewport?.removeEventListener("resize", on_phone_viewport_change);
  window.visualViewport?.removeEventListener("scroll", on_phone_viewport_change);
}

function observe_phone_content() {
  if (typeof ResizeObserver === "undefined" || !phone_content_el.value) return;
  if (!phone_resize_observer) {
    phone_resize_observer = new ResizeObserver(() => {
      if (phone_portal_active.value) measure_phone_anchor();
    });
  }
  phone_resize_observer.disconnect();
  phone_resize_observer.observe(phone_content_el.value);
}

function open_phone_panel() {
  measure_phone_anchor();
  attach_phone_listeners();
  phone_open.value = true;
  nextTick(() => {
    measure_phone_anchor();
    observe_phone_content();
  });
}

function close_phone_panel(restore_focus = false) {
  if (!phone_open.value) return;
  measure_phone_anchor();
  phone_open.value = false;
  if (restore_focus) phone_trigger_el.value?.focus?.();
}

function toggle_phone_panel() {
  if (phone_open.value) close_phone_panel();
  else open_phone_panel();
}

function on_slot_enter(event) {
  if (event.pointerType === "touch") return;
  pointer_inside.value = true;
}

function on_slot_move(event) {
  // No magnetic pull: the shell must not follow the pointer, otherwise it twitches while hovering.
  if (event.pointerType === "touch") return;
  pointer_inside.value = true;
}

function on_slot_leave(event) {
  if (event.pointerType === "touch") return;
  pointer_inside.value = false;
}

function on_focus_in() {
  if (!touch_started && !touch_pinned.value) focus_inside.value = true;
}

function on_focus_out(event) {
  if (slot_el.value?.contains(event.relatedTarget)) return;
  focus_inside.value = false;
}

function on_btn_enter(index, event) {
  if (event.pointerType === "touch") return;
  if (hovered_index.value < 0) {
    bodies.hover.x = index;
    bodies.hover.v = 0;
    hover_pos.value = index;
  }
  hovered_index.value = index;
  bodies.hover.target = index;
  ensure_loop();
}

function on_btn_leave(event) {
  if (event.pointerType === "touch") return;
  hovered_index.value = -1;
}

function unpin_touch() {
  touch_pinned.value = false;
  window.removeEventListener("pointerdown", close_touch_pin, true);
}

function close_touch_pin(event) {
  if (!slot_el.value?.contains(event.target)) unpin_touch();
}

function on_slot_pointerdown(event) {
  touch_started = event.pointerType === "touch";
}

function on_slot_click_capture(event) {
  // Some browsers expose tap clicks as MouseEvent. Their preceding pointerdown still identifies the finger.
  touch_click = event.pointerType === "touch" || (event.detail > 0 && touch_started);
  touch_started = false;
  if (!touch_click || touch_pinned.value) return;
  event.stopPropagation();
  event.preventDefault();
  const scale = window.visualViewport?.scale || 1;
  touch_button_height.value = Math.ceil(TOUCH_BUTTON_HEIGHT / Math.min(1, scale));
  pointer_inside.value = false;
  focus_inside.value = false;
  bodies.pull.target = 0;
  touch_pinned.value = true;
  window.addEventListener("pointerdown", close_touch_pin, true);
}

function pick(option) {
  if (!option.ready) return;
  emit("update:modelValue", option.value);
  close_phone_panel();
  if (touch_pinned.value) unpin_touch();
}

function pick_rail(option) {
  if (!option.ready && touch_click) emit("blocked-touch", option.hint);
  else pick(option);
}

onBeforeUnmount(() => {
  if (raf_id) cancelAnimationFrame(raf_id);
  detach_phone_listeners();
  if (typeof window !== "undefined") window.removeEventListener("pointerdown", close_touch_pin, true);
});

const button_height = computed(() => touch_button_height.value || DESKTOP_BUTTON_HEIGHT);
const slot_step = computed(() => button_height.value + SLOT_GAP);

// Touch changes the spring's reachable height, not the physics or the input dock.
const touch_growth = computed(() => options.value.length * (button_height.value - DESKTOP_BUTTON_HEIGHT));

// Shell geometry relative to the slot's vertical centre; the faces read it only to clip themselves.
const shell_box = computed(() => {
  const p = morph_pos.value;
  const width = 22 + 18 * p;
  const height = 46 + (75 + touch_growth.value) * p;
  const radius = 11 + Math.max(0, Math.min(1, p));
  const top = pull_y.value - touch_growth.value * p / 2 - height / 2;
  return { width, height, radius, top };
});

const shell_style = computed(() => {
  const box = shell_box.value;
  return {
    width: `${box.width.toFixed(2)}px`,
    height: `${box.height.toFixed(2)}px`,
    borderRadius: `${box.radius.toFixed(2)}px`,
    transform: `translate3d(0, ${box.top.toFixed(2)}px, 0)`,
  };
});

// The faces are siblings of the shell, not its children: each sits at a fixed spot in the slot and is cut to the
// shell's inner box with clip-path. Laid out inside the shell, they were re-snapped to the pixel grid every frame as
// the shell's fractional size changed, so icons and dots twitched up and down by about a pixel (user #23343).
// They crossfade: the dots leave early, the keys arrive only once the shell has nearly reached full size.
const RAIL_KEYS_IN = [0.5, 0.92];
const RAIL_BORDER = 1;
const COMPACT_FACE = { width: 20, height: 44 };
const EXPANDED_FACE_WIDTH = 38;

function face_clip(face_top, face_width, face_height) {
  const box = shell_box.value;
  const inner_top = box.top + RAIL_BORDER;
  const inner_bottom = box.top + box.height - RAIL_BORDER;
  const inset_top = Math.max(0, inner_top - face_top);
  const inset_bottom = Math.max(0, face_top + face_height - inner_bottom);
  const inset_left = Math.max(0, face_width - (box.width - 2 * RAIL_BORDER));
  const radius = Math.max(0, box.radius - RAIL_BORDER);
  return `inset(${inset_top.toFixed(2)}px 0 ${inset_bottom.toFixed(2)}px ${inset_left.toFixed(2)}px round ${radius.toFixed(2)}px)`;
}

const compact_style = computed(() => {
  const p = morph_pos.value;
  const opacity = Math.max(0, Math.min(1, 1 - p * 2.7));
  const top = touch_growth.value * p / 2 - COMPACT_FACE.height / 2;
  return {
    opacity: opacity.toFixed(3),
    transform: `translate3d(0, ${top.toFixed(2)}px, 0)`,
    clipPath: face_clip(top, COMPACT_FACE.width, COMPACT_FACE.height),
  };
});

const expanded_style = computed(() => {
  const p = morph_pos.value;
  const count = options.value.length;
  const face_height = count * button_height.value + (count - 1) * SLOT_GAP + 6;
  const top = -touch_growth.value * (1 - p) / 2 - face_height / 2;
  return {
    opacity: smooth_step(RAIL_KEYS_IN[0], RAIL_KEYS_IN[1], p).toFixed(3),
    transform: `translate3d(0, ${top.toFixed(2)}px, 0)`,
    clipPath: face_clip(top, EXPANDED_FACE_WIDTH, face_height),
  };
});

const active_puck_style = computed(() => ({
  transform: `translate3d(0, ${(puck_pos.value * slot_step.value).toFixed(2)}px, 0)`,
}));

const show_hover_puck = computed(() =>
  hovered_index.value >= 0
  && hovered_index.value !== active_index.value
  && Boolean(options.value[hovered_index.value]?.ready),
);

const hover_puck_style = computed(() => ({
  opacity: show_hover_puck.value ? "1" : "0",
  transform: `translate3d(0, ${(hover_pos.value * slot_step.value).toFixed(2)}px, 0)`,
}));

// Phone single-shell trajectory: glides rightward from the 12×42 left wing and blooms into the full mode sheet,
// then folds back leftward into the exact resting capsule on selection or outside tap.
const phone_backdrop_style = computed(() => {
  const clamped = Math.max(0, Math.min(1, phone_pos.value));
  return {
    opacity: clamped.toFixed(3),
    pointerEvents: phone_open.value ? "auto" : "none",
  };
});

const phone_shell_style = computed(() => {
  const p = phone_pos.value;
  const clamped = Math.max(0, Math.min(1, p));
  const m = phone_metrics.value;
  const left = m.x0 + (m.x1 - m.x0) * p;
  const bottom = m.bottom0 + (m.bottom1 - m.bottom0) * p;
  const width = Math.max(m.w0, m.w0 + (m.w1 - m.w0) * p);
  const height = Math.max(m.h0, m.h0 + (m.h1 - m.h0) * p);
  const radius = 6 + 10 * clamped;
  return {
    "--phone-p": clamped.toFixed(4),
    left: `${left.toFixed(2)}px`,
    bottom: `${bottom.toFixed(2)}px`,
    width: `${width.toFixed(2)}px`,
    height: `${height.toFixed(2)}px`,
    borderRadius: `${radius.toFixed(2)}px`,
    pointerEvents: phone_open.value ? "auto" : "none",
  };
});

// Content timeline on the shared spring progress: the shell leads, the menu follows. Expanding, the menu fades in
// once the shell has room (p 0.45 -> 0.95); collapsing runs the same curve backwards, so the menu is gone before the
// shell narrows and the text is never squeezed into a sliver.
const PHONE_CONTENT_IN = [0.45, 0.95];

function smooth_step(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

const phone_content_p = computed(() => smooth_step(PHONE_CONTENT_IN[0], PHONE_CONTENT_IN[1], phone_pos.value));

// The wing never disappears: its three dots stay on the sheet's left edge as a spine and glide from their compact
// stack to the centre of their own menu row, the current mode keeping its tall pill. Collapsing reverses the path.
// spine_x 4: dots sit in the sheet's 6px edge padding, just outside the rows' highlight (no text reflow).
const PHONE_DOT = { idle: 3, current: 9, gap: 3.5, spine_x: 4 };

function phone_dot_height(option) {
  return option.value === props.modelValue ? PHONE_DOT.current : PHONE_DOT.idle;
}

const phone_dot_styles = computed(() => {
  const m = phone_metrics.value;
  const p = Math.max(0, Math.min(1.02, phone_pos.value));
  const heights = options.value.map(phone_dot_height);
  const stack = heights.reduce((sum, h) => sum + h, 0) + PHONE_DOT.gap * (heights.length - 1);
  // Compact stack is centred in the wing; walk it from the top dot down, expressed as distance from the bottom edge.
  let top = (m.h0 - 2 - stack) / 2;
  return heights.map((h, index) => {
    const compact = m.h0 - 2 - (top + h / 2);
    top += h + PHONE_DOT.gap;
    const target = m.rows?.[index] ?? compact;
    const centre = compact + (target - compact) * p;
    return {
      left: `${(PHONE_DOT.spine_x - 1.5).toFixed(2)}px`,
      bottom: `${(centre - h / 2).toFixed(2)}px`,
      height: `${h}px`,
    };
  });
});

const phone_expanded_style = computed(() => {
  const m = phone_metrics.value;
  const c = phone_content_p.value;
  // Anchored bottom-left beside the wing at near-final size; only a light 0.95 -> 1 settle, no text squashing.
  const opacity = c;
  const scale = 0.95 + 0.05 * c;
  return {
    width: `${m.w1}px`,
    opacity: opacity.toFixed(3),
    transform: `scale(${scale.toFixed(4)})`,
  };
});

function phone_item_style(index) {
  // Rows rise into place with a slight top-to-bottom stagger, settling together at the end.
  const rest = 1 - phone_content_p.value;
  const dy = (6 + index * 3) * rest;
  return {
    transform: `translate3d(0, ${dy.toFixed(2)}px, 0)`,
  };
}
</script>

<template>
  <div class="composer-mode-host" :class="{ 'is-touch-sized': touch_button_height }">
    <!-- Desktop & Tablet (> 700px): Dynamic Island C-wing (22×46 resting -> 40×92 hover / 40×134 touch). -->
    <div
      v-if="variant !== 'mobile'"
      ref="slot_el"
      class="composer-mode-rail-slot"
      @pointerenter="on_slot_enter"
      @pointermove="on_slot_move"
      @pointerleave="on_slot_leave"
      @pointerdown="on_slot_pointerdown"
      @pointercancel="touch_started = false"
      @focusin="on_focus_in"
      @focusout="on_focus_out"
      @click.capture="on_slot_click_capture"
    >
      <div
        class="composer-mode-rail"
        :class="{
          'is-media-active': modelValue !== 'text',
          'is-expanded': is_expanded,
          'is-busy': background_status === 'running',
        }"
        :style="{ '--rail-button-height': `${button_height}px` }"
        role="group"
        :aria-label="t('输入模式')"
      >
        <div class="mode-rail-shell" :style="shell_style" aria-hidden="true" />
        <!-- Compact resting face (C · 22×46 3-dot spectral wing): vertical 3-mode constellation mapped 1:1 to slots. -->
        <div class="island-compact-face" :style="compact_style" aria-hidden="true">
          <span class="island-dots">
            <i
              v-for="option in options"
              :key="option.value"
              class="island-dot"
              :class="{
                'is-current': option.value === modelValue,
                'is-media': option.value !== 'text' && option.value === modelValue,
              }"
              :data-status="option.status || undefined"
            />
          </span>
        </div>

        <!-- Expanded 3-slot rail face: fluid spring puck + fanned mode keys. -->
        <div class="island-expanded-face" :style="expanded_style">
          <span class="mode-rail-hover-puck" :style="hover_puck_style" aria-hidden="true" />
          <span
            class="mode-rail-puck"
            :class="{ 'is-media': modelValue !== 'text' }"
            :style="active_puck_style"
            aria-hidden="true"
          />
          <UTooltip
            v-for="(option, index) in options"
            :key="option.value"
            :disabled="!is_expanded || touch_pinned"
            :delay-duration="80"
            :content="{ side: 'left', sideOffset: 8, collisionPadding: 12 }"
            :ui="{ content: 'channel-key-tip mode-rail-tooltip' }"
          >
            <button
              type="button"
              class="mode-rail-btn"
              :class="{ 'is-media': option.value !== 'text' }"
              :aria-label="option.menuTitle"
              :aria-disabled="!option.ready || undefined"
              :aria-pressed="modelValue === option.value"
              @pointerenter="on_btn_enter(index, $event)"
              @pointerleave="on_btn_leave"
              @click.stop="pick_rail(option)"
            >
              <UIcon :name="option.icon" class="mode-rail-icon" aria-hidden="true" />
              <i v-if="option.status" class="mode-lamp is-rail-corner" :data-status="option.status" aria-hidden="true" />
            </button>
            <template #content>
              <span class="mode-rail-tip-title">{{ option.menuTitle }}</span>
              <span class="mode-rail-tip-desc">{{ option.desc }}</span>
            </template>
          </UTooltip>
        </div>
      </div>
    </div>

    <!-- Phone (<= 700px): resting 12×42 left spectral micro-wing that hands off seamlessly to the morphing body shell. -->
    <div class="composer-mode-phone">
      <button
        ref="phone_trigger_el"
        type="button"
        class="mode-phone-wing-hit mode-mobile-trigger"
        :class="{
          'is-active': modelValue !== 'text',
          'is-open': phone_open,
          'is-busy': background_status === 'running',
        }"
        :aria-expanded="phone_open"
        aria-haspopup="true"
        :aria-label="t('输入模式：{mode}', { mode: active_option.menuTitle })"
        :title="t('输入模式：{mode}', { mode: active_option.menuTitle })"
        @click="toggle_phone_panel"
      >
        <span
          ref="phone_wing_el"
          class="mode-phone-wing"
          :class="{
            'is-media-active': modelValue !== 'text',
            'is-open': phone_open,
            'is-busy': background_status === 'running',
            'is-handed-off': phone_portal_active,
          }"
          aria-hidden="true"
        >
          <span class="island-dots is-phone">
            <i
              v-for="option in options"
              :key="option.value"
              class="island-dot"
              :class="{
                'is-current': option.value === modelValue,
                'is-media': option.value !== 'text' && option.value === modelValue,
              }"
              :data-status="option.status || undefined"
            />
          </span>
        </span>
      </button>

      <Teleport to="body">
        <template v-if="phone_portal_active">
          <div
            class="mode-phone-backdrop"
            :style="phone_backdrop_style"
            aria-hidden="true"
            @pointerdown.prevent="close_phone_panel()"
            @click="close_phone_panel()"
          />
          <div
            class="mode-phone-morph-shell"
            :class="{
              'is-media-active': modelValue !== 'text',
              'is-expanded': phone_open,
              'is-busy': background_status === 'running',
            }"
            :style="phone_shell_style"
            role="group"
            :aria-label="t('输入模式')"
          >
            <!-- Wing dots persist as the sheet's left spine, each gliding to its own row: wing -> sheet -> wing is one body. -->
            <div class="phone-compact-face is-spine" aria-hidden="true">
              <span class="island-dots is-phone">
                <i
                  v-for="(option, index) in options"
                  :style="phone_dot_styles[index]"
                  :key="option.value"
                  class="island-dot"
                  :class="{
                    'is-current': option.value === modelValue,
                    'is-media': option.value !== 'text' && option.value === modelValue,
                  }"
                  :data-status="option.status || undefined"
                />
              </span>
            </div>

            <!-- Expanded mode selection sheet anchored to bottom-left at fixed target width (zero text reflow). -->
            <div ref="phone_content_el" class="phone-expanded-face mode-menu" :style="phone_expanded_style">
              <div class="mode-menu-head">{{ t('输入模式') }}</div>
              <button
                v-for="(option, index) in options"
                :key="option.value"
                type="button"
                class="mode-menu-item"
                :style="phone_item_style(index)"
                :aria-pressed="option.value === modelValue"
                :aria-disabled="!option.ready || undefined"
                @click="pick(option)"
              >
                <span class="mode-menu-glyph" :class="{ 'is-media': option.value !== 'text' }">
                  <UIcon :name="option.icon" aria-hidden="true" />
                </span>
                <span class="mode-menu-copy">
                  <span class="mode-menu-title">
                    <strong>{{ option.menuTitle }}</strong>
                    <i v-if="option.status" class="mode-lamp" :data-status="option.status" aria-hidden="true" />
                  </span>
                  <small>{{ option.desc }}</small>
                </span>
                <UIcon v-if="option.value === modelValue" name="i-lucide-check" class="mode-menu-check" aria-hidden="true" />
              </button>
            </div>
          </div>
        </template>
      </Teleport>
    </div>
  </div>
</template>

<style scoped>
.composer-mode-host {
  display: block;
  user-select: none;
  -webkit-user-select: none;
}

/* Invisible 40×92 sensing zone anchored beside the composer so approaching from top/bottom wakes the island smoothly
   without jitter or layout shifts. */
.composer-mode-rail-slot {
  position: relative;
  display: block;
  width: 40px;
  height: 121px;
}

/* Single morphing Dynamic Island shell: right-aligned to keep an exact 8px gap from the composer edge while blooming. */
.composer-mode-rail {
  --rail-bg: linear-gradient(180deg, #2e3037 0%, #26282e 100%);
  --rail-bg-expanded: linear-gradient(180deg, #35373e 0%, #2e3036 100%);
  --rail-border: #ffffff1c;
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 44%, #ffffff1c);
  --rail-shadow: inset 0 1px 0 #ffffff17, 0 4px 14px rgb(0 0 0 / .28), 0 1px 3px rgb(0 0 0 / .22);
  --rail-btn-fg: #9ba3b1;
  --rail-dot-idle: #ffffff30;
  --rail-dot-active: #dce2ee;
  --rail-hover-puck: #ffffff0c;
  --rail-active-fg: var(--ui-text-highlighted);
  --rail-active-bg: linear-gradient(180deg, #464954 0%, #3b3e47 100%);
  --rail-active-shadow: inset 0 1px 0 #ffffff1c, 0 1px 2px rgb(0 0 0 / .34);
  --rail-active-pip: #d5dce8;
  --rail-media-fg: #ffffff;
  --rail-media-bg: linear-gradient(
    180deg,
    color-mix(in srgb, var(--channel-accent) 28%, #414550) 0%,
    color-mix(in srgb, var(--channel-accent) 16%, #363942) 100%
  );
  --rail-media-shadow: inset 0 1px 0 color-mix(in srgb, var(--channel-accent) 44%, #ffffff1f), 0 1px 3px rgb(0 0 0 / .36);
  --rail-media-icon: color-mix(in srgb, var(--channel-accent) 75%, #ffffff);
  --rail-lamp-ring: #32343b;

  position: absolute;
  inset: 0;
}

/* Background-only shell: morphs alone; the faces are fixed siblings clipped to it (see face_clip). */
.mode-rail-shell {
  box-sizing: border-box;
  position: absolute;
  inset-inline-end: 0;
  top: 50%;
  border: 1px solid var(--rail-border);
  background: var(--rail-bg);
  box-shadow: var(--rail-shadow);
  will-change: width, height, transform, border-radius;
}

.composer-mode-rail.is-expanded .mode-rail-shell {
  background: var(--rail-bg-expanded);
}

.composer-mode-rail.is-media-active .mode-rail-shell {
  border-color: var(--rail-border-media);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--channel-accent) 26%, #ffffff14),
    0 4px 16px color-mix(in srgb, var(--channel-accent) 14%, rgb(0 0 0 / .24)),
    0 1px 3px rgb(0 0 0 / .18);
}

.composer-mode-rail.is-busy .mode-rail-shell {
  border-color: color-mix(in srgb, var(--status-running, #22c55e) 42%, var(--rail-border));
}

/* Compact 22×46 Spectral Wing face: 3 vertical dots mirroring the 3 slots */
.island-compact-face,
.phone-compact-face {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  transform-origin: center center;
}

/* Desktop dots keep the resting 20×44 inner size, pinned inside the shell's right border at the slot's centre
   (offset and clip from compact_style). */
.island-compact-face {
  inset: auto;
  top: 50%;
  right: 1px;
  width: 20px;
  height: 44px;
}

/* Phone sheet spine: the wing's dots stay absolutely placed on the left edge (positions come from phone_dot_styles). */
.phone-compact-face.is-spine {
  z-index: 1;
  display: block;
}

.phone-compact-face.is-spine .island-dots {
  position: absolute;
  inset: 0;
  display: block;
}

.phone-compact-face.is-spine .island-dot {
  position: absolute;
}

.island-dots {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.island-dots.is-phone {
  gap: 3.5px;
}

.island-dot {
  width: 3.5px;
  height: 3.5px;
  border-radius: 999px;
  background: var(--rail-dot-idle);
}

.island-dots.is-phone .island-dot {
  width: 3px;
  height: 3px;
}

.island-dot.is-current {
  width: 3.5px;
  height: 9.5px;
  background: var(--rail-dot-active);
}

.island-dots.is-phone .island-dot.is-current {
  width: 3px;
  height: 9px;
}

.island-dot.is-media {
  background: var(--channel-accent);
  box-shadow: 0 0 6px color-mix(in srgb, var(--channel-accent) 60%, transparent);
}

.island-dot[data-status="pending"] {
  width: 4.5px;
  height: 4.5px;
  background: var(--status-waiting, #e5a50a);
}

.island-dots.is-phone .island-dot[data-status="pending"] {
  width: 4px;
  height: 4px;
}

.island-dot.is-current[data-status="pending"] {
  width: 3.5px;
  height: 9.5px;
}

.island-dots.is-phone .island-dot.is-current[data-status="pending"] {
  width: 3px;
  height: 9px;
}

.island-dot[data-status="running"] {
  width: 4.5px;
  height: 4.5px;
  background: var(--status-running, #22c55e);
  box-shadow: 0 0 6px color-mix(in srgb, var(--status-running, #22c55e) 70%, transparent);
  animation: island-pulse 1.8s ease-in-out infinite;
}

.island-dots.is-phone .island-dot[data-status="running"] {
  width: 4px;
  height: 4px;
}

.island-dot.is-current[data-status="running"] {
  width: 3.5px;
  height: 9.5px;
}

.island-dots.is-phone .island-dot.is-current[data-status="running"] {
  width: 3px;
  height: 9px;
}

@keyframes island-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .48; transform: scale(.82); }
}

/* Four buttons with three gaps and block padding */
/* Fixed at the expanded inner size and pinned right + vertically centred, so keys never reflow mid-morph. */
.island-expanded-face {
  box-sizing: border-box;
  position: absolute;
  top: 50%;
  right: 1px;
  width: 38px;
  height: calc(4 * var(--rail-button-height, 26px) + 15px);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 3px;
}

.mode-rail-puck,
.mode-rail-hover-puck {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 32px;
  height: var(--rail-button-height, 26px);
  border-radius: 8.5px;
  pointer-events: none;
  will-change: transform, opacity;
}

.mode-rail-hover-puck {
  background: var(--rail-hover-puck);
}

.mode-rail-puck {
  background: var(--rail-active-bg);
  box-shadow: var(--rail-active-shadow);
}

.mode-rail-puck::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 50%;
  width: 2.5px;
  height: 11px;
  border-radius: 999px;
  background: var(--rail-active-pip);
  transform: translateY(-50%);
}

.mode-rail-puck.is-media {
  background: var(--rail-media-bg);
  box-shadow: var(--rail-media-shadow);
}

.mode-rail-puck.is-media::before {
  background: var(--channel-accent);
}

.mode-rail-btn {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: grid;
  place-items: center;
  width: 32px;
  height: var(--rail-button-height, 26px);
  padding: 0;
  border-radius: 8.5px;
  color: var(--rail-btn-fg);
  background: transparent;
  will-change: transform;
}

.mode-rail-icon {
  width: 15.5px;
  height: 15.5px;
}

.is-touch-sized .mode-rail-btn {
  flex: none;
}

.mode-rail-btn:not([aria-disabled="true"]):hover {
  color: var(--ui-text-highlighted);
}

.mode-rail-btn[aria-pressed="true"] {
  color: var(--rail-active-fg);
}

.mode-rail-btn.is-media[aria-pressed="true"] {
  color: var(--rail-media-fg);
}

.mode-rail-btn.is-media[aria-pressed="true"] .mode-rail-icon {
  color: var(--rail-media-icon);
}

.mode-rail-btn[aria-disabled="true"] {
  opacity: .36;
  cursor: not-allowed;
}

/* Status lamp when a media task is running or waiting for publish/confirmation. */
.mode-lamp {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-waiting, #e5a50a);
}

.mode-lamp[data-status="running"] {
  background: var(--status-running, #22c55e);
  box-shadow: 0 0 6px color-mix(in srgb, var(--status-running, #22c55e) 60%, transparent);
}

.mode-lamp.is-rail-corner {
  position: absolute;
  top: 4px;
  right: 4px;
  box-shadow: 0 0 0 1.5px var(--rail-lamp-ring);
}

.mode-lamp.is-rail-corner[data-status="running"] {
  box-shadow: 0 0 0 1.5px var(--rail-lamp-ring), 0 0 6px color-mix(in srgb, var(--status-running, #22c55e) 60%, transparent);
}

/* Phone ultra-slim left spectral wing: 12×42px visual pill inside an 18×76px (+4px right gap = 22×76px) outer hit target */
.composer-mode-phone {
  display: none;
  align-items: center;
}

.mode-phone-wing-hit {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 18px;
  height: 76px;
  padding: 0;
  border: 0;
  background: transparent;
  touch-action: manipulation;
}

/* Extend touch hit area across the 4px gap right up to the composer's outer border without entering the input box. */
.mode-phone-wing-hit::after {
  content: "";
  position: absolute;
  inset: 0 -4px 0 0;
}

.mode-phone-wing,
.mode-phone-morph-shell {
  --rail-bg: linear-gradient(180deg, #2f3138 0%, #26282e 100%);
  --rail-bg-expanded: linear-gradient(180deg, #32353e 0%, #272930 100%);
  --rail-border: #ffffff1f;
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 48%, #ffffff1f);
  --rail-shadow: inset 0 1px 0 #ffffff17, 0 2px 8px rgb(0 0 0 / .28);
  --rail-shadow-morph: inset 0 1px 0 #ffffff1a,
    0 calc(2px + 14px * var(--phone-p, 0)) calc(8px + 32px * var(--phone-p, 0)) rgb(0 0 0 / calc(.28 + .24 * var(--phone-p, 0))),
    0 3px 10px rgb(0 0 0 / calc(.28 * var(--phone-p, 0)));
  --rail-dot-idle: #ffffff33;
  --rail-dot-active: #e2e8f0;
  --phone-glyph-bg: color-mix(in srgb, var(--ui-bg-elevated) 72%, transparent);
  --phone-glyph-border: var(--channel-edge-control, var(--ui-border));
  --phone-item-active-bg: color-mix(in srgb, var(--channel-accent) 14%, #ffffff05);
}

.mode-phone-wing {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 42px;
  border-radius: 999px;
  border: 1px solid var(--rail-border);
  background: var(--rail-bg);
  box-shadow: var(--rail-shadow);
}

.mode-phone-wing.is-handed-off {
  opacity: 0;
}

.mode-phone-wing.is-media-active,
.mode-phone-morph-shell.is-media-active {
  border-color: var(--rail-border-media);
}

.mode-phone-wing.is-media-active {
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--channel-accent) 26%, #ffffff14),
    0 2px 10px color-mix(in srgb, var(--channel-accent) 18%, rgb(0 0 0 / .22));
}

.mode-phone-wing.is-busy,
.mode-phone-morph-shell.is-busy {
  border-color: color-mix(in srgb, var(--status-running, #22c55e) 46%, var(--rail-border));
}

.mode-phone-wing-hit:active .mode-phone-wing {
  border-color: color-mix(in srgb, var(--channel-accent) 52%, var(--rail-border));
}

.mode-phone-backdrop {
  position: fixed;
  inset: 0;
  z-index: 58;
  background: rgb(8 10 15 / .16);
}

.mode-phone-morph-shell {
  box-sizing: border-box;
  position: fixed;
  z-index: 59;
  overflow: hidden;
  border: 1px solid var(--rail-border);
  background: var(--rail-bg-expanded);
  box-shadow: var(--rail-shadow-morph);
  user-select: none;
  -webkit-user-select: none;
  will-change: left, bottom, width, height, border-radius;
}

.phone-expanded-face {
  box-sizing: border-box;
  position: absolute;
  bottom: 0;
  left: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px;
  transform-origin: left bottom;
  will-change: transform, opacity;
}

.mode-menu-head {
  padding: 5px 9px 6px;
  border-bottom: 1px solid var(--ui-border-muted);
  margin-bottom: 2px;
  color: var(--ui-text-dimmed);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: .02em;
}

.mode-menu-item {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 11px;
  padding: 9px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  text-align: left;
  color: var(--ui-text);
  touch-action: manipulation;
  will-change: transform;
}

.mode-menu-glyph {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8.5px;
  border: 1px solid var(--phone-glyph-border);
  background: var(--phone-glyph-bg);
  color: var(--ui-text-toned);
}

.mode-menu-glyph > [class*="icon"] {
  width: 16px;
  height: 16px;
}

.mode-menu-item[aria-pressed="true"] {
  background: var(--phone-item-active-bg);
}

.mode-menu-item[aria-pressed="true"] .mode-menu-glyph {
  border-color: color-mix(in srgb, var(--channel-accent) 42%, transparent);
  background: color-mix(in srgb, var(--channel-accent) 16%, transparent);
  color: var(--channel-accent);
}

.mode-menu-item:not([aria-disabled="true"]):hover,
.mode-menu-item:not([aria-disabled="true"]):active {
  background: var(--channel-ghost-hover);
}

.mode-menu-item[aria-pressed="true"]:not([aria-disabled="true"]):hover,
.mode-menu-item[aria-pressed="true"]:not([aria-disabled="true"]):active {
  background: var(--phone-item-active-bg);
}

.mode-menu-item[aria-disabled="true"] {
  opacity: .56;
  cursor: not-allowed;
}

.mode-menu-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.mode-menu-title {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mode-menu-title strong {
  color: var(--ui-text-highlighted);
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.25;
}

.mode-menu-item[aria-disabled="true"] .mode-menu-title strong {
  color: var(--ui-text-muted);
}

.mode-menu-copy small {
  color: var(--ui-text-muted);
  font-size: 12px;
  line-height: 1.42;
}

.mode-menu-check {
  width: 16px;
  height: 16px;
  color: var(--channel-accent);
}

@media (pointer: coarse) {
  .composer-mode-rail-slot {
    height: 129px;
  }
}

@media (max-width: 700px) {
  .composer-mode-rail-slot {
    display: none;
  }
  .composer-mode-phone {
    display: flex;
  }
}
</style>

<style>
/* Unscoped theme tokens & portalled rules so Vue's scoped compiler never strips descendant selectors. */
:root[data-theme="channel-light"] .composer-mode-rail {
  --rail-bg: #ffffff;
  --rail-bg-expanded: #ffffff;
  --rail-border: var(--channel-edge-panel, #c9c9c9);
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 38%, var(--channel-edge-panel, #c9c9c9));
  --rail-shadow: var(--channel-shadow-panel);
  --rail-btn-fg: #647084;
  --rail-dot-idle: #cbd5e1;
  --rail-dot-active: #334155;
  --rail-hover-puck: #0f172a0b;
  --rail-active-fg: #171a1f;
  --rail-active-bg: #eef2f7;
  --rail-active-shadow: inset 0 0 0 1px #d8e0eb, inset 0 1px 0 #ffffff;
  --rail-active-pip: #475569;
  --rail-media-fg: var(--channel-accent);
  --rail-media-bg: color-mix(in srgb, var(--channel-accent) 11%, #ffffff);
  --rail-media-shadow: inset 0 0 0 1px color-mix(in srgb, var(--channel-accent) 28%, transparent), 0 1px 2px rgb(9 105 218 / .08);
  --rail-media-icon: var(--channel-accent);
  --rail-lamp-ring: #ffffff;
}

:root[data-theme="channel-light"] .mode-phone-wing,
:root[data-theme="channel-light"] .mode-phone-morph-shell {
  --rail-bg: #ffffff;
  --rail-bg-expanded: #ffffff;
  --rail-border: var(--channel-edge-panel, #c9c9c9);
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 42%, var(--channel-edge-panel, #c9c9c9));
  --rail-shadow: var(--channel-shadow-control);
  --rail-shadow-morph: inset 0 1px 0 #ffffff,
    0 calc(3px + 11px * var(--phone-p, 0)) calc(12px + 24px * var(--phone-p, 0)) rgb(15 23 42 / calc(.09 + .06 * var(--phone-p, 0))),
    0 3px 10px rgb(15 23 42 / calc(.07 * var(--phone-p, 0)));
  --rail-dot-idle: #cbd5e1;
  --rail-dot-active: #334155;
  --phone-glyph-bg: #f4f6fa;
  --phone-glyph-border: #dce3ee;
  --phone-item-active-bg: color-mix(in srgb, var(--channel-accent) 10%, #ffffff);
}

:root[data-theme="channel-light"] .mode-phone-backdrop {
  background: rgb(15 23 42 / .08);
}

:root[data-motion="off"] .island-dot[data-status="running"] {
  animation: none;
}

.mode-rail-tooltip {
  display: flex !important;
  flex-direction: column;
  align-items: flex-start !important;
  gap: 2px;
  max-width: 236px;
  height: auto !important;
  padding: 6px 10px !important;
  white-space: normal !important;
  text-align: left;
}

.mode-rail-tooltip .mode-rail-tip-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--ui-text-highlighted);
}

.mode-rail-tooltip .mode-rail-tip-desc {
  font-size: 11px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--ui-text-muted);
}
</style>
