<script setup>
import { computed, markRaw, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";

// Interaction follows the Babylon.js sandbox (ArcRotateCamera defaults): left drag rotates, right or Ctrl+left
// drag pans, the wheel zooms toward the target with a glide, arrow keys rotate, Ctrl+arrows pan, Alt+Up/Down zoom;
// on touch one finger rotates and two fingers pinch and pan together.
const INERTIA_DAMPING = 0.1;
const WHEEL_ZOOM_PER_PIXEL = 0.0012;
const WHEEL_ZOOM_GLIDE = 0.2;
const KEY_ROTATE_SPEED = 1.6;
const KEY_PAN_SPEED = 0.6;
const KEY_ZOOM_SPEED = 1.2;
const MAX_DISTANCE_FACTOR = 5;
const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
const CLICK_SLOP_PIXELS = 5;
const GHOST_OPACITY = 0.12;

const props = defineProps({ url: { type: String, required: true } });
const surface = ref(null), failed = ref(false), ready = ref(false), wire = ref(false);
const touched = ref(false), stats = ref(null);
// Parts are the model's meshes; a model split into parts (Blender, Tripo) exports one mesh per part.
const parts = ref([]), parts_open = ref(false), selected_part = ref(null), explode = ref(0);
let ghost_material = null, press_point = null;
const coarse_pointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
let three, scene, camera, renderer, controls, observer, environment, frame = 0, last_time = 0, disposed = false;
let zoom_impulse = 0;
const held_keys = new Map();
const abort = new AbortController();
const materials = new Set();

const stats_text = computed(() => {
  if (!stats.value) return "";
  const { triangles, size } = stats.value, meshes = parts.value.length;
  const dims = size.map(value => value.toFixed(value >= 10 ? 1 : 2)).join(" × ");
  return t("{triangles} 个三角面 · {meshes} 个部件 · {dims} 米", { triangles: triangles.toLocaleString(), meshes, dims });
});

function render() {
  renderer.render(scene, camera);
}
// Render on demand: keep drawing only while inertia, wheel glide or held keys are still moving the camera.
function request_render() {
  if (!frame && !disposed) frame = requestAnimationFrame(tick);
}
function tick(time) {
  frame = 0;
  const seconds = last_time ? Math.min(0.05, (time - last_time) / 1000) : 1 / 60;
  last_time = time;
  const keys_moving = apply_keys(seconds);
  const zooming = apply_wheel_glide();
  const settling = controls.update();
  render();
  if (keys_moving || zooming || settling) request_render();
  else last_time = 0;
}
function camera_offset() {
  return camera.position.clone().sub(controls.target);
}
function rotate_by(azimuth, polar) {
  const spherical = new three.Spherical().setFromVector3(camera_offset());
  spherical.theta -= azimuth;
  spherical.phi = Math.min(Math.PI - 0.01, Math.max(0.01, spherical.phi - polar));
  camera.position.copy(controls.target).add(new three.Vector3().setFromSpherical(spherical));
}
function pan_by(right, up) {
  const distance = camera_offset().length();
  const move = new three.Vector3().setFromMatrixColumn(camera.matrix, 0).multiplyScalar(right * distance)
    .add(new three.Vector3().setFromMatrixColumn(camera.matrix, 1).multiplyScalar(up * distance));
  camera.position.add(move);
  controls.target.add(move);
}
function zoom_by(log_scale) {
  const offset = camera_offset();
  const distance = Math.min(controls.maxDistance, Math.max(controls.minDistance, offset.length() * Math.exp(log_scale)));
  camera.position.copy(controls.target).add(offset.setLength(distance));
}
function apply_keys(seconds) {
  if (!held_keys.size) return false;
  const axis = (minus, plus) => (held_keys.has(plus) ? 1 : 0) - (held_keys.has(minus) ? 1 : 0);
  const horizontal = axis("ArrowLeft", "ArrowRight"), vertical = axis("ArrowDown", "ArrowUp");
  const modifier = [...held_keys.values()].at(-1);
  if (modifier === "pan") pan_by(horizontal * KEY_PAN_SPEED * seconds, vertical * KEY_PAN_SPEED * seconds);
  else if (modifier === "zoom") zoom_by(-vertical * KEY_ZOOM_SPEED * seconds);
  else rotate_by(horizontal * KEY_ROTATE_SPEED * seconds, vertical * KEY_ROTATE_SPEED * seconds);
  camera.lookAt(controls.target);
  return true;
}
function apply_wheel_glide() {
  if (Math.abs(zoom_impulse) < 1e-4) return (zoom_impulse = 0), false;
  const step = zoom_impulse * WHEEL_ZOOM_GLIDE;
  zoom_impulse -= step;
  zoom_by(step);
  return true;
}
function on_wheel(event) {
  if (!ready.value) return;
  // Captured before OrbitControls so the wheel zooms toward the target with a glide instead of in fixed steps.
  event.preventDefault();
  event.stopPropagation();
  const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
  zoom_impulse += pixels * WHEEL_ZOOM_PER_PIXEL;
  touched.value = true;
  request_render();
}
function on_key_down(event) {
  if (!ready.value || !ARROW_KEYS.has(event.key)) return;
  event.preventDefault();
  held_keys.set(event.key, event.ctrlKey || event.metaKey ? "pan" : event.altKey ? "zoom" : "rotate");
  touched.value = true;
  request_render();
}
function on_key_up(event) {
  held_keys.delete(event.key);
}
function toggle_wire() {
  wire.value = !wire.value;
  for (const material of materials) if ("wireframe" in material) material.wireframe = wire.value;
  request_render();
}
function reset_view() {
  zoom_impulse = 0;
  controls.reset();
  request_render();
}
function resize() {
  const { clientWidth: width, clientHeight: height } = surface.value;
  camera.aspect = Math.max(1, width) / Math.max(1, height);
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  render();
}
function release(root) {
  root.traverse(node => {
    node.geometry?.dispose();
    for (const material of [].concat(node.material || [])) {
      for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
      material.dispose();
    }
  });
}
function count_triangles(geometry) {
  return Math.floor((geometry.index ? geometry.index.count : geometry.attributes.position?.count || 0) / 3);
}
function measure(model, bounds) {
  let triangles = 0;
  model.traverse(node => { if (node.isMesh) triangles += count_triangles(node.geometry); });
  const size = bounds.getSize(new three.Vector3());
  return { triangles, size: [size.x, size.y, size.z] };
}
// A part is the glTF node that owns a mesh; a mesh with several materials loads as several primitives under that
// node, so primitives are grouped back into one part.
function part_node(mesh, associations) {
  for (let node = mesh; node; node = node.parent) if (associations.get(node)?.nodes !== undefined) return node;
  return mesh;
}
function collect_parts(model, associations, bounds) {
  const center = bounds.getCenter(new three.Vector3()), grouped = new Map();
  model.updateMatrixWorld(true);
  model.traverse(node => {
    if (!node.isMesh) return;
    const owner = part_node(node, associations);
    if (!grouped.has(owner)) grouped.set(owner, []);
    grouped.get(owner).push({ mesh: markRaw(node), material: markRaw(node.material) });
  });
  ghost_material = new three.MeshBasicMaterial({ color: 0x8a8f98, transparent: true, opacity: GHOST_OPACITY, depthWrite: false });
  return [...grouped].map(([node, meshes], index) => ({
    id: index, visible: true, node: markRaw(node), meshes,
    name: node.name || meshes[0].mesh.name || t("部件 {index}", { index: index + 1 }),
    triangles: meshes.reduce((sum, item) => sum + count_triangles(item.mesh.geometry), 0),
    base_world: markRaw(node.getWorldPosition(new three.Vector3())),
    direction: markRaw(new three.Box3().setFromObject(node).getCenter(new three.Vector3()).sub(center)),
  }));
}
// Selecting a part ghosts every other part so its shape and position read clearly.
function apply_highlight() {
  for (const part of parts.value) {
    const ghosted = selected_part.value !== null && part.id !== selected_part.value;
    for (const item of part.meshes) item.mesh.material = ghosted ? ghost_material : item.material;
  }
  request_render();
}
function select_part(id) {
  selected_part.value = selected_part.value === id ? null : id;
  apply_highlight();
}
function toggle_part(part) {
  part.visible = !part.visible;
  part.node.visible = part.visible;
  if (!part.visible && selected_part.value === part.id) selected_part.value = null;
  apply_highlight();
}
function show_all() {
  for (const part of parts.value) part.node.visible = part.visible = true;
  request_render();
}
function apply_explode() {
  const factor = explode.value / 100;
  for (const part of parts.value) {
    const world = part.direction.clone().multiplyScalar(factor).add(part.base_world);
    part.node.position.copy(part.node.parent.worldToLocal(world));
  }
  request_render();
}
watch(explode, () => ready.value && apply_explode());
function on_pointer_down(event) {
  press_point = event.button === 0 ? [event.clientX, event.clientY] : null;
}
// A click without dragging picks the part under the pointer; clicking empty space clears the selection.
function on_pointer_up(event) {
  if (!press_point || parts.value.length < 2) return;
  const moved = Math.hypot(event.clientX - press_point[0], event.clientY - press_point[1]);
  press_point = null;
  if (moved > CLICK_SLOP_PIXELS) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const pointer = new three.Vector2((event.clientX - rect.left) / rect.width * 2 - 1, -(event.clientY - rect.top) / rect.height * 2 + 1);
  const raycaster = new three.Raycaster();
  raycaster.setFromCamera(pointer, camera);
  const visible = parts.value.filter(part => part.visible);
  const hit = raycaster.intersectObjects(visible.flatMap(part => part.meshes.map(item => item.mesh)), false)[0];
  const part = hit && visible.find(item => item.meshes.some(entry => entry.mesh === hit.object));
  if (part) select_part(part.id);
  else if (selected_part.value !== null) select_part(selected_part.value);
}
function create_stage() {
  scene = new three.Scene();
  camera = new three.PerspectiveCamera(40, 1, 0.01, 1000);
  renderer = new three.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = three.NeutralToneMapping;
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.addEventListener("pointerdown", event => { canvas.focus({ preventScroll: true }); on_pointer_down(event); });
  canvas.addEventListener("pointerup", on_pointer_up);
  canvas.addEventListener("keydown", on_key_down);
  canvas.addEventListener("keyup", on_key_up);
  canvas.addEventListener("blur", () => held_keys.clear());
  surface.value.addEventListener("wheel", on_wheel, { capture: true, passive: false });
  surface.value.append(canvas);
  // Image-based lighting so metallic and rough PBR materials read correctly instead of turning black.
  const pmrem = new three.PMREMGenerator(renderer);
  environment = pmrem.fromScene(new three.RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene.environment = environment;
  controls = new three.OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = INERTIA_DAMPING;
  controls.addEventListener("change", request_render);
  controls.addEventListener("start", () => { touched.value = true; });
  observer = new ResizeObserver(resize);
  observer.observe(surface.value);
  resize();
}
async function load_model() {
  const response = await fetch(props.url, { signal: abort.signal });
  if (!response.ok) throw Error();
  const manager = new three.LoadingManager();
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/i.test(url)) return url;
    throw Error("External model resource");
  });
  const loader = new three.GLTFLoader(manager).setMeshoptDecoder(three.MeshoptDecoder);
  return loader.parseAsync(await response.arrayBuffer(), "");
}
function frame_model(model) {
  const bounds = new three.Box3().setFromObject(model);
  if (bounds.isEmpty()) throw Error();
  stats.value = measure(model, bounds);
  bounds.getCenter(controls.target);
  const size = bounds.getSize(new three.Vector3()).length() || 1;
  const distance = size * 1.65 / Math.min(1, camera.aspect);
  camera.position.set(1, 0.7, 1).normalize().multiplyScalar(distance).add(controls.target);
  camera.near = size / 1000;
  camera.far = size * 1000;
  camera.updateProjectionMatrix();
  controls.minDistance = size / 50;
  controls.maxDistance = distance * MAX_DISTANCE_FACTOR;
  controls.update();
  controls.saveState();
  return bounds;
}
onMounted(async () => {
  try {
    const module_url = "/office/model.js";
    three = await import(/* @vite-ignore */ module_url);
    if (disposed) return;
    create_stage();
    const gltf = await load_model();
    const model = gltf.scene;
    if (disposed) return release(model);
    scene.add(model);
    model.traverse(node => [].concat(node.material || []).forEach(material => materials.add(material)));
    parts.value = collect_parts(model, gltf.parser.associations, frame_model(model));
    ready.value = true;
    render();
  } catch { if (!disposed) failed.value = true; }
});
onBeforeUnmount(() => {
  disposed = true;
  abort.abort();
  if (frame) cancelAnimationFrame(frame);
  surface.value?.removeEventListener("wheel", on_wheel, { capture: true });
  observer?.disconnect();
  controls?.dispose();
  for (const part of parts.value) for (const item of part.meshes) item.mesh.material = item.material;
  ghost_material?.dispose();
  if (scene) release(scene);
  environment?.dispose();
  renderer?.dispose();
});
</script>
<template>
  <div class="model-view" :class="{ 'is-ready': ready }">
    <div ref="surface" class="model-surface"></div>
    <div v-if="failed" class="model-state" role="alert">
      <UIcon name="i-lucide-box" class="model-state-icon" aria-hidden="true" />
      <span>{{ t('模型加载失败，请使用内嵌资源的 GLB 或 glTF 文件。') }}</span>
    </div>
    <div v-else-if="!ready" class="model-state" role="status">
      <UIcon name="i-lucide-loader-circle" class="model-state-icon is-spinning" aria-hidden="true" />
      <span>{{ t('正在加载模型…') }}</span>
    </div>
    <template v-if="!failed">
      <div class="model-actions" role="toolbar" :aria-label="t('模型视图')">
        <UTooltip :text="parts.length > 1 || !ready ? t('部件') : t('这个模型只有一个部件')" :content="{ side: 'left' }">
          <span><UButton color="neutral" :variant="parts_open ? 'soft' : 'ghost'" size="md" square icon="i-lucide-boxes" :disabled="!ready || parts.length < 2" :aria-label="t('部件')" :aria-pressed="parts_open" @click="parts_open = !parts_open" /></span>
        </UTooltip>
        <UTooltip :text="t('线框')" :content="{ side: 'left' }">
          <UButton color="neutral" :variant="wire ? 'soft' : 'ghost'" size="md" square icon="i-lucide-box" :disabled="!ready" :aria-label="t('线框')" :aria-pressed="wire" @click="toggle_wire" />
        </UTooltip>
        <span class="model-actions-divider" aria-hidden="true"></span>
        <UTooltip :text="t('重置视角')" :content="{ side: 'left' }">
          <UButton color="neutral" variant="ghost" size="md" square icon="i-lucide-scan" :disabled="!ready" :aria-label="t('重置视角')" @click="reset_view" />
        </UTooltip>
      </div>
      <section v-if="parts_open && ready" class="model-parts" :aria-label="t('部件')">
        <header class="model-parts-head">
          <span>{{ t('部件 · {count} 个', { count: parts.length }) }}</span>
          <UButton color="neutral" variant="ghost" size="xs" icon="i-lucide-eye" :disabled="parts.every(part => part.visible)" @click="show_all">{{ t('全部显示') }}</UButton>
        </header>
        <label class="model-parts-explode">
          <span>{{ t('分解') }}</span>
          <USlider v-model="explode" :min="0" :max="100" size="xs" :aria-label="t('分解')" />
        </label>
        <ul class="model-parts-list">
          <li v-for="part in parts" :key="part.id" class="model-part" :class="{ 'is-selected': selected_part === part.id, 'is-hidden': !part.visible }">
            <button type="button" class="model-part-eye" :aria-label="part.visible ? t('隐藏 {name}', { name: part.name }) : t('显示 {name}', { name: part.name })" :aria-pressed="!part.visible" @click="toggle_part(part)">
              <UIcon :name="part.visible ? 'i-lucide-eye' : 'i-lucide-eye-off'" aria-hidden="true" />
            </button>
            <button type="button" class="model-part-name" :aria-pressed="selected_part === part.id" :disabled="!part.visible" @click="select_part(part.id)">
              <span class="model-part-label">{{ part.name }}</span>
              <span class="model-part-count">{{ part.triangles.toLocaleString() }}</span>
            </button>
          </li>
        </ul>
      </section>
      <div v-if="ready" class="model-footer">
        <span class="model-stats">{{ stats_text }}</span>
        <span class="model-hint" :class="{ 'is-hidden': touched }" aria-hidden="true">{{ coarse_pointer ? t('单指旋转 · 双指缩放和平移') : t('左键旋转 · 右键或 Ctrl+左键平移 · 滚轮缩放 · 方向键旋转') }}</span>
      </div>
    </template>
  </div>
</template>
<style scoped>
.model-view { position: relative; width: 100%; height: 100%; min-height: 200px; overflow: hidden; background: radial-gradient(circle at 50% 40%, var(--ui-bg) 0%, var(--ui-bg-muted) 75%); }
.model-surface { position: absolute; inset: 0; opacity: 0; transition: opacity 0.25s ease; touch-action: none; }
.model-view.is-ready .model-surface { opacity: 1; }
.model-surface :deep(canvas) { width: 100%; height: 100%; display: block; cursor: grab; outline: none; }
.model-surface :deep(canvas:active) { cursor: grabbing; }
.model-actions { position: absolute; top: 12px; right: 12px; display: flex; flex-direction: column; gap: 2px; padding: 4px; border-radius: 10px; background: color-mix(in srgb, var(--ui-bg) 85%, transparent); box-shadow: 0 1px 3px rgb(0 0 0 / 0.08); backdrop-filter: blur(6px); }
.model-actions-divider { height: 1px; margin: 2px 4px; background: var(--ui-border); }
.model-parts { position: absolute; top: 12px; left: 12px; width: min(256px, calc(100% - 76px)); max-height: calc(100% - 56px); display: flex; flex-direction: column; border-radius: 10px; background: color-mix(in srgb, var(--ui-bg) 92%, transparent); box-shadow: 0 2px 8px rgb(0 0 0 / 0.1); backdrop-filter: blur(6px); font-size: 13px; overflow: hidden; }
.model-parts-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 6px 6px 12px; font-weight: 600; }
.model-parts-explode { display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 12px; padding: 4px 12px 10px; color: var(--ui-text-muted); }
.model-parts-list { margin: 0; padding: 4px; list-style: none; overflow-y: auto; border-top: 1px solid var(--ui-border); }
.model-part { display: flex; align-items: center; border-radius: 6px; }
.model-part:hover { background: var(--ui-bg-elevated); }
.model-part.is-selected { background: var(--ui-bg-accented); }
.model-part.is-hidden .model-part-name { color: var(--ui-text-dimmed); }
.model-part button { display: flex; align-items: center; border: 0; background: none; color: inherit; cursor: pointer; }
.model-part-eye { flex: none; justify-content: center; width: 28px; height: 28px; color: var(--ui-text-muted); }
.model-part-name { flex: 1; min-width: 0; gap: 8px; height: 28px; padding-right: 8px; text-align: left; }
.model-part-name:disabled { cursor: default; }
.model-part-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-part-count { flex: none; font-size: 12px; color: var(--ui-text-muted); font-variant-numeric: tabular-nums; }
.model-state { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 24px; text-align: center; font-size: 13px; color: var(--ui-text-muted); pointer-events: none; }
.model-state-icon { width: 28px; height: 28px; opacity: 0.7; }
.model-state-icon.is-spinning { animation: model-spin 0.9s linear infinite; }
.model-footer { position: absolute; left: 12px; right: 12px; bottom: 10px; display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--ui-text-muted); pointer-events: none; }
.model-stats { font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.model-hint { white-space: nowrap; transition: opacity 0.4s ease; }
.model-footer:lang(en) { align-items: flex-end; }
.model-hint:lang(en) { flex: 0 1 auto; max-width: 55%; white-space: normal; text-align: end; }
.model-hint.is-hidden { opacity: 0; }
@media (max-width: 520px) { .model-hint { display: none; } }
@keyframes model-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .model-state-icon.is-spinning { animation: none; } .model-surface, .model-hint { transition: none; } }
</style>
