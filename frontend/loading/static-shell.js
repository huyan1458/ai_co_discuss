import { mount_loading_orb } from "./orb-engine.js";

const escape_text = (value) => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);

// Keep the SVG and its shared CSS in sync with the hosted preview shell.
export const STATIC_ORBIT_SVG = `<svg id="preview-orbit" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".32">
    <circle cx="32" cy="32" r="24" stroke-dasharray=".1 5.9"/>
    <ellipse cx="32" cy="32" rx="24" ry="11" stroke-dasharray=".1 4.4"/>
  </g>
  <g transform="translate(0 16) scale(1 .5)"><g class="orbit-dots" fill="currentColor">
    <circle cx="56" cy="32" r="3.5"/><circle cx="54" cy="23" r="2.7" opacity=".65"/>
    <circle cx="49" cy="15" r="2.2" opacity=".45"/><circle cx="41" cy="10" r="1.8" opacity=".28"/>
  </g></g>
</svg>`;

export const STATIC_ORBIT_STYLE = `
  #preview-orbit{color:var(--shell-orbit);transform:rotate(-24deg)}
  .orbit-dots{transform-origin:center;animation:orbit-turn 3s linear infinite}
  @keyframes orbit-turn{to{transform:rotate(1turn)}}
  [data-motion="off"] .orbit-dots{animation:none}
`;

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
  :root { color-scheme: light; background: #f8fafc; color: #334155; --shell-orbit: #4265ab; }
  :root[data-theme="dark"] { color-scheme: dark; background: #111827; color: #dbe4f0; --shell-orbit: #9ab8fa; }
  body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; font: 14px system-ui, sans-serif; }
  main { box-sizing: border-box; max-width: 100%; padding: 16px; text-align: center; overflow-wrap: anywhere; }
  p { margin: .75rem 0 0; max-width: 34rem; }
  ${STATIC_ORBIT_STYLE}
</style>
<body><main role="status">
  ${STATIC_ORBIT_SVG}<p>${escape_text(label)}</p>
</main></body></html>`);
  target.document.close();
}

// The classic controller loads before the workspace module and cannot import frontend source directly.
if (typeof window !== "undefined" && window.discuss_view) {
  Object.assign(window.discuss_view, { write_tab_loading, mount_loading_orb });
}
