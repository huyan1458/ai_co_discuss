import { mount_loading_orb } from "./loading-orb-engine.js";

const escape_text = (value) => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);

const orbit_dots = Array.from({ length: 12 }, (_, index) => {
  const angle = index * Math.PI / 6;
  return `<circle cx="${(Math.cos(angle) * 24).toFixed(1)}" cy="${(Math.sin(angle) * 10).toFixed(1)}" r="1.6"/>`;
}).join("");

/** Paint a self-contained, script-free loading page in an already opened blank tab. */
export function write_tab_loading(target, { title, label }) {
  if (!target || target.closed) return;
  const root = document.documentElement;
  target.document.open();
  target.document.write(`<!doctype html>
<html lang="${escape_text(root.lang)}" data-theme="${root.dataset.theme === "channel" ? "dark" : "light"}" data-motion="${root.dataset.motion === "off" ? "off" : "on"}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape_text(title || label)}</title>
<style>
  :root { color-scheme: light; background: #f8f9fb; color: #343941; }
  :root[data-theme="dark"] { color-scheme: dark; background: #282a2e; color: #eee; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 14px system-ui, sans-serif; }
  main { box-sizing: border-box; max-width: 100%; padding: 16px; text-align: center; overflow-wrap: anywhere; }
  svg { display: block; margin: 0 auto 8px; fill: currentColor; }
  .orbits { transform-origin: 32px 32px; animation: turn 6s linear infinite; }
  [data-motion="off"] .orbits { animation: none; }
  @keyframes turn { to { transform: rotate(360deg); } }
</style>
<body><main role="status">
  <svg viewBox="0 0 64 64" width="64" height="64" aria-hidden="true"><g class="orbits"><g transform="translate(32 32)">
    <g transform="rotate(-32)">${orbit_dots}</g>
    <g transform="rotate(32)" opacity=".55">${orbit_dots}</g>
    <g transform="rotate(90)" opacity=".3">${orbit_dots}</g>
  </g></g></svg>
  ${escape_text(label)}
</main></body></html>`);
  target.document.close();
}

// The classic controller loads before the workspace module and cannot import frontend source directly.
if (typeof window !== "undefined" && window.discuss_view) {
  Object.assign(window.discuss_view, { write_tab_loading, mount_loading_orb });
}
