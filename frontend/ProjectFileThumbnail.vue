<script setup>
/**
 * One entry's picture in the file page's icon view: a PNG, JPEG or WebP image shows the small copy the computer made
 * once the tile scrolls into view (`bridge.read_room_thumbnail`); everything else, and an image without one, uses one
 * unified icon family whose stroke weights adapt optically between desktop (large tiles, finer lines) and phone (small
 * tiles, crisper lines).
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps({
  entry: { type: Object, required: true },
  root: { type: [Number, String], default: null },
  icon: { type: Array, required: true },
  src: { type: String, default: "" },
});
const { view, bridge } = inject("discussion");
const room_id = view.value.room.id;
const element = ref(null);
const url = ref("");
const glyph = computed(() => DOC_GLYPHS[props.icon[0]] || DOC_GLYPHS.file);
let observer = null, gone = false;

onMounted(() => {
  if (props.src || props.root === null || props.entry.kind !== "file" || !/\.(png|jpe?g|webp)$/i.test(props.entry.name)) return;
  observer = new IntersectionObserver((seen) => {
    if (!seen.some((item) => item.isIntersecting)) return;
    observer.disconnect();
    queue_thumbnail(async () => {
      if (gone) return;
      const version = `${props.entry.size}:${props.entry.modified_at}`;
      try { url.value = await bridge.read_room_thumbnail(room_id, props.entry.path, props.root, version); }
      catch { /* The icon stays. */ }
    });
  }, { rootMargin: "200px" });
  observer.observe(element.value);
});
onBeforeUnmount(() => { gone = true; observer?.disconnect(); });
</script>

<script>
// A folder of images asks the computer for a few thumbnails at a time, in the order the tiles came into view.
const THUMBNAIL_CONCURRENCY = 3;
const waiting = [];
let running = 0;
function queue_thumbnail(task) {
  waiting.push(task);
  run_thumbnails();
}
function run_thumbnails() {
  while (running < THUMBNAIL_CONCURRENCY && waiting.length) {
    running++;
    waiting.shift()().finally(() => { running--; run_thumbnails(); });
  }
}

// Static vector emblems drawn on the shared folded-corner document sheet (viewBox 0 0 32 32).
// Line and bar weights read --tile-stroke, --tile-thin and --tile-bar so desktop and phone use distinct optical weights.
const DOC_GLYPHS = {
  file: {
    fold: "#cbd5e1",
    body: '<path stroke="#94a3b8" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9.8 14.4h12.4"/><path stroke="#cbd5e1" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9.8 18.9h12.4M9.8 23.4h7.4"/>',
  },
  locked: {
    fold: "#cbd5e1",
    body: '<rect x="10.5" y="16.5" width="11" height="8" rx="1.8" fill="#64748b"/><path stroke="#64748b" style="stroke-width:var(--tile-stroke)" fill="none" d="M13 16.5v-2a3 3 0 0 1 6 0v2"/><circle cx="16" cy="20.5" r="1.2" fill="#f4f7fb"/>',
  },
  text: {
    fold: "#cbd5e1",
    body: '<path stroke="#64748b" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9.4 12.9h13.2"/><path stroke="#94a3b8" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9.4 16.9h13.2M9.4 20.9h13.2"/><path stroke="#cbd5e1" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9.4 24.9h8.4"/>',
  },
  markdown: {
    fold: "#93c5fd",
    body: '<path fill="#2563eb" d="M8.1 19.6v-6.8h2.05l2.15 2.95 2.15-2.95h2.05v6.8h-1.95v-3.85l-2.25 2.9-2.25-2.9v3.85Zm13.05.2-3.05-3.45h1.95v-3.55h2.2v3.55h1.95Z"/><path stroke="#94a3b8" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9 23.6h13.2"/><path stroke="#cbd5e1" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9 26.3h8.4"/>',
  },
  git: {
    fold: "#fca5a5",
    body: '<path stroke="#ea580c" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" fill="none" d="M13.6 13v9.2m0-5.7c2.6 0 5 .8 5 3.6"/><circle cx="13.6" cy="12.6" r="1.75" fill="#ea580c"/><circle cx="13.6" cy="22.6" r="1.75" fill="#ea580c"/><circle cx="18.6" cy="20.6" r="1.75" fill="#ea580c"/>',
  },
  pdf: {
    fold: "#fca5a5",
    body: '<rect x="7.8" y="11.5" width="16.4" height="7.6" rx="1.8" fill="#dc2626"/><path fill="#fff" d="M10.1 17.5v-4.4h1.7c.95 0 1.5.5 1.5 1.38 0 .88-.55 1.4-1.5 1.4h-.7v1.62Zm1-2.45h.6c.38 0 .6-.22.6-.57 0-.36-.22-.56-.6-.56h-.6Zm3.05 2.45v-4.4h1.55c1.32 0 2.12.82 2.12 2.2s-.8 2.2-2.12 2.2Zm1-.85h.52c.72 0 1.12-.5 1.12-1.35s-.4-1.35-1.12-1.35h-.52Zm3.85.85v-4.4h2.85v.85h-1.85v.95h1.6v.85h-1.6v1.75Z"/><path stroke="#fca5a5" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9 22.8h13.6"/><path stroke="#cbd5e1" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M9 25.6h8.8"/>',
  },
  word: {
    fold: "#93c5fd",
    body: '<rect x="7.8" y="11.2" width="9.6" height="9.6" rx="2" fill="#1d4ed8"/><path fill="#fff" d="m10 18.6-1.15-5.2h1.12l.65 3.45.82-3.45h.96l.82 3.45.65-3.45h1.12l-1.15 5.2h-1.06l-.86-3.4-.86 3.4Z"/><path stroke="#60a5fa" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 13.2h3.6"/><path stroke="#93c5fd" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 16.2h3.6M19.8 19.2h3.6M9 24.2h14.2"/>',
  },
  excel: {
    fold: "#86efac",
    body: '<rect x="7.8" y="11.2" width="9.6" height="9.6" rx="2" fill="#15803d"/><path fill="#fff" d="m10.1 18.6 1.72-2.65-1.6-2.55h1.26l1.02 1.75 1.02-1.75h1.24l-1.6 2.55 1.72 2.65h-1.28l-1.1-1.82-1.12 1.82Z"/><path stroke="#4ade80" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 13.2h3.6"/><path stroke="#86efac" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 16.2h3.6M19.8 19.2h3.6M9 24.2h14.2"/>',
  },
  slides: {
    fold: "#fdba74",
    body: '<rect x="7.8" y="11.2" width="9.6" height="9.6" rx="2" fill="#c2410c"/><path fill="#fff" d="M10.7 18.6v-5.2h2.05c1.12 0 1.78.62 1.78 1.66 0 1.05-.66 1.68-1.78 1.68h-.9v1.86Zm1.15-2.78h.75c.48 0 .75-.27.75-.74 0-.46-.27-.72-.75-.72h-.75Z"/><path stroke="#fb923c" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 13.2h3.6"/><path stroke="#fdba74" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M19.8 16.2h3.6M19.8 19.2h3.6M9 24.2h14.2"/>',
  },
  csv: {
    fold: "#86efac",
    body: '<rect x="8.2" y="12" width="15.6" height="13" rx="1.6" fill="none" stroke="#16a34a" style="stroke-width:var(--tile-thin)"/><path stroke="#16a34a" style="stroke-width:var(--tile-thin)" d="M8.2 16.3h15.6M8.2 20.6h15.6M13.5 12v13M18.6 12v13"/>',
  },
  image: {
    fold: "#a7f3d0",
    body: '<rect x="8.2" y="12" width="15.6" height="13" rx="1.8" fill="#ecfdf5" stroke="#10b981" style="stroke-width:var(--tile-thin)"/><circle cx="12.2" cy="15.8" r="1.6" fill="#f59e0b"/><path fill="#10b981" d="m9.2 24 4.2-4.8 3 3.2 2.4-2.6 4 4.2Z"/>',
  },
  svg: {
    fold: "#fde68a",
    body: '<path stroke="#d97706" style="stroke-width:var(--tile-stroke)" fill="none" d="M9.5 23C9.5 16 22.5 20 22.5 13"/><circle cx="9.5" cy="23" r="1.75" fill="#f59e0b"/><circle cx="22.5" cy="13" r="1.75" fill="#f59e0b"/><rect x="14.4" y="16.4" width="3.2" height="3.2" rx=".6" fill="#d97706"/>',
  },
  video: {
    fold: "#fda4af",
    body: '<rect x="8.2" y="12.2" width="15.6" height="12.6" rx="2.2" fill="#e11d48"/><path fill="#fff" d="m14.2 15.4 5.2 3.1-5.2 3.1Z"/>',
  },
  edit: {
    fold: "#f0abfc",
    body: '<rect x="8.2" y="14.8" width="15.6" height="10.2" rx="1.8" fill="#9333ea"/><path fill="#a855f7" d="M8.2 13.2a1.6 1.6 0 0 1 1.6-1.6h12.4a1.6 1.6 0 0 1 1.6 1.6v2.2H8.2Z"/><path fill="#f4f7fb" d="m10.8 11.6 1.6 3.2h2.1l-1.6-3.2Zm4.6 0 1.6 3.2h2.1l-1.6-3.2Z"/><path fill="#fff" d="m14.4 17.5 4.2 2.4-4.2 2.4Z"/>',
  },
  audio: {
    fold: "#c4b5fd",
    body: '<path fill="#7c3aed" d="M18.8 12v8.9a2.7 2.7 0 1 1-1.7-2.5v-4.9l-4.6 1.1v7.3a2.7 2.7 0 1 1-1.7-2.5v-6.2l8-1.9Z"/>',
  },
  subtitle: {
    fold: "#c4b5fd",
    body: '<rect x="8" y="12.2" width="16" height="12" rx="2" fill="#7c3aed"/><path stroke="#fff" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M11 16.8h4.6M11 20.2h10"/><path stroke="#ddd6fe" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M18.4 16.8h2.6"/>',
  },
  archive: {
    fold: "#fcd34d",
    body: '<rect x="14" y="2.9" width="4" height="18.5" fill="#fef3c7"/><path fill="#d97706" d="M14 4h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm2 2h2v2h-2z"/><rect x="13.2" y="20.8" width="5.6" height="5" rx="1.4" fill="#d97706"/><circle cx="16" cy="23.3" r="1" fill="#fff"/>',
  },
  json: {
    fold: "#fde68a",
    body: '<path stroke="#d97706" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" stroke-linejoin="round" fill="none" d="M12.6 13c-1.5 0-2 .6-2 1.8v1.8c0 .9-.6 1.4-1.4 1.4.8 0 1.4.5 1.4 1.4v1.8c0 1.2.5 1.8 2 1.8M19.4 13c1.5 0 2 .6 2 1.8v1.8c0 .9.6 1.4 1.4 1.4-.8 0-1.4.5-1.4 1.4v1.8c0 1.2-.5 1.8-2 1.8"/><circle cx="14.5" cy="18" r=".95" fill="#d97706"/><circle cx="17.5" cy="18" r=".95" fill="#d97706"/>',
  },
  config: {
    fold: "#c4b5fd",
    body: '<path stroke="#6d28d9" style="stroke-width:var(--tile-thin)" stroke-linecap="round" d="M9.5 14.5h13M9.5 19h13M9.5 23.5h13"/><circle cx="13.5" cy="14.5" r="1.8" fill="#f4f7fb" stroke="#6d28d9" style="stroke-width:var(--tile-thin)"/><circle cx="19" cy="19" r="1.8" fill="#f4f7fb" stroke="#6d28d9" style="stroke-width:var(--tile-thin)"/><circle cx="14.5" cy="23.5" r="1.8" fill="#f4f7fb" stroke="#6d28d9" style="stroke-width:var(--tile-thin)"/>',
  },
  js: {
    fold: "#fde047",
    body: '<rect x="8.2" y="12.2" width="15.6" height="12.6" rx="2.2" fill="#eab308"/><path fill="#1e293b" d="M13.25 15.2h1.7v4.6c0 1.5-.85 2.3-2.25 2.3-.95 0-1.65-.42-2-1.15l1.3-.78c.16.35.38.55.72.55.42 0 .53-.28.53-.85Zm5.95 4.82c0 .44-.38.68-.98.68-.65 0-1.18-.28-1.52-.78l-1.22.82c.52.82 1.45 1.32 2.72 1.32 1.65 0 2.75-.82 2.75-2.18 0-1.26-.72-1.82-2.22-2.22-.82-.22-1.08-.38-1.08-.72 0-.32.3-.54.8-.54.52 0 .94.2 1.25.6l1.15-.82c-.48-.68-1.28-1.08-2.4-1.08-1.5 0-2.5.8-2.5 2.04 0 1.22.72 1.78 2.12 2.15.88.24 1.13.4 1.13.73Z"/>',
  },
  ts: {
    fold: "#93c5fd",
    body: '<rect x="8.2" y="12.2" width="15.6" height="12.6" rx="2.2" fill="#2563eb"/><path fill="#fff" d="M10.7 16.5v-1.35h5.1v1.35h-1.75v5.35h-1.6V16.5Zm8.95 3.55c0 .42-.38.66-.98.66-.65 0-1.2-.28-1.55-.76l-1.15.84c.52.8 1.45 1.28 2.68 1.28 1.65 0 2.72-.8 2.72-2.12 0-1.22-.72-1.78-2.18-2.16-.82-.22-1.08-.38-1.08-.7 0-.32.3-.52.8-.52.52 0 .92.2 1.22.58l1.12-.82c-.48-.66-1.25-1.05-2.35-1.05-1.48 0-2.46.78-2.46 1.98 0 1.2.7 1.74 2.08 2.1.88.24 1.13.38 1.13.69Z"/>',
  },
  python: {
    fold: "#93c5fd",
    body: '<path fill="#2563eb" d="M15.8 11.8c-2.6 0-2.9 1.1-2.9 2.5v1.3h3v.6H11.5c-1.5 0-2.6.9-2.6 2.9s1.1 2.9 2.4 2.9h1.3v-1.6c0-1.3.9-2.2 2.2-2.2h3.1c1.1 0 1.9-.8 1.9-1.9v-2c0-1.4-1.2-2.5-4-2.5Zm-1.4 1.4a.7.7 0 1 1 0 1.4.7.7 0 0 1 0-1.4Z"/><path fill="#eab308" d="M16.2 25.6c2.6 0 2.9-1.1 2.9-2.5v-1.3h-3v-.6h4.4c1.5 0 2.6-.9 2.6-2.9s-1.1-2.9-2.4-2.9h-1.3V17c0 1.3-.9 2.2-2.2 2.2h-3.1c-1.1 0-1.9.8-1.9 1.9v2c0 1.4 1.2 2.5 4 2.5Zm1.4-1.4a.7.7 0 1 1 0-1.4.7.7 0 0 1 0 1.4Z"/>',
  },
  vue: {
    fold: "#86efac",
    body: '<path fill="#10b981" d="M9.5 13h3.1L16 18.8 19.4 13h3.1L16 24.2Z"/><path fill="#334155" d="M12.6 13h2L16 15.5 17.4 13h2L16 18.9Z"/>',
  },
  css: {
    fold: "#93c5fd",
    body: '<path stroke="#0284c7" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" d="M10.5 16.2h11M9.8 20.4h11M14.2 13l-1.6 10.6M19.4 13l-1.6 10.6"/>',
  },
  web: {
    fold: "#fdba74",
    body: '<path stroke="#ea580c" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" stroke-linejoin="round" fill="none" d="m12.2 15.2-3 3.3 3 3.3m7.6-6.6 3 3.3-3 3.3m-2.3-7.8-3 9"/>',
  },
  code: {
    fold: "#99f6e4",
    body: '<path stroke="#0d9488" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" stroke-linejoin="round" fill="none" d="m12.2 15.2-3 3.3 3 3.3m7.6-6.6 3 3.3-3 3.3"/><circle cx="16" cy="18.5" r="1.2" fill="#0d9488"/>',
  },
  sql: {
    fold: "#fde68a",
    body: '<ellipse cx="16" cy="13.8" rx="5.8" ry="2.2" fill="#f59e0b"/><path fill="#d97706" d="M10.2 15.2c0 1.2 2.6 2.2 5.8 2.2s5.8-1 5.8-2.2v2.7c0 1.2-2.6 2.2-5.8 2.2s-5.8-1-5.8-2.2Zm0 4.2c0 1.2 2.6 2.2 5.8 2.2s5.8-1 5.8-2.2v2.7c0 1.2-2.6 2.2-5.8 2.2s-5.8-1-5.8-2.2Z"/>',
  },
  shell: {
    fold: "#94a3b8",
    body: '<rect x="8.2" y="12.2" width="15.6" height="12.4" rx="2" fill="#1e293b"/><path stroke="#38bdf8" style="stroke-width:var(--tile-stroke)" stroke-linecap="round" stroke-linejoin="round" fill="none" d="m11.2 16 2.6 2.4-2.6 2.4m4.6.2h3.8"/>',
  },
  log: {
    fold: "#cbd5e1",
    body: '<circle cx="10.2" cy="14" r="1.2" fill="#10b981"/><path stroke="#64748b" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M13.6 14h8.8"/><circle cx="10.2" cy="18.5" r="1.2" fill="#f59e0b"/><path stroke="#94a3b8" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M13.6 18.5h8.8"/><circle cx="10.2" cy="23" r="1.2" fill="#64748b"/><path stroke="#cbd5e1" style="stroke-width:var(--tile-bar)" stroke-linecap="round" d="M13.6 23h6.2"/>',
  },
};
</script>

<template>
  <span ref="element" class="project-thumbnail">
    <img v-if="props.src || url" :src="props.src || url" alt="" draggable="false" />
    <svg v-else-if="icon[0] === 'folder' || icon[0] === 'folder-temp'" viewBox="0 0 32 32" aria-hidden="true" class="project-file-icon project-thumbnail-icon">
      <path fill="#e08e0b" d="M3 7.6A2.6 2.6 0 0 1 5.6 5h6.5c.78 0 1.52.36 2 .97L15.7 8H26.4A2.6 2.6 0 0 1 29 10.6v13.8A2.6 2.6 0 0 1 26.4 27H5.6A2.6 2.6 0 0 1 3 24.4Z" />
      <path fill="#f7be27" d="M3 11.4A2.4 2.4 0 0 1 5.4 9h21.2A2.4 2.4 0 0 1 29 11.4v13A2.6 2.6 0 0 1 26.4 27H5.6A2.6 2.6 0 0 1 3 24.4Z" />
      <path fill="#ffe074" d="M5.4 9h21.2A2.4 2.4 0 0 1 29 11.4v.65A2.4 2.4 0 0 0 26.6 9.65H5.4A2.4 2.4 0 0 0 3 12.05v-.65A2.4 2.4 0 0 1 5.4 9Z" />
      <template v-if="icon[0] === 'folder-temp'">
        <circle cx="23.2" cy="22.2" r="5.6" fill="#f8fafc" stroke="#d97706" style="stroke-width:var(--tile-thin)" />
        <path stroke="#b45309" style="stroke-width:var(--tile-thin)" stroke-linecap="round" stroke-linejoin="round" fill="none" d="M23.2 19.3v3l2 1.2" />
      </template>
    </svg>
    <svg v-else viewBox="0 0 32 32" aria-hidden="true" class="project-file-icon project-thumbnail-icon">
      <path fill="#f4f7fb" stroke="#94a3b8" style="stroke-width:var(--tile-border)" stroke-linejoin="round" d="M7.3 2.5h12.9l6.3 6.3v18.7a1.8 1.8 0 0 1-1.8 1.8H7.3a1.8 1.8 0 0 1-1.8-1.8V4.3a1.8 1.8 0 0 1 1.8-1.8Z" />
      <path :fill="glyph.fold" d="M20.2 2.9v4.4a1.6 1.6 0 0 0 1.6 1.6h4.4Z" />
      <g v-html="glyph.body" />
    </svg>
  </span>
</template>

<style scoped>
/* Slender strokes (0.65x, user #19264) across both desktop and phone so neither borders nor emblems turn heavy. */
.project-thumbnail { --tile-border: .62; --tile-stroke: 1.3; --tile-thin: 1.04; --tile-bar: 1.07;
  display: flex; align-items: center; justify-content: center; width: 100%; aspect-ratio: 1; overflow: hidden; border-radius: 6px; }
.project-thumbnail img { width: 100%; height: 100%; object-fit: contain; }
/* A filled icon (`tile_icon`) fills most of its box, so a folder's name is not left far below it. */
.project-file-icon.project-thumbnail-icon { width: 60%; height: 60%; }
</style>
