const TAU = 2 * Math.PI;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const PRESETS = {
  64: { count: 96, dot: 1.05, radius: 25 },
  20: { count: 36, dot: 0.62, radius: 7.4 },
};
const STATES = ["working", "searching", "connecting"];

function rotate(x, y, z, yaw, tilt) {
  const side = x * Math.cos(yaw) + z * Math.sin(yaw);
  const depth = z * Math.cos(yaw) - x * Math.sin(yaw);
  return [side, y * Math.cos(tilt) - depth * Math.sin(tilt),
    y * Math.sin(tilt) + depth * Math.cos(tilt)];
}

function sample(state, index, count, time) {
  if (state === "working") {
    const band = index % 4;
    const angle = TAU * Math.floor(index / 4) / (count / 4) + time * (0.7 + band * 0.2);
    return rotate(Math.cos(angle), 0, Math.sin(angle), band * 0.85, 0.48 + band * 0.64);
  }
  const y = (index + 0.5) * 2 / count - 1;
  const angle = index * GOLDEN_ANGLE;
  const radius = Math.sqrt(1 - y * y);
  return rotate(radius * Math.cos(angle), y, radius * Math.sin(angle), 0.4 + time * 0.45, -0.25);
}

function project(state, preset, time) {
  const count = state === "connecting" ? preset.count / 4 : preset.count;
  return Array.from({ length: count }, (_, index) => {
    const [x, y, z] = sample(state, index, count, time);
    const scale = 1 / (1 - z * 0.19);
    const beam = state === "searching"
      ? 0.28 + 0.72 * Math.max(0, Math.cos(Math.atan2(z, x) - time * 2.2)) ** 9
      : 1;
    return {
      x: x * preset.radius * scale, y: y * preset.radius * scale,
      radius: preset.dot * scale * (state === "connecting" ? 1.25 : 1),
      alpha: (0.32 + (z + 1) * 0.31) * beam,
    };
  });
}

function draw_links(ctx, points, size, time) {
  const reach = size * 0.34;
  ctx.lineWidth = size === 20 ? 0.48 : 0.7;
  for (const [index, point] of points.entries()) {
    for (let next = index + 1; next < points.length; next++) {
      const other = points[next];
      const distance = Math.hypot(point.x - other.x, point.y - other.y);
      if (distance >= reach) continue;
      const pulse = 0.18 + 0.82 * (0.5 + 0.5 * Math.cos(index + next + time * 3)) ** 2;
      ctx.globalAlpha = (1 - distance / reach) * pulse;
      ctx.beginPath();
      ctx.moveTo(point.x, point.y);
      ctx.lineTo(other.x, other.y);
      ctx.stroke();
    }
  }
}

function paint(orb, root) {
  const { canvas, ctx, size, state } = orb;
  const time = root.dataset.motion === "off" ? 0 : orb.time;
  const ratio = canvas.width / size;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, size, size);
  ctx.translate(size / 2, size / 2);
  const theme = root.dataset.theme;
  ctx.fillStyle = ctx.strokeStyle = theme === "channel-light" || theme === "light" ? "#25313d" : "#edf3fa";
  const points = project(state, PRESETS[size], time);
  if (state === "connecting") draw_links(ctx, points, size, time);
  for (const point of points) {
    ctx.globalAlpha = point.alpha;
    ctx.beginPath();
    ctx.arc(point.x, point.y, point.radius, 0, TAU);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function configure(orb, { state, size }, root) {
  const next_state = STATES.includes(state) ? state : "working";
  if (next_state !== orb.state) orb.time = 0;
  orb.state = next_state;
  orb.size = size === 20 ? 20 : 64;
  const pixels = Math.round(orb.size * Math.min(window.devicePixelRatio || 1, 2));
  if (orb.canvas.width !== pixels || orb.canvas.height !== pixels) {
    orb.canvas.width = orb.canvas.height = pixels;
  }
  paint(orb, root);
}

/** Mount a canvas indicator with an options update method and an unmount cleanup method. */
export function mount_loading_orb(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { update() {}, destroy() {} };
  const root = document.documentElement;
  const orb = { canvas, ctx, time: 0 };
  let visible = !window.IntersectionObserver;
  let frame = 0;
  let previous;

  function sync() {
    if (visible && !document.hidden && root.dataset.motion !== "off") {
      if (!frame) frame = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(frame);
      frame = 0;
      previous = undefined;
    }
  }

  function tick(now) {
    frame = 0;
    orb.time += previous === undefined ? 0 : Math.min(now - previous, 50) / 1000;
    previous = now;
    paint(orb, root);
    sync();
  }

  const visibility = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  const settings = new MutationObserver(() => { paint(orb, root); sync(); });
  settings.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
  visibility?.observe(canvas);
  document.addEventListener("visibilitychange", sync);
  configure(orb, options, root);
  sync();
  return {
    update(next) { configure(orb, next, root); },
    destroy() {
      cancelAnimationFrame(frame);
      visibility?.disconnect();
      settings.disconnect();
      document.removeEventListener("visibilitychange", sync);
    },
  };
}
