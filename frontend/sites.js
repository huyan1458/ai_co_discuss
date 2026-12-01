import { format_datetime } from "./timezone.js";
/**
 * Websites published from rooms (`<site>.bimcanvas.com`): what the computer has recorded for each room, and the deploy
 * dialog shared by every answer card. Reads go to the room website (`/api/rooms/<room>/sites`, `/api/sites`); deploying,
 * renewing, rolling back and revoking are the runner's local commands (`site-*`), so a paired device reaches them
 * through the relay the same way.
 */
import { reactive } from "vue";
import { create_latest_guard } from "./latest-guard.js";
import { t } from "./i18n.js";

export const sites_state = reactive({
  /** room id -> { sites, stages, read_for }: `read_for` is the newest message id the read covers. */
  rooms: {},
  /** Every published site across rooms, for the "published" list; null until read. */
  all: null,
  /**
   * The deploy dialog: { phase: "checking" | "confirm" | "publishing" | "done" | "error", room_id, message_id,
   * execution_id, member, source, stage, site, error, files, exclude }.
   */
  dialog: null,
});

// Answer cards share an in-flight read. A newer message may need a follow-up read.
const reading = new Map();
const resolved_stage_entries = new Map();
const stage_key = (room_id, stage_id) => JSON.stringify([room_id, stage_id]);
const room_reads = create_latest_guard();
const all_reads = create_latest_guard();
let all_reading = null;
const access_token = (room_id) => localStorage.getItem(`discuss-access:${room_id}`) || "";

/** Read a room's sites and staged directories again when `message_id` is newer than the last read covered. */
export async function load_room_sites(bridge, room_id, message_id = 0) {
  const known = sites_state.rooms[room_id];
  if (known && known.read_for >= message_id) return known;
  const preceding = reading.get(room_id);
  if (preceding) {
    preceding.wanted = Math.max(message_id, preceding.wanted);
    await preceding.promise;
    if (message_id > preceding.read_for) return load_room_sites(bridge, room_id, preceding.wanted);
    return sites_state.rooms[room_id];
  }
  const token = room_reads.next(room_id);
  const promise = bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/sites`)
    .then((result) => {
      if (room_reads.is_current(token, room_id)) {
        const stages = (result.stages || []).map(stage => {
          const key = stage_key(room_id, stage.stage_id);
          // A fresh recorded entry wins over our local repair of a historical row.
          if (!legacy_stage_entry(stage)) {
            resolved_stage_entries.delete(key);
            return stage;
          }
          const entry = resolved_stage_entries.get(key);
          return entry ? { ...stage, entry, legacy_entry: false } : stage;
        });
        sites_state.rooms[room_id] = { sites: result.sites || [], stages, read_for: message_id };
      }
    })
    .catch(() => { /* An unsuccessful read covers no messages. */ })
    .finally(() => { if (reading.get(room_id)?.promise === promise) reading.delete(room_id); });
  reading.set(room_id, { promise, read_for: message_id, wanted: message_id });
  await promise;
  return sites_state.rooms[room_id];
}

/** Read every published site, for the "published" list. */
export function load_all_sites(bridge) {
  if (all_reading) return all_reading;
  const token = all_reads.next();
  const promise = bridge.request("/api/sites").then((result) => {
    if (all_reads.is_current(token)) sites_state.all = result.sites || [];
  }).catch(() => { /* Keep what was shown. */ }).finally(() => {
    if (all_reading === promise) all_reading = null;
  }).then(() => sites_state.all);
  all_reading = promise;
  return promise;
}

async function refresh(bridge, room_id) {
  const boundary = room_id ? Math.max(0, sites_state.rooms[room_id]?.read_for ?? 0, reading.get(room_id)?.wanted ?? 0) : 0;
  if (room_id) {
    room_reads.invalidate(room_id);
    reading.delete(room_id);
    if (sites_state.rooms[room_id]) sites_state.rooms[room_id].read_for = -1;
  }
  const refresh_all = sites_state.all !== null || Boolean(all_reading);
  all_reads.invalidate();
  all_reading = null;
  await Promise.all([room_id ? load_room_sites(bridge, room_id, boundary) : null, refresh_all ? load_all_sites(bridge) : null]);
}

/** An expired share link or site is kept until the operator purges it, and renewing brings it back. */
export const expired_label = () => t("已过期，可续期");

/** Renewal choices, the same as a share link's: the site lives this many days from now. */
export const renew_items = (on_select) => [1, 3, 7].map((days) => ({
  label: t("从现在起 {count} 天（到 {time}）", { count: days, time: format_datetime(Date.now() + days * 864e5, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) }),
  onSelect: () => on_select(days),
}));

/** Run one local site command for a room and read its sites again afterwards. */
export async function site_command(bridge, action, room_id, payload) {
  try { return await bridge.local_request(`site-${action}`, { ...payload, room_id, token: access_token(room_id) }); }
  finally { await refresh(bridge, room_id); }
}

/** Compare canonical relative directories, including older records with backslashes or a trailing slash. */
function site_directory_key(directory) {
  return typeof directory === "string" && directory
    ? directory.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/")
    : null;
}

/** Pending sources for this answer, separate from the published website cards. */
export function answer_stages(record, message) {
  const matches = item => item.message_id === message.id
    || Boolean(message.execution_id && item.execution_id === message.execution_id);
  const sites = (record?.sites || []).filter(matches);
  const stages = record?.stages || [];
  const candidates = stages.filter(matches);
  const directory_counts = new Map();
  for (const stage of candidates) {
    if (stage.site_id) continue;
    const key = site_directory_key(stage.directory);
    if (key !== null) directory_counts.set(key, (directory_counts.get(key) || 0) + 1);
  }
  const published = new Set(sites.map(site => site.site_id));
  const bound = new Set(stages.filter(stage => stage.site_id).map(stage => stage.site_id));
  const direct = new Set(sites.filter(site => !bound.has(site.site_id))
    .map(site => site_directory_key(site.directory)).filter(key => key !== null));
  return candidates.filter(stage => {
    if (stage.site_id) return !published.has(stage.site_id);
    const key = site_directory_key(stage.directory);
    return !direct.has(key) || directory_counts.get(key) !== 1;
  });
}

/** Old servers may supply a guessed entry even though the manifest has no recorded location. */
export function legacy_stage_entry(stage) {
  if (stage?.legacy_entry === false) return false;
  return Boolean(stage?.legacy_entry || stage?.files?.some(file => file?.path === "index.html" && !Object.hasOwn(file, "entry")));
}

/** A direct room can open this stage by its ID without inventing a project path. */
export function direct_stage_preview(bridge, file) {
  return !file.path && file.html_kind === "multi" && Boolean(file.stage?.stage_id)
    && (file.stage.legacy_entry !== false || !file.stage.files?.length) && Boolean(bridge.uses_direct_project_preview?.());
}

const resolving_stages = new Map();

/** Resolve a historical stage on its owning computer without refreshing its still-legacy public row. */
export async function resolve_staged_entry(bridge, room_id, stage) {
  const key = stage_key(room_id, stage.stage_id);
  let pending = resolving_stages.get(key);
  if (!pending) {
    pending = bridge.local_request("site-stage", { room_id, token: access_token(room_id), stage_id: stage.stage_id, resolve: true })
      .finally(() => resolving_stages.delete(key));
    resolving_stages.set(key, pending);
  }
  const result = await pending;
  if (result.previewable && result.entry) {
    resolved_stage_entries.set(key, result.entry);
    Object.assign(stage, { entry: result.entry, legacy_entry: false });
    const current = sites_state.rooms[room_id]?.stages?.find(item => item.stage_id === stage.stage_id);
    if (current && current !== stage && legacy_stage_entry(current)) {
      Object.assign(current, { entry: result.entry, legacy_entry: false });
    }
  }
  return result;
}

/** Stable identity for a card as stage metadata arrives. */
export const answer_file_key = file => file.stage && !file.path ? file.stage.stage_id : JSON.stringify([file.root, file.path]);

/** Keep the delivered file's position while adding the matching stage's details. */
export function merge_answer_files(files, stages) {
  if (!stages.length) return files;
  const cards = new Map(files.map(file => [answer_file_key(file), file]));
  for (const stage of stages) {
    const entry = legacy_stage_entry(stage) ? null : stage.entry;
    const key = entry ? answer_file_key(entry) : stage.stage_id;
    if (cards.get(key)?.stage) continue;
    const file = cards.get(key);
    cards.set(key, { ...file, ...entry, stage,
      name: entry?.path.split("/").at(-1) || stage.title || stage.directory,
      html_kind: file?.html_kind === "multi" ? "multi" : entry?.html_kind || (stage.kind === "file" ? "single" : "multi") });
  }
  return [...cards.values()];
}

/** Build preflight input without scanning a whole project root from an answer card. */
export function deploy_source(file) {
  if (file.html_kind !== "multi") return { path: file.path, root: file.root };
  const slash = file.path.lastIndexOf("/");
  if (slash < 0) throw new Error(t("请把多文件 HTML 和资源放在独立子目录，再部署为网站"));
  return { dir: file.path.slice(0, slash), root: file.root, entry_name: file.path.slice(slash + 1) };
}

export const multi_page_notice = () => t("多文件预览不可用。请在系统浏览器打开房间，或主动选择带密码部署");

/** A room-page cache bridges Chrome's separate embedded and top-level SW storage partitions. */
function tree_cache(session) {
  const cache = session.tree_cache ??= { entries: new Map(), bytes: 0, ports: 0, invalid: false };
  function get(key) {
    const data = cache.entries.get(key);
    if (data) { cache.entries.delete(key); cache.entries.set(key, data); }
    return data;
  }
  function put(key, data) {
    if (cache.entries.has(key)) return;
    cache.entries.set(key, data.slice(0));
    cache.bytes += data.byteLength;
    while (cache.bytes > 24 * 1024 * 1024 || cache.entries.size > 128) {
      const oldest = cache.entries.keys().next().value;
      cache.bytes -= cache.entries.get(oldest).byteLength;
      cache.entries.delete(oldest);
    }
  }
  function clear() { cache.entries.clear(); cache.bytes = 0; }
  cache.ports++;
  return { get, put, clear, get invalid() { return cache.invalid; },
    invalidate() { cache.invalid = true; clear(); },
    release() { if (--cache.ports === 0) clear(); } };
}

function tree_port(session) {
  const channel = new MessageChannel();
  const cache = session.files ? tree_cache(session) : null;
  const active = new Map();
  let closed = false;
  const waiting = [];
  const reply = (id, value, transfer = []) => { if (!closed) channel.port1.postMessage({ id, value }, transfer); };
  async function pump() {
    while (!closed && active.size < 8 && waiting.length) {
      const { id, op, path, version, offset, length } = waiting.shift();
      if (cache?.invalid) { reply(id, { status: 410 }); continue; }
      const key = op === "read" && cache ? JSON.stringify([path, version, offset, length]) : null;
      const saved = key && cache.get(key);
      if (saved) {
        const data = saved.slice(0);
        reply(id, { status: 200, data }, [data]);
        continue;
      }
      const controller = new AbortController();
      active.set(id, controller);
      if (!closed) channel.port1.postMessage({ id, started: true });
      Promise.resolve().then(() => session.call(op, { preview_path: path, ...(op === "read" ? { version, offset, length } : {}) }, controller.signal))
        .then(value => {
          if (controller.signal.aborted) return;
          if (value.status === 410) cache?.invalidate();
          if (cache?.invalid) return reply(id, { status: 410 });
          if (value.status === 409) cache?.clear();
          if (op === "read" && value.status === 200) {
            if (value.version !== version) { cache?.clear(); return reply(id, { status: 409 }); }
            const data = session.decode(value.data);
            if (data.byteLength !== length) return reply(id, { status: 409 });
            if (key) cache.put(key, data);
            return reply(id, { status: 200, data }, [data]);
          }
          reply(id, value);
        }).catch(error => {
          if (controller.signal.aborted) return;
          const status = [403, 410].includes(error?.status) ? 410 : 503;
          if (status === 410) cache?.invalidate();
          reply(id, { status });
        })
        .finally(() => { active.delete(id); pump(); });
    }
  }
  channel.port1.onmessage = ({ data }) => {
    const { id, op, path, version, offset, length } = data || {};
    if (!Number.isSafeInteger(id)) return;
    if (op === "cancel") {
      const index = waiting.findIndex(item => item.id === id);
      if (index !== -1) waiting.splice(index, 1);
      active.get(id)?.abort();
      return;
    }
    if (typeof path !== "string" || path.length > 512) return;
    if (!["stat", "read"].includes(op) || (op === "read" && (typeof version !== "string" || version.length > 160
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > session.part_bytes))) {
      reply(id, { status: 400 });
      return;
    }
    if (cache?.invalid || Date.now() >= session.expires_at) { cache?.invalidate(); return reply(id, { status: 410 }); }
    if (session.files) {
      if (!Object.hasOwn(session.files, path)) return reply(id, { status: 404 });
      const file = session.files[path];
      if (op === "stat") return reply(id, { ...file, status: 200 });
      if (file.version !== version) return reply(id, { status: 409 });
      if (offset + length > file.bytes) return reply(id, { status: 416 });
    }
    if (active.has(id) || waiting.some(item => item.id === id)) return;
    if (waiting.length >= 128) return reply(id, { status: 503 });
    waiting.push({ id, op, path, version, offset, length });
    pump();
  };
  return { port: channel.port2, close(notification) {
    if (closed) return;
    if (notification) channel.port1.postMessage({ closed: true, silent: notification === "replace" });
    closed = true;
    waiting.length = 0;
    for (const controller of active.values()) controller.abort();
    cache?.release();
    channel.port1.close();
  } };
}

const multi_window_preview_bases = new Set();

/** Only the exact preview shell window and snapshot origin may receive a read-only port. */
export function bind_tree_preview(session, target, { ready, failed, watch_popup = false }) {
  let channel, timeout, expiration, polling, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    clearTimeout(expiration);
    clearInterval(polling);
    window.removeEventListener("message", receive);
    channel?.close(true);
  }
  function fail() { close(); failed(multi_page_notice()); }
  function receive(event) {
    const frame = target();
    if (!frame || event.source !== frame || event.origin !== session.origin) return;
    switch (event.data?.type) {
      case "codiscuss-preview-port": {
        const previous = channel;
        channel = tree_port(session);
        try {
          frame.postMessage({ type: "codiscuss-preview-bind", part_bytes: session.part_bytes,
            expires_at: session.expires_at, frozen: Boolean(session.files) }, session.origin, [channel.port]);
        } finally { previous?.close("replace"); }
        break;
      }
      case "codiscuss-preview-ready":
        session.multi_window = event.data.multi_window === true;
        if (session.multi_window) multi_window_preview_bases.add(session.preview_base);
        else multi_window_preview_bases.delete(session.preview_base);
        clearTimeout(timeout);
        ready();
        break;
      case "codiscuss-preview-failed":
        fail();
    }
  }
  window.addEventListener("message", receive);
  timeout = setTimeout(fail, 16000);
  expiration = setTimeout(fail, Math.max(0, (session.expires_at ?? Date.now() + 30 * 60 * 1000) - Date.now()));
  if (watch_popup) polling = setInterval(() => { if (target()?.closed) close(); }, 250);
  return close;
}

export async function open_tree_preview_tab(bridge, target, room_id, file, { session: ready_session, opened } = {}) {
  if (!target || target.closed) throw new Error(t('浏览器阻止了新标签页，请允许弹窗后重试'));
  const reusable = ready_session && Date.now() < ready_session.expires_at;
  let session = reusable ? { ...ready_session }
    : await bridge.open_project_preview(room_id, file.path, file.root, file.stage?.stage_id, opened);
  if (!session.multi_window && !multi_window_preview_bases.has(session.preview_base)) {
    session = { ...session, ...session.exclusive_address?.() };
  }
  const close = bind_tree_preview(session, () => target, { ready() {}, failed: message => bridge.notify("error", message), watch_popup: true });
  try {
    if (target.closed) throw new Error(multi_page_notice());
    target.location.replace(session.url);
  } catch (error) { close(); throw error; }
}

/**
 * Open the deploy dialog for a project file (`{ path, root }`) the answer delivered, or for a directory a member staged
 * (`stage`). A file is checked first (`site-stage`), so the owner sees what goes public before confirming.
 */
export async function open_deploy(bridge, { room_id, message_id, execution_id, member = "", file = null, stage = null }) {
  const original_password = stage?.site_id && sites_state.rooms[room_id]?.sites?.find(site => site.site_id === stage.site_id)?.password_protected;
  const site_id = stage?.site_id;
  sites_state.dialog = { phase: stage && !site_id ? "confirm" : "checking", room_id, message_id, execution_id, member, stage, site: null,
    original_password: original_password === true, error: "", files: [], exclude: [] };
  if (stage && !site_id) return;
  const dialog = sites_state.dialog;
  try {
    // A preview: it stays on this computer, so only a confirmed deploy leaves a card under the answer.
    const source = site_id ? { stage_id: stage.stage_id } : deploy_source(file);
    const fresh = await site_command(bridge, "stage", room_id, { ...source, message_id, execution_id, member, preview: true });
    dialog.stage = site_id ? { ...fresh, site_id } : fresh;
    dialog.phase = "confirm";
  } catch (error) { Object.assign(dialog, { phase: "error", error: error.message, files: error.files || [] }); }
}

export function generate_site_password() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => alphabet[byte & 31]).join("");
}

export function valid_site_password(value) {
  const count = [...value].length;
  return count >= 4 && count <= 32 && !/[\x00-\x1f\x7f]/.test(value) && Boolean(value.trim());
}

/** Publish what the dialog shows; `ignore_spots` sends files the scan flagged as they are. */
export async function confirm_deploy(bridge, { ignore_spots = false, password, keep_password = false } = {}) {
  const dialog = sites_state.dialog;
  if (dialog?.phase !== "confirm" || !dialog.stage) return;
  const flagged = dialog.stage.spots?.length && !ignore_spots ? [...new Set(dialog.stage.spots.map((spot) => spot.path))] : [];
  dialog.phase = "publishing";
  try {
    dialog.site = await site_command(bridge, "publish", dialog.room_id, { stage_id: dialog.stage.stage_id, message_id: dialog.message_id, execution_id: dialog.execution_id,
      member: dialog.member, ...(keep_password ? { keep_password: true } : password === undefined ? {} : { password }), ...(dialog.stage.site_id ? { site_id: dialog.stage.site_id } : {}), ...(flagged.length ? { exclude: flagged } : { ignore_spots: Boolean(dialog.stage.spots?.length) }) });
    dialog.phase = "done";
  } catch (error) { Object.assign(dialog, { phase: "error", error: error.message, files: error.files || error.spots || [] }); }
}

export const close_deploy = () => { sites_state.dialog = null; };
