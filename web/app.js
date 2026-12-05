"use strict";
const t = (source, params) => window.codiscuss_i18n ? window.codiscuss_i18n.t(source, params)
  : source.replace(/\{(\w+)\}/g, (match, name) => params && name in params ? String(params[name]) : match);
/** Show text the server sent in the page language: `payload` is its `{ template, params }`, `fallback` the Chinese. */
const server_text = (payload, fallback) => (payload?.template ? t(payload.template, payload.params) : fallback);
// A shared room page (made by share_room) carries its one room here: every read is answered from it and nothing is written.
const SHARE = window.CODISCUSS_SHARE || null;
// BEGIN generated share core (runner/share_shared.mjs)
// While a share page is being assembled, the raw answers of its reads, by route.
const SHARE_READ_CONCURRENCY = 6;
const SHARE_EXECUTION_BATCH_SIZE = 100;
const SHARE_UPLOAD_CONCURRENCY = 6;
// Where a reader of a share page learns about the product.
const SHARE_HOME = "https://codiscuss.com";
// The official share site that hosts published links (operator repository codiscuss_site/services/share/); changing the domain changes only this.
const SHARE_SITE = "https://share.codiscuss.com";
// What a published link carries and how long it lives (the site enforces the same).
const SHARE_FORMAT = 1;
const SHARE_DAYS = [1, 3, 7];
const SHARE_DEFAULT_DAYS = 7;
const SHARE_MAX_BYTES = 5 * 1024 * 1024;
// A downloaded page holds its attachments in memory as one string; past this the browser cannot build it.
const SHARE_FILE_MAX_BYTES = 100 * 1024 * 1024;
// A published link's attachments (user 2026-11-23): sent as files after the page, not inside its 5 MB of text.
const SHARE_SITE_FILE_MAX_BYTES = 100 * 1024 * 1024;
const SHARE_SITE_FILES_MAX_BYTES = 300 * 1024 * 1024;
// HTML demos up to this size are read as a share page opens (warm_share_demos); larger ones wait to be seen.
const SHARE_DEMO_WARM_BYTES = 2 * 1024 * 1024;
// The attachments the share site takes, by extension, each sent as this one type: every kind the page previews, since
// showing them is part of what a share is for (user 2026-11-22). Left out are kinds it cannot show and that could carry
// a program or macros (executables, old-format doc/xls/ppt): anyone may publish, and these would be handed out from the
// share site's own address. Zip archives go too, the preview listing them like a folder (user 2026-11-23). The share site checks the same list (SHARE_FILE_TYPES in codiscuss_site/services/share/worker.mjs).
// Scripts a desktop runs on a double click go as text under a name ending in .txt (SHARE_SITE_AS_TEXT).
const SHARE_SITE_FILE_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/opus", flac: "audio/flac", weba: "audio/webm",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg", mkv: "video/x-matroska",
  pdf: "application/pdf", html: "text/html", htm: "text/html",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ods: "application/vnd.oasis.opendocument.spreadsheet",
  prproj: "application/gzip", zip: "application/zip",
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json", jsonc: "text/plain", jsonl: "text/plain",
  xml: "text/xml", yaml: "text/yaml", yml: "text/yaml", toml: "text/plain", ini: "text/plain", log: "text/plain", css: "text/css",
  srt: "text/plain", vtt: "text/vtt", ass: "text/plain", ssa: "text/plain", lrc: "text/plain",
  fcpxml: "text/xml", kdenlive: "text/xml", mlt: "text/xml", otio: "application/json", edl: "text/plain",
  py: "text/plain", ts: "text/plain", tsx: "text/plain", jsx: "text/plain", java: "text/plain", c: "text/plain", h: "text/plain", cpp: "text/plain",
  hpp: "text/plain", cs: "text/plain", go: "text/plain", rs: "text/plain", rb: "text/plain", php: "text/plain", swift: "text/plain", kt: "text/plain", sql: "text/plain",
  sh: "text/plain", vue: "text/plain", diff: "text/plain", patch: "text/plain",
};
const SHARE_SITE_AS_TEXT = /\.(?:js|mjs|cjs|ps1|bat|cmd|vbs)$/i;
// Fields a share page never carries: where things ran on this computer, sessions, credentials, the owner's own notes
// on the room and its members, the decision model's choices, messages still queued, attachments and refused commands.
const SHARE_DROPPED_FIELDS = new Set(["cwd", "session_id", "reported_session", "reported_client", "client_id", "submission_id",
  "lease_until", "adopt_error", "token", "access_token", "descriptions", "extra_directories", "project_directory", "resets",
  "dispatch_feedback", "delivered_files", "host_strategy", "experience", "message_host_experience"]);
const SHARE_ZEROED_FIELDS = ["quota_until", "held_until"];
const SHARE_EMPTIED_FIELDS = new Set(["scheduler_decisions", "scheduler_routing", "recommendations", "denials", "queued_messages",
  "ended_externals", "attachments"]);
// Template parameters a notice fills with the software's own words, and what a share page says instead.
// The room's own background and boundaries are text; executions use "background" as a flag, which stays.
const SHARE_DROPPED_TEXT = new Set(["background", "boundaries"]);
// Text that looks like a key, a token, a person's folder on a computer or contact details: flagged for the owner, never rewritten.
const SHARE_SENSITIVE_PATTERNS = [/\bsk[-_](?:live_)?[A-Za-z0-9_-]{20,}/g, /\bgh[pousr]_[A-Za-z0-9]{30,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, /\b(?:hf|npm)_[A-Za-z0-9]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/g, /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"']{8,}/gi,
  /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@/g, /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"]+/g, /\/(?:home|Users)\/[^/\s"]+/g,
  /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, /(?<!\d)1[3-9]\d{9}(?!\d)/g, /\bresets?\s+(?:in\s+)?\d[^\n]{0,40}/gi, /\(\s*[A-Z][a-z]+\/[A-Za-z_]+\s*\)/g];
// "<" and the two line separators JSON allows but a script must not carry raw.
const SHARE_SCRIPT_UNSAFE = new RegExp(`[<${String.fromCharCode(0x2028, 0x2029)}]`, "g");
// A person's home folder on any computer, in Windows, Git Bash, WSL or Unix spelling; a share page writes it as "~".
const SHARE_HOME_FOLDERS = [/(?<![\w./-])[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>|*?]+/gi, /(?<![\w./-])\/(?:mnt\/)?[a-z]\/Users\/[^/\s"'`]+/gi,
  /(?<![\w./-])\/(?:home|Users)\/[^/\s"'`]+/g];
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\/)/;
// A folder named by fewer parts ("C:", "/home") is too broad to rewrite in text.
const SHARE_FOLDER_MIN_PARTS = 2;
/** Identify the receipt headings produced by answering, recommending or delegating a room question. */
function is_share_question_receipt(text) {
  const heading = String(text || "").trimStart().split("\n", 1)[0].trimEnd();
  return /^(?:回答问题\s*#?\d+|Answer to question #\d+)(?:[：:]|$)/iu.test(heading)
    || /^(?:请主持人先讨论并给推荐|交给主持人决定)（问题 #\d+）$/u.test(heading)
    || /^(?:Host, please discuss and recommend first|Leaving it to the host to decide) \(question #\d+\)$/iu.test(heading);
}
// Attachments whose text is scanned for keys and folders before sharing: plain text up to this size, not packed office files.
const TEXT_ATTACHMENT = /\.(md|markdown|txt|log|csv|tsv|json|jsonc|ya?ml|toml|ini|xml|html?|css|vue|[cm]?js|jsx|tsx?|py|sql|sh|ps1|bat|srt|vtt|ass|ssa|lrc|fcpxml|kdenlive|mlt|otio|edl|docx|xlsx|xls|ods|pptx|prproj|zip)$/i;
const SHARE_SCAN_BYTES = 2 * 1024 * 1024;
const SHARE_PACKED_TEXT = /\.(docx|xlsx|xls|ods|pptx|prproj|zip)$/i;
const SHARE_SNIPPET_CHARS = 20;

// The kinds the share dialog lets the owner leave out, in the order it lists them (user 2026-11-23: a room's zips, which
// repackage its other files, took it past the 100 MB a link carries).
const SHARE_FILE_KINDS = [
  ["archive", /\.(zip|rar|7z|tar|gz|tgz)$/i], ["video", /\.(mp4|m4v|webm|mov|mkv|avi|wmv|ogv)$/i],
  ["audio", /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i], ["image", /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i],
  ["document", /\.(pdf|docx?|xlsx?|ods|pptx?|prproj)$/i], ["page", /\.html?$/i]];

// What an answer delivers, found as frontend/AnswerFiles.vue finds it (this classic script cannot import it): a file the
// answer names in inline code or a link, of a document or media kind, changed on the computer after its execution began.
const SHARE_DELIVERABLE = /\.(docx?|xlsx?|ods|csv|tsv|pptx?|pdf|md|txt|html?|png|jpe?g|gif|webp|svg|mp3|wav|m4a|mp4|webm|mov|srt|vtt)$/i;
const SHARE_DELIVERED_MAX = 6;


/** Bind an offline download to the full cleaned material that was reviewed, independently of parallel read order. */
async function share_fingerprint(responses, responses_with_files) {
  const sorted = values => Object.fromEntries(Object.entries(values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const data = new TextEncoder().encode(JSON.stringify([sorted(responses), sorted(responses_with_files)]));
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2,'0')).join('');
}

/** Extract deliverable paths named in inline code or links, excluding fenced examples. */
function named_deliverable_paths(text) {
  const prose = String(text || "").replace(/```[\s\S]*?```/g, "");
  const named = [...prose.matchAll(/`([^`\n]+)`|\]\(([^)\n]+)\)/g)].map(match => (match[1] || match[2]).trim());
  return [...new Set(named)].filter(path => SHARE_DELIVERABLE.test(path) && !/^[a-z][a-z0-9+.-]+:\/\//i.test(path)).slice(0, SHARE_DELIVERED_MAX);
}

const DELIVERED_GRACE_SECONDS = 10;

function create_share_core({ t, display_name, collapse_visual_fences, is_text_attachment }) {
  const server_text = (value, fallback) => value?.template ? t(value.template, value.params) : fallback;
  const SHARE_TEMPLATE_PARAMS = { reason: () => t('执行失败'), resets: () => t('未公开') };
  /** A changed file's path as a share page shows it: inside the run's own folder, or the last two parts of the path. */
  function share_path(path, folder) {
    if (typeof path !== "string") return path;
    const normal = path.replaceAll("\\", "/");
    if (!ABSOLUTE_PATH.test(normal)) return path;
    const base = String(folder || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (base && normal.toLowerCase().startsWith(`${base}/`)) return normal.slice(base.length + 1);
    return `…/${normal.split("/").filter(Boolean).slice(-2).join("/")}`;
  }

  /** Copy an answer for a share page, leaving out what only this computer and its owner should see; attachments only when `keep_files`. */
  function share_clean(value, keep_files = false) {
    if (Array.isArray(value)) return value.map(item => share_clean(item, keep_files));
    if (!value || typeof value !== "object") return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (SHARE_DROPPED_FIELDS.has(key) || SHARE_DROPPED_TEXT.has(key) && typeof item === "string") continue;
      if (key === "change_summary" && item?.changes) {
        result[key] = share_clean({ ...item, cwd: value.cwd }, keep_files);
        continue;
      }
      result[key] = SHARE_EMPTIED_FIELDS.has(key) && !(keep_files && key === "attachments") ? (Array.isArray(item) ? [] : null) : share_clean(item, keep_files);
    }
    // When a member's quota comes back is the same fact as a quota notice's reset time, as a timestamp.
    for (const field of SHARE_ZEROED_FIELDS) if (field in result) result[field] = 0;
    // Another person's computer: only that the member is external stays.
    if (value.external && typeof value.external === "object") result.external = true;
    // A failure's own text comes from the software and can name the account, its plan or its time zone.
    if (value.status === "failed" || value.failure_class) {
      if (typeof result.result === "string" && result.result) result.result = t('执行失败');
      if (typeof result.reason === "string" && result.reason) result.reason = t('执行失败');
    }
    if (result.retry?.reason) result.retry = { ...result.retry, reason: "" };
    // A system notice about a failed run quotes the same text, or its quota's reset time, through its template: the notice
    // keeps its wording, not the quote. Read from the original, since "resets" itself is a dropped field.
    for (const [field, metadata] of Object.entries(value.texts || {})) {
      const params = metadata?.params || {};
      const replaced = Object.fromEntries(Object.keys(SHARE_TEMPLATE_PARAMS).filter(key => params[key]).map(key => [key, SHARE_TEMPLATE_PARAMS[key]()]));
      if (!Object.keys(replaced).length) continue;
      result.texts = { ...result.texts, [field]: { ...metadata, params: { ...result.texts?.[field]?.params, ...replaced } } };
      if (typeof result[field] === "string") result[field] = server_text(result.texts[field], result[field]);
    }
    for (const field of ["changes", "edited"]) if (Array.isArray(result[field])) result[field] = result[field].map(item => share_path(item, value.cwd));
    if (Array.isArray(result.diff_stats)) result.diff_stats = result.diff_stats.map(item => item?.path ? { ...item, path: share_path(item.path, value.cwd) } : item);
    return result;
  }

  /** Process a bounded number of reads at a time and drain in-flight work before reporting a failure. */
  async function share_parallel(items, concurrency, operation) {
    const results = [];
    const queue = items.entries();
    let failure;
    await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
      for (const [index, item] of queue) {
        if (failure) break;
        try { results[index] = await operation(item); }
        catch (error) { failure ??= error; break; }
      }
    }));
    if (failure) throw failure;
    return results;
  }

  /** A history batch without retracted or rewound messages. */
  function share_batch(body) {
    return { ...body, messages: (body.messages || []).filter(message => !message.withdrawn) };
  }

  /** Every string inside an answer, so a scan reads text as written rather than JSON with its escapes. */
  function share_strings(value, out = []) {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const item of value) share_strings(item, out);
    else if (value && typeof value === "object") for (const item of Object.values(value)) share_strings(item, out);
    return out;
  }

  /**
   * Where the share page has text that looks like a key, a token, a personal folder or contact details, one entry per place
   * (a message, a run's notes, the room's details) with how many it has and the first of them in its context. `extra` adds
   * texts read elsewhere, as [{ texts, where }] (an attachment's own text).
   */
  function share_sensitive_spots(responses, extra = []) {
    const places = new Map();
    const scan = (texts, where) => {
      for (const text of texts) {
        for (const pattern of SHARE_SENSITIVE_PATTERNS) {
          for (const match of text.matchAll(pattern)) {
            const place = places.get(where) || places.set(where, { where, count: 0, text: "" }).get(where);
            place.count++;
            if (!place.text) {
              const from = Math.max(0, match.index - SHARE_SNIPPET_CHARS);
              place.text = `${from ? "…" : ""}${text.slice(from, match.index + match[0].length + SHARE_SNIPPET_CHARS).replace(/\s+/g, " ")}…`;
            }
          }
        }
      }
    };
    for (const [path, body] of Object.entries(responses)) {
      if (/\/messages\?/.test(path)) for (const message of body.messages || []) scan([message.text || "", message.summary || ""], `#${message.id}`);
      else if (/\/notes$/.test(path)) scan(share_strings(body), t('执行 #{id} 的过程说明', { id: path.match(/executions\/(\d+)/)[1] }));
      else scan(share_strings(body), t('房间与执行信息'));
    }
    for (const { texts, where } of extra) scan(texts, where);
    return [...places.values()];
  }

  /**
   * The attachments a share page could carry: those of the messages it shows, each once, by the route that reads it. Only
   * this room's own: the share site takes no route outside the shared room.
   */
  function share_files(responses, room_id) {
    const files = new Map();
    for (const [path, body] of Object.entries(responses)) {
      if (!/\/messages\?/.test(path)) continue;
      for (const message of body.messages || []) for (const file of message.attachments || []) {
        // A cleared file has no bytes to copy; the page shows its card as cleared, as the room does.
        if (file.room_id !== room_id || file.cleared_at) continue;
        const route = share_file_route(file);
        // A data URL names the plain type; parameters such as a charset would not survive the share site's check.
        files.set(route, { route, room_id, id: file.id, created_at: message.created_at, author: message.author_label || message.author, file_name: file.file_name, size: Number(file.size) || 0, message_id: message.id, ...share_site_file(file.file_name),
          content_type: String(file.content_type || "").split(";")[0].trim() || "application/octet-stream" });
      }
    }
    return [...files.values()];
  }

  /** Where an attachment's content is read; the key it has in a share page. */
  function share_file_route(file) {
    return `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  }

  /**
   * How the share site takes a file of this name: { site_name, site_type }, the type "" for a kind it does not take. A
   * script a desktop would run on a double click is named as text, so a reader who downloads it opens it to read.
   */
  function share_site_file(file_name) {
    const site_name = SHARE_SITE_AS_TEXT.test(file_name || "") ? `${file_name}.txt` : String(file_name || "");
    const extension = /\.([^./\\]+)$/.exec(site_name)?.[1].toLowerCase() || "";
    return { site_name, site_type: Object.hasOwn(SHARE_SITE_FILE_TYPES, extension) ? SHARE_SITE_FILE_TYPES[extension] : "" };
  }

  /** The attachments a page carries: none unless included; on the share site (`site`) only the kinds it takes. */
  function share_carried_files(draft, site) {
    if (!draft.include_files) return [];
    const chosen = draft.files.filter(file => !draft.left_files?.has(file.route));
    return site ? chosen.filter(file => file.site_type) : chosen;
  }

  /** Which kind a file counts as in the share dialog: one of SHARE_FILE_KINDS, else "text". */
  function share_file_kind(file_name) {
    return SHARE_FILE_KINDS.find(([, pattern]) => pattern.test(file_name || ""))?.[0] || "text";
  }

  /**
   * The dialog's attachment kinds: how many of each and how large, whether they go in (true, false, or "indeterminate"
   * when only some do), and the files themselves, largest first, to pick one by one (user 2026-11-23).
   */
  function share_file_kinds(draft) {
    const labels = { archive: t('压缩包'), video: t('视频'), audio: t('音频'), image: t('图片'), document: t('文档'), page: t('网页'), text: t('文本与代码') };
    const kinds = new Map();
    for (const file of draft.files || []) {
      const kind = share_file_kind(file.file_name);
      const entry = kinds.get(kind) || kinds.set(kind, { kind, label: labels[kind], count: 0, bytes: 0, files: [] }).get(kind);
      entry.count++;
      entry.bytes += file.size;
      entry.files.push({ ...file, name: file.file_name, included: !draft.left_files?.has(file.route) });
    }
    return [...SHARE_FILE_KINDS.map(([kind]) => kind), "text"].filter(kind => kinds.has(kind)).map(kind => {
      const entry = kinds.get(kind), chosen = entry.files.filter(file => file.included);
      const selected_count = chosen.length, selected_bytes = chosen.reduce((sum, file) => sum + file.size, 0);
      entry.files.sort((a, b) => b.message_id - a.message_id);
      return { ...entry, selected_count, selected_bytes, included: selected_count === entry.count ? true : selected_count ? "indeterminate" : false };
    });
  }

  /**
   * The answers a page carries. For the share site, a file it does not take is left out of its message (its tag then reads
   * "not included"), and the rest are listed by the type they are sent as.
   */
  function share_responses(draft, site) {
    if (!draft.include_files) return draft.responses;
    if (!site && !draft.left_files?.size) return draft.responses_with_files;
    // A file left out is taken out of its message too, so its tag reads "not included in the share".
    const taken = new Map(share_carried_files(draft, site).map(file => [file.route, site ? file : { ...file, site_name: file.file_name, site_type: file.content_type }]));
    const responses = structuredClone(draft.responses_with_files);
    for (const [path, body] of Object.entries(responses)) {
      if (!/\/messages\?/.test(path)) continue;
      for (const message of body.messages || []) if (message.attachments) message.attachments = message.attachments
        .filter(file => taken.has(share_file_route(file)))
        .map(file => ({ ...file, file_name: taken.get(share_file_route(file)).site_name, content_type: taken.get(share_file_route(file)).site_type }));
    }
    return responses;
  }

  /** A folder of this computer as a pattern for any spelling of it in text: either slash, any letter case, with the separator after it. */
  function share_folder_pattern(folder) {
    const parts = String(folder).split(/[\\/]+/).filter(Boolean).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    if (parts.length < SHARE_FOLDER_MIN_PARTS) return null;
    // A drive is also written /d or /mnt/d (Git Bash, WSL).
    const drive = parts[0].match(/^([A-Za-z]):$/);
    const first = drive ? `(?:${drive[1]}:|/${drive[1]}|/mnt/${drive[1]})` : `${String(folder).startsWith("/") ? "/" : ""}${parts[0]}`;
    // Whole path parts only: D:\Work\X is not the start of D:\Work\X-wt, nor of a path inside an address.
    return new RegExp(`(?<![\\w./-])${[first, ...parts.slice(1)].join("[\\\\/]+")}(?![\\w-])([\\\\/]+)?`, "gi");
  }

  /**
   * What a share page carries, from the answers its reads got: only this room in the directory, no messages the owner took
   * back, none of the fields only this computer and its owner should see, and the room's project folders written as paths
   * inside the project. `folders` adds folders the page knows beyond those its runs worked in.
   */
  const delivery_sources = new WeakMap();

  function share_payload(raw, room_id, folders = [], { attachments = false } = {}) {
    const known = new Set(folders.filter(Boolean));
    JSON.stringify(raw, (key, item) => { if (key === "cwd" && typeof item === "string" && item) known.add(item); return item; });
    // Longer folders first, so a project inside another one keeps its own relative paths.
    const patterns = [...known].sort((a, b) => b.length - a.length).map(share_folder_pattern).filter(Boolean);
    const strip = (value) => {
      if (typeof value === "string") {
        const prose = value.includes("visual") ? collapse_visual_fences(value, t('交互式可视化')) : value;
        return SHARE_HOME_FOLDERS.reduce((text, pattern) => text.replace(pattern, () => "~"),
          patterns.reduce((text, pattern) => text.replace(pattern, (match, separator) => separator ? "" : t('项目目录')), prose));
      }
      if (Array.isArray(value)) return value.map(strip);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strip(item)]));
    };
    // Messages the owner took back, and the runs that asked or answered them: their text also sits in the timeline and notes.
    const withdrawn = new Set(Object.entries(raw).filter(([path]) => /\/messages\?/.test(path))
      .flatMap(([, body]) => (body.messages || []).filter(message => message.withdrawn).map(message => message.id)));
    const on_withdrawn = (run) => [run.task_id, run.request_message_id, run.answer_id].some(id => withdrawn.has(id));
    const dropped_runs = new Set();
    const execution_cwds = new Map();
    JSON.stringify(raw, (key, item) => {
      if (key === "executions" && Array.isArray(item)) for (const run of item) {
        if (run && on_withdrawn(run)) dropped_runs.add(run.id);
        if (run?.cwd) execution_cwds.set(run.id, run.cwd);
      }
      return item;
    });
    const without_runs = (value) => {
      if (Array.isArray(value)) return value.map(without_runs);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "executions" && Array.isArray(item) ? item.filter(run => !dropped_runs.has(run?.id)).map(without_runs) : without_runs(item)]));
    };
    const responses = {};
    for (const [path, body] of Object.entries(raw)) {
      if (path.startsWith(`/api/rooms/${room_id}/executions/changes?`)) {
        for (const [id, details] of Object.entries(body.items || {})) {
          if (dropped_runs.has(Number(id))) continue;
          responses[`/api/rooms/${room_id}/executions/${id}/changes`] = strip(share_clean({ ...details, cwd: execution_cwds.get(Number(id)) }));
        }
        continue;
      }
      const run = path.match(/\/executions\/(\d+)\/(notes|changes)$/);
      if (run && dropped_runs.has(Number(run[1]))) continue;
      let kept = body;
      if (path === "/api/rooms") kept = { rooms: (body.rooms || []).filter(room => room.id === room_id).map(room => ({ ...room, folder_id: "", archived: false })),
        folders: [], uncategorized_position: 0, participants: [], last_room: room_id };
      else if (/\/messages\?/.test(path)) kept = share_batch(body);
      else if (run?.[2] === "changes") kept = { ...body, cwd: execution_cwds.get(Number(run[1])) };
      responses[path] = strip(share_clean(without_runs(kept), attachments));
    }
    if (attachments) delivery_sources.set(responses, share_delivery_executions(raw, room_id));
    return responses;
  }

  /** Markdown reduced to plain words for a one-glance excerpt. */
  function share_plain(text) {
    return String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_>#|~-]+/g, " ").replace(/\s+/g, " ").trim();
  }

  /** One concise lead sentence (or two short ones) from the opening paragraph, leaving bullet checklists and prompt tails off the card. */
  function share_card_lead(text, max_chars = 160) {
    const first_para = String(text || "").replace(/\r\n/g, "\n").trim()
      .split(/\n\s*\n|\n\s*(?:[-*•]|\d+[.)、])\s+/)[0];
    const clean = share_plain(first_para).replace(/^(?:@\S+\s+)+/, "").trim();
    if (!clean) return "";
    const sentences = clean.match(/[^。！？.!?]+(?:[。！？]|[.!?](?=\s|$)|$)/gu) || [];
    const first = sentences[0]?.trim() || "";
    if (!first) return clean.slice(0, max_chars);
    if (first.length < 10 && sentences[1]) {
      const two = `${first}${/[a-zA-Z0-9.!?]$/.test(first) ? " " : ""}${sentences[1].trim()}`;
      if (two.length <= max_chars) return two;
    }
    return first.slice(0, max_chars);
  }

  function share_card_messages(responses) {
    return Object.entries(responses).filter(([path]) => /\/messages\?/.test(path)).flatMap(([, body]) => body.messages || [])
      .filter(message => message.kind !== "system" && message.text).sort((a, b) => a.id - b.id);
  }

  function share_card_materials_info(responses) {
    const messages = share_card_messages(responses);
    return { through: messages.at(-1)?.id ?? null, count: messages.length };
  }

  /** What the share card shows of a prepared page: members, the first question, the latest outcome and the counts. */
  function share_card(draft, link) {
    const room = draft.responses[`/api/rooms/${draft.room_id}`] || {};
    const members = (room.members || []).filter(member => member.status !== "removed").map(member => member.label || display_name(member.name));
    const messages = share_card_messages(draft.responses);
    const question = messages.find(message => {
      if (message.author !== "用户") return false;
      const body = String(message.text || "").trim();
      if (!body || is_share_question_receipt(body) || /^\/(?:goal|discuss)\b/i.test(body)) return false;
      return !/^\/?(?:继续|好的?|行|ok|yes|收到|同意|开始|可以|确认|嗯|明白|go|continue)[。.!！,，\s]*$/iu.test(body);
    });
    const answers = messages.filter(message => message.author !== "用户" && message.author !== "系统" && message.id > (question?.id ?? 0));
    const outcome = answers.findLast(message => message.summary) || answers.at(-1);
    // Text the owner was asked to check stays off the card, which cannot be taken back once posted; it can be typed in.
    const flagged = new Set((draft.spots || []).map(spot => spot.where));
    const lead = (message, value, limit) => message && !flagged.has(`#${message.id}`) ? share_card_lead(value, limit) : "";
    return { title: draft.title, members, card_version: 2, materials: { through: messages.at(-1)?.id ?? null, count: messages.length },
      question: lead(question, question?.text, 160),
      outcome: lead(outcome, outcome?.summary || outcome?.text, 200),
      stats: t('{members} 位 AI · {messages} 条消息 · {runs} 次执行', { members: members.length, messages: room.message_count ?? messages.length, runs: draft.runs ?? 0 }),
      url: link.url, expires: t('{time} 前有效', { time: new Date(link.expires_at).toLocaleString(undefined, { hour12: false }) }) };
  }

  async function share_collect_reads(room_id, history_batch_path, keep) {
    const base = `/api/rooms/${room_id}`;
    const [, room] = await Promise.all([keep("/api/rooms"), keep(base)]);
    const noted = new Set(), runs = new Set();
    const changed = new Set((room.free?.executions || []).filter(execution => execution.change_summary?.count && !execution.change_summary.changes).map(execution => execution.id));
    for (let after = 0, more = true; more;) {
      const batch = await keep(history_batch_path(room_id, "", after));
      for (const execution of batch.cards?.executions || []) {
        runs.add(execution.id);
        if (execution.notes > 0) noted.add(execution.id);
        if (execution.change_summary?.count && !execution.change_summary.changes) changed.add(execution.id);
      }
      more = Boolean(batch.has_more) && batch.messages.length > 0;
      after = batch.messages.at(-1)?.id || after;
    }
    const timeline = await keep(`${base}/timeline`);
    for (const execution of timeline.executions || []) {
      if (execution.source === "external") continue;
      runs.add(execution.id);
      if (execution.notes?.length || execution.last_note) noted.add(execution.id);
    }
    // Notes are read only for runs that have some; one that cannot be read stops the page rather than leaving it short.
    await share_parallel([...noted], SHARE_READ_CONCURRENCY, id => keep(`${base}/executions/${id}/notes`));
    const ids = [...changed], batches = [];
    for (let start = 0; start < ids.length; start += SHARE_EXECUTION_BATCH_SIZE) {
      batches.push(ids.slice(start, start + SHARE_EXECUTION_BATCH_SIZE));
    }
    await share_parallel(batches, SHARE_READ_CONCURRENCY,
      batch => keep(`${base}/executions/changes?ids=${batch.join(",")}`).catch(() => null));
    return runs.size;
  }
  /** Read both execution windows, preferring known final lists to missing lists. */
  function share_delivery_executions(raw, room_id) {
    const index = new Map();
    const base = `/api/rooms/${room_id}`;
    for (const [path, body] of Object.entries(raw)) {
      if (!path.startsWith(base + "/messages?")) continue;
      for (const run of body.cards?.executions || []) add(run);
    }
    for (const run of raw[base]?.free?.executions || []) add(run);
    return index;

    function add(run) {
      const { id, created_at, finished_at, delivered_files } = run;
      index.set(id, { created_at, finished_at, delivered_files: delivered_files ?? index.get(id)?.delivered_files });
    }
  }

  /** Remove live metadata even for callers that supply an unclean snapshot directly. */
  function share_drop_delivery_metadata(value) {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value)) delete value.delivered_files;
    for (const child of Object.values(value)) share_drop_delivery_metadata(child);
  }

  async function share_find_delivered(responses, room_id, folders, stat) {
    const delivered = new Map();
    const by_execution = delivery_sources.get(responses) || share_delivery_executions(responses, room_id);
    share_drop_delivery_metadata(responses);
    const roots = folders.filter(Boolean).length || 1;
    const candidates = [], locations = new Map();
    for (const [path, body] of Object.entries(responses)) {
      if (!/\/messages\?/.test(path)) continue;
      for (const message of body.messages || []) {
        const execution = by_execution.get(message.execution_id);
        if (!execution) continue;
        if (Array.isArray(execution.delivered_files)) {
          for (const file of execution.delivered_files) {
            if (Number.isInteger(file.root) && file.root >= 0 && file.root < roots && share_safe_delivery_path(file.path)) {
              share_add_delivered(delivered, room_id, message, file);
            }
          }
          continue;
        }
        if (!execution.finished_at) continue;
        for (const named of named_deliverable_paths(message.text)) {
          const relative = named.replaceAll("\\", "/").replace(/^\.\//, "");
          if (!share_safe_delivery_path(relative)) continue;
          // An answer attaching a file of the same name shows only the attachment, as in the room (user 2026-11-22).
          const name = relative.split("/").at(-1).toLowerCase();
          if ((message.attachments || []).some(file => String(file.file_name).toLowerCase() === name)) continue;
          const keys = [];
          for (let root = 0; root < roots; root++) {
            const key = JSON.stringify([root, relative]);
            locations.set(key, { root, path: relative });
            keys.push(key);
          }
          candidates.push({ message, execution, keys });
        }
      }
    }
    if (!locations.size) return delivered;
    const items = [...locations.values()];
    const stats = await stat(items);
    const by_location = new Map([...locations.keys()].map((key, index) => [key, stats[index]]));
    for (const { message, execution, keys } of candidates) {
      const key = keys.find(key => {
        const entry = by_location.get(key);
        const modified = Date.parse(entry?.modified_at);
        return entry?.kind === "file" && modified >= execution.created_at * 1000
          && modified <= (execution.finished_at + DELIVERED_GRACE_SECONDS) * 1000;
      });
      if (key) share_add_delivered(delivered, room_id, message, { ...locations.get(key), size: by_location.get(key).size });
    }
    return delivered;
  }

  function share_safe_delivery_path(path) {
    return typeof path === "string" && !/[\\:\0]/.test(path)
      && path.split("/").every(part => part && part !== "." && part !== "..");
  }

  function share_add_delivered(delivered, room_id, message, { root, path, size }) {
    const file_name = path.split("/").at(-1);
    if (message.attachments?.some(file => String(file.file_name).toLowerCase() === file_name.toLowerCase())) return;
    const file = { room_id, id: `delivered-${message.id}-${delivered.size}`, file_name, size,
      content_type: share_site_file(path).site_type || "application/octet-stream" };
    message.attachments = [...message.attachments || [], file];
    delivered.set(share_file_route(file), { root, path });
  }
  async function share_scan_files(files, read) {
    const candidates = files.filter(file => is_text_attachment(file) && !SHARE_PACKED_TEXT.test(file.file_name) && file.size <= SHARE_SCAN_BYTES);
    const scanned = await share_parallel(candidates, SHARE_READ_CONCURRENCY, async file => {
      const where = t('#{id} 的附件 {name}', { id: file.message_id, name: file.file_name });
      try { return { texts: [new TextDecoder().decode(await read(file))], where }; }
      catch { return { where, count: 1, text: t('读取失败，没能检查，请自己核对') }; }
    });
    const extra = scanned.filter(item => item.texts), unread = scanned.filter(item => !item.texts);
    return [...share_sensitive_spots({}, extra), ...unread];
  }
  return { share_path, share_clean, share_parallel, share_batch, share_strings, share_sensitive_spots, share_files, share_file_route, share_site_file, share_carried_files, share_file_kind, share_file_kinds, share_responses, share_named_paths: named_deliverable_paths, share_folder_pattern, share_payload, share_plain, share_card, share_card_materials_info, share_collect_reads, share_find_delivered, share_scan_files };
}
// END generated share core
var { share_path, share_clean, share_parallel, share_batch, share_strings, share_sensitive_spots, share_files, share_file_route, share_site_file, share_carried_files, share_file_kind, share_file_kinds, share_responses, share_named_paths, share_folder_pattern, share_payload, share_plain, share_card, share_card_materials_info, share_collect_reads, share_find_delivered, share_scan_files } = create_share_core({ t, display_name: name => display_name(name),
  collapse_visual_fences: (text, label) => window.discuss_markdown.collapse_visual_fences(text, label), is_text_attachment: file => is_text_attachment(file) });
// Where an earlier version kept a room's published link in this browser; it moves to the room when first read.
const SHARE_LINK_PREFIX = "codiscuss-share:";
// A share page is a record of one moment: every "how long ago" and running clock is read at that moment. The clock
// still creeps forward, a millisecond per second read: Vue skips a handler when an event's time is not later than when
// the handler was attached, and a clock that stood still left every button under a capturing listener dead.
if (SHARE && Number.isFinite(Date.parse(SHARE.exported_at))) {
  const exported_at = Date.parse(SHARE.exported_at), opened_at = performance.now();
  Date.now = () => exported_at + (performance.now() - opened_at) / 1000;
}
// index.html carries the Chinese tab title; it follows the page language here.
document.title = SHARE ? t("{title} · CoDiscuss", { title: SHARE.title }) : t("共议 · CoDiscuss");

const REFRESH_INTERVAL_MS = 60000;
const FALLBACK_REFRESH_INTERVAL_MS = 12000;
// The site caps one message batch at 200.
const MESSAGE_HISTORY_BATCH = 200;
// Interactive scroll-up uses a smaller batch so remote relay transfers and SQLite reads return faster.
const MESSAGE_EARLIER_BATCH = 80;
// A room read for the first time shows its latest messages after one small read, then reads the rest back to the start
// (#8131): a 600-message room waited for four 200-message batches, 2.6 MB, before its first card showed.
const MESSAGE_FIRST_BATCH = 40;
// Warm one older batch quietly after the open room settles so scrolling up lands without waiting.
const EARLIER_PREFETCH_DELAY_MS = 350;
// A poll reads the room in full only when it changed or an AI is working in it; this full read still comes at least this often.
const SAFETY_REFRESH_MS = 5 * 60 * 1000;
const WORKING_STATUSES = ["dispatched", "started"];
const UPDATE_BATCH_MS = 100;
const UPDATE_DRAG_RETRY_MS = 500;
// A page back from the background after this long shows the opening load until its first full read, instead of old
// cards that then change all at once; the cap keeps the cards from staying hidden behind a read that never ends.
// A look at another window (under five minutes) or a read that is back within a second shows no load at all.
const RESUME_LOADING_AFTER_MS = 5 * 60000;
const RESUME_LOADING_SHOW_MS = 1000;
const RESUME_LOADING_MAX_MS = 15000;
const TOAST_DURATION_MS = 3500;
// How long an archived room can be taken back before the archive is saved.
const ARCHIVE_UNDO_MS = 4000;
// After this long still cleaning, a destroy says where to follow it.
const DESTROY_SLOW_MS = 20_000;
// Right after the dissolve ends, check the receipt briefly so the notice appears at once even without an immediate push.
const DESTROY_WATCH_POLL_MS = 400;
const DESTROY_WATCH_MS = 10_000;
// The destroy effect: how long the eroding edge takes to cross, how wide its soft band is (percent of the element), how
// long a grain of dust lives, dust per square CSS pixel swept (the same everywhere), the share of
// larger grains, the most grains at once, the mask tile and its cell size, and how many elements and text lines feed colours.
const DUST_WAVE_MS = 1100;
const DUST_BAND_PERCENT = 12;
const DUST_LIFE_MS = 1100;
const DUST_DENSITY = 0.012;
const DUST_BIG_SHARE = 0.15;
const DUST_PARTICLE_LIMIT = 14000;
const DUST_GRAIN_PX = 96;
// The one tone all dust shares, and how much of the colour it came from tints it.
const DUST_TONE = [196, 202, 214];
const DUST_TINT = 0.2;
const DUST_GRAIN_CELL = 3;
const DUST_ELEMENT_LIMIT = 1500;
const DUST_TEXT_LIMIT = 800;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// When this browser last opened the page, to tell about rooms that destroyed themselves meanwhile.
const LAST_VISIT_KEY = "codiscuss-last-visit";
// How often destroying all rooms checks whether each room's cleanup has finished.
const DESTROY_ALL_POLL_MS = 1000;
const DESTROY_ALL_WAIT_MS = 120_000;
// How much one project folder download carries; files past it are listed by name.
const FOLDER_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;
const FOLDER_DOWNLOAD_RELAYED_MAX_BYTES = 50 * 1024 * 1024;
const FOLDER_DOWNLOAD_MAX_FILES = 2000;
// How often a long folder download says how far it got.
const FOLDER_DOWNLOAD_PROGRESS_EVERY = 100;
// Limits of the new-room form's title and discussion goal, applied when the welcome page fills them from a message.
const ROOM_TITLE_MAX_LENGTH = 80;
const ROOM_GOAL_MAX_LENGTH = 1000;
const SUBMISSION_ID_BYTES = 16;
const MAX_MESSAGE_LENGTH = 32000;
const MAX_SUMMARY_LENGTH = 1000;

// Videos sent through the relay are shrunk from this size up; smaller ones cost little to carry as they are.
const VIDEO_COMPRESS_MIN_BYTES = 3 * 1024 * 1024;
// The largest video the page tries to compress for upload.
const VIDEO_COMPRESS_MAX_BYTES = 1024 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENTS = 10;
const PDF_CANVAS_LIMIT = 4096;
const DIRECTORY_DRAG_THRESHOLD = 4;
const DIRECTORY_TOUCH_HOLD_MS = 350;
const DIRECTORY_TOUCH_SLOP = 8;
const DIRECTORY_DRAG_OFFSET = 12;
const THEME_STORAGE_KEY = "ai-codiscuss-theme";
const DIRECTORY_SORT_KEY = "ai-codiscuss-directory-sort";
const LAUNCH_PENDING_PREFIX = "discuss-launch:";
const ADMIN_SESSION_KEY = "discuss-admin-session";
const ADMIN_USERNAME_MAX = 30;
const ADMIN_PASSWORD_MIN = 8;
const ADMIN_PASSWORD_MAX = 128;
const ADMIN_AVATAR_MAX_CHARS = 60000;
const ADMIN_AVATAR_SIZE = 96;
const ADMIN_AVATAR_QUALITY = 0.8;
const MEMBER_ACCESS_PREFIX = "discuss-members:";
const MEMBER_PENDING_PREFIX = "discuss-member-pending:";
const LOCAL_CONNECTION_KEY = "discuss-local-connection";
const LOCAL_CONNECTION_TIMEOUT_MS = 15000;
// A relayed launch waits this long for the paired computer before the request is kept as a pending item.
const RELAY_WAIT_MS = 45000;
// A relayed read that goes unanswered or finds the computer briefly away is asked again after these pauses; reads change nothing.
const RELAY_READ_RETRY_MS = [1000, 3000];
// A message that failed for the network is sent again by itself after these pauses, with the same submission (and each
// file with its own), so one that did reach the site is not saved twice; only then does it become a failed card.
const SEND_RETRY_MS = [2000, 5000, 10000];
// After the connection drops, the page reconnects by itself after these pauses, the last one repeating until it is back.
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];
const RELAY_POLL_MS = 1500;
const MODEL_CATALOG_TIMEOUT_MS = 35000;
const MODEL_CATALOG_ACTIONS = new Set(["room-models", "models", "api-check", "scheduler-check", "image-check", "video-check", "quota-refresh"]);
// Without the local service, local operations go through the paired computer, encrypted so the website only sees ciphertext.
const RELAY_COMMAND_POLL_MS = 250;
const RELAY_SETTINGS_WAIT_MS = 20000;
// The computer allows each operation 60 seconds, as the local website does.
const RELAY_COMMAND_WAIT_MS = 75000;
// The website answers a relayed request within its wait (9 seconds unless asked for more); a request still unanswered
// this much later is stuck in the network and is given up, so a hung connection cannot hold back reconnecting.
const RELAY_DEFAULT_WAIT_MS = 9000;
const MACHINE_REQUEST_MARGIN_MS = 15000;
// How long a pairing request waits for the computer over the relay, in milliseconds as the relay counts.
const PAIR_WAIT_MS = 15000;
const RELAY_CIPHER_INFO = "codiscuss-relay-v1";
// The rooms kept on the paired computer are read and written through its relay connection; only room routes go there.
const RELAY_PROTOCOL = "codiscuss-relay";
const RELAY_PING_MS = 25000;
const ROOM_RELAY_PATH = /^\/api\/(rooms|folders|revisions|sites|analytics|search|quota-usage|quota-pins|quota-plans)(\/|\?|$)/;
// One part is base64-encoded, encrypted and base64-encoded again (about 16/9 of its size), and the sealed request
// must stay inside the hosted site's 512 KiB request limit (backend/worker.mjs MAX_BODY_BYTES). Parts stay small enough
// for a slow phone network to carry one well inside its wait: 256 KiB parts took 3.4 s each on a phone, and one that ran
// out of time failed the whole file, which then started over from its first part (2026-11-17: a 12 MiB recording
// arrived on the fifth try, after 72 parts had been sent for nothing).
const RELAY_UPLOAD_PART_BYTES = 128 * 1024;
// Four parts overlap relay round trips, with at most 512 KiB of original data in flight per file.
const RELAY_UPLOAD_PARALLEL = 4;
// How long (ms) the relay waits for the computer to take one part; the page allows this plus its margin, which also
// covers sending the part over a slow network.
const RELAY_UPLOAD_WAIT_MS = 30000;
// A part lost on the way is sent again after these pauses; the computer keeps parts by number, so it stores it once.
const RELAY_UPLOAD_RETRY_MS = [1000, 2000, 4000, 8000, 15000];
// Passes over one file: its parts, then any the computer says it lacks.
const RELAY_UPLOAD_ROUNDS = 4;
// Uploads under way by file: a send tried again (SEND_RETRY_MS, or the composer's early upload) carries on from the parts
// the computer already has, under the same upload id.
const relay_uploads = new WeakMap();
// The most an upload shows until the site has confirmed the whole file.
const UPLOAD_PERCENT_BEFORE_SAVED = 99;
// Files of the computer's rooms come back in frames of about 1 MB over the one relay connection that also carries every
// room read: only this many are read at once, so a room full of images cannot hold back its messages until they time out
// (2026-11-16: opening a room with 51 screenshots read 46 MB at once; message reads and sends timed out, and the retried
// parts were sent again).
const RELAY_FILE_CONCURRENCY = 2;
// Six typical sealed thumbnail responses occupy about 0.8 MB (at most about 4 MB at the 512 KB thumbnail limit); the two
// limits add up, so a room of old images without thumbnails can have both full at once.
const RELAY_THUMBNAIL_CONCURRENCY = 6;
const RELAY_EXPECTED_PART_BYTES = 700 * 1024;
const RELAY_FIRST_PARTS = 4;
// Parts of a file the user opened that are asked at once; such a file also does not wait for one of the slots above.
const RELAY_URGENT_PARTS = 3;
// Images and media of the computer's rooms are read once they come this near the screen, not all when a room opens.
const RELAY_MEDIA_MARGIN = "1000px 0px";
// How long a relayed image or media element may keep its spinner before it says it failed; a file arriving later still shows.
const RELAY_MEDIA_TIMEOUT_MS = 90000;
// How long an image is given to decode ahead of being shown; a decode that never answers must not hold the image back.
const RELAY_MEDIA_DECODE_MS = 3000;
const COMPUTER_UNREACHABLE = t('电脑未连接：请先与电脑配对，并确认电脑开机且运行 codiscuss');
let local_connection = null;
let computer_connecting = false;
let relay_machine = null;

// Object URLs of files read from the computer's rooms, by their room route.
// `own`: originals this page sent itself, shown in the list from its own copy; an original read to view it is not (#13478).
const relay_files = Object.assign(new Map(), { own: new Set() });
/** Room files are read as bytes and shown from object URLs: the computer's rooms through the relay, a share page from what it carries. */
const files_by_blob = () => state.remote_rooms || Boolean(SHARE);
// Waiting reads retain the visible boxes that need them. Urgent reads bypass both background limits.
const relay_file_queue = [];
const relay_file_running = { thumbnail: 0, original: 0 };
// The room list and room views last read, with their ETags, by route; an unchanged read is answered 304 and reuses them.
const ROOM_READ_PATH = /^\/api\/rooms(\/[^/?]+)?$/;
const ROOM_TIMING_ENABLED = (() => {
  try { return localStorage.getItem("codiscuss-room-timing") === "1"; }
  catch { return false; }
})();
/** With timing on, mark a step between reads (a push arriving, a refresh starting or joining, a send receipt). */
function room_timing_mark(status, detail = {}) {
  if (ROOM_TIMING_ENABLED) console.debug("room-read", { route: "event", status, ...detail });
}
const room_reads = new Map();
const DEFAULT_USER_LABEL = "User";
const DEFAULT_USER_ICON = "/icons/user.svg";
// How a manual member learns it is its turn: it is pulled by the member.
const MANUAL_TRIGGER_INSTRUCTION = "首次复制后，可由人工或软件原生定时触发；自行提交，不必每轮复制回答。";
const MANAGEMENT_LOGIN_HINT = t('需要登录管理员账号或使用创建该房间的浏览器');
const THEMES = ["channel", "channel-light"];
// proxy and host_proxy label answers relayed for the retired web chatbot members.
const SOURCE_LABELS = { room_relay_sent: t('跨房发送'), host_action: t('主持人操作'), demo: t('示例'), user: t('本人发言'), proxy: t('用户代发'), cli: t('CLI 发言'), api: t('API 发言'), url: t('历史 URL 发言'), host_proxy: t('主持人代发'), goal: "Goal" };
const TURN_LABELS = { pending: t('待处理'), notified: t('已通知，待回答'), answered: t('已回答'), cancelled: t('已取消') };
const PLATFORM_IDENTITIES = {
  "用户": { label: "User", initials: "U", style: "user", icon: "/icons/user.svg", description: t('发起与协助') },
  Claude: { initials: "CL", style: "claude", icon: "/icons/claude.svg", description: t('AI 身份') },
  Codex: { initials: "CX", style: "codex", icon: "/icons/openai.svg", api_label: "OpenAI API", description: t('AI 身份') },
  CodeBuddy: { initials: "CB", style: "codebuddy", icon: "/icons/codebuddy.svg", description: t('AI 身份') },
  // The platform ID is Antigravity (the software); screens show its nickname Gemini.
  Antigravity: { label: "Gemini", initials: "GM", style: "gemini", icon: "/icons/gemini.svg", description: t('AI 身份') },
  DeepSeek: { initials: "DS", style: "deepseek", icon: "/icons/deepseek.svg", description: t('AI 身份') },
  Qwen: { initials: "QW", style: "qwen", icon: "/icons/qwen.svg", description: t('AI 身份') },
  Grok: { initials: "GK", style: "grok", icon: "/icons/grok.svg", description: t('AI 身份') },
  OpenAI: { initials: "OA", style: "codex", icon: "/icons/openai.svg", description: t('AI 身份') },
  Custom: { label: t('自定义 API'), initials: "API", style: "custom", icon: "/icons/custom-api.svg", api_label: t('自定义 API'), description: t('AI 身份') },
};
// An instance shows its platform's nickname with its own suffix: Antigravity-2 → Gemini-2.
const EXTERNAL_ICON = "/icons/external-expert.svg";
const IDENTITIES = guest_identities(by_platform(PLATFORM_IDENTITIES, (identity, name) => external_identity(name)
  ? external_member_identity(name)
  : ({ ...identity, label: identity.label ? identity.label + name.slice(platform_of(name).length) : name, description: t('AI 实例') })));

/**
 * An external user writes as "guest:<id>", a name no platform owns: it shows the name the owner or the guest chose (the
 * room view's `labels`) and the external user mark, never the id.
 */
function guest_identities(table) {
  return new Proxy(table, { get: (target, name) => typeof name === "string" && name.startsWith("guest:")
    ? { label: state.room?.labels?.[name] || t('外部用户'), icon: "/icons/external-user.svg", style: "external", description: t('外部用户') }
    : target[name] });
}

/** An external member shows the vendor its computer reports; a custom endpoint, or none reported yet, shows the external mark. */
function external_member_identity(name) {
  // One that has ended (expired, left, revoked) is no longer among the members but its earlier messages still show: it
  // keeps the vendor it reported, from the room's list of ended external members.
  const free = state.room?.free;
  const platform = [...free?.members || [], ...free?.ended_externals || []].find(member => member.name === name)?.external?.platform;
  const vendor = platform && platform !== "Custom" ? PLATFORM_IDENTITIES[platform] : null;
  return { label: t('外部专家'), icon: vendor?.icon || EXTERNAL_ICON, style: vendor?.style || 'external', description: t('外部专家') };
}

/** Reserved external names also retain their identity when shown in historical records. */
function external_identity(name) {
  return /^Custom-ext[0-9]*$/.test(name) || state.room?.members?.some(member => member.name === name && member.access === 'external');
}
const state = { attachment_limit_mib: 20, object_storage: false, rooms: [], folders: [], room: null, page: 1, pages: 1, query: "", query_options: null, mention_only: false, host_only: false, authors: [], card_kinds: [],
  named_followup: false, create_discussion: false, create_goal: null,
  archive_view: false, directory_sort: "manual", management: null, dragged_room: null, folder_moves: new Map(), folder_version: 0,
  reply_to: null, tab: "discussion", refresh_version: 0, context_dirty: false, topic_dirty: false,
  context_edit_version: 0, topic_edit_version: 0,
  snapshot_id: 0, pending_room: null, toast_timer: null, queued_taken: 0, composer_restored: 0,
  // When live room data stopped (page hidden, connection lost); null while it is current. Silence is judged only up to here.
  observed_until: null,
  // Back from the background: the transcript shows the opening load until the next full read finishes.
  resuming: false };
const live_updates = { source: null, connected: false, enabled: false, timer: null, poll_timer: null,
  running: false, dirty: false, full: false, force: false, revisions: "", snapshot: null, refreshed_at: 0 };
state.messages = [];
state.message_history = null;
// Cards read with the unfiltered transcript (executions, plans, missed turns, decisions), for history older than the room view's recent ones.
state.history_cards = null;
// True until the first attempt to read the room list finishes, so the page shows loading instead of an empty directory.
state.rooms_loading = true;
// The read started by opening a room; live refreshes wait for it instead of superseding it and discarding its answer.
state.opening = null;
// Whether the directory shows the paired computer's rooms, and whether that computer is currently connected.
state.remote_rooms = false;
// The room last opened on any device, as the computer's website keeps it; "" until the room list is read.
state.last_room = "";
state.remote_online = null;
state.remote_site = "";
// The last room view and loaded transcript: reopening shows them at once while the site is read again,
// and only messages after the cached ones are fetched. A later retract or rewind reaches them through the room's withdrawal list.
const ROOM_CACHE_LIMIT = 12;
const RECENT_REQUEST_LIMIT = 100; // backend/free_room.py: RECENT_REQUESTS
const room_views = new Map();
// Member settings read for a new room before it opens, used once by its first load_room_models.
const preloaded_room_models = new Map();
const recent_room_models = new Map();
const room_config_versions = new Map();
const room_config_version = room_id => room_config_versions.get(room_id) || 0;
const member_copies = new Map();
const ROOM_MODELS_FRESH_MS = 30000;
// How long a new room's placeholder waits for the room's content before opening it anyway.
const ROOM_PRELOAD_LIMIT_MS = 4000;
const message_histories = new Map();
let earlier_read = null;
let earlier_prefetch = null;
let earlier_prefetch_timer = 0;
let view_publish_pending = false;
// A room ID or configuration cached for one directory source must not survive switching to another.
let directory_source_generation = 0;
// Whether each room was at work when the directory was last read, so its turning idle can be announced once.
const room_running_seen = new Map();
// Work that stops and starts again within this time is one piece of work: an interjection, a retry or a relay hands it on in seconds.
const IDLE_NOTICE_DELAY_MS = 8000;
// Room id to the timer that will announce the end of its work, cancelled when the room is at work again.
const idle_notices = new Map();

/** Open a room named in a notice, letting the workspace close drawers, modals, or other middle pages first. */
function open_notice_room(room_id) {
  if (!state.rooms.some((item) => item.id === room_id)) {
    notify("warning", t("房间不存在"));
    return;
  }
  document.dispatchEvent(new CustomEvent("discuss:open-room", { detail: room_id }));
}

/**
 * Announce in the toaster each room whose work has ended and stayed ended. The room on screen is never announced:
 * its own cards already show that the work is over.
 */
function announce_idle_rooms(rooms) {
  for (const room of rooms) {
    const was_running = room_running_seen.get(room.id);
    room_running_seen.set(room.id, Boolean(room.running));
    if (room.running || room.archived) {
      clearTimeout(idle_notices.get(room.id));
      idle_notices.delete(room.id);
    } else if (was_running && !idle_notices.has(room.id)) {
      idle_notices.set(room.id, setTimeout(() => {
        idle_notices.delete(room.id);
        const current = state.rooms.find((item) => item.id === room.id);
        if (!current || current.archived || current.running || state.room?.id === room.id) return;
        notify("info", t('房间「{name}」的工作已结束', { name: current.title || room.title }), {
          id: `idle:${room.id}`,
          orientation: "horizontal",
          actions: [{ label: t("查看"), onClick: () => open_notice_room(room.id) }],
        });
      }, IDLE_NOTICE_DELAY_MS));
    }
  }
}

/** Cards of a later transcript batch replace the same ones read before; each kind is keyed by its id. */
function merge_history_cards(base, batch) {
  const merged = {};
  const key_of = (item) => item.key || item.id || item.message_id;
  for (const kind of ["executions", "scheduler_decisions", "host_arrangements", "cancelled_turns", "failure_wakes", "quiet_checkins"]) {
    const items = new Map((base?.[kind] || []).map((item) => [key_of(item), item]));
    for (const item of batch?.[kind] || []) items.set(key_of(item), item);
    merged[kind] = [...items.values()];
  }
  return merged;
}

/** Keep one entry per room, dropping the least recently used beyond the limit. */
function cache_room_entry(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > ROOM_CACHE_LIMIT) cache.delete(cache.keys().next().value);
}
state.connected = false;
state.reconnecting = false;
state.attachment_drafts = [];
// Composer drafts set aside by editing a queued message, newest last; each send from the composer brings one back.
state.stashed_drafts = [];
state.upload_status = "";
// A server-queued message the user chose to send now.
state.sending_preview = null;
// Answers to members' questions shown as their card while the site saves them; the saved message replaces each.
state.question_previews = [];
// The queued message whose files are being read for editing, and those already in the composer while the site removes them.
state.queue_reading = 0;
state.queue_taking = new Set();
// Failed submissions retain their original room, payload and attachments for retry until the page closes.
state.failed_sends = [];
state.attachment_preview = null;
state.archive_changes = new Map();
state.archive_version = 0;
// The open import's progress for the import dialog: { done, rooms: [{ title, status, members, error }], errors }.
state.import_progress = null;
state.directory_pending = new Map();
// The new room's 主持策略 text: "" follows the host's global prompt; only a template brings one, it is never remembered.
state.create_host_strategy = "";
// 主持策略 saves on their way, by room: `{ value }`, shown over the room's own value until the website answers.
state.host_strategy_writes = new Map();
// The same room's saves go out one after another: the tail of each room's queue.
state.host_strategy_chains = new Map();
// How many saves of the personal strategy list are on their way; a settings read meanwhile keeps the list on screen.
state.host_strategy_presets_pending = 0;
// Rooms whose destruction this page started: listed, dimmed, until their receipt is complete; and the website's receipts.
state.destroying = new Map();
// Rooms whose destroy effect is playing right now.
state.dissolving = new Set();
state.destructions = [];
// Rooms already warned in this page that they destroy themselves within a day.
state.expiry_warned = new Set();
state.directory_version = 0;
state.navigation_version = 0;
state.admin = { loaded: false, local: false, registered: false, setup_available: false, logged_in: false, profile: null, identity_version: 0 };
// needs: "" | "pairing" | "renew"; pairing_code arrives from a scanned link (#pair=CODE); prompt waits for the user's tap.
state.device = { id: "", needs: "", pairing_code: "", pairing_fp: "", pairing_machine: "", list: null, prompt: null };
state.launch = { available: false, remote: false, local_open: false, relay: null, connect_command: "", computer_version: "", profiles: {}, projects: [], presets: [], project_presets: [], create_project_roots: [], builtin_presets: [], hidden_builtins: [], skilled_presets: [], skilled_project_presets: [], workflows: [], project_workflows: [], project_roots: [], description_templates: {}, workspace: {}, scheduler: {}, create_preferences: {}, storage: null, storage_loading: false, storage_error: "", storage_read_at: 0, storage_cleaning: [], error: "", recoveries: [] };
state.create_host_workflows = false;
// The workflow the new room starts with (#24780): `{ scope, project_id?, id, label, members: { card: name }, auto: [names] }`.
state.create_workflow = null;
state.create_host_permissions = null;
// Mirrors DEFAULT_API_MAX_REQUESTS in runner/adapters/profiles.mjs; this classic script cannot import it.
const DEFAULT_API_MAX_REQUESTS = 300;
state.create_api_max_requests = DEFAULT_API_MAX_REQUESTS;
// Whether the new room lets its members draw with this computer's image service; chosen per room, never remembered.
state.create_image_generation = false;
state.create_image_mode = "api";
state.create_video_generation = false;
state.create_model_generation = false;
state.create_model_specialist = "";
let create_preferences_pending = {}, create_preferences_saving = null, create_preferences_version = 0;
let active_room_template_id = "", create_template_folder = null, room_templates_version = 0;
const template_writes = new Map();
const template_overlays = new Set();
let create_form_epoch = 0, create_form_edited = false;
Object.assign(state.launch, { room_templates: [], default_room_template_id: "" });
let participant_choices_pending = {}, participant_choices_saving = null;
const PLATFORM_CLIENTS = { Claude: [{ value: "claude", label: "Claude Code CLI" }],
  Codex: [{ value: "codex_cli", label: "Codex CLI" }, { value: "codex", label: "Codex App" }],
  Antigravity: [{ value: "antigravity_cli", label: "Antigravity CLI" }, { value: "antigravity", label: "Antigravity App" }] };
for (const name of Object.keys(PLATFORM_IDENTITIES).filter(name => name !== "用户")) {
  (PLATFORM_CLIENTS[name] ||= []).push({ value: "api", label: PLATFORM_IDENTITIES[name].api_label || `${PLATFORM_IDENTITIES[name].label || name} API` });
}
// A platform is a type; `Claude-review` is another instance of it. Lookups by instance name fall back to the
// platform, while iteration still lists the platforms only.
const INSTANCE_PATTERN = /^(Codex|Claude|CodeBuddy|Antigravity|DeepSeek|Qwen|Grok|OpenAI|Custom)(?:-[0-9A-Za-z_]{1,16})?$/;
/** The platform of an AI instance name, or null for the user and invalid names. */
function platform_of(name) { return INSTANCE_PATTERN.exec(String(name))?.[1] ?? null; }
/** Resolve instance names to their platform's entry without listing instances as keys. */
function by_platform(table, decorate = entry => entry) {
  return new Proxy(table, { get: (target, name) => Object.hasOwn(target, name) || typeof name !== "string" ? target[name]
    : platform_of(name) && target[platform_of(name)] ? decorate(target[platform_of(name)], name) : undefined });
}
const LAUNCH_CLIENTS = by_platform(PLATFORM_CLIENTS);

/** Return a DOM element by its stable ID. */
function element(id) { return document.getElementById(id); }

/** Apply a visual theme without replacing content or changing discussion state. */
function apply_theme(theme) {
  const selected = THEMES.includes(theme) ? theme : "channel";
  document.documentElement.dataset.theme = selected;
  document.documentElement.classList.toggle("dark", selected === "channel");
  // A share page carries the workspace script itself.
  if (!SHARE && !document.getElementById("modern-script")) {
    const script = document.createElement("script");
    script.id = "modern-script";
    script.type = "module";
    script.src = "/modern.js";
    document.head.append(script);
  }
  publish_view();
}

/** Restore the local preference before the stylesheet and page content load. */
function restore_theme() {
  let theme = "channel";
  try { theme = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* Storage may be disabled. */ }
  change_view_theme(theme);
}

/** Escape untrusted message content before inserting presentation markup. */
function escape_html(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (character) => entities[character]);
}

/** Format a timestamp with the shared display preference. Standalone offline copies may lack i18n.js. */
function format_display_datetime(value, fields) {
  const i18n = window.codiscuss_i18n;
  return i18n?.format_datetime ? i18n.format_datetime(value, i18n.locale, fields)
    : new Date(value).toLocaleString("zh-CN", { ...fields, hourCycle: "h23" });
}

function format_time(value) {
  return format_display_datetime(value, { hour: "2-digit", minute: "2-digit" });
}

/** Display operation feedback only in the classic renderer. */
function show_toast(message, is_error = false) {
  // The channel themes stay quiet on success; failures go to the shared toaster.
  if (document.documentElement.dataset.theme.startsWith("channel")) { if (is_error) notify("error", message); return; }
  clearTimeout(state.toast_timer);
  element("toast").textContent = message;
  element("toast").classList.toggle("error", is_error);
  element("toast").hidden = false;
  state.toast_timer = setTimeout(() => { element("toast").hidden = true; }, TOAST_DURATION_MS);
}

const offline_notices = new Map();

/** Remember an outage until this computer answers another relay request. */
function offline_error(machine) {
  // Before pairing, the computer's key comes from an anonymous read that leaves out its name.
  const message = machine.name ? t('电脑「{value1}」不在线，请确认它开机并运行 codiscuss', { value1: machine.name })
    : t('这台电脑不在线，请确认它开机并运行 codiscuss');
  if (!offline_notices.has(machine.id)) offline_notices.set(machine.id, { message, shown: false });
  return Object.assign(new Error(message), { offline: true });
}

function relay_recovered(machine) {
  const outage = offline_notices.get(machine.id);
  if (outage) reset_attachment_network();
  offline_notices.delete(machine.id);
  if (!outage?.shown) return;
  const message = machine.name ? t('电脑「{name}」已恢复连接', { name: machine.name }) : t('这台电脑已恢复连接');
  notify("info", message, { id: `offline:${machine.id}` });
}

/** Show a transient notice in the channel's toaster; level is "error", "warning", or "info". */
function notify(level, message, options = {}) {
  if (level === "error") {
    for (const [id, outage] of offline_notices) {
      if (!String(message).includes(outage.message)) continue;
      if (outage.shown) return;
      outage.shown = true;
      options = { ...options, id: `offline:${id}` };
      break;
    }
  }
  document.dispatchEvent(new CustomEvent("discuss:notice", { detail: { level, message, ...options } }));
}

let quota_pins_write = null;
let quota_pins_saved_at = 0;

/** Show the latest selection immediately and save the site-wide display order in sequence. An empty list clears it. */
function save_quota_pins(pins) {
  const previous = quota_pins_write;
  const write = { pins };
  write.done = (previous?.done || Promise.resolve()).then(async () => {
    try {
      await request_json("/api/quota-pins", { pins });
      state.quota_pins = pins;
      quota_pins_saved_at = state.rooms_read_seq || 0;
    } catch (error) {
      if (quota_pins_write === write) notify_failure(error, t('常驻额度未能保存'));
    } finally {
      if (quota_pins_write === write) quota_pins_write = null;
      publish_view();
    }
  });
  quota_pins_write = write;
  publish_view();
  return write.done;
}

function visible_quota_pins() {
  return quota_pins_write?.pins ?? state.quota_pins ?? null;
}

const quota_plan_writes = new Map();
const quota_plan_saved_at = new Map();

/** Show an account's selection immediately; serialize only writes to that same account. */
function save_quota_plan(account, plan) {
  const previous = quota_plan_writes.get(account);
  const write = { plan };
  write.done = (previous?.done || Promise.resolve()).then(async () => {
    try {
      await request_json("/api/quota-plans", { account, plan });
      state.quota_plans = { ...state.quota_plans, [account]: plan };
      quota_plan_saved_at.set(account, state.rooms_read_seq || 0);
    } catch {
      if (quota_plan_writes.get(account) === write) notify("error", t("订阅套餐未能保存"));
    } finally {
      if (quota_plan_writes.get(account) === write) quota_plan_writes.delete(account);
      publish_view();
    }
  });
  quota_plan_writes.set(account, write);
  publish_view();
}

async function refresh_account_quotas(account) {
  const room_id = state.room?.id;
  if (!room_id) return;
  try {
    const result = await local_launch_request("quota-refresh", { room_id,
      token: localStorage.getItem(`discuss-access:${room_id}`) || "", ...(account && { account }) });
    if (result.refreshed?.length) await refresh_room({ quiet_history: true });
    if (result.failed?.length) notify("error", t("未能刷新这些账号的额度：{accounts}", { accounts: result.failed.join(", ") }));
  } catch (error) {
    notify("error", t("刷新额度失败：{reason}", { reason: error.message }));
  }
}

function set_quota_plans(plans, read_seq) {
  const next = { ...plans };
  for (const [account, saved_at] of quota_plan_saved_at) {
    if (plans && read_seq <= saved_at) next[account] = state.quota_plans[account];
    else quota_plan_saved_at.delete(account);
  }
  state.quota_plans = next;
}

/** Mark a reported failure so the action dispatcher does not show it again. */
function notify_failure(error, message) {
  notify("error", message);
  error.notified = true;
}

// The administrator login is an HttpOnly cookie the website sets; this page never sees or stores the token. An older
// version kept it in localStorage, where any script could read it, so that copy is deleted.
try { localStorage.removeItem(ADMIN_SESSION_KEY); } catch { /* Nothing stored. */ }

// Reads started early during startup, each taken by the first request for the same path: steps that would otherwise
// wait for one another are sent together. A relay room path holds the relay answer; any other path holds the parsed body.
const prefetched = new Map();

/** Start a read now for a request that will come shortly; an unused or failed one changes nothing. */
function prefetch(path, read) {
  const reading = read();
  reading.catch(() => {});
  prefetched.set(path, reading);
}

/** The early read of this path, once, or null. */
function take_prefetch(path) {
  const reading = prefetched.get(path) || null;
  prefetched.delete(path);
  return reading;
}

/** Request JSON from the local or remotely hosted discussion service. */
async function request_json(path, payload, access_token, trace, recording = null, { source_token, signal } = {}) {
  // Only backend-owned fields with explicit templates are localized; original objects and user content stay intact.
  function localize(value) {
    if (Array.isArray(value)) return value.map(localize);
    if (!value || typeof value !== "object") return value;
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "texts" ? item : localize(item)]));
    for (const [field, metadata] of Object.entries(value.texts || {})) {
      if (Object.hasOwn(value, field)) result[field] = server_text(metadata, value[field]);
      else {
        const parts = field.match(/[^.[\]]+/g) || [];
        let parent = result;
        for (const part of parts.slice(0, -1)) parent = parent?.[part];
        const key = parts.at(-1);
        if (parent && Object.hasOwn(parent, key)) parent[key] = server_text(metadata, parent[key]);
      }
    }
    return result;
  }
  if (SHARE) return share_answer(path, payload, localize);
  // A share page records what the site answers now, so neither a kept copy nor an early read stands in for it.
  const record = (body) => {
    if (recording) recording.set(path, JSON.parse(JSON.stringify(body, (key, value) => key === "local_path" ? undefined : value)));
    return body;
  };
  // The room list and a room are read conditionally: unchanged, the copy already held is reused, the same object.
  const conditional = payload === undefined && ROOM_READ_PATH.test(path);
  const cached = conditional && !recording ? room_reads.get(path) : undefined;
  // The cache keeps the localized copy, so a 304 shows the page language and still reuses the same object.
  const remember = (status, body, etag) => {
    if (status === 304 && cached) return cached.body;
    const localized = localize(body);
    if (conditional) etag ? cache_room_entry(room_reads, path, { etag, body: localized }) : room_reads.delete(path);
    return localized;
  };
  if (computer_rooms_only() && ROOM_RELAY_PATH.test(path)) {
    if (!state.remote_rooms) throw Object.assign(new Error(COMPUTER_UNREACHABLE), { preflight: true });
    const early = payload === undefined && !recording && !access_token && take_prefetch(path);
    const answer = await (early || relay_room_request(path, payload, cached?.etag, trace, access_token));
    if (early && trace && answer.timing) {
      Object.assign(trace, answer.timing);
      trace.log("started", 0);
    }
    if (answer.status >= 200 && answer.status < 300) record(answer.body);
    return remember(answer.status, answer.body, answer.etag);
  }
  const early = payload === undefined && !recording && take_prefetch(path);
  // An early read is this function's own answer, already localized.
  if (early) return early;
  trace?.log("started");
  const options = { cache: "no-store", signal };
  const target_room = path.match(/^\/api\/rooms\/([^/?]+)/)?.[1];
  // False opts out of a remembered room credential for routes that require the browser's account session.
  const local_file_read = payload === undefined && !access_token && can_open_local()
    && /^\/api\/rooms\/[^/?]+\/(?:messages(?:\/\d+)?|attachments(?:\/[a-f0-9]{32})?)(?:\?|$)/.test(path);
  const token = access_token === false || local_file_read ? null : access_token || (target_room ? localStorage.getItem(`discuss-access:${target_room}`) : null);
  options.headers = token ? { "X-Discussion-Token": token } : {};
  if (source_token) options.headers["X-Source-Discussion-Token"] = source_token;
  if (cached) options.headers["If-None-Match"] = cached.etag;
  // The online website has no accounts: a paired device signs its requests with its own non-exportable key.
  if ((state.admin.devices || paired_record()) && /^\/api\/(machines|admin\/profile|admin$)/.test(path)) {
    const credential = await device_credential(payload === undefined ? "GET" : "POST", path.split("?")[0]);
    if (credential) options.headers["X-CoDiscuss-Device"] = credential;
  }
  if (payload !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }
  if (/^\/api\/(machines|admin)/.test(path)) {
    const timeout = AbortSignal.timeout((Number.isInteger(payload?.wait) ? payload.wait : RELAY_DEFAULT_WAIT_MS) + MACHINE_REQUEST_MARGIN_MS);
    options.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  const response = await fetch(path, options);
  if (trace) trace.bytes = response.headers.has("Content-Length") ? Number(response.headers.get("Content-Length")) : null;
  if (response.status === 304 && cached) return cached.body;
  const result = await response.json();
  // The hosted account's session ended (signed out elsewhere, expired, password reset): back to the sign-in (#5688).
  if (response.status === 401 && result?.code === "entry_login") { keep_draft_for_login(); window.location.assign("/_entry/login"); throw Object.assign(new Error(t('请先登录')), { status: 401 }); }
  if (!response.ok) throw Object.assign(new Error(server_text(result.error_text, result.error) || t('请求失败，请重试')), { preflight: response.status >= 400 && response.status < 500, status: response.status, code: result.code,
    ...(result.code === "object_reserved" ? { attachment_id: result.attachment_id } : {}) });
  record(result);
  return conditional ? remember(response.status, result, response.headers.get("ETag")) : localize(result);
}

/** The owner's public name and avatar replace the default "User" identity for every visitor. */
function apply_admin_identity(profile) {
  Object.assign(PLATFORM_IDENTITIES["用户"], { label: profile?.username || state.entry_account || DEFAULT_USER_LABEL, icon: profile?.avatar || DEFAULT_USER_ICON });
  state.admin.identity_version++;
  if (!element("participants")) return;
  for (const id of ["author-select", "new-room-host"]) {
    const option = Array.from(element(id)?.options || []).find(item => item.value === "用户");
    if (option) option.textContent = display_name("用户");
  }
  render_participants();
}

/** Record the server's administrator state and refresh every identity-dependent view without a reload. */
function apply_admin_state(info) {
  const local = info.local === true;
  const devices = info.devices === true;
  Object.assign(state.admin, { loaded: true, local, devices, computer_rooms: info.computer_rooms === true, registered: Boolean(info.registered), setup_available: Boolean(info.setup_available),
    logged_in: devices ? Boolean(paired_record()) : Boolean(info.logged_in), profile: info.profile ? { username: info.profile.username, avatar: info.profile.avatar || "" } : null });
  apply_admin_identity(state.admin.profile);
  publish_view();
}

/** Read the public administrator state; a failure leaves the visitor view unchanged. */
async function load_admin_state() {
  // Opened through a hosted account's sign-in entry: the account's name stands in until a display name is set (#5688).
  if (state.entry_account === undefined) {
    try { const session = await fetch("/_entry/session", { credentials: "same-origin", cache: "no-store" }); state.entry_account = session.ok ? String((await session.json()).account || "") : ""; }
    catch { state.entry_account = ""; }
  }
  try { apply_admin_state(await request_json("/api/admin")); }
  catch { /* The directory request reports connection problems. */ }
}

/** Return the first problem with an administrator form, matching the server's limits. */
function validate_admin_form({ username, password, confirm, check_password = true }) {
  const name_length = [...String(username ?? "").trim()].length;
  if (username !== undefined && (name_length < 1 || name_length > ADMIN_USERNAME_MAX)) return t('用户名需要 1–{value1} 个字符', { value1: ADMIN_USERNAME_MAX });
  if (!check_password) return "";
  const length = [...String(password ?? "")].length;
  if (length < ADMIN_PASSWORD_MIN || length > ADMIN_PASSWORD_MAX) return t('密码需要 {value1}–{value2} 个字符', { value1: ADMIN_PASSWORD_MIN, value2: ADMIN_PASSWORD_MAX });
  if (confirm !== undefined && confirm !== password) return t('两次输入的密码不一致');
  return "";
}

/** Keep the Chinese server message and add a retry hint when a locked response lacks the delay. */
function admin_error(error) {
  if (error.status === 429 && !/\d/.test(error.message)) error.message += t('，请稍后再试');
  return error;
}

/** Show the owner's identity once signed in; the website keeps the login in its cookie. */
function accept_admin_session({ profile }) {
  apply_admin_state({ registered: true, setup_available: false, logged_in: true, profile, computer_rooms: state.admin.computer_rooms });
  // Pairing and the paired computer both need the session, so read them again now.
  computer_rooms_only() ? connect_computer_rooms() : load_launch_settings();
}

/** Create the single administrator account and sign in with it. */
async function register_admin({ username, password, confirm, setup_key }) {
  const problem = validate_admin_form({ username, password, confirm }) || (String(setup_key ?? "").trim() ? "" : t('请填写注册令牌'));
  if (problem) throw new Error(problem);
  try { accept_admin_session(await request_json("/api/admin/register", { username: username.trim(), password, setup_key: setup_key.trim() })); }
  catch (error) { throw admin_error(error); }
}

/** Sign in and keep the session in this browser. */
async function login_admin({ username, password }) {
  if (!String(username ?? "").trim() || !password) throw new Error(t('请填写用户名和密码'));
  try { accept_admin_session(await request_json("/api/admin/login", { username: username.trim(), password })); }
  catch (error) { throw admin_error(error); }
}

/** Leave this browser: the website ends the login and clears its cookie. */
async function logout_admin() {
  try { await request_json("/api/admin/logout", {}); }
  catch { /* Shown as signed out either way; the login also expires on its own. */ }
  state.admin.logged_in = false;
  state.launch.relay = null;
  if (state.remote_rooms) await show_computer_rooms(false).catch(() => {});
  // Operations through the paired computer need the session, so they stop with it.
  if (relay_machine) load_launch_settings();
  publish_view();
}

/** List this account's live logins, each with the browser that signed in and whether it is this one. */
async function admin_sessions() {
  return (await request_json("/api/admin/sessions")).sessions;
}

/** End one other login by id, or every login but this one with { others: true }. */
async function revoke_admin_sessions(target) {
  await request_json("/api/admin/revoke", target);
}

/** Change the password after proving the current one; the website ends every other login. */
async function change_admin_password({ current_password, password, confirm }) {
  const problem = validate_admin_form({ username: "x", password, confirm });
  if (problem) throw new Error(problem);
  try { await request_json("/api/admin/password", { current_password, password }); }
  catch (error) { throw admin_error(error); }
}

/** Save the display name and/or avatar; an empty avatar restores the default. */
async function update_admin_profile(patch) {
  if (patch.username !== undefined) {
    const problem = validate_admin_form({ username: patch.username, check_password: false });
    if (problem) throw new Error(problem);
    patch = { ...patch, username: patch.username.trim() };
  }
  const result = await request_json("/api/admin/profile", patch);
  apply_admin_state({ local: state.admin.local, devices: state.admin.devices, computer_rooms: state.admin.computer_rooms, registered: true, setup_available: false, logged_in: true, profile: result.profile });
}

/** Shrink the chosen image into a small square data URL that fits the server limit. */
async function admin_avatar_from_file(file) {
  if (!file?.type?.startsWith("image/")) throw new Error(t('请选择图片文件'));
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const loaded = new Image();
      loaded.onload = () => resolve(loaded);
      loaded.onerror = () => reject(new Error(t('无法读取这张图片')));
      loaded.src = url;
    });
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    if (!side) throw new Error(t('无法读取这张图片'));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ADMIN_AVATAR_SIZE;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, ADMIN_AVATAR_SIZE, ADMIN_AVATAR_SIZE);
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, ADMIN_AVATAR_SIZE, ADMIN_AVATAR_SIZE);
    const data_url = canvas.toDataURL("image/jpeg", ADMIN_AVATAR_QUALITY);
    if (data_url.length > ADMIN_AVATAR_MAX_CHARS) throw new Error(t('图片过大，请换一张'));
    return data_url;
  } finally { URL.revokeObjectURL(url); }
}

/** Whether this browser may write as the room owner: its own control credential, a logged-in administrator session, or the
 *  loopback-only local site, whose server writes as the owner for every visitor (`admin_as_owner`). */
function has_room_control(room_id) {
  if (SHARE) return false;
  return Boolean(localStorage.getItem(`discuss-access:${room_id}`) || state.admin.local || state.admin.logged_in);
}

/** Explain why a management write failed when this browser has neither credential. */
function management_error_message(room_id, error) {
  if (error.status === 403 && !state.admin.logged_in && !localStorage.getItem(`discuss-access:${room_id}`)) return MANAGEMENT_LOGIN_HINT;
  return error.message;
}

let reconnect_timer = null, reconnect_attempt = 0;
/** Reconnect without waiting for the user, backing off while the site or the computer stays away. */
function schedule_reconnect() {
  if (reconnect_timer !== null || document.hidden) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnect_attempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnect_attempt += 1;
  reconnect_timer = setTimeout(() => {
    reconnect_timer = null;
    if (!state.connected && !document.hidden) reconnect_live_updates({ automatic: true });
  }, delay);
}

/** Show connection state without claiming that any AI is online; a lost connection is retried automatically. */
function set_connection(connected) {
  state.connected = connected;
  state.reconnecting = false;
  if (connected) { clearTimeout(reconnect_timer); reconnect_timer = null; reconnect_attempt = 0; }
  else { state.observed_until ??= Date.now(); schedule_reconnect(); }
  element("connection-dot").className = `status-dot ${connected ? "connected" : "failed"}`;
  element("connection-status").textContent = connected ? t('讨论网站已连接') : t('网站连接中断，可手动刷新');
  publish_view();
}

/** Copy text, including on plain HTTP deployments without Clipboard API access. */
async function copy_text(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
  } else {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(helper);
    helper.select();
    const copied = document.execCommand("copy");
    helper.remove();
    if (!copied) throw new Error(t('浏览器未允许自动复制，请手动选择内容复制'));
  }
  show_toast(t('已复制'));
}

/** Create a submission identifier even on non-secure HTTP origins. */
function new_submission_id() {
  const bytes = new Uint8Array(SUBMISSION_ID_BYTES);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** The name an ID shows outside any room: its platform's nickname (Antigravity → Gemini, Antigravity-2 → Gemini-2), else the ID. */
function default_name(name) { return IDENTITIES[name]?.label || name; }

/** Resolve a UI label without changing stored identity values; the open room's member labels come first. */
function display_name(name) {
  const copy = [...member_copies.values()].find(copy => copy.room_id === state.room?.id && copy.member.name === name);
  const label = state.room?.labels?.[name] || copy?.label || IDENTITIES[name]?.label || name;
  return label === name && name === "用户" ? t("用户") : label === name && name === "系统" ? t("系统") : label;
}

/** Render an identity avatar from a local SVG. */
function identity_avatar(identity) {
  return identity.icon ? `<img src="${escape_html(identity.icon)}" alt="">` : identity.initials;
}

/** Render identity controls and distinguish selectable identities from connections. */
function render_identities() {
  const options = Object.keys(IDENTITIES).map((name) => `<option value="${name}">${escape_html(display_name(name))}</option>`).join("");
  element("author-select").innerHTML = options;
  element("new-room-host").innerHTML = options;
  render_expert_inputs("new-expert-modes", default_experts());
  render_participants();
}

/** List the selectable identities in the classic sidebar. */
function render_participants() {
  element("participants").innerHTML = Object.entries(IDENTITIES).map(([name, identity]) =>
    `<div class="participant ${identity.style}"><span class="avatar" aria-hidden="true">${identity_avatar(identity)}</span><span class="participant-name">${escape_html(display_name(name))}</span><span class="participant-role">${identity.description}</span></div>`).join("");
}

/** Keep the classic directory as a fallback until the Vue workspace mounts. */
function render_classic_directory() {
  const list = element("room-list");
  if (element("modern-root")?.hasAttribute("data-v-app")) {
    if (list.firstChild) list.replaceChildren();
    return;
  }
  const rooms = visible_rooms();
  element("room-count").textContent = rooms.length;
  element("archive-toggle").textContent = state.archive_view ? t('返回讨论频道') : t('已存档 ({value1})', { value1: state.rooms.filter((room) => room.archived && !room.system_kind).length });
  element("archive-toggle").setAttribute("aria-pressed", String(state.archive_view));
  list.innerHTML = rooms.map((room, index) =>
    `<div class="directory-row" data-drag-room="${room.id}"><button type="button" class="directory-grip" data-drag-handle aria-label="${escape_html(t("拖动 {name}", { name: room.title }))}" title="${escape_html(t("拖动排序；上下方向键移动"))}">⠿</button><button class="room-item ${room.id === state.room?.id ? "active" : ""}" data-room="${room.id}" title="${escape_html(room.title)}"><span class="room-item-name">${escape_html(room.title)}</span><span class="room-item-number">${room.message_count}</span></button><details class="room-actions"><summary aria-label="${escape_html(t("管理 {name}", { name: room.title }))}">⋯</summary><div>${room_menu_html(room, index, rooms.length)}</div></details></div>`).join("") || `<p class="local-note">${escape_html(t("这里还没有频道。"))}</p>`;
  if (state.creating_room) list.innerHTML += `<p class="local-note">${escape_html(t("正在创建：{name}", { name: state.creating_room.title }))}</p>`;
}

/** Render rooms while retaining the selected room. */
function render_rooms() {
  render_classic_directory();
  element("new-room").disabled = state.directory_pending.has("create-room");
  element("no-room").hidden = Boolean(state.room);
  element("room-content").hidden = !state.room;
  element("copy-reading").disabled = !state.room;
  element("backup-room").disabled = !state.room || state.backup_pending;
  element("go-context").disabled = !state.room;
}

/** Return the active directory without hiding archived rooms from deep links. */
function visible_rooms() {
  return ordered_rooms().filter((room) => !room.archived && !room.system_kind);
}

/** Sort the displayed conversations without overwriting their saved manual order. */
let recent_room_order = null;

function ordered_rooms() {
  if (state.directory_sort !== "recent") return state.rooms;
  if (recent_room_order?.source !== state.rooms) {
    const rooms = [...state.rooms].sort((left, right) => room_activity_time(right) - room_activity_time(left)
      || (right.latest_id || 0) - (left.latest_id || 0));
    recent_room_order = { source: state.rooms, rooms };
  }
  return recent_room_order.rooms;
}

/**
 * When a room last moved in the list: the latest message from the owner or a member, or its creation before the first
 * one, as the row's time shows. System notices leave it in place. A computer not yet updated only reports latest_at.
 */
function room_activity_time(room) {
  const speech = room.latest_speech_at === undefined ? room.latest_at : room.latest_speech_at;
  return Date.parse(speech || room.created_at || "") || 0;
}

/** Restore a supported local directory preference before rendering. */
function restore_directory_sort() {
  try { state.directory_sort = localStorage.getItem(DIRECTORY_SORT_KEY) === "recent" ? "recent" : "manual"; }
  catch { state.directory_sort = "manual"; }
}

/** Change presentation order while preserving the current conversation and draft. */
function sort_directory(value) {
  if (!["manual", "recent"].includes(value)) return;
  state.directory_sort = value;
  try { localStorage.setItem(DIRECTORY_SORT_KEY, value); } catch { /* Keep the session preference. */ }
  render_rooms();
  publish_view();
}

/** Provide pointer and keyboard alternatives to dragging in the classic theme. */
function room_menu_html(room, index, count) {
  const ordering = state.directory_pending.has("room-order");
  return [["rename", t('重命名'), state.directory_pending.has(`rename:${room.id}`)], ["backup", t('导出对话'), state.backup_pending], [room.archived ? "restore" : "archive", room.archived ? t('恢复频道') : t('存档频道'), state.archive_changes.has(room.id) || (!room.archived && room.pinned)],
    ["up", t('上移'), ordering || state.directory_sort === "recent" || index === 0], ["down", t('下移'), ordering || state.directory_sort === "recent" || index === count - 1], ["delete", t('删除频道'), state.directory_pending.has(`rename:${room.id}`) || room.pinned]]
    .map(([action, label, disabled]) => `<button type="button" data-manage-room="${room.id}" data-room-action="${action}" ${disabled ? "disabled" : ""}>${label}</button>`).join("");
}

/** Switch only the directory filter, preserving the open conversation and drafts. */
function toggle_archives() { state.archive_view = !state.archive_view; render_rooms(); publish_view(); }

/** Dispatch directory changes without waiting for unrelated reads. */
async function manage_channel({ id, action, title, before_id, folder_id, undo, days, detached, pinned }) {
  if (action === "auto-destroy") return set_auto_destroy(id, days);
  if (action === "auto-archive") return set_auto_archive(id, days);
  if (action === "detach") return detach_channel(id, detached);
  if (action === "convert") return convert_channel(id);
  if (action === "pin") return pin_channel(id, pinned);
  if (action === "folder") return assign_channel_folder(id, folder_id ?? null);
  if (["archive", "restore"].includes(action)) return archive_channel(id, action === "archive", { undo });
  if (action === "rename") return rename_channel(id, title);
  if (action === "move") return reorder_channel(id, before_id);
  if (action === "delete") return delete_channel(id);
}

/** Save an optimistic directory edit with a lock limited to its affected resource. */
async function update_directory(change) {
  if (state.directory_pending.has(change.key)) return;
  state.directory_pending.set(change.key, change);
  state.directory_version++;
  change.apply();
  render_rooms();
  publish_view();
  try {
    const saved = await change.save();
    change.commit?.(saved);
    return saved;
  } catch (error) {
    change.rollback();
    notify_failure(error, change.error_message?.(error) || t('{value1}失败，已恢复原状态：{value2}', { value1: change.label, value2: error.message }));
    throw error;
  } finally {
    state.directory_pending.delete(change.key);
    state.directory_version++;
    render_rooms();
    if (state.room?.experts) render_room();
    publish_view();
  }
}

/** Patch only the selected room fields, retaining unrelated metadata and drafts. */
function patch_directory_room(id, patch) {
  state.rooms = state.rooms.map(room => room.id === id ? { ...room, ...patch } : room);
  if (state.room?.id === id) { state.room = { ...state.room, ...patch }; if (state.room.experts) render_room(); }
}

/** Reapply an ID order to current objects, retaining new items and later metadata. */
function directory_order(items, ids) {
  const positions = new Map(ids.map((id, index) => [id, index]));
  return [...items].sort((left, right) => (positions.get(left.id) ?? ids.length) - (positions.get(right.id) ?? ids.length));
}

/** Move one existing item before another, or to the end of the list. */
function move_directory_item(items, id, before_id) {
  const moving = items.find(item => item.id === id);
  const remaining = items.filter(item => item.id !== id);
  const index = before_id == null ? remaining.length : remaining.findIndex(item => item.id === before_id);
  if (!moving || index < 0) return items;
  remaining.splice(index, 0, moving);
  return remaining;
}

/** Rename immediately, then merge only the name returned by the server. */
async function rename_channel(id, title) {
  const room = state.rooms.find(item => item.id === id);
  if (!room || !title?.trim()) return;
  const patch = { title: title.trim() };
  return update_directory({ key: `rename:${id}`, patch, label: t('「{value1}」重命名', { value1: room.title }),
    apply: () => patch_directory_room(id, patch), rollback: () => patch_directory_room(id, { title: room.title }),
    save: () => request_json(`/api/rooms/${id}/rename`, { actor: "用户", ...patch }),
    commit: saved => patch_directory_room(id, { title: saved.title, archive_after_days: 0, archive_from: null }) });
}

/** Turn a room's auto-archive on (1 day without messages) or off; renaming also turns it off. */
async function set_auto_archive(id, days) {
  const room = state.rooms.find(item => item.id === id);
  if (!room) return;
  const previous = { archive_after_days: room.archive_after_days || 0, archive_from: room.archive_from || null };
  patch_directory_room(id, { archive_after_days: days, archive_from: days ? new Date().toISOString() : null });
  try { await request_json(`/api/rooms/${id}/auto-archive`, { actor: "用户", days }); }
  catch (error) { patch_directory_room(id, previous); notify("error", error.message); }
}

/**
 * Show a child room as an ordinary room, or nest it under its parent again. Only the directory display changes; the
 * parent link stays. A lifted room lands right after its parent, as the server places it.
 */
async function detach_channel(id, detached) {
  const room = state.rooms.find(item => item.id === id);
  if (!room || !room.parent_room_id || Boolean(room.detached) === detached) return;
  const previous = state.rooms.map(item => item.id);
  const after_parent = () => {
    const rest = state.rooms.filter(item => item.id !== id);
    const index = rest.findIndex(item => item.id === room.parent_room_id);
    return index < 0 ? null : rest[index + 1]?.id ?? null;
  };
  return update_directory({ key: `detach:${id}`, label: detached ? t('「{value1}」设为独立房间', { value1: room.title }) : t('「{value1}」放回父房间', { value1: room.title }),
    apply: () => {
      if (detached) state.rooms = move_directory_item(state.rooms, id, after_parent());
      patch_directory_room(id, { detached });
    },
    rollback: () => { state.rooms = directory_order(state.rooms, previous); patch_directory_room(id, { detached: !detached }); },
    save: () => request_json(`/api/rooms/${id}/detach`, { actor: "用户", detached }),
    commit: saved => patch_directory_room(id, { detached: Boolean(saved.detached) }) });
}

/** Remove the MOSS markers in place without moving the room or changing other optimistic state. */
async function convert_channel(id) {
  const room = state.rooms.find(item => item.id === id);
  if (!room) return;
  const patch = { preset: "", detached: true };
  return update_directory({ key: `convert:${id}`, patch, label: t("将「{name}」转为普通房间", { name: room.title }),
    apply: () => patch_directory_room(id, patch),
    rollback: () => patch_directory_room(id, { preset: room.preset, detached: room.detached }),
    save: () => request_json(`/api/rooms/${encodeURIComponent(id)}/convert`, { actor: "用户" }),
    commit: saved => patch_directory_room(id, { preset: saved.preset, detached: Boolean(saved.detached) }) });
}

/** Pin or unpin a room in place; a pinned room keeps its position and cannot be archived or destroyed. */
async function pin_channel(id, pinned) {
  const room = state.rooms.find(item => item.id === id);
  if (!room || Boolean(room.pinned) === pinned) return;
  return update_directory({ key: `pin:${id}`, label: pinned ? t('固定「{value1}」', { value1: room.title }) : t('取消固定「{value1}」', { value1: room.title }),
    apply: () => patch_directory_room(id, { pinned }),
    rollback: () => patch_directory_room(id, { pinned: !pinned }),
    save: () => request_json(`/api/rooms/${id}/pin`, { actor: "用户", pinned }),
    commit: saved => patch_directory_room(id, { pinned: Boolean(saved.pinned) }) });
}

/** Show the new room order before its single write completes. */
async function reorder_channel(id, before_id) {
  const previous = state.rooms.map(room => room.id);
  return update_directory({ key: "room-order", label: t('频道排序'),
    apply: () => { state.rooms = move_directory_item(state.rooms, id, before_id); },
    rollback: () => { state.rooms = directory_order(state.rooms, previous); },
    save: () => request_json(`/api/rooms/${id}/move`, { actor: "用户", before_id }) });
}

/**
 * Destroy a room: the website removes its records and files at once and its computer removes the members' AI sessions.
 * The room stays listed, dimmed and closed to writing, until every item of the receipt is checked; only then does it
 * dissolve, so a destroyed room never vanishes and comes back.
 */
async function delete_channel(id) {
  const room = state.rooms.find(item => item.id === id);
  if (!room || state.destroying.has(id)) return;
  const index = state.rooms.indexOf(room);
  // The room dissolves at once (UI first); its deletion and checks go on behind, and a refusal brings it back.
  const entry = { room, index, animating: true };
  state.destroying.set(id, entry);
  const dissolving = dissolve_room(id);
  try {
    if (share_changes.has(id) || share_link(id)) await queue_share_change(id, null, () => take_down_share(id));
    const result = await request_json(`/api/rooms/${id}/delete`, { actor: "用户" });
    if (result.destruction) merge_destruction(result.destruction);
    // A cleanup that takes long says where to follow it, once.
    setTimeout(() => {
      if (state.destroying.has(id)) notify("warning", t('「{name}」还在清理，可在房间目录“…”里的“销毁记录”查看进度或重试。', { name: room.title }));
    }, DESTROY_SLOW_MS);
  } catch (error) {
    await dissolving;
    state.destroying.delete(id);
    if (!state.rooms.some(item => item.id === id)) {
      state.rooms = [...state.rooms.slice(0, index), room, ...state.rooms.slice(index)];
    }
    render_rooms();
    publish_view();
    notify_failure(error, t('「{value1}」销毁失败，房间未改变：{value2}', { value1: room.title, value2: management_error_message(id, error) }));
    throw error;
  }
  await dissolving;
  entry.animating = false;
  settle_destructions();
  if (state.destroying.has(id)) void watch_destruction(id);
}

/** Play the destroy effect on the room's row, and on the middle pane when it is open, then take it off the page. */
async function dissolve_room(id) {
  state.dissolving.add(id);
  try { await dissolve_room_now(id); } finally { state.dissolving.delete(id); }
}

/** The effect itself and leaving the room; dissolve_room keeps a receipt from taking the room away meanwhile. */
async function dissolve_room_now(id) {
  // Wait one frame so the confirmation has begun to close; the effect draws the page itself, not what covers it.
  await new Promise(resolve => requestAnimationFrame(resolve));
  const row = document.querySelector(`[data-archive-room="${CSS.escape(id)}"]`)
    || document.querySelector(`[data-drag-room="${CSS.escape(id)}"]`);
  // A preview of the room's files (docked, floating, or folded into its capsule) dissolves too, then closes with the room.
  const previews = [...document.querySelectorAll(`[data-preview-room="${CSS.escape(id)}"]`)];
  // An open room goes as one: its conversation and its right-hand progress panel dissolve together.
  const open = state.room?.id === id;
  const targets = [row, open ? document.querySelector(".channel-main") : null, open ? document.querySelector(".channel-member-rail") : null, ...previews].filter(Boolean);
  // The page moves on the moment the room has eroded away, so the last dust drifts over what comes next.
  await dust_away(targets, async () => {
    state.rooms = state.rooms.filter(item => item.id !== id);
    // Like archiving the open room: the page goes to the new-room welcome, not into another room.
    if (state.room?.id === id) await open_welcome();
    // The page has moved on: the room's previews may close now, while the last dust still drifts.
    state.dissolving.delete(id);
    render_rooms();
    publish_view();
    // What took the room's place shows again; its row and previews stay hidden until they are gone.
    for (const target of targets) if (!previews.includes(target) && target !== row) target.style.visibility = "";
  });
}

/** Set how many days without a message a room may stay before it destroys itself; 0 keeps it. */
async function set_auto_destroy(id, days) {
  await request_json(`/api/rooms/${id}/auto-destroy`, { actor: "用户", days });
  patch_directory_room(id, { destroy_after_days: days });
}

/**
 * Destroy project rooms, including archives. A hosted account clears shared software histories only if no system room remains.
 */
async function destroy_all_rooms() {
  const ids = state.rooms.filter(room => !room.system_kind).map(room => room.id);
  for (const id of ids) {
    try { await delete_channel(id); } catch { return; }
  }
  // Each room's own cleanup on this computer finishes first; until then the rooms are still registered here.
  const deadline = Date.now() + DESTROY_ALL_WAIT_MS;
  while (state.destroying.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, DESTROY_ALL_POLL_MS));
  if (state.destroying.size) {
    const titles = [...state.destroying.values()].map(({ room }) => room.title);
    return notify("warning", t('还有 {count} 个房间没有清理完：{names}。可在“销毁记录”里重试；完成后再点一次“销毁全部房间”（没有房间时只清空各 AI 软件的会话记录）。', { count: titles.length, names: titles.join("、") }));
  }
  if (state.rooms.some(room => room.system_kind)) {
    return notify("info", t("全部项目房间已销毁，MOSS 对话已保留。"));
  }
  if (!state.launch.available) return;
  try {
    const result = await local_launch_request("wipe-histories", {});
    notify(result.failed.length ? "warning" : "info", result.failed.length
      ? t('全部房间已销毁；各 AI 软件的会话记录有 {count} 处未能删除（软件可能正在运行）：{paths}', { count: result.failed.length, paths: result.failed.join("、") })
      : t('全部房间已销毁，各 AI 软件的会话记录与记忆已删除 {count} 处（登录信息保留）。', { count: result.removed }));
  } catch (error) {
    // Outside a hosted account the software is the user's own, and its conversations stay.
    notify("info", t('全部房间已销毁。各 AI 软件自身共用的索引与数据库未改动：{value1}', { value1: error.message }));
  }
}

/** Take a room's published share page down at the share site and forget its link, before the room is destroyed. */
async function take_down_share(id) {
  const link = await share_link_record(id);
  if (link) {
    try { await share_site_request("DELETE", `/api/shares/${encodeURIComponent(link.share_id)}`, null, link.manage_token); }
    catch (error) { if (![404, 410].includes(error.status)) throw error; }
  }
  await save_share_link(id, null);
}

/** Keep the newest copy of one destruction's receipt. */
function merge_destruction(record) {
  state.destructions = [record, ...state.destructions.filter(item => item.room_id !== record.room_id)];
}

/** Leave out rooms being destroyed: they dissolved already, though a read begun before may still list them. */
function with_destroying(rooms) {
  return rooms.filter(room => !state.destroying.has(room.id));
}

/** Retry the website's part of an unfinished destruction (a held attachment file, a busy log). */
async function retry_destruction(id) {
  merge_destruction(await request_json(`/api/rooms/${id}/destruction`, { action: "retry" }));
  settle_destructions();
}

/** Poll a room's receipt briefly right after its dissolve ends so the notice appears as soon as the runner reports. */
async function watch_destruction(id) {
  const deadline = Date.now() + DESTROY_WATCH_MS;
  while (state.destroying.has(id) && Date.now() < deadline) {
    try {
      const record = await request_json(`/api/rooms/${id}/destruction`);
      if (record) merge_destruction(record);
      settle_destructions();
    } catch { break; }
    if (!state.destroying.has(id)) break;
    await new Promise(resolve => setTimeout(resolve, DESTROY_WATCH_POLL_MS));
  }
}

/** Tell what was removed for each room whose receipt is complete. */
function settle_destructions() {
  if (state.remote_rooms) for (const item of state.destructions) {
    if (item.status === "done") {
      remove_room_cache(`/api/rooms/${encodeURIComponent(item.room_id)}/attachments/`);
      remove_room_cache(`/api/rooms/${encodeURIComponent(item.room_id)}/project-previews/`);
    }
  }
  for (const [id, entry] of state.destroying) {
    const record = state.destructions.find(item => item.room_id === id);
    // Wait until the dissolve finishes so the notice appears right as the animation ends.
    if (record?.status !== "done" || entry.animating || state.dissolving.has(id)) continue;
    state.destroying.delete(id);
    announce_receipt(entry.room, record);
  }
  publish_view();
}

/** One brief notice once a room's destruction is complete. */
function announce_receipt(room, record) {
  const count = kind => record.items.filter(item => item.kind === kind).reduce((total, item) => total + (item.count || 0), 0);
  notify("info", t('已销毁「{name}」：已删除 {messages} 条消息、{files} 个附件、{sessions} 个会话（项目文件保留）。',
    { name: room.title, messages: count("messages"), files: count("attachments"), sessions: count("sessions") }));
}

/** Tell about rooms that destroyed themselves since the last read: present before, gone now, with a receipt. */
function announce_auto_destroyed(previous, rooms, destructions) {
  for (const room of previous) {
    if (rooms.some(item => item.id === room.id) || state.destroying.has(room.id)) continue;
    if (destructions.some(item => item.room_id === room.id && item.automatic)) notify("warning", t('「{name}」已按自动销毁设置销毁。', { name: room.title }));
  }
}

/** On opening the page, tell how many rooms destroyed themselves since this browser last opened it (their names are gone). */
function announce_away_destructions(destructions) {
  let last = 0;
  try { last = Number(localStorage.getItem(LAST_VISIT_KEY)) || 0; localStorage.setItem(LAST_VISIT_KEY, String(Date.now())); } catch { return; }
  const count = destructions.filter(item => item.automatic && Date.parse(item.created_at) > last).length;
  if (last && count) notify("warning", t('你上次打开后，有 {count} 个房间按自动销毁设置销毁了。', { count }));
}

/** Warn once per page about each room set to destroy itself within a day, while it can still be kept. */
function warn_expiring_rooms() {
  for (const room of state.rooms) {
    if (!room.destroy_after_days || !room.destroy_from || room.destroy_blocked || state.expiry_warned.has(room.id)) continue;
    const left = Date.parse(room.destroy_from) + room.destroy_after_days * DAY_MS - Date.now();
    if (left > DAY_MS) continue;
    state.expiry_warned.add(room.id);
    notify("warning", t('「{name}」将在 {hours} 小时内自动销毁；要保留，请在“房间”页把“自动销毁”改为“长期保留”。',
      { name: room.title, hours: Math.max(1, Math.ceil(left / HOUR_MS)) }));
  }
}

/**
 * Dissolve elements into drifting dust, left to right. The page itself erodes under a moving grain mask, so whatever it
 * shows (text, images, a document preview) breaks up as it is; dust rises from the eroding edge, coloured from what
 * was there, at one density for every element. Once the edge has crossed, each element is hidden and `on_eroded` runs
 * (the caller replaces the elements there) while the dust finishes drifting. With motion off or nothing visible,
 * `on_eroded` runs at once. Resolves when the dust has settled.
 */
async function dust_away(elements, on_eroded = () => {}) {
  const items = elements.map(element => ({ element, rect: element.getBoundingClientRect(), from: 0 })).filter(item => item.rect.width && item.rect.height);
  if (!items.length || document.documentElement.dataset.motion === "off" || document.hidden) return on_eroded();
  const width = window.innerWidth, height = window.innerHeight, ratio = Math.min(window.devicePixelRatio || 1, 2);
  // Where each colour was, read from the page drawn once; the dust takes the colour of the spot it leaves.
  const source = document.createElement("canvas");
  source.width = width;
  source.height = height;
  const painter = source.getContext("2d", { willReadFrequently: true });
  const view = { left: 0, top: 0, right: width, bottom: height, width, height };
  for (const { element } of items) paint_element(painter, element, view);
  const colours = painter.getImageData(0, 0, width, height).data;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * ratio);
  canvas.height = Math.ceil(height * ratio);
  Object.assign(canvas.style, { position: "fixed", inset: "0", width: `${width}px`, height: `${height}px`, pointerEvents: "none", zIndex: "60" });
  const context = canvas.getContext("2d");
  context.scale(ratio, ratio);
  document.body.append(canvas);
  const grain = dust_grain();
  // The span every element lies in, which the one edge crosses, and the soft band behind that edge in CSS pixels.
  const span = { left: Math.min(...items.map(item => item.rect.left)), right: Math.max(...items.map(item => item.rect.right)) };
  span.width = span.right - span.left;
  const band = span.width * DUST_BAND_PERCENT / 100;
  // Three mask layers: the solid part the edge has not reached, plus grains cut to the soft band at the edge. So only the
  // band breaks into grains; what lies ahead stays whole, whatever its colour.
  const mask = (from, to) => `linear-gradient(90deg, transparent ${to}%, #000 ${to}%), url(${grain}), linear-gradient(90deg, transparent ${from}%, #000 ${to}%, transparent ${to}%)`;
  for (const { element } of items) {
    Object.assign(element.style, { maskImage: mask(-1, 0), maskSize: `100% 100%, ${DUST_GRAIN_PX}px ${DUST_GRAIN_PX}px, 100% 100%`,
      maskRepeat: "no-repeat, repeat, no-repeat", maskComposite: "add, intersect, add", webkitMaskImage: mask(-1, 0),
      webkitMaskSize: `100% 100%, ${DUST_GRAIN_PX}px ${DUST_GRAIN_PX}px, 100% 100%`, webkitMaskRepeat: "no-repeat, repeat, no-repeat",
      webkitMaskComposite: "source-over, source-in, source-over" });
  }
  const particles = [];
  const start = performance.now();
  let last = start, eroded = null;
  // The elements leave together, once the edge has crossed them all; the dust keeps drifting over what replaces them.
  const erode = () => {
    for (const { element } of items) {
      element.style.visibility = "hidden";
      for (const name of ["maskImage", "maskSize", "maskRepeat", "maskComposite", "webkitMaskImage", "webkitMaskSize", "webkitMaskRepeat", "webkitMaskComposite"]) element.style[name] = "";
    }
    return Promise.resolve(on_eroded()).catch(error => notify("error", error.message));
  };
  return new Promise(resolve => {
    const frame = now => {
      const elapsed = now - start, seconds = Math.min(0.05, (now - last) / 1000);
      last = now;
      // The edge eases in and out; a soft band behind it keeps a few grains before they go.
      const wave = Math.min(1, elapsed / DUST_WAVE_MS), front = wave < 0.5 ? 2 * wave * wave : 1 - (-2 * wave + 2) ** 2 / 2;
      const sweep = span.left + front * (span.width + band);
      // Once eroded, the elements hold what replaced them: the mask and the shedding stop, the dust drifts on.
      for (const item of eroded ? [] : items) {
        const { element, rect } = item;
        // One edge sweeps across all the elements together, so the row, the conversation and the panels go as one piece.
        const to = (sweep - rect.left) / rect.width * 100, from = to - band / rect.width * 100;
        element.style.maskImage = element.style.webkitMaskImage = mask(from, to);
        // Dust in proportion to the area just swept, so every element sheds it equally densely.
        const edge = Math.min(rect.right, Math.max(rect.left, sweep));
        const left = rect.left + rect.width * item.from, swept = Math.max(0, edge - left);
        item.from = Math.min(1, (edge - rect.left) / rect.width);
        for (let count = Math.round(swept * rect.height * DUST_DENSITY); count > 0 && particles.length < DUST_PARTICLE_LIMIT; count--) {
          const x = left + Math.random() * swept, y = rect.top + Math.random() * rect.height;
          const at = ((Math.min(height - 1, Math.max(0, y | 0))) * width + Math.min(width - 1, Math.max(0, x | 0))) * 4;
          // One dust tone everywhere, only tinted by what was there, so a white page and a dark card shed the same dust.
          const tint = (channel, index) => Math.round(DUST_TONE[index] + (channel - DUST_TONE[index]) * DUST_TINT);
          const colour = colours[at + 3] < 40 ? DUST_TONE.join(",") : [0, 1, 2].map(index => tint(colours[at + index], index)).join(",");
          const big = Math.random() < DUST_BIG_SHARE;
          particles.push({ x, y, colour, vx: 40 + Math.random() * 140, vy: -30 - Math.random() * 120, lift: 40 + Math.random() * 80,
            size: big ? 3 + Math.random() * 2.5 : 1.4 + Math.random() * 1.8, born: elapsed, life: DUST_LIFE_MS * (0.6 + Math.random() * 0.8),
            wobble: Math.random() * 6.28 });
        }
      }
      context.clearRect(0, 0, width, height);
      for (let index = particles.length - 1; index >= 0; index--) {
        const particle = particles[index], age = (elapsed - particle.born) / particle.life;
        if (age >= 1) { particles.splice(index, 1); continue; }
        particle.vy -= particle.lift * seconds;
        particle.x += (particle.vx + Math.sin(particle.wobble + age * 8) * 30) * seconds;
        particle.y += particle.vy * seconds;
        context.fillStyle = `rgba(${particle.colour},${((1 - age) ** 1.4).toFixed(3)})`;
        context.fillRect(particle.x, particle.y, particle.size, particle.size);
      }
      if (wave >= 1 && !eroded) eroded = erode();
      // A page sent to the background ends the effect at once rather than stalling what follows.
      if ((wave < 1 || particles.length) && !document.hidden) return requestAnimationFrame(frame);
      canvas.remove();
      (eroded || erode()).then(resolve);
    };
    requestAnimationFrame(frame);
  });
}

/** A tile of random grains (as a data URL) whose transparency the eroding edge thresholds into dust. */
function dust_grain() {
  if (dust_grain.url) return dust_grain.url;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = DUST_GRAIN_PX;
  const context = canvas.getContext("2d");
  for (let y = 0; y < DUST_GRAIN_PX; y += DUST_GRAIN_CELL) for (let x = 0; x < DUST_GRAIN_PX; x += DUST_GRAIN_CELL) {
    context.fillStyle = `rgba(0,0,0,${Math.random().toFixed(2)})`;
    context.fillRect(x, y, DUST_GRAIN_CELL, DUST_GRAIN_CELL);
  }
  return (dust_grain.url = canvas.toDataURL());
}

/** Draw an element's visible backgrounds and text runs onto a canvas placed at `origin`, as the destroy effect's source. */
function paint_element(context, element, origin) {
  const visible = box => box.width && box.height && box.bottom > origin.top && box.top < origin.bottom && box.right > origin.left && box.left < origin.right;
  const opaque = color => color && color !== "transparent" && !/,\s*0\)$/.test(color);
  for (const node of [...element.querySelectorAll("*")].slice(0, DUST_ELEMENT_LIMIT)) {
    const box = node.getBoundingClientRect();
    if (!visible(box)) continue;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || !opaque(style.backgroundColor)) continue;
    context.fillStyle = style.backgroundColor;
    context.beginPath();
    context.roundRect(box.left - origin.left, box.top - origin.top, box.width, box.height, parseFloat(style.borderTopLeftRadius) || 0);
    context.fill();
  }
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  context.textBaseline = "middle";
  for (let node = walker.nextNode(), count = 0; node && count < DUST_TEXT_LIMIT; node = walker.nextNode()) {
    if (!node.textContent.trim() || !node.parentElement) continue;
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter(visible);
    if (!lines.length) continue;
    count += lines.length;
    const style = getComputedStyle(node.parentElement);
    context.fillStyle = style.color;
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    // One line is drawn as its text; a wrapped run as its line boxes, which dissolve the same way.
    if (lines.length === 1) {
      context.fillText(node.textContent.trim(), lines[0].left - origin.left, lines[0].top - origin.top + lines[0].height / 2, lines[0].width + 2);
      continue;
    }
    context.globalAlpha = 0.5;
    for (const line of lines) context.fillRect(line.left - origin.left, line.top - origin.top + line.height * 0.25, line.width, line.height * 0.5);
    context.globalAlpha = 1;
  }
}

/** Keep pending or newer archive changes when an older read finishes. */
function merge_room_archive(room, version) {
  const current = state.archive_changes.get(room.id)
    || (version !== state.archive_version && state.rooms.find((item) => item.id === room.id));
  return current ? { ...room, archived: current.archived, phase: current.phase ?? room.phase } : room;
}

/** Update archive fields without replacing newer metadata, navigation or drafts. */
function display_channel_archive(id, change, expected) {
  const update = (room) => ({ ...room, archived: change.archived,
    phase: change.phase === undefined || (expected?.phase !== undefined && room.phase !== expected.phase) ? room.phase : change.phase });
  state.rooms = state.rooms.map((room) => room.id === id ? update(room) : room);
  if (state.room?.id === id) { state.room = update(state.room); if (state.room.experts) render_room(); }
  render_rooms();
  publish_view();
}

/** Offer an undo notice for an archive shown but not yet saved; resolves false when the user takes it back. */
function archive_undo_window(id, title) {
  return new Promise(resolve => {
    let settled = false;
    const settle = keep => { if (!settled) { settled = true; resolve(keep); } };
    document.dispatchEvent(new CustomEvent("discuss:undo", { detail: { id: `archive:${id}`, message: t('已存档「{value1}」', { value1: title }),
      duration: ARCHIVE_UNDO_MS, settle } }));
  });
}

/** Move a channel immediately and reconcile only its archive fields after saving. With undo, an archive waits out
 * the undo notice before it is saved, since saving stops the room's work and restoring would not bring that back. */
async function archive_channel(id, archived, { undo = false } = {}) {
  const room = state.room?.id === id ? state.room : state.rooms.find((item) => item.id === id);
  if (!room || state.archive_changes.has(id) || Boolean(room.archived) === archived) return;
  const previous = { archived: Boolean(room.archived), phase: room.phase };
  const change = { archived, phase: archived && room.phase && room.phase !== "concluded" ? "paused" : room.phase };
  state.archive_changes.set(id, change);
  state.archive_version++;
  display_channel_archive(id, change);
  if (archived && undo) {
    if (state.room?.id === id) await open_welcome();
    if (!await archive_undo_window(id, room.title)) {
      display_channel_archive(id, previous, change);
      state.archive_changes.delete(id);
      state.archive_version++;
      return publish_view();
    }
  }
  try {
    const saved = await request_json(`/api/rooms/${id}/${archived ? "archive" : "restore"}`, { actor: "用户" });
    display_channel_archive(id, { archived: Boolean(saved.archived), phase: saved.phase }, change);
  } catch (error) {
    notify_failure(error, t('「{value1}」{value2}失败，已恢复原状态：{value3}', { value1: room.title, value2: archived ? t('存档') : t('恢复'), value3: management_error_message(id, error) }));
    display_channel_archive(id, previous, change);
    throw error;
  } finally {
    state.archive_changes.delete(id);
    state.archive_version++;
    publish_view();
  }
}

/** Merge fresh room data without undoing directory changes newer than the read. */
function merge_room_folder(room, version, archive_version, directory_version) {
  room = merge_room_archive(room, archive_version);
  const current_name = directory_version !== state.directory_version && state.rooms.find(item => item.id === room.id);
  const patch = state.directory_pending.get(`rename:${room.id}`)?.patch || (current_name && { title: current_name.title });
  if (patch) room = { ...room, ...patch };
  const conversion = state.directory_pending.get(`convert:${room.id}`)?.patch ||
    (current_name && { preset: current_name.preset, detached: current_name.detached });
  if (conversion) room = { ...room, ...conversion };
  if (state.folder_moves.has(room.id)) return { ...room, folder_id: state.folder_moves.get(room.id) };
  const current = version !== state.folder_version && state.rooms.find((item) => item.id === room.id);
  return current ? { ...room, folder_id: current.folder_id ?? null } : room;
}

/** Change only folder placement, preserving the current conversation and drafts. */
function display_channel_folder(id, folder_id) {
  state.rooms = state.rooms.map((room) => room.id === id ? { ...room, folder_id } : room);
  if (state.room?.id === id) state.room = { ...state.room, folder_id };
  render_rooms();
  publish_view();
}

/** Show a folder move immediately, then confirm or restore it from the write result. */
async function assign_channel_folder(id, folder_id) {
  const room = state.rooms.find((item) => item.id === id);
  if (!room || state.folder_moves.has(id) || (room.folder_id ?? null) === folder_id) return;
  const previous_folder = room.folder_id ?? null;
  if (state.folders.some(folder => folder.id === folder_id && folder.pending)) return;
  if (folder_id && state.directory_pending.get("folder-order")?.removed_folder === folder_id) return;
  state.folder_moves.set(id, folder_id);
  state.folder_version++;
  display_channel_folder(id, folder_id);
  try {
    const saved = await request_json(`/api/rooms/${id}/folder`, { actor: "用户", folder_id });
    display_channel_folder(id, saved.folder_id ?? null);
    show_toast(t('话题归类已更新'));
  } catch (error) {
    notify_failure(error, t('「{value1}」归类失败，已恢复原状态：{value2}', { value1: room.title, value2: error.message }));
    display_channel_folder(id, previous_folder);
    throw error;
  } finally {
    state.folder_moves.delete(id);
    state.folder_version++;
  }
}

/** Display a provisional folder while its identifier is being assigned. */
async function create_folder({ name, directories = [] }) {
  const folder = { id: `pending-${new_submission_id()}`, name: name.trim(), directories, pending: true };
  return update_directory({ key: "create-folder", label: t('文件夹「{value1}」创建', { value1: folder.name }),
    apply: () => { state.folders = [...state.folders, folder]; },
    rollback: () => { state.folders = state.folders.filter(item => item.id !== folder.id); },
    save: () => request_json("/api/folders", { name: folder.name, directories }),
    commit: saved => { state.folders = state.folders.map(item => item.id === folder.id ? saved : item); } });
}

/** Rename the exact folder and replace its project paths, without moving its conversations or changing selection. */
async function rename_folder({ id, name, directories }) {
  const folder = state.folders.find(item => item.id === id);
  if (!folder || folder.pending || !name.trim()) return;
  const display = (value, paths) => { state.folders = state.folders.map(item => item.id === id ? { ...item, name: value, directories: paths } : item); };
  return update_directory({ key: `folder-name:${id}`, label: t('文件夹「{value1}」保存', { value1: folder_display(folder).display_name }),
    apply: () => display(name.trim(), directories), rollback: () => display(folder.name, folder.directories),
    save: () => request_json(`/api/folders/${encodeURIComponent(id)}/rename`, { name: name.trim(), directories }),
    commit: saved => display(saved.name, saved.directories) });
}

/** Remove only a grouping; keep its conversations, current transcript and drafts. */
async function delete_folder(id) {
  const folder = state.folders.find(item => item.id === id);
  const members = state.rooms.filter(room => room.folder_id === id).map(room => room.id);
  if (!folder || folder.pending || state.directory_pending.has("folder-order")
    || state.directory_pending.has(`folder-name:${id}`) || state.directory_pending.has("create-folder")
    || state.creating_room?.folder_id === id || members.some(room_id => state.folder_moves.has(room_id))) return;
  const previous = state.folders.map(item => item.id);
  const position = state.uncategorized_position;
  members.forEach(room_id => state.folder_moves.set(room_id, null));
  state.folder_version++;
  try {
    return await update_directory({ key: "folder-order", removed_folder: id, label: t('文件夹「{value1}」移除', { value1: folder_display(folder).display_name }),
      apply: () => {
        state.folders = state.folders.filter(item => item.id !== id);
        if (position != null) {
          const next = position - Number(previous.indexOf(id) < position);
          state.uncategorized_position = next < state.folders.length ? next : null;
        }
        members.forEach(room_id => patch_directory_room(room_id, { folder_id: null }));
      },
      rollback: () => {
        state.folders = directory_order([...state.folders, folder], previous);
        state.uncategorized_position = position;
        members.forEach(room_id => patch_directory_room(room_id, { folder_id: id }));
      },
      save: () => request_json(`/api/folders/${encodeURIComponent(id)}/delete`, {}) });
  } finally {
    members.forEach(room_id => state.folder_moves.delete(room_id));
    state.folder_version++;
    publish_view();
  }
}

/** Apply folder order and the virtual group's placement together. */
function set_folder_directory(directory) {
  state.folders = directory.folders || [];
  state.uncategorized_position = directory.uncategorized_position ?? null;
}

/** Include the virtual group in ordering while keeping its room assignment empty. */
function folder_display(folder) {
  return { ...folder, display_name: folder.system_kind === "moss" && folder.name === "MOSS 委托" ? t("MOSS 委托") : folder.name };
}

function ordered_folders() {
  const groups = state.folders.map((folder) => ({ ...folder_display(folder), order_id: folder.id }));
  groups.splice(state.uncategorized_position ?? groups.length, 0, { id: "", order_id: "__uncategorized__", name: t('未归类'), display_name: t('未归类') });
  return groups;
}

/** Persist a folder's position without changing its contents or the open draft. */
async function move_folder({ id, before_id, direction }) {
  if (state.folder_order_pending || state.folders.some(folder => folder.pending)) return;
  const groups = ordered_folders();
  const index = groups.findIndex((folder) => folder.order_id === id);
  if (index < 0) return;
  if (direction !== undefined) {
    if (direction < 0 ? index === 0 : index === groups.length - 1) return;
    before_id = groups[direction < 0 ? index - 1 : index + 2]?.order_id ?? null;
  }
  if (before_id === id) return;
  const previous = groups.map(folder => folder.order_id);
  const reorder = ids => {
    const ordered = directory_order(ordered_folders().map(folder => ({ ...folder, id: folder.order_id })), ids);
    state.uncategorized_position = ordered.findIndex(folder => folder.id === "__uncategorized__");
    state.folders = ordered.filter(folder => folder.id !== "__uncategorized__");
  };
  const next = move_directory_item(groups.map(folder => ({ ...folder, id: folder.order_id })), id, before_id).map(folder => folder.id);
  state.folder_order_pending = true;
  try {
    await update_directory({ key: "folder-order", label: t('文件夹排序'), apply: () => reorder(next), rollback: () => reorder(previous),
      save: () => request_json(`/api/folders/${encodeURIComponent(id)}/move`, { before_id }) });
  } finally { state.folder_order_pending = false; publish_view(); }
}

function directory_parent(room, rooms) {
  const parent = !room?.detached && rooms.find(item => item.id === room?.parent_room_id && !item.archived);
  return parent && (parent.folder_id || "") === (room.folder_id || "") ? parent.id : null;
}

/** Move a channel by one visible slot, also available without drag support. */
async function move_channel({ id, direction, folder_id }) {
  if (state.directory_sort === "recent") return;
  const rooms = visible_rooms();
  const folder_scoped = folder_id !== undefined;
  const parent = directory_parent(rooms.find(room => room.id === id), rooms);
  const group = rooms.filter(room => (!folder_scoped || (room.folder_id || null) === folder_id) && directory_parent(room, rooms) === parent);
  const index = group.findIndex((room) => room.id === id);
  if (index < 0 || (direction < 0 ? index === 0 : index === group.length - 1)) return;
  const without_room = rooms.filter((room) => room.id !== id);
  const neighbor = group[direction < 0 ? index - 1 : index + 1];
  const neighbor_index = without_room.findIndex((room) => room.id === neighbor.id);
  const before_id = direction < 0 ? neighbor.id : without_room[neighbor_index + 1]?.id ?? null;
  await manage_channel({ id, action: "move", before_id });
}

/** Update persistent room metadata without overwriting a manually edited state draft. */
function render_room() {
  if (!state.room) return;
  const room = state.room;
  element("room-title").textContent = room.title;
  element("room-subtitle").textContent = t('{value1}{value2} 条发言', { value1: room.archived ? t('已存档 · ') : '', value2: room.message_count });
  element("message-count").textContent = room.message_count;
  element("room-goal").textContent = room.goal || t('尚未填写议题目标。');
  element("latest-id").textContent = `#${room.latest_id}`;
  element("state-version").textContent = t('整理至 #{value1}', { value1: room.state_until });
  element("state-update-note").textContent = t('当前记录至 #{value1}；保存后标记为本次打开的 #{value2}。', { value1: room.latest_id, value2: state.snapshot_id });
  if (!state.context_dirty) {
    element("state-input").value = room.state_text;
    element("brief-input").value = room.host_brief?.text || "";
    state.snapshot_id = room.latest_id;
    element("state-update-note").textContent = t('保存时标记整理至 #{value1}，原始发言保持不变。', { value1: state.snapshot_id });
  }
  render_topic();
  render_host_brief();
}

/** Rounds as labelled in the UI: counted by the round budget when the room has one, otherwise by the roster. */
function round_groups(room) {
  return Array.isArray(room.round_groups) ? room.round_groups : null;
}

/** Describe the designated respondent without claiming that their app is generating. */
function progress_speaker(room) {
  const turn = room.current_turn;
  if (room.phase === "concluded") return t('讨论已收束');
  if (room.phase === "paused") return t('已暂停{value1}', { value1: turn && ["pending", "notified"].includes(turn.status) ? t(' · 原安排 {value1}', { value1: turn.expert }) : "" });
  if (turn && ["pending", "notified"].includes(turn.status)) return t('等待 {value1} 回答 · {value2}', { value1: turn.expert, value2: turn_label(turn, room) });
  return room.round_groups?.length || room.answered_turns || turn?.status === "answered" ? t('等待主持人安排下一步') : t('尚未开始发言');
}

/** Explain an empty transcript only once it has ended; an open room shows no hint, so the creating placeholder, loading
 * and the empty room share one layout (user #25378). */
function empty_discussion_message(room) {
  if (state.messages_loading) return '';
  return room.archived || room.phase === 'concluded' ? t('讨论已结束，尚未产生发言记录。') : '';
}

/** Keep a saved brief's evidence cutoff visible next to the live assignment status. */
function brief_meta(room, format = format_display_datetime) {
  const brief = room.host_brief;
  return brief?.text ? t('{value1} 主持 · {value2} 更新 · 整理至 #{value3}', { value1: display_name(room.host), value2: format(brief.updated_at), value3: brief.until }) : t('{value1} 主持 · 尚未发布简报', { value1: display_name(room.host) });
}

/** Render the host's own concise account, independently from the full state editor. */
function render_host_brief() {
  const room = state.room;
  element("host-brief-panel").hidden = !room;
  if (!room) return;
  room.rendered_brief = render_room_markdown(room.host_brief?.text || t('主持人尚未更新结论、共识、歧义与下一步意图。'));
  element("progress-speaker").textContent = progress_speaker(room);
  element("host-brief-text").innerHTML = room.rendered_brief;
  element("host-brief-meta").textContent = brief_meta(room);
}

/** Describe roles separately from authors and the actual submitter. */
function message_provenance(message) {
  if (message.relay_room) return t('来自房间「{room}」的主持人 {host}', { room: message.relay_title ?? t('已删除的房间'), host: message.relay_host });
  // An external user's message is written by that person in the browser, never on someone's behalf.
  if (message.author?.startsWith("guest:")) return t('外部用户发言');
  const role = message.kind === "receipt" ? t('运行回执') : message.kind === "moderation" ? t('主持发言') : (message.author === "用户" ? t('用户发言') : t('专家观点'));
  const forwarding = message.submitted_by && message.submitted_by !== message.author ? t(' · {value1} 代发', { value1: display_name(message.submitted_by) }) : "";
  return `${role}${forwarding}`;
}

/**
 * A message whose Markdown is rendered the first time a card reads it (#8162): rendering the whole history as a room
 * opened took ~0.3s for 600 messages, though only the newest cards are drawn. Read-only getters, cached in the closure,
 * so reading one changes nothing a view depends on.
 */
function rendered_on_read(shown, message) {
  let body = null, summary = null;
  const read_body = () => body ??= render_message_body(message);
  return Object.defineProperties(shown, {
    rendered_text: { enumerable: true, configurable: true, get: () => read_body().rendered_text },
    visual_blocks: { enumerable: true, configurable: true, get: () => read_body().visual_blocks },
    inline_images: { enumerable: true, configurable: true, get: () => read_body().inline_images },
    rendered_summary: { enumerable: true, configurable: true, get: () => summary ??= render_room_markdown(message.summary || "", { visual_label: t('交互式可视化') }) },
  });
}

/** Render continuous history while retaining expanded answers and reading position. */
// Rendered copies by the cached record they came from, so leaving a filter reuses them instead of rendering every
// message's Markdown again.
const rendered_messages = new WeakMap();
function render_messages(result) {
  const previous = new Map(state.messages.map((message) => [message.id, message]));
  // Cached history is read once; a later retract or rewind reaches it through the room's withdrawal list.
  const withdrawn = new Map((state.room?.withdrawals || []).map((item) => [item.message_id, item.kind]));
  if (state.remote_rooms) {
    for (const id of withdrawn.keys()) {
      for (const file of previous.get(id)?.attachments || [])
        remove_room_cache(`/api/rooms/${encodeURIComponent(file.room_id || state.room.id)}/attachments/${encodeURIComponent(file.id)}/`);
    }
  }
  const messages = result.messages.map((message) => {
    const saved = previous.get(message.id) || rendered_messages.get(message);
    const kind = withdrawn.get(message.id) || message.withdrawn || "";
    if (kind && state.remote_rooms) for (const file of (saved?.attachments?.length ? saved : message).attachments || [])
      remove_room_cache(`/api/rooms/${encodeURIComponent(file.room_id || state.room.id)}/attachments/${encodeURIComponent(file.id)}/`);
    let shown;
    // A message shown straight from its send response is replaced by the copy the transcript reads.
    if (saved && !saved.just_sent && saved.text === message.text && saved.summary === message.summary) shown = (saved.withdrawn || "") === kind ? saved : { ...saved, withdrawn: kind };
    else shown = rendered_on_read({ ...message, withdrawn: kind }, message);
    rendered_messages.set(message, shown);
    return shown;
  });
  // An unchanged transcript keeps its array, so views that depend on it are not recomputed.
  if (messages.length !== state.messages.length || messages.some((message, index) => message !== state.messages[index])) state.messages = messages;
  if (queued_send_visible(state.sending_preview, messages)) state.sending_preview = null;
  if (state.question_previews.length) {
    const saved = new Set(messages.map(message => message.submission_id));
    state.question_previews = state.question_previews.filter(preview => !saved.has(preview.id));
  }
  state.message_total = result.total;
  // A message shown straight from its send response brings no cards; the ones already read stay.
  if ("cards" in result) {
    state.history_cards = result.cards;
    state.message_history = result;
  }
  state.messages_loading = false;
  state.messages_failure = "";
  // The Vue transcript renders from state.messages; the hidden controller markup is not rebuilt on every refresh.
  state.pages = result.pages;
}

/** The read of one transcript batch after message `after`. */
function history_batch_path(room_id, query, after) {
  // Large batches: a long transcript loads in one round-trip, and the site counts the room's messages once, not per batch.
  const params = new URLSearchParams({ q: query, withdrawn: "include", limit: MESSAGE_HISTORY_BATCH, ...query_match_params(query) });
  // The full transcript also takes the cards of each batch; a search shows no cards.
  if (!query) params.set("cards", "1");
  params.set("after", after);
  return `/api/rooms/${room_id}/messages?${params}`;
}

/** The read of `limit` transcript messages before message `before` (0: the latest), newest end first. */
function latest_batch_path(room_id, before, limit) {
  return `/api/rooms/${room_id}/messages?${new URLSearchParams({ q: "", withdrawn: "include", limit, cards: "1", before })}`;
}

/** Key the unfiltered transcript separately from each server-side search. */
function message_history_key(room_id, query = "") {
  return `${room_id}?${new URLSearchParams({ q: query, withdrawn: "include", ...query_match_params(query) })}`;
}

/** The find bar's switches for a text filter: the site then matches as the room search does (rows = the matches' anchors). */
function query_match_params(query) {
  const options = query && state.query_options;
  if (!options) return {};
  return { case: options.case ? "1" : "0", word: options.word ? "1" : "0", regex: options.regex ? "1" : "0", search: "1" };
}

/** Keep the active transcript available even if other rooms or searches fill the cache. */
function message_history_for(key) {
  return message_histories.get(key) || (state.message_history?.key === key ? state.message_history : null);
}

/** Save a continuous loaded range and its cards together. */
function cache_message_history(key, { messages, cards, has_earlier }) {
  const history = { key, messages, cards: cards || null, has_earlier: Boolean(has_earlier && messages.length), total: messages.length, page: 1, pages: 1 };
  cache_room_entry(message_histories, key, history);
  return history;
}

/** A cold room reads just its newest batch. A cache hit or search reads forward to the newest result. */
async function read_message_history(room_id, query, wanted, start_trace) {
  const key = message_history_key(room_id, query);
  const read_batch = async (path) => {
    const trace = start_trace?.("messages");
    const result = await request_json(path, undefined, undefined, trace);
    trace?.received();
    return result;
  };
  let base = message_history_for(key);
  // Shares already carry their full history locally in forward batches.
  if (!base && !query && !SHARE) {
    const batch = await read_batch(latest_batch_path(room_id, 0, MESSAGE_FIRST_BATCH));
    if (!wanted()) return null;
    base = message_history_for(key);
    if (!base?.messages.length) return batch.messages.length || !base ? cache_message_history(key, batch) : base;
    const newest = base.messages.at(-1).id;
    if ((batch.messages.at(-1)?.id || 0) <= newest) return base;
    if (batch.messages.some(message => message.id === newest)) {
      return cache_message_history(key, {
        messages: [...base.messages, ...batch.messages.filter(message => message.id > newest)],
        cards: batch.cards ? merge_history_cards(base.cards, batch.cards) : base.cards,
        has_earlier: base.has_earlier,
      });
    }
    // Two cold reads can straddle more than a whole page of new messages. Fill any gap from the cached cursor.
  }
  let after = base?.messages.at(-1)?.id || 0, cards = null;
  const added = [];
  while (true) {
    const batch = await read_batch(history_batch_path(room_id, query, after));
    if (!wanted()) return null;
    added.push(...batch.messages);
    if (batch.cards) cards = merge_history_cards(cards, batch.cards);
    if (!batch.has_more) break;
    after = batch.next_after;
  }
  // An older-page request may have prepended records while the new end was being read.
  base = message_history_for(key) || base;
  const newest = base?.messages.at(-1)?.id || 0;
  return cache_message_history(key, {
    messages: [...base?.messages || [], ...added.filter(message => message.id > newest)],
    cards: cards ? merge_history_cards(base?.cards, cards) : base?.cards,
    has_earlier: base?.has_earlier,
  });
}

/** Drop any in-flight or prefetched older-page read when switching rooms, filters or sites. */
function reset_earlier_reads() {
  earlier_read = null;
  earlier_prefetch = null;
  if (earlier_prefetch_timer && typeof clearTimeout === "function") {
    clearTimeout(earlier_prefetch_timer);
    earlier_prefetch_timer = 0;
  }
}

/** Merge a fetched older batch into the active unfiltered transcript cache and view. */
function apply_earlier_batch(room_id, key, batch) {
  // An incremental refresh may have appended records at the other end.
  const current = message_history_for(key);
  if (!current || state.room?.id !== room_id || state.query) return false;
  const history = cache_message_history(key, {
    messages: [...batch.messages, ...current.messages],
    cards: batch.cards ? merge_history_cards(current.cards, batch.cards) : current.cards,
    has_earlier: batch.has_earlier && batch.messages.length > 0,
  });
  if (!state.query) {
    const newest = history.messages.at(-1)?.id || 0;
    const sent = state.messages.filter(message => message.just_sent && message.id > newest);
    render_messages(history);
    if (sent.length) state.messages = [...state.messages, ...sent];
  }
  return batch.messages.length > 0;
}

/** Warm one older batch quietly in memory for the open room without mutating the transcript or showing a loader. */
function schedule_earlier_prefetch(room_id = state.room?.id) {
  if (earlier_prefetch_timer && typeof clearTimeout === "function") {
    clearTimeout(earlier_prefetch_timer);
    earlier_prefetch_timer = 0;
  }
  if (!room_id || SHARE || state.query || state.tab !== "discussion" || state.room?.id !== room_id || typeof setTimeout !== "function") return;
  const key = message_history_key(room_id);
  const base = message_history_for(key);
  if (state.message_history?.key !== key || !base?.has_earlier || !base.messages.length) return;
  const before = base.messages[0].id;
  if (earlier_prefetch?.key === key && earlier_prefetch.before === before) return;
  earlier_prefetch_timer = setTimeout(() => {
    earlier_prefetch_timer = 0;
    prefetch_earlier_messages(room_id);
  }, EARLIER_PREFETCH_DELAY_MS);
}

/** Fetch the next older page ahead of scroll-up; quiet failures clear the slot so explicit reads still report errors. */
function prefetch_earlier_messages(room_id = state.room?.id) {
  if (!room_id || SHARE || state.query || state.tab !== "discussion" || state.room?.id !== room_id) return null;
  const key = message_history_key(room_id);
  if (earlier_read?.key === key) return null;
  const base = message_history_for(key);
  if (state.message_history?.key !== key || !base?.has_earlier || !base.messages.length) return null;
  const before = base.messages[0].id;
  if (earlier_prefetch?.key === key && earlier_prefetch.before === before) return earlier_prefetch.raw;
  const raw = request_json(latest_batch_path(room_id, before, MESSAGE_EARLIER_BATCH));
  const job = { key, before, batch: null, raw };
  earlier_prefetch = job;
  raw.then(batch => {
    if (earlier_prefetch === job) job.batch = batch;
  }, () => {
    if (earlier_prefetch === job) earlier_prefetch = null;
  });
  return raw;
}

/** Load one older batch for the active unfiltered transcript. Concurrent requests share the same page. */
function load_earlier_messages(options = {}) {
  const room_id = state.room?.id;
  if (!room_id || state.query) return Promise.resolve(false);
  const key = message_history_key(room_id);
  if (earlier_read?.key === key) return earlier_read.promise;
  const base = message_history_for(key);
  if (state.message_history?.key !== key || !base?.has_earlier) return Promise.resolve(false);
  const before = base.messages[0].id;
  const prefetched = earlier_prefetch?.key === key && earlier_prefetch.before === before ? earlier_prefetch : null;
  if (prefetched?.batch) {
    earlier_prefetch = null;
    const applied = apply_earlier_batch(room_id, key, prefetched.batch);
    publish_view();
    schedule_earlier_prefetch(room_id);
    return Promise.resolve(applied);
  }
  const batch_size = options?.bulk ? MESSAGE_HISTORY_BATCH : MESSAGE_EARLIER_BATCH;
  const request = prefetched ? (earlier_prefetch = null, prefetched.raw) : request_json(latest_batch_path(room_id, before, batch_size));
  const job = { key };
  earlier_read = job;
  job.promise = request.then(batch => {
    if (earlier_read !== job || state.room?.id !== room_id || state.query) return false;
    const applied = apply_earlier_batch(room_id, key, batch);
    if (applied) schedule_earlier_prefetch(room_id);
    return applied;
  }, error => {
    if (earlier_read !== job || state.room?.id !== room_id || state.query) return false;
    throw error;
  }).finally(() => {
    if (earlier_read === job) { earlier_read = null; publish_view(); }
  });
  publish_view();
  return job.promise;
}

/** Verify an unloaded target belongs to this room before fetching earlier pages. */
async function load_messages_until(message_id, wanted = () => true) {
  const room_id = state.room?.id;
  const key = message_history_key(room_id);
  const current = () => state.room?.id === room_id && !state.query && state.message_history?.key === key && wanted();
  const id = Number(message_id);
  if (!room_id || !Number.isSafeInteger(id) || id <= 0 || !current()) return false;
  const loaded = () => state.message_history.messages.some(message => message.id === id);
  const needs_page = () => state.message_history.has_earlier && state.message_history.messages[0].id > id;
  if (!needs_page()) return loaded();
  try {
    await request_json(`/api/rooms/${encodeURIComponent(room_id)}/messages/${id}?withdrawn=include&limit=1`);
  } catch (error) {
    if (!current() || error.status === 404) return false;
    throw error;
  }
  while (current() && needs_page()) {
    if (!await load_earlier_messages({ bulk: true })) break;
  }
  return current() && loaded();
}

/** An explicit source filter needs every candidate, without looking up a synthetic jump target. */
async function load_source_filter_history(authors) {
  while (state.authors === authors && await load_earlier_messages({ bulk: true })) { /* Keep reading while this filter is selected. */ }
}

/** Changing the search term relinquishes any in-flight prepend from the previous transcript. */
function set_message_query(query, options = null) {
  const query_options = query && options ? { case: Boolean(options.case), word: Boolean(options.word), regex: Boolean(options.regex) } : null;
  if (state.query !== query || JSON.stringify(state.query_options) !== JSON.stringify(query_options)) reset_earlier_reads();
  state.query = query;
  state.query_options = query_options;
}

/** A historical message is retractable only if its request history is known. */
function can_retract_message(message, room) {
  const requests = room?.free?.requests;
  if (!Array.isArray(requests)) return false;
  // The actual latest message can also take the stop-and-rewind path; a filtered tail is not the latest.
  if (message.id === room.latest_id) return true;
  if (requests.some(request => request.message_id === message.id && ["delivering", "completed", "failed"].includes(request.status))) return false;
  if (requests.length < RECENT_REQUEST_LIMIT) return true;
  // Requests are newest by ID, with older live requests optionally included. An omitted request may share
  // the cutoff second, so absence is evidence only for a message strictly newer than that second.
  return Math.floor(Date.parse(message.created_at) / 1000) > requests[RECENT_REQUEST_LIMIT - 1].created_at;
}

/** The unfiltered transcript cached for a room, shaped like a loaded history, or null. */
function cached_message_history(room_id) {
  return message_history_for(message_history_key(room_id));
}

/** A known empty transcript can render immediately while the first read checks for new messages. */
function seed_empty_history(room) {
  if (room?.message_count === 0 && !cached_message_history(room.id)) {
    return cache_message_history(message_history_key(room.id), { messages: [] });
  }
  return null;
}

/** Publish room details and history together, independently of the directory read. */
async function refresh_room_content(room_id, version, versions, quiet_history = false) {
  const current = () => version === state.refresh_version && state.room?.id === room_id;
  const traces = [];
  const start_trace = ROOM_TIMING_ENABLED ? route => {
    const start = performance.now();
    const trace = { id: null, route, start, done: false, log(status, elapsed = performance.now() - this.start) {
      console.debug("room-read", { request_id: this.id, route, status, bytes: this.bytes ?? null, elapsed_ms: Math.round(elapsed) });
    }, received() { this.ready = true; this.log("received", this.received_at && this.received_at - this.start); } };
    traces.push(trace);
    return trace;
  } : null;
  const finish_traces = (status, route) => {
    for (const trace of traces) {
      if (trace.done || (route && trace.route !== route) || (status === "published" && !trace.ready)) continue;
      trace.done = true;
      trace.log(status);
    }
  };
  const confirmed_members = [...member_changes].filter(item => item.room_id === room_id && item.done);
  const receipts = [...recipient_previews.values()].filter(item => item.room_id === room_id);
  const trace = start_trace?.("room");
  const room_read = request_json(`/api/rooms/${room_id}`, undefined, undefined, trace).then(room => { trace?.received(); return room; });
  const history_key = message_history_key(room_id, state.query);
  const history_read = state.tab === "discussion" ? read_message_history(room_id, state.query, current, start_trace) : null;
  // Only a transcript not yet read shows the loading state; re-reading an empty room keeps its empty view.
  if (history_read && !state.messages.length && state.message_history?.key !== history_key) { state.messages_loading = true; publish_view(); }
  try {
    const [details, transcript] = await Promise.allSettled([room_read, history_read]);
    if (!current()) { finish_traces(state.room?.id === room_id ? "discarded:superseded" : "discarded:room-changed"); return; }
    if (details.status === "fulfilled") {
      apply_room_read(details.value, versions, confirmed_members, receipts);
      load_room_models();
    } else if (!state.room?.experts) throw details.reason;
    if (transcript.value) render_messages(message_history_for(history_key) || transcript.value);
    if (details.status === "rejected") throw details.reason;
    if (transcript.status === "rejected") throw transcript.reason;
    publish_view();
    if (transcript.value) schedule_earlier_prefetch(room_id);
    finish_traces("published");
  } catch (error) {
    finish_traces("discarded:read-failed");
    // With the room's messages already on screen a failed re-read changes nothing there: the connection status says it,
    // and reconnecting reads again by itself. Only a room with nothing to show tells why in its place (2026-11-17: a
    // relay blip put a full-width error under the cards every few minutes).
    if (current()) {
      state.messages_loading = false;
      if (!quiet_history) {
        if (!state.messages.length) state.messages_failure = error.message;
        else set_connection(false);
      }
      publish_view();
    }
    throw error;
  }
}

/** Apply room details, retaining optimistic member changes until the site confirms them. */
function apply_room_read(room, versions, confirmed_members, receipts) {
  cache_room_entry(room_views, room.id, room);
  for (const item of confirmed_members) {
    const still_present = ["remove", "revoke"].includes(item.action) && room.members?.some(member => member.id === item.member_id);
    item.debug?.(still_present ? "overlay-retained" : "snapshot-confirmed");
    if (!still_present) member_changes.delete(item);
  }
  state.room = merge_room_folder(room, versions.folder, versions.archive, versions.directory);
  for (const [key, copy] of member_copies) {
    if (copy.room_id === room.id && copy.done && room.members?.some(member => member.id === copy.member.id)) {
      const models = state.launch.room_models;
      if (copy.profile && models?.room_id === room.id && !models.participants?.[copy.member.name]) {
        (models.participants ||= {})[copy.member.name] = { ...copy.profile };
      }
      member_copies.delete(key);
      mark_launch_changed();
    }
  }
  for (const item of receipts) recipient_previews.delete(item.message.id);
  render_room();
}

/** Read only the open room. A directory revision must be known before a content read to certify that revision. */
async function refresh_current_snapshot(room_id, version, versions, { quiet_history, revision, check_revision }) {
  if (state.room?.id !== room_id || state.refresh_version !== version) return;
  const tab = state.tab, query = message_history_key(room_id, state.query);
  const previous = live_updates.snapshot;
  const unchanged = check_revision && Number.isSafeInteger(revision) && previous?.version === version - 1
    && previous.room_id === room_id && previous.revision === revision && previous.tab === tab && previous.query === query;
  if (!unchanged) await refresh_room_content(room_id, version, versions, quiet_history);
  if (state.room?.id === room_id && state.refresh_version === version && state.tab === tab
      && query === message_history_key(room_id, state.query)) {
    if (!unchanged) live_updates.refreshed_at = Date.now();
    live_updates.snapshot = { room_id, version, revision, tab, query };
  }
}

/** Refresh a room with version guards so slower requests cannot change the active view. */
async function refresh_room({ room: read_room = true, quiet_history = false, check_revision = false } = {}) {
  if (state.dragged_room) return;
  const rooms_read_seq = state.rooms_read_seq = (state.rooms_read_seq || 0) + 1;
  if (computer_rooms_only() && !state.remote_rooms) {
    state.rooms = [];
    set_folder_directory({});
    render_rooms();
    set_connection(true);
    return;
  }
  const version = read_room ? ++state.refresh_version : state.refresh_version;
  const folder_version = state.folder_version;
  const archive_version = state.archive_version;
  const directory_version = state.directory_version;
  const room_id = state.room?.id;
  // Opening a room reads content in parallel. Live notifications can wait for the directory already being read.
  const links_at_read = new Map(saved_share_links);
  const directory_read = request_json("/api/rooms");
  // A room being destroyed is gone from the website; its open conversation stays as it was until it dissolves.
  const reading = state.room && read_room && !state.destroying.has(room_id) ? room_id : null;
  const versions = { folder: folder_version, archive: archive_version, directory: directory_version };
  const read_content = revision => refresh_current_snapshot(room_id, version, versions, { quiet_history, revision, check_revision });
  const content_read = !reading ? null : check_revision
    ? directory_read.then(directory => read_content(directory.rooms.find(room => room.id === room_id)?.revision), () => read_content())
    : read_content(state.rooms.find(room => room.id === room_id)?.revision);
  // A room removed meanwhile answers 404; the directory decides what is shown, so such answers may go unread.
  content_read?.catch(() => {});
  const directory = await directory_read;
  if (rooms_read_seq === state.rooms_read_seq) {
    state.attachment_limit_mib = directory.attachment_limit_mib || 20; // Older sites enforce 20 MiB.
    state.object_storage = directory.object_storage_enabled === true;
    // 0 keeps files until someone deletes them; an older site without the field set no threshold below the limit.
    state.object_retention_days = Number.isInteger(directory.object_storage_retention_days) ? directory.object_storage_retention_days : 0;
    state.object_threshold_mib = Number(directory.object_storage_threshold_mib) || state.attachment_limit_mib;
    announce_idle_rooms(directory.rooms);
    if (!state.directory_pending.size && directory_version === state.directory_version) {
      const previous = state.rooms;
      state.rooms = with_destroying(directory.rooms.map((room) => ({ ...merge_room_folder(room, folder_version, archive_version, directory_version), _read_seq: rooms_read_seq })));
      confirm_share_directory(directory.rooms, links_at_read);
      if (directory.destructions) announce_auto_destroyed(previous, state.rooms, directory.destructions);
      set_folder_directory(directory);
    }
    if (directory.destructions) state.destructions = directory.destructions;
    // Account quotas this site keeps, shared by every room: the new-room cards show them for each software.
    if (directory.quotas) state.quotas = directory.quotas;
    // A directory read started before the last save receipt cannot replace the confirmed selection.
    if ("quota_pins" in directory && rooms_read_seq > quota_pins_saved_at) state.quota_pins = directory.quota_pins;
    if ("quota_plans" in directory) {
      state.can_set_quota_plan = directory.quota_plans != null;
      set_quota_plans(directory.quota_plans, rooms_read_seq);
    }
    settle_destructions();
    warn_expiring_rooms();
    render_rooms();
    publish_view();
    if (directory.last_room !== undefined && !state.room) state.last_room = directory.last_room;
    // A room being destroyed leaves on its own once it has dissolved; a refresh meanwhile does not switch away under it.
    if (state.room && !state.rooms.some((item) => item.id === state.room.id) && !state.destroying.has(state.room.id)) return select_room(visible_rooms()[0]?.id);
    if (!state.room || !read_room) {
      if (!state.room && !state.welcome) {
        const room_id = opening_room();
        if (room_id) return select_room(room_id);
      }
      render_rooms();
      set_connection(true);
      return;
    }
  } else if (!reading) {
    return;
  }
  if (!reading || version !== state.refresh_version) return;
  await content_read;
  if (version !== state.refresh_version || state.room?.id !== room_id) return;
  render_rooms();
  if (!state.connected || state.reconnecting) set_connection(true);
}

/** Select a room and reset room-specific draft and filter state. */
// The room last opened in this browser, reopened on the next visit instead of the first in the list.
const LAST_ROOM_KEY = "ai-codiscuss-last-room";

/**
 * The room to open when none is chosen: the address's room, else the one last opened on any device (kept by the
 * computer's website), else the one last opened in this browser, else the first listed.
 */
const experience_notification_link = new URLSearchParams(location.search).get("page") === "experience";
let moss_notification_link = new URLSearchParams(location.search).get("moss");

function opening_room() {
  // Any of MOSS's windows (主理人, 私聊, a group): reloading one stays in it (§12.2).
  if (state.rooms.some(room => room.id === moss_notification_link && room.system_kind?.startsWith("steward"))) {
    const room_id = moss_notification_link;
    moss_notification_link = null;
    return room_id;
  }
  let last = null;
  try { last = localStorage.getItem(LAST_ROOM_KEY); } catch { /* Storage may be unavailable. */ }
  const wanted = [new URLSearchParams(location.search).get("room"), state.last_room, last]
    .find((id) => id && state.rooms.some((room) => room.id === id && !room.system_kind));
  return wanted || visible_rooms()[0]?.id;
}

/** Tell the computer's website which room was opened, so another device opens it next; failures change nothing. */
function remember_room(room_id) {
  if (state.room?.system_kind) return;
  try { localStorage.setItem(LAST_ROOM_KEY, room_id); } catch { /* Keep working without remembering. */ }
  if (state.last_room === room_id || (computer_rooms_only() && !state.remote_rooms)) return;
  state.last_room = room_id;
  request_json("/api/rooms/last", { room_id }).catch(() => {});
}

// A hosted account's sign-in that ran out sends the page to the entry's sign-in; the open room's unsent text waits in
// this tab's storage and comes back when the room opens again (#5696).
const LOGIN_DRAFT_KEY = "discuss-login-draft";
function keep_draft_for_login() {
  const text = element("message-input")?.value || "";
  if (!state.room?.id || !text.trim()) return;
  try { sessionStorage.setItem(LOGIN_DRAFT_KEY, JSON.stringify({ room: state.room.id, text })); } catch { /* Storage may be unavailable. */ }
}
function take_draft_after_login(room_id) {
  let kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(LOGIN_DRAFT_KEY) || "null"); } catch { kept = null; }
  if (!kept || kept.room !== room_id) return;
  try { sessionStorage.removeItem(LOGIN_DRAFT_KEY); } catch { /* Nothing to clear. */ }
  if (!element("message-input").value) element("message-input").value = kept.text;
}

// Each room keeps its unsent composer (text, files, reply) while another room is open, until this page closes.
const room_composer_drafts = new Map();

/** Keep the open room's unsent text, files, reply and stashed drafts aside; true when there was something to keep. */
function keep_room_composer() {
  const room_id = state.room?.id;
  if (!room_id) return false;
  const text = element("message-input").value;
  const reply = state.reply_to ? { id: state.reply_to, label: element("reply-label").textContent } : null;
  if (!text.trim() && !state.attachment_drafts.length && !reply && !state.stashed_drafts.length) { room_composer_drafts.delete(room_id); return false; }
  room_composer_drafts.set(room_id, { text, drafts: state.attachment_drafts, reply, stashed: state.stashed_drafts });
  state.attachment_drafts = [];
  state.stashed_drafts = [];
  return true;
}

/** Put back what the room had in its composer when it was left. */
function restore_room_composer(room_id) {
  const kept = room_id && room_composer_drafts.get(room_id);
  if (!kept) return;
  room_composer_drafts.delete(room_id);
  state.stashed_drafts = kept.stashed || [];
  fill_composer(kept.text, kept.drafts, kept.reply);
}

async function select_room(room_id) {
  if (room_id) { state.welcome = false; state.welcome_folder = null; }
  keep_room_composer();
  state.navigation_version++;
  state.refresh_version++;
  const listed = state.rooms.find((room) => room.id === room_id);
  // A room opened before is shown as last read, with the directory's newer title, folder and archive state, until the site answers.
  const cached = listed && room_views.get(room_id);
  const leaving = state.launch.room_models;
  if (leaving?.participants && leaving.room_id === state.room?.id) {
    const incomplete = leaving.loading || Object.values(leaving.participants).some(profile => profile.defaults_pending);
    cache_room_entry(recent_room_models, leaving.room_id, { ...leaving, loading: false, revision: incomplete ? "" : leaving.revision });
  }
  state.room = cached ? { ...cached, ...listed } : listed;
  state.upload_status = "";
  state.sending_preview = null;
  state.page = 1;
  state.query = "";
  state.query_options = null;
  state.mention_only = false;
  state.host_only = false;
  state.authors = [];
  state.card_kinds = [];
  state.context_dirty = false;
  state.topic_dirty = false;
  state.context_edit_version++;
  state.topic_edit_version++;
  clear_attachment_drafts();
  for (const stashed of state.stashed_drafts) release_files(stashed.drafts);
  state.stashed_drafts = [];
  state.launch.repair = null;
  state.launch.room_models = listed && recent_room_models.get(room_id) || null;
  state.launch.project_workflows = state.launch.room_models?.project_workflows || [];
  state.launch.project_roots = state.launch.room_models?.project_roots || [];
  if (state.launch.room_models && Date.now() - (state.launch.room_models.read_at || 0) >= ROOM_MODELS_FRESH_MS) {
    state.launch.room_models.revision = "";
    mark_launch_changed();
  }
  state.messages = [];
  state.message_history = null;
  reset_earlier_reads();
  state.history_cards = null;
  element("message-input").value = "";
  element("search-input").value = "";
  element("mention-filter").setAttribute("aria-pressed", "false");
  cancel_reply();
  restore_room_composer(state.room?.id);
  if (state.room) take_draft_after_login(state.room.id);
  select_tab("discussion", { refresh: false });
  // A share page is one file or one fixed address: its location and this browser's last room stay as they are.
  if (!SHARE) history.replaceState(null, "", state.room
    ? `/?${state.room.system_kind?.startsWith("steward") ? "moss" : "room"}=${encodeURIComponent(room_id)}` : "/");
  if (state.room && !SHARE) remember_room(room_id);
  if (state.room) state.archive_view = Boolean(state.room.archived);
  else {
    element("host-brief-panel").hidden = true;
    element("room-title").textContent = t('让讨论开始');
    element("room-subtitle").textContent = t('创建一个房间，从一句话开始。');
    element("room-goal").textContent = t('进入房间后查看本次议题。');
    element("message-count").textContent = "0";
    element("latest-id").textContent = "#0";
  }
  const cached_history = state.room && (cached_message_history(room_id) || seed_empty_history(state.room));
  state.messages_loading = Boolean(state.room) && !cached_history;
  state.messages_failure = "";
  render_rooms();
  if (cached) render_room();
  if (preloaded_room_models.has(room_id)) load_room_models();
  if (cached_history) { render_messages(cached_history); schedule_earlier_prefetch(room_id); }
  publish_view();
  const reading = state.opening = refresh_room({ quiet_history: Boolean(cached_history) });
  try { await reading; }
  catch (error) {
    if (!cached_history) {
      if (state.room?.id === room_id && !state.messages.length) state.messages_failure = error.message;
      throw error;
    }
  }
  finally {
    const opened = state.opening === reading;
    if (opened) state.opening = null;
    if (state.messages_loading && state.room?.id === room_id) state.messages_loading = false;
    // A cached room shows at once while this read is still out; the page waits for it (`opening`) before locating a newer message.
    if (opened && state.room?.id === room_id) publish_view();
  }
}

/** Switch between history, manually maintained state, and participation guidance; `refresh: false` when the caller reads the room itself. */
function select_tab(tab_name, { refresh = true } = {}) {
  state.navigation_version++;
  state.tab = tab_name;
  document.querySelectorAll("[data-tab]").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.tab === tab_name);
    tab.setAttribute("aria-selected", String(tab.dataset.tab === tab_name));
  });
  document.querySelectorAll("[data-panel]").forEach((panel) => { panel.hidden = panel.dataset.panel !== tab_name; });
  if (tab_name === "discussion" && refresh) run_action(refresh_room);
  publish_view();
}

/** Clear the active reply without changing the text draft. */
function cancel_reply() {
  state.reply_to = null;
  element("reply-preview").hidden = true;
}

/** Read and validate the current composer before any upload starts. */
function message_payload(recipient) {
  const text = element("message-input").value.trim();
  if ([...text].length > MAX_MESSAGE_LENGTH) throw new Error(t('留言最多 {value1} 字，原文已保留，请调整后提交', { value1: MAX_MESSAGE_LENGTH }));
  // The owner always speaks as the user; naming members is the server's job.
  const members = state.room.free?.members || [];
  const payload = { author: "用户", text, reply_to: state.reply_to, kind: "chat", submitted_by: "用户" };
  const active = members.filter(member => member.status === "active" && (member.access !== "manual" || member.registered_at)
    && (member.access !== "external" || member.external?.claimed_at !== 0)).map(member => member.name);
  // Members are named by the nickname shown on screen (or their name); the request carries the member name.
  const named_here = mentioned_members(text, active);
  const mentioned_member = name => named_here.has(name);
  const session = state.room.session;
  const session_live = session && ["active", "paused"].includes(session.status);
  if (recipient) {
    payload.to = [recipient];
    if (!session_live) payload.queue = true;
    return payload;
  }
  if (session_live) {
    const direct = active.filter(mentioned_member);
    if (direct.length) payload.to = direct;
    return payload;
  }
  // @mentions outside code name members (@全体成员 or @all names them all, answering at once or in turn as smart scheduling decides;
  // @全体依次 or @all-seq has them answer one after another, the host first); without any, the server gives the message to the only member or the host.
  const sequential = mentioned(text, "全体依次") || mentioned(text, "all-seq");
  const everyone = !sequential && (mentioned(text, "全体成员") || mentioned(text, "all"));
  const named = sequential || everyone ? active : active.filter(mentioned_member);
  if (named.length) payload.to = named;
  if (sequential && named.length) payload.sequential = true;
  if (everyone && named.length) payload.order = "auto";
  // The site queues the message while members still work (or earlier ones wait) and posts it once the room is idle.
  payload.queue = true;
  return payload;
}

/**
 * How a member may be @named: by the nickname shown on screen, and always by its member name. A nickname shared with
 * another member (or equal to another member's name) is ambiguous and is not used, so the member name stays the only way.
 */
function mention_handles(name, names) {
  const nickname = display_name(name);
  const taken = names.filter(other => other !== name).flatMap(other => [other, display_name(other)]);
  return nickname && nickname !== name && !taken.includes(nickname) ? [nickname, name] : [name];
}

/**
 * What renders as a mention: the user, each member by the handle @ offers for it, and the group mentions the send path
 * recognises (@全体成员 / @all, @全体依次 / @all-seq); a member ID with a nickname stays plain text.
 */
function mention_highlights() {
  const names = (state.room?.members || []).map(member => member.name);
  return ["用户", display_name("用户"), "全体成员", "all", "全体依次", "all-seq", ...names.map(name => mention_handles(name, names)[0])];
}

/** Render room text with the open room's mentions marked and `#123` message references clickable. */
function render_room_markdown(text, options = {}) {
  return window.discuss_markdown.render_markdown(text, mention_highlights(), { message_refs: true, ...options, local_file_links: !SHARE && options.local_file_links === true });
}

// The composer's file cards go out as a paragraph "引用文件：`a`、`b`" (ChannelDiscussion.vue file_refs_line), written in
// the sender's language; it shows as one chip per file, which opens in the file preview (not on a share page).
const FILE_REFERENCE_LINE = /<p>(?:引用文件：|File references: )((?:<code>[^<]+<\/code>(?:、|, )?)+)<\/p>/g;
function file_reference_chips(html) {
  return html.replace(FILE_REFERENCE_LINE, (match, codes) => {
    const chips = [...codes.matchAll(/<code>([^<]+)<\/code>/g)].map(([, escaped]) => {
      const path = escaped.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      const folder = path.endsWith("/");
      const parts = path.replace(/\/$/, "").split(/[\\/]/);
      const name = parts.pop() + (folder ? "/" : "");
      const parent = parts.length ? parts.join("/") : "";
      const inner = `<span class="file-ref-name">${escape_html(name)}</span>${parent ? `<span class="file-ref-dir">${escape_html(parent)}</span>` : ""}`;
      return SHARE || folder ? `<span class="file-ref-chip" title="${escape_html(path)}">${inner}</span>`
        : `<button type="button" class="file-ref-chip" data-project-file="${escape_html(path)}" title="${escape_html(path)}">${inner}</button>`;
    });
    return `<p class="file-ref-line"><span class="file-ref-label">${escape_html(t("引用文件"))}</span>${chips.join("")}</p>`;
  });
}

/** Render a member's visual fences as numbered slots, keeping raw HTML out of the parent document. */
function render_message_body(message) {
  const visual_blocks = [];
  const visual_label = message.author !== "用户" && message.kind !== "receipt" || SHARE ? t('交互式可视化') : "";
  const inlined = new Set();
  // A linked room's host message went to the host this room had when it was posted; it reads as naming them.
  const text = message.relay_to ? `@${mention_handles(message.relay_to, (state.room?.members || []).map(member => member.name))[0]} ${message.text}` : message.text;
  const rendered_text = file_reference_chips(link_attachment_placeholders(render_room_markdown(text,
    { visual_label, visual_blocks: SHARE ? undefined : visual_blocks, local_file_links: true }), message.attachments, inlined));
  return { rendered_text, visual_blocks, inline_images: [...inlined] };
}

/**
 * The members a text @names, longest handle first: once "@Claude评审" names one member, the shorter "@Claude" inside it
 * does not also name another (Chinese nicknames have no space after them).
 */
function mentioned_members(text, names) {
  let prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").replace(/^>.*$/gm, "");
  const handles = names.flatMap(name => mention_handles(name, names).map(handle => ({ name, handle })))
    .sort((left, right) => right.handle.length - left.handle.length);
  const found = new Set();
  for (const { name, handle } of handles) {
    const pattern = new RegExp(`(^|[\\s(（，,。；;：:、])@${handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gu");
    prose = prose.replace(pattern, (match, lead) => { found.add(name); return lead + " ".repeat(match.length - lead.length); });
  }
  return found;
}

/** Whether plain text (not code or quotes) names a member with @, so a typed mention selects it. */
function mentioned(text, name) {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").replace(/^>.*$/gm, "");
  return new RegExp(`(^|[\\s(（，,。；;：:、])@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "u").test(prose);
}

/** Clear this room's text, project and roster, then restore the user's last reusable choices. */
function reset_create_form(folder = null) {
  create_form_epoch++;
  create_form_edited = false;
  create_template_folder = folder;
  restore_create_defaults();
  return refresh_create_preferences();
}

/** Refill an untouched form from the current library and remembered choices. */
function restore_create_defaults() {
  active_room_template_id = "";
  state.create_model_specialist = "";
  state.create_workflow = null;
  element("room-form").reset();
  render_expert_inputs("new-expert-modes", default_experts());
  render_host_options("new-room-host", [], "");
  state.launch.workspace = folder_workspace(create_template_folder);
  state.create_goal = null;
  state.launch.profiles = JSON.parse(JSON.stringify(state.launch.saved_profiles || {}));
  Object.values(state.launch.profiles).forEach(fill_api_key);
  state.create_relay_rounds = state.launch.create_preferences?.relay_rounds ?? 0;
  if (!apply_room_template(room_template_view().default_id, { automatic: true })) apply_create_preferences();
  publish_view();
}

/** A room created in a folder starts in the folder's project paths: the first is its main directory, the rest its other
 * directories. Only the local service resolves paths, so a device reaching its computer through the queued relay starts empty. */
function folder_workspace(folder) {
  const [cwd, ...extra_directories] = folder?.directories || [];
  if (!cwd || !state.launch.available) return {};
  return extra_directories.length ? { cwd, extra_directories } : { cwd };
}

/** Restore choices without touching the new room's title, project, members, host or goal text. */
function apply_create_preferences(preferences = {}) {
  const scheduler = preferences.scheduler;
  const base_url = state.launch.scheduler_providers?.[scheduler?.provider]?.base_url;
  state.launch.scheduler = scheduler ? { ...scheduler, api_key_ref: state.launch.api_keys?.[base_url] || "" }
    : { enabled: false, provider: "", model: "", api_key_ref: "" };
  state.named_followup = preferences.named_followup ?? false;
  state.create_discussion = preferences.drive === "discussion";
  state.create_goal = preferences.drive === "goal" ? { objective: state.create_goal?.objective || "",
    max_continues: preferences.goal_max_continues ?? 0, max_minutes: preferences.goal_max_minutes ?? 0,
    idle_seconds: preferences.goal_idle_seconds ?? GOAL_IDLE_SECONDS } : null;
  state.create_chain_rounds = preferences.chain_rounds ?? DEFAULT_CHAIN_ROUNDS;
  state.create_host_strategy = typeof preferences.host_strategy === "string" ? preferences.host_strategy : "";
  state.create_host_workflows = preferences.host_workflows ?? false;
  state.create_host_permissions = preferences.host_permissions ?? null;
  state.create_api_max_requests = preferences.api_max_requests ?? DEFAULT_API_MAX_REQUESTS;
  state.create_image_generation = preferences.image_generation ?? false;
  state.create_image_mode = preferences.image_mode || "api";
  state.create_video_generation = Boolean(preferences.video_generation);
  state.create_model_generation = Boolean(preferences.model_generation);
  for (const field of ["max_rounds", "max_minutes"]) {
    const control = element(`new-room-limit-${field}`);
    if (control) control.value = String(preferences[field] ?? 0);
  }
}

/** Remember only changed preference fields; cancellation of the form does not undo these choices. */
function write_create_preferences(patch, { persisted = false } = {}) {
  const current = state.launch.create_preferences || {};
  const changed = Object.fromEntries(Object.entries(patch).filter(([field, value]) => JSON.stringify(current[field]) !== JSON.stringify(value)));
  if (!Object.keys(changed).length) return;
  state.launch.create_preferences = { ...current, ...changed };
  if (!persisted) create_preferences_pending = { ...create_preferences_pending, ...changed };
  create_preferences_version++;
  flush_create_preferences();
  publish_view();
}

function write_form_preferences() {
  create_form_edited = true;
  publish_view();
}

/** Serialize preference patches so a slower earlier save cannot overwrite the latest operation. */
function flush_create_preferences() {
  if (create_preferences_saving) return create_preferences_saving;
  if (!state.launch.available || !Object.keys(create_preferences_pending).length) return Promise.resolve();
  const patch = create_preferences_pending;
  create_preferences_pending = {};
  create_preferences_saving = local_launch_request("settings", { create_preferences: patch }).catch(error => {
    create_preferences_pending = { ...patch, ...create_preferences_pending };
    notify("error", t('建房偏好未保存：{value1}', { value1: error.message }));
    return false;
  }).then(result => {
    create_preferences_saving = null;
    if (result !== false) return flush_create_preferences();
  });
  return create_preferences_saving;
}

/** Reopen with the paired computer's latest choices, keeping edits made while the read was in flight. */
async function refresh_create_preferences() {
  if (!state.launch.available) return;
  const version = create_preferences_version;
  const template_version = room_templates_version;
  const epoch = create_form_epoch;
  await flush_create_preferences();
  try {
    const settings = await local_launch_request("settings");
    if (epoch !== create_form_epoch) return;
    const template_changed = template_version === room_templates_version && read_room_template_settings(settings);
    for (const field of ["api_keys", "scheduler_providers", "workflows", "host_strategies"]) {
      if (settings[field] !== undefined && !(field === "host_strategies" && state.host_strategy_presets_pending)) state.launch[field] = settings[field];
    }
    if (version === create_preferences_version) state.launch.create_preferences = { ...settings.create_preferences, ...create_preferences_pending };
    if (!create_form_edited && (template_changed || !active_room_template_id)) restore_create_defaults();
    publish_view();
  } catch (error) { notify("error", t('建房偏好未读取：{value1}', { value1: error.message })); }
}

/** Cache the library from the same settings response as the rest of the creation form. */
function read_room_template_settings(settings) {
  if (!Array.isArray(settings.room_templates)) return false;
  state.launch.room_templates = settings.room_templates;
  state.launch.default_room_template_id = settings.default_room_template_id || "";
  return true;
}

/** Apply saved choices to the draft only. A template without directories leaves the workspace alone. */
function apply_room_template(id, { automatic = false } = {}) {
  const template = room_template_view().templates.find(item => item.id === id);
  if (!template) return false;
  const edited = create_form_edited || !automatic;
  active_room_template_id = id;
  const folder = folder_workspace(create_template_folder);
  if (folder.cwd) state.launch.workspace = folder;
  else if (template.include_directories) state.launch.workspace = { cwd: template.cwd || "", extra_directories: structuredClone(template.extra_directories || []) };
  state.launch.profiles = structuredClone(state.launch.saved_profiles || {});
  const roster = {};
  for (const member of template.members) {
    const { name, mode, preset_key: source, ...choice } = member;
    roster[name] = mode;
    delete preset_origins[name];
    delete label_drafts[name];
    delete description_drafts[name];
    if (mode !== "cli") continue;
    const platform = platform_of(name);
    if (!state.launch.profiles[platform]?.adapter) default_launch_entry(platform);
    const preset = source && [...expert_presets(), ...(state.launch.project_presets || [])].find(item => preset_key(item) === source);
    if (preset) apply_expert_preset(name, preset);
    const base = (preset ? state.launch.profiles[name] : state.launch.profiles[platform]) || {};
    const profile = { ...base, ...choice };
    for (const key of ["session_id", "source_thread_id", "cwd", "project_name", "project_id"]) delete profile[key];
    fill_api_key(profile);
    state.launch.profiles[name] = profile;
  }
  render_expert_inputs("new-expert-modes", roster);
  render_host_options("new-room-host", Object.keys(roster).filter(name => roster[name] === "cli"), template.host);
  apply_create_preferences(structuredClone(template));
  render_launch_settings();
  create_form_edited = edited;
  publish_view();
  return true;
}

/** Pick only reusable fields; the template API rejects surprising fields as well. */
function template_member(name, mode, profile, source) {
  const member = { name, mode };
  if (source) member.preset_key = source;
  for (const key of ["adapter", "model", "effort", "service_tier", "project_access"]) {
    if (typeof profile?.[key] === "string" && (profile[key] || ["model", "effort", "service_tier"].includes(key))
      && !(key === "project_access" && profile[key] === "own")) member[key] = profile[key];
  }
  return member;
}

function template_directories(workspace, include_directories) {
  const cwd = workspace?.cwd || "";
  const extras = include_directories && cwd ? normalized_extra_directories(workspace.extra_directories)
    .map(item => typeof item === "string" ? item : { path: item.path, access: item.access }) : [];
  return include_directories ? { include_directories: true, cwd, extra_directories: extras }
    : { include_directories: false };
}

function template_scheduler(choice) {
  return { enabled: Boolean(choice?.enabled ?? choice?.provider), provider: choice?.provider || "", model: choice?.model || "" };
}

function template_permissions(permissions) {
  return permissions ? { host_permissions: { items: [...permissions.items], room_limit: permissions.room_limit ?? 0 } } : {};
}

/** Synchronously capture the create form, without text, credentials, or session data. */
function capture_create_template_draft({ include_directories = false } = {}) {
  const experts = read_expert_inputs("new-expert-modes");
  const host = element("new-room-host").value;
  const goal = state.create_goal;
  return { members: Object.entries(experts).map(([name, mode]) => template_member(name, mode, mode === "cli" ? state.launch.profiles[name] : null, preset_key(preset_origins[name]))),
    host: experts[host] === "cli" ? host : "", ...template_directories(state.launch.workspace, include_directories),
    scheduler: template_scheduler(state.launch.scheduler), image_generation: Boolean(state.create_image_generation),
    image_mode: state.create_image_mode, video_generation: state.create_video_generation, model_generation: state.create_model_generation,
    drive: goal ? "goal" : state.create_discussion ? "discussion" : "free", ...read_limits("new-room"), named_followup: Boolean(state.named_followup),
    goal_max_continues: goal?.max_continues ?? 0, goal_max_minutes: goal?.max_minutes ?? 0, goal_idle_seconds: goal?.idle_seconds ?? GOAL_IDLE_SECONDS,
    host_workflows: Boolean(state.create_host_workflows), ...template_permissions(state.create_host_permissions),
    chain_rounds: state.create_chain_rounds, api_max_requests: state.create_api_max_requests,
    // The 主持策略 text only when there is one, so templates without it stay as they were.
    ...(String(state.create_host_strategy || "").trim() ? { host_strategy: String(state.create_host_strategy).trim() } : {}) };
}

/** Capture current room settings; when the room changes during a read, return no draft. */
async function capture_room_template_draft({ include_directories = false, room_id = "" } = {}) {
  const room = state.room;
  if (!room || (room_id && room_id !== room.id)) return null;
  const models = state.launch.room_models;
  const snapshot = models?.room_id === room.id && (models.participants || models.registered === false) ? models
    : state.launch.available ? await local_launch_request("room-models", { room_id: room.id, quick: true }) : null;
  if (!snapshot || snapshot.registered === false || state.room?.id !== room.id) return null;
  const current = state.room;
  const latest = shown_launch().room_models;
  const profiles = latest?.room_id === room.id ? latest.participants || snapshot.participants : snapshot.participants;
  const members = (current.free?.members || current.members || []).filter(item => item.status !== "removed" && ["runner", "manual"].includes(item.access))
    .map(item => template_member(item.name, item.access === "runner" ? "cli" : "manual", profiles?.[item.name]));
  const goal = current.goal_state?.goal;
  const drive = ["active", "paused"].includes(goal?.status) ? "goal"
    : ["active", "paused"].includes(current.session?.status) ? "discussion" : "free";
  // A 主持策略 save on its way counts as the room's text; templates keep the text only when there is one.
  const host_strategy = String(state.host_strategy_writes?.get(current.id)?.value ?? current.host_strategy ?? "").trim();
  return { members, host: members.some(item => item.name === current.host && item.mode === "cli") ? current.host : "",
    ...template_directories({ cwd: snapshot.project_directory, extra_directories: snapshot.extra_directory_entries || snapshot.extra_directories }, include_directories),
    scheduler: template_scheduler(snapshot.scheduler), image_generation: Boolean(snapshot.image_generation),
    image_mode: snapshot.image_mode || "api", video_generation: Boolean(snapshot.video_generation), model_generation: Boolean(snapshot.model_generation), drive,
    max_rounds: current.limits?.max_rounds ?? 0, max_minutes: current.limits?.max_minutes ?? 0, named_followup: Boolean(current.named_followup),
    goal_max_continues: goal?.max_continues ?? 0, goal_max_minutes: goal?.max_minutes ?? 0, goal_idle_seconds: goal?.idle_seconds ?? GOAL_IDLE_SECONDS,
    host_workflows: Boolean(snapshot.host_workflows), ...template_permissions(snapshot.host_permissions),
    chain_rounds: current.free?.max_rounds ?? DEFAULT_CHAIN_ROUNDS, api_max_requests: snapshot.api_max_requests ?? DEFAULT_API_MAX_REQUESTS,
    ...(host_strategy ? { host_strategy } : {}) };
}

/** Keep writes to the same template or default in order without blocking unrelated templates. */
function write_room_template(input) {
  const changes_default = input.set_default === true || ["set-default", "delete"].includes(input.action);
  const keys = [input.id && `template:${input.id}`, changes_default ? "default" : ""].filter(Boolean);
  const prior = keys.map(key => template_writes.get(key)).filter(Boolean);
  if (input.action !== "save" || (input.id && changes_default)) {
    template_overlays.add(input);
    mark_launch_changed();
    publish_view();
  }
  const pending = (async () => {
    try {
      await Promise.allSettled(prior);
      const result = await local_launch_request("templates", input);
      room_templates_version++;
      const id = result.template?.id || input.id;
      if (result.template) {
        const position = state.launch.room_templates.findIndex(item => item.id === id);
        state.launch.room_templates = position < 0 ? [...state.launch.room_templates, result.template]
          : state.launch.room_templates.map((item, index) => index === position ? result.template : item);
      } else if (input.action === "delete") {
        state.launch.room_templates = state.launch.room_templates.filter(item => item.id !== id);
        if (result.templates?.length === 1 && result.templates[0].id === "default" && !result.templates[0].updated_at
          && !state.launch.room_templates.some(item => item.id === "default")) state.launch.room_templates.unshift(result.templates[0]);
        if (active_room_template_id === id) active_room_template_id = "";
      }
      if (changes_default) state.launch.default_room_template_id = result.default_id;
      return result;
    } finally {
      if (template_overlays.delete(input)) mark_launch_changed();
      publish_view();
    }
  })();
  for (const key of keys) template_writes.set(key, pending);
  const clear = () => { for (const key of keys) if (template_writes.get(key) === pending) template_writes.delete(key); };
  pending.then(clear, clear);
  return pending;
}

/** Overlay only in-flight operations, so a refusal cannot undo another template's changes. */
function room_template_view() {
  const connected = state.launch.available || state.launch.remote;
  const restricted = Boolean(state.launch.remote || state.launch.projects_restricted);
  let templates = connected ? state.launch.room_templates : [], default_id = state.launch.default_room_template_id;
  const normalize = (guess_default = true) => {
    const empty = !templates.length;
    if (empty) templates = [{ id: "default", name: "默认", updated_at: "", members: [], host: "", include_directories: false }];
    if (!templates.some(item => item.id === default_id)) default_id = guess_default || empty ? templates[0].id : "";
  };
  normalize();
  for (const { action, id, name, set_default } of template_overlays) {
    if (action === "rename" && typeof name === "string") templates = templates.map(item => item.id === id ? { ...item, name: name.trim() } : item);
    else if (action === "delete") {
      templates = templates.filter(item => item.id !== id);
      // On restricted/remote clients the server promotes the first guard-eligible template; leave default pending until confirmed.
      normalize(!restricted);
    } else if ((action === "set-default" || (action === "save" && set_default === true)) && templates.some(item => item.id === id)) default_id = id;
  }
  return { templates, default_id };
}

const save_room_template = ({ id, name, template, set_default }) => write_room_template({ id, name, template, set_default, action: "save" });
const rename_room_template = (id, name) => write_room_template({ action: "rename", id, name });
const delete_room_template = id => write_room_template({ action: "delete", id });
const set_default_room_template = id => write_room_template({ action: "set-default", id });

/** Persist a member mutation before transmission and reuse its credential after an uncertain response. */
function prepare_member_request(room_id, operation, member, options = {}) {
  const key = MEMBER_PENDING_PREFIX + room_id + ":" + operation;
  const previous = localStorage.getItem(key);
  const record = previous ? JSON.parse(previous) : { key, member: { ...member, token: crypto.randomUUID() + crypto.randomUUID() }, options };
  localStorage.setItem(key, JSON.stringify(record));
  return record;
}

/** Keep a successful membership receipt and its private file together. */
function finish_member_request(room_id, token, record, result) {
  const members = result.free?.members || result.room?.members || result.members || [];
  save_room_credentials({ id: room_id, members }, token, [record.member]);
  localStorage.removeItem(record.key);
}

// A member description tells the scheduler and the host what this member is good at. A template per platform lives on
// the computer running the local service (this browser only without one); a draft typed on a card overrides it for the
// room being created or the member being invited.
const DESCRIPTION_TEMPLATE_PREFIX = "discuss-description-template:";
const description_drafts = {};
// A display label a card brings from a named preset; the room keeps it so screens show it instead of the instance name.
const label_drafts = {};
// The saved preset each card was added from, by card name: its "update preset" saves back to that preset.
const preset_origins = {};

/** Templates this browser kept before they moved to the local service, by platform. */
function browser_description_templates() {
  const templates = {};
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(DESCRIPTION_TEMPLATE_PREFIX)) templates[key.slice(DESCRIPTION_TEMPLATE_PREFIX.length)] = localStorage.getItem(key);
    }
  } catch { /* Unreadable storage holds no templates. */ }
  return templates;
}

/** This platform's saved description template, or "" when none. */
function description_template(name) {
  if (state.launch.available) return state.launch.description_templates[platform_of(name)] || "";
  return browser_description_templates()[platform_of(name)] || "";
}

/** Keep a platform's template; an empty text removes it. */
async function save_description_template(name, text) {
  const platform = platform_of(name);
  if (!state.launch.available) {
    const key = DESCRIPTION_TEMPLATE_PREFIX + platform;
    if (text.trim()) localStorage.setItem(key, text.trim()); else localStorage.removeItem(key);
    return publish_view();
  }
  const { [platform]: _, ...rest } = state.launch.description_templates;
  try { await save_presets({ description_templates: text.trim() ? { ...rest, [platform]: text.trim() } : rest }); }
  catch (error) { show_toast(t('默认描述未保存：{value1}', { value1: error.message }), true); }
}

/** Move templates this browser kept into the local service once, so every browser on this computer sees them. */
async function move_browser_description_templates() {
  const kept = browser_description_templates();
  if (!Object.keys(kept).length) return;
  try {
    await save_presets({ description_templates: { ...kept, ...state.launch.description_templates } });
    for (const platform of Object.keys(kept)) localStorage.removeItem(DESCRIPTION_TEMPLATE_PREFIX + platform);
  } catch (error) { console.warn("Moving description templates failed:", error.message); }
}

/** Composite key for a workflow across global and project scopes. */
function workflow_key(item) {
  if (!item) return "";
  return item.scope === "project" ? `project:${item.project_id || ""}:${item.id}` : `global:${item.id}`;
}

/** Composite key for an expert preset across global and project scopes. */
function preset_key(item) {
  if (!item) return "";
  return item.scope === "project" ? `project:${item.project_id || ""}:${item.name}` : `global:${item.name}`;
}

/** Merge a presets/workflows response back into local launch state and active room models when applicable. */
function apply_presets_result(result, context = {}) {
  if (!result || typeof result !== "object") return;
  const patch = {};
  if (Array.isArray(result.presets)) patch.presets = result.presets.map(item => ({ scope: "global", ...item }));
  if (result.description_templates) patch.description_templates = result.description_templates;
  if (Array.isArray(result.builtin_presets)) patch.builtin_presets = result.builtin_presets;
  if (Array.isArray(result.hidden_builtins)) patch.hidden_builtins = result.hidden_builtins;
  if (Array.isArray(result.skilled_presets)) patch.skilled_presets = result.skilled_presets;
  if (Array.isArray(result.skilled_project_presets)) patch.skilled_project_presets = result.skilled_project_presets;
  if (Array.isArray(result.project_presets)) {
    const project_list = result.project_presets.map(item => ({ scope: "project", ...item }));
    if (context.room_id && state.launch.room_models?.room_id === context.room_id) {
      mark_launch_changed();
      state.launch.room_models.project_experts = project_list;
      if (Array.isArray(result.project_roots)) state.launch.room_models.project_roots = result.project_roots;
    } else if (!context.room_id) {
      patch.project_presets = project_list;
      if (Array.isArray(result.project_roots)) patch.create_project_roots = result.project_roots;
    }
  } else if (!context.room_id && Array.isArray(result.project_roots)) {
    patch.create_project_roots = result.project_roots;
  }
  Object.assign(state.launch, patch);
  publish_view();
}

/** Load global + project presets for the given directory/project/room context. */
async function load_project_presets({ cwd = "", extra_directories = [], project_id = "", room_id = "" } = {}) {
  if (!state.launch.available) return null;
  const extras = (extra_directories || []).map(item => typeof item === "string" ? { path: item.trim() } : item).filter(item => item?.path);
  const payload = { action: "list", ...(room_id ? { room_id } : {}), ...(project_id ? { project_id } : {}),
    ...(cwd ? { cwd } : {}), ...(extras.length ? { extra_directories: extras } : {}) };
  const result = await local_launch_request("presets", payload);
  apply_presets_result(result, { room_id });
  return result;
}

/** Clear new-room project presets when the form's project directory is cleared. */
function clear_project_presets() {
  if (!state.launch.project_presets.length && !state.launch.create_project_roots.length) return;
  state.launch.project_presets = [];
  state.launch.create_project_roots = [];
  publish_view();
}

const MAX_PRESET_ORDER = 200;

/** Sort presets by the user's saved preset_order while preserving natural order for newly added ones. */
function sort_presets_by_order(list) {
  const order = state.launch.create_preferences?.preset_order || [];
  if (!order.length) return [...list];
  const rank = item => {
    const index = order.indexOf(preset_key(item));
    return index < 0 ? order.length : index;
  };
  return [...list].sort((first, second) => rank(first) - rank(second));
}

/** Save a dragged preset order (global or project keys), keeping presets from other rows in their relative order. */
function reorder_expert_presets(keys) {
  const unique = [...new Set((keys || []).filter(Boolean))];
  if (!unique.length) return;
  const saved = state.launch.create_preferences?.preset_order || [];
  write_create_preferences({ preset_order: [...unique, ...saved.filter(key => !unique.includes(key))].slice(0, MAX_PRESET_ORDER) });
}

/** Project presets for the active context: the room's project experts, or the create form's project presets. */
function project_presets(room_id = "") {
  if (room_id) {
    const models = state.launch.room_models?.room_id === room_id ? state.launch.room_models : null;
    return sort_presets_by_order(models?.project_experts || []);
  }
  return sort_presets_by_order(state.launch.project_presets || []);
}

/** Whether a preset (global or project) has its own skills directory. */
function preset_skilled(preset) {
  if (!preset) return false;
  if (Array.isArray(preset.skills) && preset.skills.length) return true;
  if (preset.scope === "project") {
    return (state.launch.skilled_project_presets || []).includes(preset_key(preset));
  }
  return (state.launch.skilled_presets || []).includes(preset.name);
}

/** Import an expert as a preset (`import_expert` in the local service) and keep the presets it leaves; the result says the rest. */
async function import_expert(input) {
  const result = await local_launch_request("workflows", { action: "import-expert", ...input });
  if (result.presets || result.project_presets) {
    apply_presets_result(result, { room_id: input?.room_id || "" });
  } else {
    await load_launch_settings();
  }
  if (input?.scope === "project") {
    if (input.room_id && state.room?.id === input.room_id) await reload_room_models().catch(() => {});
    else if (input.cwd || input.project_id) await load_project_presets({ cwd: input.cwd, extra_directories: input.extra_directories, project_id: input.project_id }).catch(() => {});
  }
  return result;
}

/**
 * Save a saved workflow's card as an expert preset (`overwrite` replaces one of its name; `replace_knowledge` replaces this
 * computer's skills of that expert, backed up) and keep the presets it returns. Returns the preset and what became of
 * its skills (`knowledge`: none, added, kept or replaced).
 */
async function save_card_preset(input) {
  const result = await local_launch_request("workflows", { action: "save-preset", ...input });
  apply_presets_result(result, { room_id: input?.room_id || "" });
  if (input?.target_scope === "project" && state.room?.id) await reload_room_models().catch(() => {});
  return { preset: result.preset, knowledge: result.knowledge };
}

/** Save the user's presets, default descriptions and/or deleted built-ins in the local service and keep its answer. */
async function save_presets(input, context = {}) {
  const result = await local_launch_request("presets", input);
  apply_presets_result(result, context);
  return result;
}

// Expert presets: a named instance with its description, prompt and project access, added in one click.
// The user's own preset replaces a built-in one of the same name.
/** Every global preset the add row offers: built-in ones first, then the user's, ordered by preset_order when set. */
function expert_presets() {
  const own = new Set(state.launch.presets.map(preset => preset.name));
  const list = [...state.launch.builtin_presets.filter(preset => !own.has(preset.name)), ...state.launch.presets]
    .map(preset => preset.scope ? preset : { scope: "global", ...preset });
  return sort_presets_by_order(list);
}

/** A free instance name from a base: Claude → Claude-2, Codex-review → Codex-review2. */
function unique_instance(base, taken) {
  if (!taken.has(base)) return base;
  let number = 2;
  while (taken.has(`${base}${base.includes("-") ? "" : "-"}${number}`)) number++;
  return `${base}${base.includes("-") ? "" : "-"}${number}`;
}

/** Start an instance's card from its platform's software settings plus the preset's choices. */
function apply_expert_preset(name, preset) {
  const { session_id, system_prompt, ...base } = state.launch.profiles[platform_of(name)] || {};
  const profile = { ...structuredClone(base), project_access: full_only_hint(base.adapter) ? "full" : preset.project_access || "read" };
  for (const field of ["model", "effort", "service_tier", "system_prompt"]) if (Object.hasOwn(preset, field)) profile[field] = preset[field];
  if (!preset._from_workflow && preset.scope === "project") {
    profile.preset_scope = "project";
    if (preset.project_id) profile.preset_project_id = preset.project_id;
  } else {
    if (preset._from_workflow) delete profile.preset_scope;
    else profile.preset_scope = "global";
    delete profile.preset_project_id;
  }
  state.launch.profiles = { ...state.launch.profiles, [name]: profile };
  description_drafts[name] = preset.description || "";
  // A second copy of a preset keeps the number its instance name got: 评审官 → 评审官2.
  if (preset.label) label_drafts[name] = preset.label + name.slice(preset.name.length);
  else delete label_drafts[name];
  // A workflow's card is built for that workflow alone and never updates a saved preset.
  const is_saved = !preset._from_workflow && (preset.scope === "project" || expert_presets().some(item => item.name === preset.name));
  if (is_saved) {
    preset_origins[name] = {
      name: preset.name,
      id: preset.id || "",
      scope: preset.scope || "global",
      project_id: preset.project_id || "",
      project_name: preset.project_name || "",
      readonly: Boolean(preset.readonly),
      skills: Array.isArray(preset.skills) ? [...preset.skills] : undefined,
    };
  } else delete preset_origins[name];
  publish_view();
}

/** The saved preset name a card was added from, or "" for a card of its own. */
function preset_origin(name) {
  const origin = preset_origins[name];
  return typeof origin === "string" ? origin : origin?.name || "";
}

/** Full origin metadata (`{ name, id, scope, project_id, project_name, readonly, skills }`) or null. */
function preset_origin_info(name) {
  const origin = preset_origins[name];
  if (!origin) return null;
  return typeof origin === "string" ? { name: origin, scope: "global", project_id: "", readonly: false } : origin;
}

/** Rename one card before the room or invitation is submitted; empty goes back to its default name. */
function write_label_draft(name, text) {
  if (editing_create_launch()) create_form_edited = true;
  const trimmed = String(text || "").trim();
  if (trimmed) label_drafts[name] = trimmed;
  else if (Object.hasOwn(label_drafts, name)) label_drafts[name] = "";
  publish_view();
}

/** The display name a card was given, empty when it shows its default. */
function label_draft(name) {
  return label_drafts[name] || "";
}

/** The name a draft card shows: its given label, else the platform's default. The open room's labels belong to
 * that room's members, not to a draft that happens to reuse one of their names. */
function member_label(name) {
  return label_drafts[name] || default_name(name);
}

/** The instance a preset of this platform is saved under for a free name: the name itself when it is already one, else platform-name. */
function preset_identity(name, label, pool = null) {
  const platform = platform_of(name), text = label.trim();
  // A name typed with the platform's nickname (Gemini-1) maps to the platform's ID (Antigravity-1).
  const nickname = default_name(platform);
  const own = nickname !== platform && text.startsWith(`${nickname}-`) ? platform + text.slice(nickname.length) : text;
  if (platform_of(own) === platform) return own;
  // An ID keeps only English letters, digits and underscores; a Chinese name becomes the label of a numbered ID.
  const suffix = text.replace(/[^0-9A-Za-z_]/g, "").slice(0, 16);
  if (suffix && suffix !== platform) return `${platform}-${suffix}`;
  const taken = new Set((pool || expert_presets()).map(preset => preset.name));
  let number = 1;
  while (taken.has(`${platform}-preset${number}`)) number++;
  return `${platform}-preset${number}`;
}

/** Add a preset to the new-room draft under a free name. */
function add_preset_instance(container_id, preset, value) {
  const name = unique_instance(preset.name, new Set(Object.keys(read_expert_inputs(container_id))));
  apply_expert_preset(name, preset);
  write_view_expert(container_id, name, value);
  return name;
}

/** Display name saved when updating a preset in place: honor edits, but drop the auto-numbered suffix of a second copy. */
function preset_saved_label(name, id, existing) {
  const saved = existing?.label || "";
  if (!Object.hasOwn(label_drafts, name)) return saved;
  const draft = label_drafts[name].trim();
  const suffix = name.startsWith(id) ? name.slice(id.length) : "";
  return saved && draft === saved + suffix ? saved : draft;
}

/** Save one card as a global or project preset, under a new display label or updating its own origin preset. */
async function save_expert_preset(name, label, options = {}) {
  const profile = state.launch.profiles[name] || {};
  const origin = preset_origin_info(name);
  const scope = options.scope || (label === undefined ? origin?.scope : "") || "global";
  const project_id = scope === "project" ? (options.project_id ?? (label === undefined ? origin?.project_id : "") ?? "") : "";
  const room_id = options.room_id || "";
  const cwd = scope === "project" ? (options.cwd || "") : "";
  const pool = scope === "project"
    ? (room_id ? project_presets(room_id) : state.launch.project_presets).filter(item => !project_id || item.project_id === project_id)
    : expert_presets();
  const id = label === undefined ? origin?.name || name : preset_identity(name, label, pool);
  const shown = label === undefined ? preset_saved_label(name, id, pool.find(item => item.name === id)) : label.trim();
  const preset = { name: id, ...shown && shown !== id ? { label: shown } : {}, description: description_draft(name).trim() };
  // Model and effort are always kept, "" meaning the software's own default, so a card added from the preset never
  // takes whatever the platform's card was last set to.
  for (const field of ["model", "effort", "service_tier"]) preset[field] = profile[field] || "";
  if (Object.hasOwn(profile, "system_prompt") && profile.system_prompt !== "") preset.system_prompt = profile.system_prompt;
  try {
    const payload = { action: "save", scope, ...(project_id ? { project_id } : {}), ...(room_id ? { room_id } : {}),
      ...(cwd ? { cwd } : {}), preset, overwrite: options.overwrite !== false };
    const result = await save_presets(payload, { room_id });
    const saved_list = scope === "project" ? (result?.project_presets || []) : (result?.presets || []);
    const saved = saved_list.find(item => item.name === id && (scope !== "project" || !project_id || item.project_id === project_id));
    preset_origins[name] = {
      name: saved?.name || id,
      id: saved?.id || origin?.id || "",
      scope,
      project_id: saved?.project_id || project_id,
      project_name: saved?.project_name || origin?.project_name || "",
      readonly: false,
      skills: saved?.skills || origin?.skills,
    };
    if (scope === "project") {
      profile.preset_scope = "project";
      if (preset_origins[name].project_id) profile.preset_project_id = preset_origins[name].project_id;
    } else {
      profile.preset_scope = "global";
      delete profile.preset_project_id;
    }
    if (scope === "project" && room_id && state.room?.id === room_id) await reload_room_models().catch(() => {});
    publish_view();
    show_toast(scope === "project" ? t('已存为项目预设「{value1}」', { value1: preset.label || id }) : t('已存为预设「{value1}」', { value1: preset.label || id }));
    return true;
  } catch (error) { show_toast(t('预设未保存：{value1}', { value1: error.message }), true); return false; }
}

/** Remove a global or project preset from the add row. Accepts a name string (global) or an options object. */
async function delete_expert_preset(target, options = {}) {
  const spec = typeof target === "string" ? { name: target, ...options } : { ...target, ...options };
  const scope = spec.scope || "global";
  const project_id = scope === "project" ? (spec.project_id || "") : "";
  const room_id = spec.room_id || "";
  const cwd = scope === "project" ? (spec.cwd || "") : "";
  const list = scope === "project" ? (room_id ? project_presets(room_id) : state.launch.project_presets) : expert_presets();
  const matched = list.find(item => item.name === spec.name && (scope !== "project" || !project_id || item.project_id === project_id));
  const shown = spec.label || matched?.label || spec.name;
  try {
    const payload = { action: "delete", scope, ...(project_id ? { project_id } : {}), ...(room_id ? { room_id } : {}),
      ...(cwd ? { cwd } : {}), ...(spec.id || matched?.id ? { id: spec.id || matched?.id } : {}), name: spec.name };
    await save_presets(payload, { room_id });
    const removed_key = preset_key({ scope, project_id, name: spec.name });
    const current_order = state.launch.create_preferences?.preset_order;
    if (Array.isArray(current_order) && current_order.includes(removed_key)) {
      write_create_preferences({ preset_order: current_order.filter(key => key !== removed_key) });
    }
    if (scope === "project" && room_id && state.room?.id === room_id) await reload_room_models().catch(() => {});
    show_toast(t('已删除预设「{value1}」', { value1: shown }));
  } catch (error) { show_toast(t('预设未删除：{value1}', { value1: error.message }), true); }
}

/** The description a card currently shows: its own draft, else its platform's template. */
function description_draft(name) {
  return description_drafts[name] ?? description_template(name);
}

/** Start a fresh card without the name and description an earlier card of this name left behind. */
function clear_card_drafts(name) {
  delete description_drafts[name];
  delete label_drafts[name];
  delete preset_origins[name];
}

/** Change one card's description before the room or invitation is submitted. */
function write_description_draft(name, text) {
  if (editing_create_launch()) create_form_edited = true;
  description_drafts[name] = text;
  publish_view();
}

/** Save descriptions by member name with the room credential, else this browser's administrator authority; a failure leaves the room as created. */
async function send_descriptions(room_id, token, descriptions) {
  const filled = Object.fromEntries(Object.entries(descriptions).filter(([, text]) => text?.trim()));
  if (!room_id || !Object.keys(filled).length) return;
  try { return await request_json(`/api/rooms/${room_id}/descriptions`, { descriptions: filled }, token); }
  catch (error) { notify("warning", t('成员描述未保存：{value1}，可在发言顺序的成员菜单里重新填写。', { value1: error.message })); }
}

/** Save display labels by member name with the room credential, else this browser's administrator authority; a failure leaves the members under their names. */
async function send_labels(room_id, token, labels) {
  const filled = Object.fromEntries(Object.entries(labels).filter(([, text]) => text?.trim()));
  if (!room_id || !Object.keys(filled).length) return;
  try { return await request_json(`/api/rooms/${room_id}/labels`, { labels: filled }, token); }
  catch (error) { notify("warning", t('成员显示名未保存：{value1}，房间里按成员名显示。', { value1: error.message })); }
}

/** Save the new room's round limit with the room credential; a failure leaves the room on the default. */
async function send_chain_rounds(room_id, token, max_rounds) {
  if (!room_id || !token || max_rounds === DEFAULT_CHAIN_ROUNDS) return;
  try { return await request_json(`/api/rooms/${room_id}/budget`, { max_rounds }, token); }
  catch (error) { notify("warning", t('推进轮数未保存：{value1}，房间沿用默认 {value2} 轮，可在房间页修改。', { value1: error.message, value2: DEFAULT_CHAIN_ROUNDS })); }
}

/**
 * Edit one member's description inside the room, and its display name when one is given (empty removes it); the next
 * decision by the scheduler or host uses the description, screens show the name.
 */
async function describe_member(name, text, label) {
  const room_id = state.room.id;
  try {
    // Without the room credential the website acts with this browser's administrator authority (the local site's visitors).
    const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
    await request_json(`/api/rooms/${room_id}/descriptions`, { descriptions: { [name]: text } }, token);
    if (label !== undefined) await request_json(`/api/rooms/${room_id}/labels`, { labels: { [name]: label } }, token);
    if (state.room?.id === room_id) await refresh_room();
  } catch (error) { notify("error", error.message); throw error; }
}

/** Change how many rounds the host may run from one owner message; chains still running follow the new value. */
async function set_chain_rounds(max_rounds) {
  const room_id = state.room.id;
  try {
    // Without the room credential the website acts with this browser's administrator authority (the local site's visitors).
    const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
    await request_json(`/api/rooms/${room_id}/budget`, { max_rounds }, token);
    if (state.room?.id === room_id) await refresh_room();
  } catch (error) { notify("error", error.message); throw error; }
}

/** Let a chain that stopped at its round limit run on for more rounds; the dispatch it held back goes out at once. */
async function continue_chain(chain_id, rounds) {
  const room_id = state.room.id;
  try {
    // Without the room credential the website acts with this browser's administrator authority (the local site's visitors).
    const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
    await request_json(`/api/rooms/${room_id}/chains/${chain_id}`, { action: "continue", rounds }, token);
    if (state.room?.id === room_id) await refresh_room();
  } catch (error) { notify("error", error.message); throw error; }
}

/**
 * Save one choice of a woken member (project files, model and effort, App or CLI) on this computer. The page shows
 * the new choice at once and the save runs behind it; a refused save puts the old choice back and throws.
 * @param {string} command The local service's command.
 * @param {string} name The member.
 * @param {object} choice The changed fields of its saved profile, also sent as the command's payload.
 */
const member_choices = new Map();
const member_choice_writes = new Map();
let launch_version = 0, launch_snapshot = null;

/** Invalidate the published snapshot after an in-place draft change or an overlay change. */
function mark_launch_changed() { launch_version++; }

/** Freeze the detached launch data before sharing the same view with snapshot readers. */
function freeze_launch_view(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze_launch_view(child);
}

/** Overlay the latest choices on the last profile read from the computer. */
function shown_launch() {
  const source = state.launch;
  sync_experience_scope();
  if (launch_snapshot?.version === launch_version
      && Object.keys(launch_snapshot.source).length === Object.keys(source).length
      && Object.keys(source).every(key => Object.is(source[key], launch_snapshot.source[key]))) return launch_snapshot.view;
  const launch = structuredClone(source);
  const templates = room_template_view();
  launch.room_templates = structuredClone(templates.templates);
  launch.default_room_template_id = templates.default_id;
  const models = launch.room_models;
  for (const entry of member_choices.values()) {
    if (models?.room_id === entry.room_id && models.participants?.[entry.name]) {
      Object.assign(models.participants[entry.name], structuredClone(entry.choice));
    }
  }
  for (const copy of member_copies.values()) {
    if (models?.room_id === copy.room_id && copy.profile && !models.participants?.[copy.member.name]) {
      (models.participants ||= {})[copy.member.name] = { ...copy.profile };
    }
  }
  freeze_launch_view(launch);
  launch_snapshot = { version: launch_version, source: { ...source }, view: launch };
  return launch;
}

async function save_member_choice(command, name, choice) {
  const room_id = state.room.id;
  const key = JSON.stringify([room_id, name, command]);
  const member_key = JSON.stringify([room_id, name]);
  const previous = member_choice_writes.get(member_key);
  // Only a model or effort change waits for the next run to show as applied; a prompt has no such mark.
  const patch = command === "room-member-model" && !Object.hasOwn(choice, "system_prompt") ? { ...choice, model_pending: "next" } : choice;
  const entry = { room_id, name, choice: patch };
  member_choices.set(key, entry);
  mark_launch_changed();
  publish_view();
  entry.write = (async () => {
    if (previous) await previous.catch(() => {});
    if (member_choices.get(key) !== entry) return false;
    const result = await local_launch_request(command, { room_id, token: localStorage.getItem(`discuss-access:${room_id}`), name, ...choice });
    const models = state.launch.room_models;
    if (models?.room_id === room_id && models.participants?.[name]) {
      const fields = Object.fromEntries(Object.keys(patch).map(field => [field, result?.[field] ?? patch[field]]));
      // Replace the snapshot so an older room-models read cannot overwrite this acknowledgement.
      state.launch.room_models = { ...models, loading: false, revision: "", participants: {
        ...models.participants, [name]: { ...models.participants[name], ...fields }
      } };
    }
    return member_choices.get(key) === entry;
  })();
  member_choice_writes.set(member_key, entry.write);
  try { return await entry.write; }
  catch (error) { if (member_choices.get(key) === entry) throw error; return false; }
  finally {
    if (member_choices.get(key) === entry) {
      member_choices.delete(key);
      mark_launch_changed();
    }
    if (member_choice_writes.get(member_key) === entry.write) member_choice_writes.delete(member_key);
    publish_view();
  }
}

/** Switch a woken member's project files between read-only and writable; the local service applies it from its next run. */
function set_member_access({ name, project_access }) {
  return save_member_choice("room-member-access", name, { project_access });
}

/** Change a woken CLI member's model and effort; the local service applies them from its next run and keeps its session. */
function set_member_model({ name, model, effort, service_tier }) {
  return save_member_choice("room-member-model", name, { model, effort, ...(service_tier === undefined ? {} : { service_tier }) });
}

/** Change a woken member's own prompt in this room; the local service sends it from its next run on. */
function set_member_prompt({ name, system_prompt }) {
  return save_member_choice("room-member-model", name, { system_prompt });
}

let experience_cache_scope;
let experience_request = 0, experience_review_version = 0;
let experience_read;
function sync_experience_scope() {
  const scope = file_cache_scope();
  if (experience_cache_scope !== scope) {
    delete state.launch.host_experience;
    experience_cache_scope = scope;
    experience_review_version = 0;
    experience_read = null;
  }
  return scope;
}
/** Duty changes don't increment the experience revision. Order that field by its own requests. */
function receive_experience(snapshot, scope, request, review_write = false) {
  if (scope !== sync_experience_scope() || !snapshot) return;
  const current = state.launch.host_experience;
  const revision = snapshot.revision || 0, previous = current?.revision || 0;
  const entries = !current || revision > previous || revision === previous && snapshot.review ? snapshot : current;
  const accept_review = review_write || request > experience_review_version;
  if (accept_review && snapshot.review) experience_review_version = review_write ? experience_request : request;
  state.launch.host_experience = { ...entries, review: (accept_review && snapshot.review) || current?.review };
}
function manage_experience(input) {
  const scope = sync_experience_scope();
  if (input) {
    experience_read = null;
    return request_experience(scope, input);
  }
  if (experience_read) return experience_read;
  const read = request_experience(scope).finally(() => {
    if (experience_read === read) experience_read = null;
  });
  return (experience_read = read);
}
async function request_experience(scope, input) {
  const request = ++experience_request;
  const settings = await local_launch_request("settings", { experience: input || { action: "list" } });
  receive_experience(settings.host_experience, scope, request, input?.action === "review");
  publish_view();
}

/** What a host on a model, or a platform's members, read from this computer's prompt settings, in delivery order. */
async function read_prompt_preview(target) {
  const settings = await local_launch_request("settings", { prompts: { action: "preview", ...(target ? { target } : {}), lang: window.codiscuss_i18n?.locale || "zh-CN" } });
  return settings?.prompt_preview || { options: [], segments: [] };
}

/** The dispatches that cited one experience rule, newest first. */
async function read_experience_dispatches(id, limit = 30) {
  const settings = await local_launch_request("settings", { experience: { action: "dispatches", id, limit } });
  return settings?.host_experience?.dispatches || [];
}

async function read_system_prompts() {
  const settings = await local_launch_request("settings");
  return settings?.system_prompts || {};
}

/** Save one layer: `{ program }` or `{ platforms: { [platform]: text } }`; an empty text removes it. */
async function save_system_prompts(patch) {
  const settings = await local_launch_request("settings", { system_prompts: patch });
  return settings?.system_prompts || {};
}

/** Switch an idle Codex member between the App and the CLI; its conversation stays. */
function set_member_adapter({ name, adapter }) {
  return save_member_choice("room-member-adapter", name, { adapter });
}

// Successful changes remain visible until a room read started after their acknowledgement completes.
const member_changes = new Set();
const member_orders = new Map();

function shown_room() {
  let room = state.room;
  for (const edit of intervention_writes.values()) {
    if (room?.id === edit.room_id) room = room_with_intervention(room, edit);
  }
  for (const copy of member_copies.values()) {
    if (copy.room_id !== room?.id || room.members?.some(member => member.id === copy.member.id)) continue;
    const { name } = copy.member;
    room = { ...room, members: [...room.members, copy.member],
      ...(copy.done && { free: { ...room.free, members: [...room.free.members, copy.member] } }),
      labels: { ...room.labels, [name]: copy.label }, descriptions: { ...room.descriptions, [name]: copy.description } };
  }
  for (const change of member_changes) {
    if (room?.id !== change.room_id) continue;
    const { member_id, action, role, name, seated } = change;
    const members = rows => rows?.flatMap(member => {
      // A room has one observer seat: seating a member unseats whoever held it.
      if (member.id !== member_id) return [action === "role" && role === "host" && member.role === "host" ? { ...member, role: "member" }
        : action === "observer" && seated && member.observer ? { ...member, observer: false } : member];
      if (action === "observer") return [{ ...member, observer: Boolean(seated) }];
      if (["remove", "revoke"].includes(action)) return [];
      if (change.member) return [{ ...member, ...change.member }];
      if (action === "role") return [{ ...member, role }];
      if (action === "interrupt") return [{ ...member, execution: null }];
      if (action === "narrow") return [{ ...member, external: { ...member.external, scope: "discuss", directories: [] } }];
      return [{ ...member, status: action === "rejoin" ? "active" : action }];
    });
    room = { ...room, ...(action === "role" && role === "host" ? { host: name } : {}), members: members(room.members), free: room.free && { ...room.free, members: members(room.free.members) } };
    if (["remove", "revoke"].includes(action) || (change.batch && action === "away")) {
      const keep = item => item !== name;
      const order = room.speaking_order;
      room = { ...room, ...(action !== "away" && { experts: room.experts && Object.fromEntries(Object.entries(room.experts).filter(([key]) => keep(key))) }),
        speaking_order: order && { ...order, items: order.items?.filter(item => keep(item.name)), movable: order.movable?.filter(keep), default: order.default?.filter(keep) } };
    }
  }
  const sorted = member_orders.get(room?.id);
  if (sorted && room.speaking_order?.kind === "default") {
    const order = room.speaking_order;
    const movable = sorted.order.filter(name => order.movable.includes(name));
    const next = [...movable];
    room = { ...room, speaking_order: { ...order, movable,
      default: order.default.map(name => movable.includes(name) ? next.shift() : name) } };
  }
  return room;
}

const intervention_writes = new Map();
function room_with_intervention(room, { type, id, reason }) {
  const notes = room.intervention_notes;
  return { ...room, intervention_notes: { ...notes, [type]: { ...notes?.[type], [id]: reason } } };
}
/** Open MOSS's window with a rule quoted in the composer; the owner adds a line and sends it. Nothing is sent by itself. */
async function chat_with_moss(text, raw = false) {
  await open_steward();
  if (!state.room || state.room.system_kind !== "steward") return;
  // raw: the caller wrote the whole message (a merge conflict to talk through); else it quotes one rule.
  const quoted = raw ? String(text || "") : t("关于这条经验：{text}", { text: String(text || "").replace(/\n+/g, " ") });
  const current = element("message-input").value.trim();
  fill_composer(current ? `${current}\n\n${quoted}\n` : `${quoted}\n`, state.attachment_drafts, state.reply_to ? { id: state.reply_to, label: element("reply-label").textContent } : null);
  element("message-input").focus();
}

// Suggestions quoted into MOSS's composer: they turn 深化中 only once the owner sends that message, not on the click.
let pending_refine = null;
/** Send daily-review suggestions back to MOSS: its window opens with them quoted; the owner adds how to change them and sends. */
async function refine_with_moss(items) {
  await open_steward();
  if (!state.room || state.room.system_kind !== "steward") return;
  pending_refine = { room_id: state.room.id, ids: items.map(item => item.id) };
  const quoted = items.map(item => t("> [{id}] {text}", { id: item.id, text: String(item.text || "").replace(/\n/g, " ") })).join("\n");
  const request = t("请继续深化这几条经验建议，改完更新原来的建议：\n{items}\n\n我的想法：", { items: quoted });
  // A draft the owner already had stays; the request goes below it.
  const current = element("message-input").value.trim();
  fill_composer(current ? `${current}\n\n${request}` : request, state.attachment_drafts, state.reply_to ? { id: state.reply_to, label: element("reply-label").textContent } : null);
  element("message-input").focus();
}

/** The suggestions a message being sent quotes from a pending send-back to MOSS. */
function refine_targets(room_id, text) {
  if (!pending_refine || pending_refine.room_id !== room_id) return [];
  return pending_refine.ids.filter(id => text.includes(id));
}

/**
 * Send a send-back to MOSS through this computer in one step: it posts the message and marks the quoted suggestions
 * against it. A failure puts the text back in the composer to send again with the same submission.
 */
async function send_refinement(payload, ids) {
  const room_id = state.room.id;
  // The same text sent again after a failure keeps its first submission, so a message that did arrive is not posted twice.
  if (pending_refine.text !== payload.text) Object.assign(pending_refine, { text: payload.text, submission_id: payload.submission_id });
  element("message-input").value = "";
  cancel_reply();
  try {
    await manage_experience({ action: "refine_send", ids, text: payload.text, submission_id: pending_refine.submission_id });
    pending_refine = null;
    if (state.room?.id === room_id) await refresh_room({ quiet_history: true }).catch(() => {});
  } catch (error) {
    if (state.room?.id === room_id && !element("message-input").value.trim()) fill_composer(payload.text, [], null);
    notify("error", error.message);
  }
}

/** The owner agrees to a host's intent: this computer checks it, marks it and wakes that room's host in one step. */
function start_experience_intent(intent) {
  return manage_experience({ action: "go", id: intent.id });
}

async function save_intervention_reason(room_id, target, reason) {
  const type = target.execution_id ? "executions" : "messages", id = target.execution_id || target.message_id;
  const key = `${room_id}:${type}:${id}`, edit = { room_id, type, id, reason };
  intervention_writes.set(key, edit);
  publish_view();
  try {
    const result = await request_json(`/api/rooms/${room_id}/dispatches/reason`, { ...target, reason });
    if (room_views.has(room_id)) room_views.set(room_id, room_with_intervention(room_views.get(room_id), edit));
    if (state.room?.id === room_id) {
      state.room = room_with_intervention(state.room, edit);
      refresh_room({ quiet_history: true }).catch(() => {});
    }
    return result;
  } finally {
    intervention_writes.delete(key);
    publish_view();
  }
}

async function change_member(input) {
  const room_id = state.room.id;
  const previous = [...member_changes].filter(item => item.room_id === room_id && !item.done &&
    (item.member_id === input.member_id || (["role", "observer"].includes(input.action) && item.action === input.action)));
  const previous_host_name = shown_room()?.members?.find(member => member.role === "host")?.name;
  const current = state.room.free?.members || state.room.members;
  const access = current?.find(member => member.id === input.member_id)?.access;
  const active = [...member_changes].filter(item => item.room_id === room_id && !item.done);
  for (const item of active) item.overlapped = true;
  const change = { ...input, room_id, previous_host_name, access, overlapped: active.length > 0 };
  change.debug = browser_debug("member-change", { room: room_id, member: input.member_id, action: input.action });
  member_changes.add(change);
  change.debug?.("optimistic", { queuedBehind: previous.length });
  publish_view();
  change.write = (async () => {
    if (previous.length) await Promise.allSettled(previous.map(item => item.write));
    const result = await write_member(change);
    const free = result?.free || result;
    change.member = free?.members?.find(member => member.id === input.member_id);
    change.done = true;
    change.debug?.("receipt", { overlapping: change.overlapped, returnedMember: Boolean(change.member) });
    // Only apply this member's acknowledgement. Another member may already have a newer response.
    if (state.room?.id === room_id && free?.members && state.room.free && !change.overlapped) {
      state.room = { ...state.room, free };
    } else if (state.room?.id === room_id && change.member && state.room.free) {
      const members = state.room.free.members.map(member => member.id === input.member_id ? change.member : member);
      state.room = { ...state.room, free: { ...state.room.free, members } };
    }
    if (state.room?.id === room_id && ![...member_changes].some(item => item.room_id === room_id && !item.done)) {
      // Reconcile derived room fields once after overlapping writes; the UI never waits for this read.
      void refresh_room().catch(error => notify("error", error.message));
    }
  })();
  try { await change.write; }
  catch (error) { member_changes.delete(change); change.debug?.("rollback", { status: error.status }); throw error; }
  finally { publish_view(); }
}

/** Send one presence batch, while keeping each selected member's optimistic change independent of other writes. */
async function change_members_presence({ action, members }) {
  const room_id = state.room.id;
  const active = [...member_changes].filter(item => item.room_id === room_id && !item.done);
  const ids = members.map(member => member.id);
  const previous = active.filter(item => ids.includes(item.member_id));
  for (const item of active) item.overlapped = true;
  const changes = members.map(({ id, name }) => ({ room_id, member_id: id, name, action, batch: true, overlapped: true }));
  for (const change of changes) member_changes.add(change);
  const write = (async () => {
    if (previous.length) await Promise.allSettled(previous.map(item => item.write));
    await request_json(`/api/rooms/${room_id}/members/presence`, { action, member_ids: ids });
    for (const change of changes) change.done = true;
  })();
  for (const change of changes) change.write = write;
  publish_view();
  try { await write; }
  catch (error) {
    for (const change of changes) member_changes.delete(change);
    throw error;
  }
  if (state.room?.id === room_id && ![...member_changes].some(item => item.room_id === room_id && !item.done)) {
    void refresh_room().catch(error => notify("error", error.message));
  }
}

/** Owner changes use the website; only automatic members need the local service to reconnect. */
async function write_member({ room_id, previous_host_name, access, member_id, name, action, role, seated, latest_id, quiet = false }) {
  if (action === "revoke" || action === "narrow") {
    return request_json(`/api/rooms/${room_id}/external-members/${member_id}`, action === "revoke" ? { action } : { action: "update", scope: "discuss" });
  }
  if (action === "observer") {
    // Owner only, read then write: the seat's revision comes from a fresh read, and a seat changed meanwhile is refused.
    const { seat, revision } = await request_json(`/api/rooms/${room_id}/observer`);
    // A menu left open in another window may show a seat that has since changed: unseating must not remove the newcomer.
    if (!seated && seat?.member_id !== member_id) {
      void refresh_room().catch(() => {});
      throw new Error(seat ? t("旁观席已换成 {name}，没有撤下；已刷新为最新状态。", { name: seat.label || seat.name })
        : t("旁观席已经撤下；已刷新为最新状态。"));
    }
    return request_json(`/api/rooms/${room_id}/observer`, { member: seated ? name : null, revision });
  }
  if (action === "rejoin") {
    const token = localStorage.getItem(`discuss-access:${room_id}`);
    const record = prepare_member_request(room_id, `rejoin:${member_id}`, { name, access });
    const result = access === "runner"
      ? await local_launch_request("room-member", { room_id, token, action: "rejoin", name, member_token: record.member.token })
      : await request_json(`/api/rooms/${room_id}/members/${member_id}`, { action: "active", token: record.member.token });
    finish_member_request(room_id, token, record, result);
    if (!quiet && state.room?.id === room_id) notify("info", access === "manual" ? t('{value1} 已请回，凭证已更新；请用新的启动指令让它重新注册。', { value1: name }) : t('{value1} 已请回，续接原会话。', { value1: name }));
    return result;
  } else {
    const live = action === "interrupt" ? live_executions_of(member_id) : [];
    const previous_host = role === "host" ? previous_host_name : "";
    const result = await request_json(`/api/rooms/${room_id}/members/${member_id}${action === "interrupt" ? "/interrupt" : ""}`,
      action === "interrupt" ? {} : { action, ...(role ? { role } : {}), ...(latest_id !== undefined ? { latest_id } : {}) });
    warn_unstoppable(live);
    if (previous_host) await inherit_host_access(room_id, name, previous_host);
    return result;
  }
}

/**
 * The new host takes over the previous host's project access as far as its own software goes; this computer decides
 * the level and the page says what changed. The host change itself is already saved, so a failure here is only reported.
 */
async function inherit_host_access(room_id, name, previous) {
  try {
    const result = await local_launch_request("room-member-access", { room_id, token: localStorage.getItem(`discuss-access:${room_id}`), name, inherit_from: previous });
    if (!result?.changed && result?.reason === "unmanaged_source") {
      notify("warning", t('{name} 已设为主持人，但原主持人 {previous} 的权限由其原会话或应用自行管理，无法自动继承，当前仍为“{level}”', {
        name: display_name(name), previous: display_name(previous), level: ACCESS_LABELS[result.project_access] || result.project_access,
      }));
    }
    if (!result?.changed) return;
    const models = state.launch.room_models;
    if (models?.room_id === room_id && models.participants?.[name]) {
      state.launch.room_models = { ...models, loading: false, revision: "", participants: { ...models.participants,
        [name]: { ...models.participants[name], project_access: result.project_access } } };
      publish_view();
    }
    notify("info", t('{name} 接任主持人，项目权限已随原主持人改为“{level}”', { name, level: ACCESS_LABELS[result.project_access] || result.project_access }));
  } catch (error) {
    notify("warning", t('{name} 已设为主持人，但项目权限没有随原主持人调整：{reason}', { name, reason: error.message }));
  }
}

/** Reorder who has not spoken yet against the revision the board showed; a changed order is refused and the board reloads. */
async function reorder_speakers({ revision, order }) {
  const room_id = state.room.id;
  const previous = member_orders.get(room_id);
  const entry = { order };
  member_orders.set(room_id, entry);
  publish_view();
  entry.write = (async () => {
    if (previous) {
      const saved = await previous.write;
      revision = saved.speaking_order.revision;
    }
    const result = await request_json(`/api/rooms/${room_id}/speaking-order`, { revision, order });
    if (state.room?.id === room_id) state.room = { ...state.room, speaking_order: result.speaking_order };
    return result;
  })();
  try { await entry.write; }
  catch (error) {
    if (member_orders.get(room_id) !== entry) return;
    if (error.status === 409) notify("warning", t('发言顺序刚有变化，已更新为最新顺序，请重新调整'));
    else notify("error", error.message);
    if (state.room?.id === room_id) await refresh_room();
  } finally {
    if (member_orders.get(room_id) === entry) member_orders.delete(room_id);
    publish_view();
  }
}

/** Invite an independent member, retaining its credential before either delivery path runs. */
async function invite_member({ name, access, project_access = "read", session_id = "", card = "", workflow_members = null, refresh = true }) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  const taken = new Set((state.room.free?.members || state.room.members || []).map(member => member.name));
  const instance = unique_instance(name, taken);
  const adapter = (state.launch.profiles[name] || state.launch.profiles[platform_of(name)])?.adapter;
  const record = prepare_member_request(room_id, `add:${name}:${access}`, { name: instance, access, adapter: "", session_mode: "new" },
    { project_access: full_only_hint(adapter) ? "full" : project_access, session_id: session_id.trim() });
  let result;
  if (access === "runner") {
    const draft = launch_options();
    const participants = { ...draft.participants, [record.member.name]: { ...draft.participants?.[name],
      ...draft.participants?.[record.member.name], project_access: record.options?.project_access || "read",
      // An existing conversation joins with its own context; the runner resumes it instead of starting a new one.
      ...(record.options?.session_id ? { session_id: record.options.session_id } : {}) } };
    result = await local_launch_request("room-member", { room_id, token, action: "add", name: record.member.name, access,
      member_token: record.member.token, participants, cwd: draft.cwd });
  } else {
    try { result = await request_json(`/api/rooms/${room_id}/members`, record.member); }
    catch (error) {
      // The name was taken meanwhile; drop the pending seat so a retry picks the next free name instead of this one.
      if (error.status === 409) localStorage.removeItem(record.key);
      throw error;
    }
  }
  // A name a removed member once used stays bound locally, so the local service may admit this one under the next free name.
  if (typeof result.member === "string" && result.member !== record.member.name) record.member = { ...record.member, name: result.member };
  finish_member_request(room_id, token, record, result);
  if (card && workflow_members) workflow_members[card] = record.member.name;
  // The admission answer carries the new roster, so the next invitation in a batch names its instance without a full reload.
  // The local service wraps it as `free`; the site's own /members answers with the roster view itself.
  const roster = result.free || (Array.isArray(result.members) ? result : null);
  if (state.room?.id === room_id && roster && state.room.free) state.room.free = roster;
  await Promise.all([send_descriptions(room_id, token, { [record.member.name]: description_draft(name) }),
    send_labels(room_id, token, { [record.member.name]: label_drafts[name] })]);
  delete description_drafts[name];
  delete label_drafts[name];
  if (state.room?.id === room_id) {
    // A manual member's start step lives on the board row, the composer bar and the invite dialog; no extra notice.
    const notice = access === "manual" ? ""
        : record.options?.session_id && window.discuss_backup.adapter_profile(adapter)?.copy_bound
          ? t('{value1} 已加入，在原会话的分叉上工作；原会话里看不到房间里的后续记录。', { value1: record.member.name })
        : record.options?.session_id ? t('{value1} 已接入原会话；它工作时请不要在原窗口继续操作。', { value1: record.member.name })
        : t('{value1} 已加入，之后点名它即会由本机服务唤醒。', { value1: record.member.name });
    if (notice) notify("info", notice);
    if (refresh) await refresh_room();
  }
}

/** Use only the settings of a fresh session in a pending or just-confirmed card. */
function copied_member_profile(profile) {
  if (!profile?.adapter) return null;
  return Object.fromEntries(["adapter", "model", "effort", "service_tier", "project_access", "default_model", "default_effort", "default_service_tier"]
    .filter(field => profile[field] !== undefined).map(field => [field, profile[field]]));
}

/** Show the predicted card immediately, then admit it with fresh settings from the paired computer. */
async function copy_room_member({ id, name }) {
  const room = shown_room(), room_id = room.id, key = room_id + ":" + id;
  const source = room.members.find(member => member.id === id);
  if (!source || member_copies.has(key)) return;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  const member_token = crypto.randomUUID() + crypto.randomUUID();
  const temporary = unique_instance(platform_of(name), new Set([...room.members.map(member => member.name), ...Object.keys(room.labels || {})]));
  const labels = new Set(room.members.flatMap(member => [member.name, display_name(member.name)]));
  const description = room.descriptions?.[name] || "";
  let number = 2, label;
  do {
    const suffix = " " + number++;
    label = [...display_name(name)].slice(0, 32 - suffix.length).join("") + suffix;
  } while (labels.has(label) || label === temporary);
  const models = shown_launch().room_models;
  const copy = { room_id, label, description, profile: models?.room_id === room_id ? copied_member_profile(models.participants?.[name]) : null,
    member: { id: key, name: temporary, access: source.access, adapter: source.adapter, role: "member", status: "active", session_mode: "new", copy_pending: true } };
  member_copies.set(key, copy);
  mark_launch_changed();
  publish_view();
  try {
    const result = await local_launch_request("room-member", { room_id, token, action: "copy", source_id: id, member_token });
    const member = result.free.members.find(item => item.name === result.member);
    save_room_credentials({ id: room_id, members: [member] }, token, [{ ...member, token: member_token }]);
    Object.assign(copy, { member, label: result.label, description: result.description, done: true, profile: copied_member_profile(result) });
    room_config_versions.set(room_id, room_config_version(room_id) + 1);
    if (state.room?.id === room_id) void refresh_room().catch(() => {});
  } catch (error) {
    member_copies.delete(key);
    throw error;
  } finally {
    mark_launch_changed();
    publish_view();
  }
}

/** Clear only the composer that produced the saved message. */
async function finish_message(result, job) {
  const { room_id } = job;
  if (state.room?.id !== room_id) {
    show_toast(t('发往「{room}」的留言已保存 · #{id}', { room: job.room_title, id: result.message.id }));
    return;
  }
  show_toast(t('留言已保存 · #{value1}', { value1: result.message.id }));
  room_timing_mark("receipt", { message_id: result.message.id });
  state.query = "";
  state.query_options = null;
  state.mention_only = false;
  state.host_only = false;
  state.authors = [];
  state.card_kinds = [];
  element("search-input").value = "";
  element("mention-filter").setAttribute("aria-pressed", "false");
  state.page = 1;
  const saved_id = result.message.id;
  // Opening prefetches may predate this receipt, just like a push already in flight.
  for (const path of prefetched.keys()) {
    if (path === `/api/rooms/${room_id}` || path.startsWith(`/api/rooms/${room_id}/messages?`)) prefetched.delete(path);
  }
  job.queueing = null;
  if (job.preview.routing && !job.preview.saved_id) remember_routing(room_id, saved_id);
  job.preview = { ...job.preview, saved_id };
  // The receipt carries only counts (text_chars, attachments); the card keeps the text and files this page sent,
  // so it does not turn empty between the sending card and the room's next read.
  // Numbered from where this page numbered them and sized as measured here, so placeholders and the image grid lay out
  // as on the copy the room reads next (2026-11-26: two images showed on two lines, then side by side).
  const attachment_start = job.preview.attachment_start || 1;
  const attachments = job.drafts.filter(item => item.uploaded).map((item, index) => ({ id: item.uploaded, room_id, message_id: saved_id, file_name: item.file.name,
    content_type: item.file.type || "application/octet-stream", size: item.file.size, number: attachment_start + index,
    ...(item.width ? { width: item.width, height: item.height } : {}), ...item.uploaded_storage,
    url: `/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(item.uploaded)}/content` }));
  const sent_message = { ...result.message, text: job.payload.text || "", attachments, reply_to: job.payload.reply_to ?? result.message.reply_to ?? null,
    ...(job.payload.attachment_start ? { attachment_start: job.payload.attachment_start } : {}), source: "user", just_sent: true };
  // The card draws `rendered_text`, which only render_messages prepares; a receipt shown before the transcript read
  // needs it too, or the card shows its header with an empty body.
  const inlined = new Set();
  sent_message.rendered_text = link_attachment_placeholders(render_room_markdown(sent_message.text, { local_file_links: true }), attachments, inlined);
  sent_message.inline_images = [...inlined];
  sent_message.rendered_summary = render_room_markdown(sent_message.summary || "");
  const members = predicted_recipients(job.payload, state.room, state.launch?.room_models);
  if (members.length || job.preview.routing) job.saved_message = sent_message;
  if (members.length) recipient_previews.set(saved_id, { room_id, message: sent_message, members });
  publish_view();
  await shared_room_refresh(true, true).promise.catch(() => {});
  if (state.room?.id === room_id && !state.messages.some(message => message.id === saved_id)) {
    const messages = [...state.messages, sent_message].sort((a, b) => a.id - b.id);
    render_messages({ messages, total: state.message_total + 1, page: 1, pages: 1 });
  }
}

/** Move the local sending card to the room's queue once the site confirms it. */
async function finish_queued(result, room_id) {
  if (state.room?.id !== room_id) return;
  if (state.room.free) state.room = { ...state.room, free: { ...state.room.free, queued_messages: result.queue } };
  run_action(refresh_room);
}

/** Act on the room's queued owner messages; the site posts what may go and returns the queue. */
async function queue_request(payload, on_queue = null) {
  const room_id = state.room.id;
  const debug = browser_debug("queue-change", { room: room_id, action: payload.action, item: payload.id, order: payload.ids });
  debug?.("submitted");
  let queue;
  try { queue = await request_json(`/api/rooms/${room_id}/queue`, payload); }
  catch (error) {
    debug?.("rejected", { status: error.status });
    // A refused action usually means the queue moved on (a message went out meanwhile); show what is queued now.
    if (state.room?.id === room_id) await refresh_room().catch(() => {});
    throw error;
  }
  debug?.("receipt", { order: queue?.items?.map(item => item.id), message: queue?.message_id });
  on_queue?.(queue);
  if (state.room?.id === room_id && state.room.free) state.room = { ...state.room, free: { ...state.room.free, queued_messages: queue } };
  publish_view();
  if (state.room?.id === room_id) {
    await refresh_room();
    if (state.room?.id === room_id) debug?.("refreshed", { order: state.room.free?.queued_messages?.items?.map(item => item.id) });
  }
}

/** Answer or cancel one question (`operation`: answer | cancel) with the version the card shows; the room refreshes either way. */
async function question_request({ id, operation, body }) {
  const room_id = state.room.id;
  const preview = question_answer_preview(room_id, id, operation, body);
  if (preview) { state.question_previews = [...state.question_previews, preview]; publish_view(); }
  try { await request_json(`/api/rooms/${room_id}/questions/${id}/${operation}`, body); }
  catch (error) {
    if (preview) { state.question_previews = state.question_previews.filter(item => item !== preview); publish_view(); }
    throw error;
  }
  finally { if (state.room?.id === room_id) await refresh_room().catch(() => {}); }
}

/** The owner's answer as the card its saved message will show, put in the transcript as soon as it is sent. */
function question_answer_preview(room_id, id, operation, body) {
  const question = state.room?.free?.questions?.find(item => item.id === id);
  if (operation !== "answer" || !question || !body.submission_id) return null;
  const answers = (body.answers || []).map(({ id: item, selected, custom }) => ({ id: item, selected, ...(custom ? { custom } : {}) }));
  return { id: body.submission_id, room_id, author: "用户", text: "", created_at: new Date().toISOString(), attachment_start: 0, files: [],
    question_answer: { id, asker: question.asker, questions: question.questions, action: body.action || "answer", answers, text: body.text || "" } };
}

/** Put text, files and the reply (`{ id, label }` or null) in the composer as they are given. */
function fill_composer(text, drafts, reply) {
  cancel_reply();
  if (reply) {
    state.reply_to = reply.id;
    element("reply-label").textContent = reply.label;
    element("reply-preview").hidden = false;
  }
  state.attachment_drafts = drafts;
  element("message-input").value = text;
  element("message-input").dispatchEvent(new Event("input", { bubbles: true }));
  render_attachment_drafts();
}

/** Read a queued message's files for the composer; its row says so meanwhile and the message stays queued. */
async function read_queued_files(item, room_id) {
  state.queue_reading = item.id;
  publish_view();
  try {
    const base = `/api/rooms/${encodeURIComponent(room_id)}/attachments/`;
    // Older queue responses only carry the ID, name and MIME type.
    const attachments = await Promise.all(item.attachments.map(file => file.size == null
      ? request_json(base + encodeURIComponent(file.id)) : file));
    return await Promise.all(local_attachments(attachments).map(async (file) => {
      const bytes = await read_room_file(`/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(file.id)}/content`);
      // Its place among all the message's files, so its placeholder keeps its number when a large file is left out.
      return { id: file.id, position: attachments.indexOf(file) + 1, file: new File([bytes], file.file_name, { type: file.content_type || "" }) };
    }));
  } finally { state.queue_reading = 0; }
}

/** Put a queued message in the composer, stashing a draft already there; returns what a failed removal has to undo. */
function take_into_composer(item, files) {
  const typed = element("message-input").value;
  let stash = null;
  if (typed.trim() || state.attachment_drafts.length) {
    const reply = state.reply_to ? { id: state.reply_to, label: element("reply-label").textContent } : null;
    stash = { text: typed, drafts: state.attachment_drafts, reply };
    state.stashed_drafts.push(stash);
    notify("info", t('输入框原有草稿已暂存，这条发出后恢复'));
  }
  const drafts = files.map(({ id, file, position }, index) => {
    const draft = measure_draft_image({ id: new_submission_id(), file, preview_url: /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : "", uploaded: id, actor: "用户", room_id: state.room.id });
    const placeholder = draft_placeholder(draft, position ?? index + 1, item.attachment_start);
    if (item.text.includes(placeholder)) draft.placeholder = placeholder;
    return draft;
  });
  fill_composer(item.text, drafts, null);
  return { drafts, count: drafts.length, stash };
}

/**
 * The site refused or lost the removal of a message already in the composer. The composer only gives it back once the
 * site confirms the message is still queued and nothing was changed; in every other case the text stays where it is.
 */
async function recover_taken_queued(item, room_id, taken, error) {
  if (state.room?.id !== room_id) { notify("warning", t('未能确认这条排队消息的状态，内容已保留在输入框，请确认未发出后再发送')); return; }
  let confirmed = true;
  await refresh_room().catch(() => { confirmed = false; });
  const queued = confirmed && state.room?.free?.queued_messages?.items?.some(entry => entry.id === item.id);
  const untouched = element("message-input").value === item.text && state.attachment_drafts === taken.drafts && taken.drafts.length === taken.count;
  if (queued && untouched) {
    release_files(taken.drafts);
    state.stashed_drafts = state.stashed_drafts.filter(entry => entry !== taken.stash);
    fill_composer(taken.stash?.text ?? "", taken.stash?.drafts ?? [], taken.stash?.reply ?? null);
    notify("error", t('未能编辑，消息仍在排队：{value1}', { value1: error.message }));
  } else if (queued) notify("warning", t('消息仍在排队，输入框里是副本，发送前请先删除排队中的原消息'));
  else notify("warning", t('未能确认这条排队消息的状态，内容已保留在输入框，请确认未发出后再发送'));
}

/** Remove a message from the queue behind the composer that already shows it; its row stays hidden until the site agrees. */
async function finish_taking_queued(item, room_id, taken) {
  try {
    const queue = await request_json(`/api/rooms/${room_id}/queue`, { action: "delete", id: item.id });
    if (state.room?.id === room_id && state.room.free) state.room = { ...state.room, free: { ...state.room.free, queued_messages: queue } };
    publish_view();
    if (state.room?.id === room_id) await refresh_room().catch(() => {});
  } catch (error) {
    await recover_taken_queued(item, room_id, taken, error);
  } finally {
    state.queue_taking.delete(item.id);
    publish_view();
  }
}

/**
 * Take a queued message off the queue and put it in the composer: the owner rewrites it and sends it as a new message.
 * The row and the composer change in one step, before the site is asked, so the message is on screen at every moment
 * (user 2026-11-18, #4536). A draft already in the composer is stashed and comes back once the next message leaves the
 * composer (like Claude Code's Ctrl+S). Its files come back as already uploaded drafts; they are read first, so a failed
 * read leaves the message queued.
 */
async function edit_queued(item) {
  if (item.relay_room) return;
  const room_id = state.room.id;
  const files = item.attachments.length ? await read_queued_files(item, room_id) : [];
  if (state.room?.id !== room_id) return;
  if (!state.room.free?.queued_messages?.items?.some(entry => entry.id === item.id)) throw new Error(t('这条排队消息已发出或已删除'));
  const taken = take_into_composer(item, files);
  state.queue_taking.add(item.id);
  state.queued_taken = (state.queued_taken || 0) + 1;
  state.composer_restored++;
  publish_view();
  finish_taking_queued(item, room_id, taken);
}

/** Send what the composer holds; once it has left the composer, the draft stashed by editing a queued message comes back. */
function send_from_composer(event, recipient) {
  if (state.destroying.has(state.room?.id)) throw new Error(t('房间正在销毁，不能再发消息'));
  const sending = send_message(event, recipient);
  if (state.stashed_drafts.length && !element("message-input").value && !state.attachment_drafts.length) {
    const stashed = state.stashed_drafts.pop();
    fill_composer(stashed.text, stashed.drafts, stashed.reply);
    publish_view();
  }
  return sending;
}

async function delete_queued(id) {
  await queue_request({ action: "delete", id });
}

/**
 * Send a queued message now. The row leaves the tray at once (QueuedMessages hides it) and the message shows as a
 * sending card until the refreshed transcript carries it; a refusal brings the row back with the reason.
 */
async function send_queued(id) {
  const room_id = state.room?.id;
  const item = state.room?.free?.queued_messages?.items?.find(entry => entry.id === id);
  const visible = item?.message_id && state.messages.some(message => message.id === item.message_id);
  const preview = item && !visible && !state.sending_preview
    ? { id: item.submission_id || `queued-${id}`, author: "用户", text: item.text, created_at: new Date().toISOString(), saved_id: item.message_id || null,
      interjection_to: item.send_mode === "steer" ? item.to || [state.room.free.members.find(member => member.role === "host" && member.status === "active")?.name] : null,
      // An interjection goes straight into the busy execution; the scheduler never sees it.
      routing: item.send_mode !== "steer" && predicted_routing(item, state.room, state.launch?.room_models), files: item.attachments.map(file => ({ name: file.file_name })) } : null;
  if (preview) { state.sending_preview = preview; publish_view(); }
  try { await queue_request({ action: "send", id }, (queue) => {
    if (!preview || !queue?.message_id) return;
    preview.saved_id = queue.message_id;
    if (preview.routing) remember_routing(room_id, preview.saved_id);
  }); }
  finally {
    // A push can supersede the refresh made by queue_request before either read publishes history.
    // Keep an acknowledged preview until the corresponding message is actually in the transcript.
    if (preview && state.sending_preview === preview && (!preview.saved_id || queued_send_visible(preview, state.messages))) {
      state.sending_preview = null;
      publish_view();
    }
  }
}

/** A manual queue release can be observed in history before its write receipt arrives. */
function queued_send_visible(preview, messages) {
  return Boolean(preview && messages.some(message => message.id === preview.saved_id || message.submission_id === preview.id));
}

// The unsaved submissions of this page, in click order, including the one on its way to the site.
const send_queue = [];
const recipient_previews = new Map();
const routing_previews = new Map();
const ROUTING_PREVIEW_MS = 30000;
let shared_read = null;

/** Predict from the same recipients the message payload sends, not from a disappearing transcript row. */
function predicted_routing(payload, room, models) {
  return models?.room_id === room.id && Boolean(models.scheduler) && !payload.to?.length
    && !["active", "paused"].includes(room.session?.status) && !/^\s*\//.test(payload.text || "")
    && (room.free?.members || []).filter(member => member.status === "active").length > 1;
}

/** Keep the slot through gaps between separate room reads. Refresh an existing estimate only on first server acknowledgement. */
function remember_routing(room_id, message_id, confirmed = false) {
  const key = JSON.stringify([room_id, message_id]);
  const prior = routing_previews.get(key);
  if (prior && (prior.confirmed || !confirmed)) return;
  const entry = { room_id, message_id, confirmed };
  routing_previews.set(key, entry);
  setTimeout(() => {
    if (routing_previews.get(key) !== entry) return;
    routing_previews.delete(key);
    if (state.room?.id === room_id) publish_view();
  }, ROUTING_PREVIEW_MS);
}

function bind_send_history(messages, room_id) {
  const jobs = send_queue.filter(job => job.room_id === room_id && job.preview.routing && !job.preview.saved_id);
  if (!jobs.length) return;
  const by_submission = new Map(messages.filter(message => message.submission_id).map(message => [message.submission_id, message.id]));
  for (const job of jobs) {
    if (!by_submission.has(job.id)) continue;
    const saved_id = by_submission.get(job.id);
    job.preview = { ...job.preview, saved_id };
    remember_routing(room_id, saved_id);
  }
}

/** A receipt starts a new generation. Pushes can join it while the view and its refresh version still match. */
function shared_room_refresh(full, saved = false, check_revision = false) {
  const room_id = state.room?.id;
  if (!saved && shared_read && shared_read.room_id === room_id && shared_read.version === state.refresh_version
    && shared_read.query === message_history_key(room_id, state.query) && shared_read.tab === state.tab && (shared_read.full || !full)) return { promise: shared_read.promise, joined: true };
  const promise = refresh_room({ room: full, check_revision });
  const read = { room_id, full, query: message_history_key(room_id, state.query), tab: state.tab, version: state.refresh_version, promise };
  shared_read = read;
  return { promise: promise.finally(() => { if (shared_read === read) shared_read = null; }), joined: false };
}

/** Mirror owner dispatch, leaving uncertain routing to the room read. */
function predicted_recipients(payload, room, models) {
  const active = (room.free?.members || []).filter(member => member.status === "active"
    && (member.access !== "manual" || member.registered_at)
    && (member.access !== "external" || member.external?.claimed_at));
  const host = active.find(member => member.role === "host");
  if (!payload.to) {
    if (room.session?.status === "active") return [];
    if (active.length === 1) return active;
    return host && models?.room_id === room.id && !models.loading && !models.scheduler ? [host] : [];
  }
  const named = payload.to.map(name => active.find(member => member.name === name)).filter(Boolean);
  if (payload.order === "auto" && named.length > 1 && host?.access === "runner") return [host];
  if (!payload.sequential || named.length < 2) return named;
  const first = room.speaking_order?.default?.find(name => payload.to.includes(name));
  return named.filter(member => member.name === first);
}

/** Keep the numbered message visible while its history and room state arrive independently. */
function receipt_messages() {
  const added = send_queue.filter(job => job.room_id === state.room?.id && job.saved_message
    && !state.messages.some(message => message.id === job.saved_message.id)).map(job => job.saved_message);
  return added.length && !state.query ? [...state.messages, ...added].sort((a, b) => a.id - b.id) : state.messages;
}

/** Cards belonging to the open room, until its saved messages replace them. */
function room_sending_previews() {
  const visible = new Set(state.messages.map(message => message.submission_id));
  const cards = send_queue.filter(job => job.room_id === state.room?.id && !job.saved_message && !job.queueing && !job.queued && !job.preview.failed
    && !visible.has(job.id)
    && !(job.preview.saved_id && state.messages.some(message => message.id === job.preview.saved_id)))
    .map(job => job.preview);
  if (state.sending_preview && !queued_send_visible(state.sending_preview, state.messages)) {
    cards.push(state.sending_preview);
  }
  cards.push(...state.question_previews.filter(preview => preview.room_id === state.room?.id && !visible.has(preview.id)));
  return cards;
}

/** Predict the server's queue decision using the recipients and the room's current work. */
function predicted_queue(payload, queue) {
  if (!payload.queue || !queue) return null;
  const items = queue.items || [];
  const waits = name => queue.busy_members?.includes(name) || items.some(item => item.to?.includes(name));
  const side = payload.to?.length && !payload.sequential && payload.order !== "auto";
  // A `/goal` or `/discuss` start wakes only the host, so it waits as a message to the host (backend/message_queue.py).
  const host = state.room?.free?.members?.find(member => member.role === "host" && member.status === "active")?.name;
  const mode_start = !payload.to?.length && host && /^\/(?:goal|discuss)(?!\s+(?:pause|resume|clear|edit|stop)(?:\s|$))(?:\s|$)/.test(payload.text.trim());
  const likely = side ? payload.to.every(waits) : mode_start ? waits(host) : queue.busy || items.length;
  return likely ? { queued_ids: items.map(item => item.id) } : null;
}

/** A pushed queue row can arrive before the POST receipt; only the in-flight local row can be its duplicate. */
function room_queueing_previews() {
  const items = state.room?.free?.queued_messages?.items || [];
  return send_queue.filter(job => job.room_id === state.room?.id && job.queueing && !job.queued && !job.preview.failed
    && (job.preview.waiting || !items.some(item => !job.queueing.queued_ids.includes(item.id))))
    .map(job => job.preview);
}

/** Capture the room, contents and receipt before releasing the composer for the next message. */
async function send_message(event, recipient) {
  event.preventDefault();
  if (!state.room) return;
  const payload = message_payload(recipient);
  const drafts = visible_attachment_drafts(payload.text);
  if (!payload.text && !drafts.length) return;
  const attachment_start = attachment_base();
  payload.text = rebase_attachment_text(payload.text, drafts, attachment_start);
  if (drafts.length) payload.attachment_start = attachment_start;
  const id = new_submission_id();
  payload.submission_id = id;
  const refine_ids = refine_targets(state.room.id, payload.text);
  // A send-back carries only text; with files it would go as an ordinary message and MOSS could not update the cards.
  if (refine_ids.length && drafts.length) { notify("warning", t("交回 MOSS 深化的消息不能带附件，请先移除附件再发送。")); return; }
  if (refine_ids.length) return send_refinement(payload, refine_ids);
  const preview = { id, author: payload.author, text: payload.text, created_at: new Date().toISOString(), attachment_start,
    files: drafts.map(file => ({ id: file.id, name: file.file.name, preview_url: file.preview_url, uploaded: Boolean(file.uploaded),
      content_type: file.file.type, size: file.file.size, width: file.width, height: file.height })) };
  const job = { id, room_id: state.room.id, room_title: state.room.title || state.room.id, drafts, payload, preview };
  const hidden = state.attachment_drafts.filter(item => !drafts.includes(item));
  hidden.forEach(item => discard_draft_upload(item));
  release_files(hidden);
  element("message-input").value = "";
  state.attachment_drafts = [];
  cancel_reply();
  render_attachment_drafts();
  return enqueue_send(job);
}

/** Start after the preceding submission settles, even if it failed. */
function enqueue_send(job) {
  const previous = send_queue.at(-1)?.submitted || Promise.resolve();
  job.submitted = new Promise(resolve => { job.finish_submission = resolve; });
  job.queueing = predicted_queue(job.payload, state.room.free?.queued_messages);
  job.preview = { ...job.preview, waiting: true, routing: predicted_routing(job.payload, state.room, state.launch?.room_models) };
  send_queue.push(job);
  job.debug = browser_debug("send", { room: job.room_id, send: job.id });
  job.debug?.("optimistic", { display: job.queueing ? "queue" : "transcript" });
  job.done = previous.then(() => deliver_send(job)).finally(() => {
    job.finish_submission();
    send_queue.splice(send_queue.indexOf(job), 1);
    publish_view();
  });
  publish_view();
  return job.done;
}

async function deliver_send(job) {
  const { room_id, drafts, payload } = job;
  if (job.queueing && state.room?.id === room_id) {
    job.queueing.queued_ids = (state.room.free?.queued_messages?.items || []).map(item => item.id);
  }
  job.preview = { ...job.preview, waiting: false };
  publish_view();
  let saved = false;
  // Quoted suggestions wait for MOSS before it can read the message; a send that fails puts them back.
  const deliver = async () => {
    payload.attachment_ids = await upload_message_attachments(room_id, payload.submitted_by, drafts);
    // The saved card shows these files from this browser's own copy rather than reading them back through the relay.
    for (const item of drafts) {
      const path = `/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(item.uploaded)}/content`;
      if (!relay_files.has(path)) { relay_files.set(path, URL.createObjectURL(item.file)); relay_files.own?.add(path); }
    }
    return request_json(`/api/rooms/${room_id}/messages`, payload);
  };
  try {
    let result;
    for (let attempt = 0; ; attempt += 1) {
      try { room_timing_mark("post", { attempt }); result = await deliver(); break; }
      catch (error) {
        // Only a failure of the network is tried again (unconfirmed, the computer briefly away, a dropped or timed-out
        // request); a refusal by the site would be refused again.
        const network = error.unconfirmed || error.offline || ["TypeError", "AbortError", "TimeoutError"].includes(error.name);
        if (!network || attempt >= SEND_RETRY_MS.length) throw error;
        job.preview = { ...job.preview, retrying: attempt + 1 };
        publish_view();
        await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_MS[attempt]));
      }
    }
    saved = true;
    job.debug?.("receipt", { message: result.message?.id ?? result.message_id, queued: Boolean(result.queued) });
    job.finish_submission();
    // The sender's room rises as soon as the message is saved, without waiting for the next directory read.
    if (result.message?.created_at) patch_directory_room(room_id, { latest_speech_at: result.message.created_at });
    if (result.queued) {
      job.queued = true;
      await finish_queued(result, room_id);
    }
    else await finish_message(result, job);
  } catch (error) {
    job.debug?.(saved ? "refresh-failed" : "rejected", { status: error.status, unconfirmed: Boolean(error.unconfirmed) });
    if (saved) notify_failure(error, t('留言已保存，但页面刷新失败：{value1}', { value1: error.message }));
    else {
      job.preview = { ...job.preview, failed: error.message };
      const already_failed = state.failed_sends.some(item => item.room_id === room_id);
      state.failed_sends = [...state.failed_sends, job];
      if (!already_failed && state.room?.id !== room_id) notify("error", t('发往「{room}」的消息未发出，回到该房间可重新发送', { room: job.room_title }), { id: `unsent:${room_id}` });
      error.notified = true;
    }
    throw error;
  } finally {
    if (saved) release_files(drafts);
    if (state.room?.id === room_id) state.upload_status = "";
  }
}

/** Let go of the local previews of files no card shows any more. */
function release_files(drafts) {
  for (const file of drafts) if (file.preview_url) URL.revokeObjectURL(file.preview_url);
}

/**
 * Send a failed card's message again, as it was, with the same submission (so a send that did reach the site is not
 * saved twice); whatever is in the composer now stays there. Failed cards are this page's own and any number may wait.
 */
async function retry_sending(id) {
  const failed = state.failed_sends.find((item) => item.id === id);
  if (!failed || state.room?.id !== failed.room_id) return;
  state.failed_sends = state.failed_sends.filter((item) => item !== failed);
  return enqueue_send({ ...failed, preview: { ...failed.preview, failed: "", retrying: 0 } });
}

/** Drop a failed card and the message it held. */
function discard_sending(id) {
  const failed = state.failed_sends.find((item) => item.id === id);
  if (!failed || state.room?.id !== failed.room_id) return;
  release_files(failed.drafts);
  // Files of a send the site never saved are taken back; one it did save refuses, and stays with its message.
  failed.drafts.forEach(discard_draft_upload);
  state.failed_sends = state.failed_sends.filter((item) => item !== failed);
}

/** Format sizes for the file cards and composer. */
function attachment_size(size) {
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

// Attachments opened in the file preview window: Markdown and HTML rendered, CSV/TSV as tables, subtitles as a
// timeline, Office documents in their previews, a Premiere project unpacked to its XML, the rest as source.

/** Whether an attachment opens in the file preview window. */
function is_preview_attachment(file) {
  return is_text_attachment(file) || /\.(glb|gltf)$/i.test(file.file_name);
}

function is_text_attachment(file) {
  return TEXT_ATTACHMENT.test(file.file_name);
}

// What a file is, by extension, so an attachment is shown as a known kind rather than a bare file: [label, icon tone].
// Mirrors FILE_TYPES in frontend/file-preview.js, which this classic script cannot import.
const ATTACHMENT_KINDS = [
  [/^(docx?|rtf|odt)$/, t('文档'), "blue"], [/^(xlsx?|ods|csv|tsv)$/, t('表格'), "green"], [/^(pptx?|odp|key)$/, t('演示文稿'), "orange"],
  [/^pdf$/, "PDF", "red"], [/^(mp4|m4v|webm|mov|mkv|avi|wmv|flv|ogv|mts|m2ts|3gp)$/, t('视频'), "purple"],
  [/^(mp3|wav|ogg|oga|opus|m4a|aac|flac|aiff?|wma)$/, t('音频'), "purple"], [/^(srt|vtt|ass|ssa|lrc|sub|sbv)$/, t('字幕'), "purple"],
  [/^(prproj|fcpxml|fcpbundle|kdenlive|mlt|otio|edl|aep|aepx|drp|veg|imovieproj)$/, t('剪辑工程'), "purple"],
  [/^(json|jsonc|ya?ml|toml|ini|xml|env)$/, t('配置数据'), "gray"], [/^(md|markdown|txt|log)$/, t('文本'), "blue"],
  [/^(html?|css|vue|[cm]?js|jsx|tsx?|py|sql|sh|ps1|bat)$/, t('代码'), "gray"], [/^(zip|rar|7z|tar|gz|tgz)$/, t('压缩包'), "gray"],
];

/** `[label, tone]` of a file's kind, or a plain file for an extension not listed. */
function attachment_kind(file_name) {
  const extension = String(file_name).match(/\.([a-z0-9]{1,12})$/i)?.[1].toLowerCase() || "";
  const kind = ATTACHMENT_KINDS.find(([pattern]) => pattern.test(extension));
  return kind ? [kind[1], kind[2]] : [t('文件'), "blue"];
}

/** Render a file-shaped type badge; the extension is a label, not a preview capability. */
function attachment_file_icon(file_name) {
  const extension = String(file_name).match(/\.([a-z0-9]{1,12})$/i)?.[1].toUpperCase().slice(0, 5) || "FILE";
  const tone = attachment_kind(file_name)[1];
  return `<span class="attachment-file-icon" data-tone="${tone}" aria-hidden="true">
    <svg viewBox="0 0 36 44" fill="none"><path d="M4 0h19l13 13v27a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4Z" fill="currentColor"/><path d="M23 0v9a4 4 0 0 0 4 4h9" fill="#fff" fill-opacity=".3"/></svg>
    <span>${extension}</span></span>`;
}

/**
 * Keep original files in memory until sending; reject an invalid selection as a whole. Each file also puts its
 * placeholder (`[图片 #n]` / `[文件 #n]`, n its position) into the text where it was pasted or dropped, or at the caret the
 * file picker was opened from, else at the end,
 * as Claude Code does with a pasted screenshot: the text says where each file belongs, and members read it the same way.
 */
function add_attachments(files, target = null) {
  // Without a room the welcome page's composer collects them for the room its first message creates.
  if (state.room?.archived) return;
  const selected = Array.from(files);
  if (state.attachment_drafts.length + selected.length > MAX_MESSAGE_ATTACHMENTS) notify("warning", t('每条消息最多 10 个附件'));
  else if (!can_open_local() && selected.some(file => file.size > OBJECT_MAX_BYTES && state.object_storage)) notify("warning", t('单个附件最多 2 GiB'));
  else if (!can_open_local() && selected.some(file => file.size > (state.attachment_limit_mib * 1024 * 1024) && !can_compress_video(file) && !goes_to_object_storage(file))) {
    notify("warning", t('单个附件最多 {limit} MiB；管理员可配置对象存储以发送更大的文件', { limit: state.attachment_limit_mib }));
  } else {
    const added = selected.map(file => measure_draft_image({ id: new_submission_id(), file,
      preview_url: /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : "", uploaded: null, actor: null }));
    const start = Math.max(attachment_base(), ...state.attachment_drafts.map(item => placeholder_number(item) + 1));
    added.forEach((item, index) => { item.placeholder = draft_placeholder(item, index + 1, start); });
    state.attachment_drafts.push(...added);
    insert_placeholders(added.map(item => item.placeholder).join(" "), target);
    // Kept until deleted, a file in the cloud space needs no warning; one the account set to expire does.
    if (state.object_retention_days > 0 && added.some(item => goes_to_object_storage(item.file))) {
      notify("info", t('大文件作为临时文件发送，{days} 天后过期；想长期保留，发出后选“转存到云盘”', { days: state.object_retention_days }));
    }
    preupload_drafts(added);
  }
  render_attachment_drafts();
  publish_view();
}

// The composer's textarea the file picker was opened from: its files' placeholders go where its caret was.
let attachment_target = null;

/** Open the file picker; `target` is the textarea whose caret takes the chosen files' placeholders. */
function choose_attachments(target = null) {
  attachment_target = target;
  element("attachment-input").click();
}

/**
 * `[图片 #n]` for an image the page previews, `[文件 #n]` for any other file. Files are numbered across the room, as
 * Claude Code numbers pasted images across a conversation: the `position`-th file of this draft takes the room's next
 * number plus its place. The site moves the numbers on if another message took them first (`attachment_start`).
 */
function draft_placeholder(item, position, start = attachment_base()) {
  return `[${item.preview_url ? "图片" : "文件"} #${start + position - 1}]`;
}

/** The room-wide number the first file of the draft takes; 1 before a room exists. */
function attachment_base() {
  return state.room?.next_attachment_number || 1;
}

/** Read the stable number assigned to an attachment in the current draft. */
function placeholder_number(item) {
  return Number(/#(\d+)\]$/.exec(item.placeholder || "")?.[1] || 0);
}

/** Use the first reference to each attachment. Legacy files without a placeholder still go at the end. */
function visible_attachment_drafts(text, drafts = state.attachment_drafts) {
  return drafts.map(item => ({ item, at: item.placeholder ? text.indexOf(item.placeholder) : text.length }))
    .filter(({ at }) => at >= 0).sort((first, second) => first.at - second.at).map(({ item }) => item);
}

/** Translate stable draft numbers to the consecutive positions expected by the send protocol. */
function rebase_attachment_text(text, drafts, start) {
  const labels = new Map(drafts.map((item, index) => [item.placeholder, draft_placeholder(item, index + 1, start)]));
  return text.replace(/\[(?:图片|文件) #\d+\]/g, label => labels.get(label) ?? label);
}

/** Put placeholders at the caret of the textarea the files came through, else at the end of the message text. */
function insert_placeholders(text, target) {
  const editor = target?.closest?.("textarea");
  if (editor) {
    const start = editor.selectionStart, end = editor.selectionEnd;
    const lead = start > 0 && !/\s$/.test(editor.value.slice(0, start)) ? " " : "";
    editor.setRangeText(`${lead}${text} `, start, end, "end");
    // The textarea's own listeners (Vue's v-model, or the classic page) take the change as typing.
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    if (editor !== element("message-input")) return;
  }
  const input = element("message-input");
  if (editor) return;
  // Trailing spaces give way to the separating space; a trailing line break is the user's own and stays.
  const base = input.value.replace(/[ \t]+$/, "");
  input.value = `${base}${base && !base.endsWith("\n") ? " " : ""}${text} `;
}

/** Release local previews when a draft is sent or its room is left. */
function clear_attachment_drafts() {
  for (const file of state.attachment_drafts) if (file.preview_url) URL.revokeObjectURL(file.preview_url);
  state.attachment_drafts = [];
  render_attachment_drafts();
}

/** Permanently remove selected draft files and every reference to them, without renaming other files. */
function remove_attachment(ids) {
  for (const id of [ids].flat()) {
    const file = state.attachment_drafts.find(item => item.id === id);
    if (!file) continue;
    if (file.preview_url) URL.revokeObjectURL(file.preview_url);
    state.attachment_drafts = state.attachment_drafts.filter(item => item !== file);
    discard_draft_upload(file);
    if (file.placeholder) {
      const input = element("message-input");
      const label = file.placeholder.replace(/[[\]]/g, "\\$&");
      write_view_field("message-input", input.value.replace(new RegExp(`${label} ?`, "g"), ""), { publish: false });
    }
  }
  render_attachment_drafts();
  publish_view();
}

/** Display shared file drafts and upload progress in the classic theme. */
function render_attachment_drafts() {
  const container = element("attachment-drafts");
  if (!container) return;
  container.innerHTML = visible_attachment_drafts(element("message-input").value).map(item => `<div class="attachment-draft">${item.preview_url ? `<img src="${item.preview_url}" alt="">` : ""}
    <span>${escape_html(item.file.name)}<small>${attachment_size(item.file.size)}</small></span>
    <button type="button" data-remove-attachment="${item.id}" aria-label="${escape_html(t("移除 {name}", { name: item.file.name }))}">×</button></div>`).join("");
  element("attachment-status").textContent = state.upload_status;
}

/** Whether this browser can try to shrink this file. */
function can_compress_video(file) {
  return Boolean(file.type?.startsWith("video/")) && file.size <= VIDEO_COMPRESS_MAX_BYTES && typeof VideoEncoder === "function" && typeof VideoDecoder === "function";
}

/** A video is shrunk when the relay has to carry it, or when the site would not take it as it is. */
function wants_compression(file) {
  // A video for the cloud space goes up as it is, keeping its quality: it neither passes the relay nor meets the limit.
  if (can_open_local() || goes_to_object_storage(file)) return false;
  return can_compress_video(file) && (file.size > (state.attachment_limit_mib * 1024 * 1024) || (state.remote_rooms && file.size >= VIDEO_COMPRESS_MIN_BYTES));
}

/** The compression module, loaded only when a video needs it. */
function load_video_compressor() {
  return import("/video-compress.js");
}

/**
 * Replace a draft video with a smaller copy. Compression is an optimisation: whatever goes wrong, a video the site can
 * take goes up as it is; only one too large for the site stops here.
 */
async function compress_draft(item) {
  const original = item.file;
  item.compression = new AbortController();
  report_upload_percent(item, 0, "compress");
  let compressed = null;
  try {
    const { compress_video } = await load_video_compressor();
    compressed = await compress_video(original, { max_bytes: (state.attachment_limit_mib * 1024 * 1024), signal: item.compression.signal,
      on_progress: (share) => report_upload_percent(item, Math.min(UPLOAD_PERCENT_BEFORE_SAVED, Math.floor(share * 100)), "compress") });
  } catch (error) { console.warn("video compression failed", error); }
  report_upload_percent(item, state.remote_rooms ? 0 : null);
  if (compressed) {
    item.file = compressed;
    render_attachment_drafts();
    publish_view();
  } else if (original.size > (state.attachment_limit_mib * 1024 * 1024) && !item.removed && !goes_to_object_storage(original)) {
    throw Object.assign(new Error(t('这段视频无法压缩到 {limit} MiB 以内，请剪短后再发', { limit: state.attachment_limit_mib })), { video_too_large: true });
  }
}

/** Shrink a draft video once, before its first upload; a try that failed is made again when it is sent. */
async function prepare_draft_file(item) {
  if (item.prepared || !wants_compression(item.file)) return;
  item.preparing ??= compress_draft(item).finally(() => { item.preparing = null; });
  await item.preparing;
  item.prepared = true;
}

/** Note a draft image's pixel size once its local copy decodes, so the sending card sizes it as the saved card will. */
function measure_draft_image(draft) {
  if (!draft.preview_url || typeof Image !== "function") return draft;
  const image = new Image();
  image.onload = () => { draft.width = image.naturalWidth; draft.height = image.naturalHeight; };
  image.src = draft.preview_url;
  return draft;
}

/** Upload one draft file as `actor`; an earlier upload under another actor is replaced by a fresh submission. */
function bind_draft_upload(room_id, actor, item) {
  if ((item.actor && item.actor !== actor) || (item.room_id && item.room_id !== room_id)
      || (item.upload_file && item.upload_file !== item.file)) {
    if (!item.uploaded && item.use_object_upload) discard_draft_upload({ ...item, uploading: null, upload_request: null });
    Object.assign(item, { upload_submission: new_submission_id(), cloud_upload_submission: null,
      uploaded: null, pending_object: null, use_object_upload: false, auto_cloud_attempted: false, cloud_completion_pending: false });
  }
  item.upload_submission ??= item.id;
  Object.assign(item, { room_id, actor, upload_file: item.file });
}

function draft_upload_cancelled(item) {
  const hold = media_draft_holds.get(item.id);
  return hold ? hold.scope !== file_cache_scope() : Boolean(item.removed);
}

async function upload_draft(room_id, actor, item) {
  await prepare_draft_file(item);
  // Taken out of the composer while it was compressing: nothing goes up.
  if (draft_upload_cancelled(item)) return;
  bind_draft_upload(room_id, actor, item);
  if (item.use_object_upload) {
    if (!item.auto_cloud_attempted) return upload_object_draft(room_id, actor, item);
    const attachment = await recover_draft_cloud_upload(room_id, item);
    if (attachment || draft_upload_cancelled(item)) return attachment;
  }
  if (!item.auto_cloud_attempted && goes_to_object_storage(item.file)) return upload_object_draft(room_id, actor, item);
  // Once a file of a message's batch went to the cloud, the rest follow (user #26202); a file that went directly
  // decides nothing, so each next one is still measured and can switch when the network turns slow (#26213).
  const batch = item.upload_batch;
  const can_switch = !item.auto_cloud_attempted && actor === "用户" && item.file.size > 0
    && item.file.size <= state.attachment_limit_mib * 1024 * 1024 && can_use_attachment_cloud();
  if (can_switch && batch?.route === "cloud") {
    item.auto_cloud_attempted = true;
    return upload_draft_via_cloud(room_id, actor, item, null);
  }
  const params = new URLSearchParams({ file_name: item.file.name, actor, submission_id: item.upload_submission });
  if (item.private_scope) params.set("private_scope", "1");
  // 100% is kept for the site having the file: every part can be in while the computer is still handing it over.
  const direct = actor === "用户" && can_open_local();
  const request = new AbortController();
  item.upload_request = request;
  const transfer = can_switch
    ? attachment_switch(item.file, "upload", () => {
      item.auto_cloud_attempted = true;
      if (batch) batch.route = "cloud";
      request.abort(CLOUD_SWITCH);
    }) : null;
  request.signal.addEventListener("abort", () => transfer?.stop(), { once: true });
  let result;
  try {
    transfer?.preflight();
    request.signal.throwIfAborted();
    result = await post_room_file(`/api/rooms/${room_id}/attachments?${params}`, item.file, direct ? null : localStorage.getItem(`discuss-access:${room_id}`),
      (share, in_flight, bytes) => {
        if (request.signal.aborted) return;
        transfer?.progress(share, in_flight, bytes);
        report_upload_percent(item, Math.min(UPLOAD_PERCENT_BEFORE_SAVED, Math.floor(share * 100)));
      },
      { direct, signal: request.signal });
    request.signal.throwIfAborted();
  } catch (error) {
    if (draft_upload_cancelled(item)) { transfer?.finish("cancelled"); return; }
    if (request.signal.reason !== CLOUD_SWITCH) { report_upload_percent(item, null); throw error; }
    return await upload_draft_via_cloud(room_id, actor, item, transfer);
  } finally {
    transfer?.stop();
    if (item.upload_request === request) item.upload_request = null;
  }
  item.uploaded = result.attachment.id;
  if (item.upload_percent != null) report_upload_percent(item, 100);
  if (/^image\/(png|jpeg|webp)$/.test(result.attachment.content_type)) createImageBitmap(item.file).then(bitmap => store_attachment_thumbnail(result.attachment, bitmap)).catch(() => {});
}

/**
 * Send one draft through the cloud space after its batch or its own transfer chose it (`transfer` is that measurement,
 * null when the batch decided). A failed try uploads the file directly again, and the rest of the batch is measured again.
 */
async function upload_draft_via_cloud(room_id, actor, item, transfer) {
  const attachment = await upload_object_draft(room_id, actor, item, { via_cloud: true }).catch(async () => {
    if (draft_upload_cancelled(item)) { transfer?.finish("cancelled"); return null; }
    try {
      const recovered = await recover_draft_cloud_upload(room_id, item);
      if (!recovered) transfer?.finish(draft_upload_cancelled(item) ? "cancelled" : "failed");
      return recovered;
    } catch (error) {
      transfer?.finish("failed");
      throw error;
    }
  });
  transfer?.finish(attachment && attachment.storage !== "object" ? "complete" : "cancelled");
  // The switch shows on the draft's own card as a cloud badge, not a toast (user 2026-12-03, #24721).
  if (!attachment && !draft_upload_cancelled(item)) {
    if (item.upload_batch) item.upload_batch.route = null;
    return upload_draft(room_id, actor, item);
  }
}

// The largest file the site sends to object storage (OBJECT_MAX_BYTES in backend/server.py).
const OBJECT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Days until a file in the account's cloud space is deleted automatically, or 0 when it is kept until someone deletes
 * it: from its `expires_at`, else (a file still uploading) the account's retention days, 0 meaning none.
 */
/**
 * A temporary file's expiry after its size on a card (user 2026-11-29, #16914): a clock and "N 天后过期", "今天过期" (in
 * the warning colour) under a day, "已过期" once past. "" when it has no expiry.
 */
function expiry_markup(file) {
  const expires = Date.parse(file?.expires_at || "");
  const days = Number.isFinite(expires) ? (expires - Date.now()) / DAY_MS : state.object_retention_days || 0;
  if (!days && !Number.isFinite(expires)) return "";
  const clock = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const state_name = days <= 0 ? "is-expired" : days < 1 ? "is-today" : "";
  const text = days <= 0 ? t("已过期") : days < 1 ? t("今天过期") : t("{days} 天后过期", { days: Math.ceil(days) });
  return `<span class="attachment-expiry ${state_name}">${clock}${escape_html(text)}</span>`;
}

/** Whether a temporary file is past its expiry, though the sweep has not removed it yet. */
function expired(file) {
  const expires = Date.parse(file?.expires_at || "");
  return Number.isFinite(expires) && expires <= Date.now();
}

function object_days_left(file) {
  const expires = Date.parse(file?.expires_at || "");
  if (!Number.isFinite(expires)) return state.object_retention_days || 0;
  return Math.max(1, Math.ceil((expires - Date.now()) / DAY_MS));
}

/**
 * Whether this page is opened on the computer itself (its own website at a loopback address), not through the relay or an
 * account entry: files then reach the site directly, so only one too large for an attachment needs the cloud space.
 */
function opened_on_this_computer() {
  return Boolean(!state.remote_rooms && state.admin?.local && typeof location !== "undefined" && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname));
}

/**
 * Whether a file goes to the account's cloud space: larger than its threshold (on the computer itself, the attachment
 * limit), within 2 GiB, with the space set up.
 */
function goes_to_object_storage(file) {
  if (can_open_local()) return false;
  const floor_mib = opened_on_this_computer() ? state.attachment_limit_mib : (state.object_threshold_mib || state.attachment_limit_mib);
  return state.object_storage && file.size > floor_mib * 1024 * 1024 && file.size <= OBJECT_MAX_BYTES;
}

/**
 * Upload one file over the limit to object storage: the site makes the attachment and an upload form, the file goes
 * straight to the storage from this page (never through the relay), then the site checks it is there. Removing the draft
 * cancels the transfer; the site drops the unfinished attachment with the draft's other files.
 */
async function upload_object_draft(room_id, actor, item, { via_cloud = false } = {}) {
  const base = `/api/rooms/${encodeURIComponent(room_id)}/attachments`;
  const token = via_cloud ? false : localStorage.getItem(`discuss-access:${room_id}`);
  item.cloud_upload_submission ??= new_submission_id();
  const already_bound = item.use_object_upload;
  item.use_object_upload = true;
  item.upload_via_cloud = via_cloud;
  let reserved = false;
  report_upload_percent(item, 0);
  try {
    const { attachment, upload } = await request_json(`${base}/object`, { file_name: item.file.name, size: item.file.size,
      content_type: item.file.type || "application/octet-stream", submission_id: item.cloud_upload_submission, actor,
      ...(item.private_scope ? { private_scope: true } : {}),
      ...(via_cloud ? { via_cloud: true } : {}) }, token);
    reserved = true;
    item.pending_object = attachment.id;
    if (draft_upload_cancelled(item)) { discard_draft_upload(item); return; }
    // A repeated submission whose file already went up has nothing left to send.
    if (!attachment.stored) await send_to_object_storage(upload, item);
    if (draft_upload_cancelled(item)) return;
    let final_attachment = attachment;
    if (!attachment.stored || attachment.storage === "object") {
      item.cloud_completion_pending = via_cloud;
      final_attachment = (await request_json(`${base}/${encodeURIComponent(attachment.id)}/complete`, {}, token)).attachment;
    }
    if (!draft_upload_cancelled(item)) return finish_draft_cloud_upload(item, final_attachment);
  } catch (error) {
    if (error.code === "object_reserved") item.pending_object = error.attachment_id || item.pending_object;
    else if (!reserved && !already_bound && ([400, 401, 403, 404, 409, 413, 422].includes(error.status)
        || error.code === "object_unreserved")) item.use_object_upload = false;
    if (item.removed) discard_draft_upload(item);
    item.upload_via_cloud = false;
    report_upload_percent(item, null);
    throw error;
  }
}

function finish_draft_cloud_upload(item, attachment) {
  item.cloud_completion_pending = false;
  item.pending_object = null;
  item.uploaded = attachment.id;
  // A temporary cloud file draws as a file card, not a player; the sent card must say so before the room's next read.
  item.uploaded_storage = attachment.storage === "object" ? { storage: "object", stored: attachment.stored, expires_at: attachment.expires_at } : null;
  report_upload_percent(item, 100);
  if (attachment.storage !== "object" && !attachment.thumbnail_url && /^image\/(png|jpeg|webp)$/.test(attachment.content_type)) {
    createImageBitmap(item.file).then(bitmap => store_attachment_thumbnail(attachment, bitmap)).catch(() => {});
  }
  return attachment;
}

/** Recover a possibly committed receipt before abandoning its reservation and resuming the original submission. */
async function recover_draft_cloud_upload(room_id, item) {
  if (item.cloud_completion_pending) {
    const base = `/api/rooms/${encodeURIComponent(room_id)}/attachments`;
    const result = await request_json(`${base}?submission_id=${encodeURIComponent(item.cloud_upload_submission)}${item.private_scope ? "&private_scope=1" : ""}`, undefined, false);
    if (draft_upload_cancelled(item)) return null;
    const receipt = result.attachments.find(file => file.stored && !file.cleared_at && !file.message_id);
    if (receipt) return finish_draft_cloud_upload(item, receipt);
  }
  discard_draft_upload({ ...item, uploading: null, upload_request: null, use_object_upload: true }, { abandoned_cloud: true });
  Object.assign(item, { pending_object: null, use_object_upload: false, cloud_upload_submission: null, cloud_completion_pending: false });
  return null;
}

/**
 * Post the file with the storage's form fields as given, the file last, reporting progress; removal aborts it. A draft
 * reports to its cards; another caller passes `on_progress(share)`.
 */
function send_to_object_storage(upload, item, on_progress = null) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(upload.fields || {})) form.append(key, value);
    form.append("file", item.file);
    const request = new XMLHttpRequest();
    item.object_request = request;
    request.open("POST", upload.url);
    request.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      if (on_progress) on_progress(event.loaded / event.total);
      else report_upload_percent(item, Math.min(UPLOAD_PERCENT_BEFORE_SAVED, Math.floor(event.loaded / event.total * 100)));
    };
    request.onload = () => request.status >= 200 && request.status < 300 ? resolve()
      : reject(new Error(t('上传到对象存储失败（{status}）', { status: request.status })));
    // A browser blocked by the bucket's CORS rules reports only a network error.
    request.onerror = () => reject(new Error(t('无法连接对象存储，请让管理员检查存储桶的跨域设置')));
    request.onabort = () => resolve();
    request.onloadend = () => { item.object_request = null; };
    request.send(form);
  });
}

/**
 * Tell the cards showing it how far one draft file has come in `phase` ("compress" or "upload"): a whole percent, or null
 * when nothing is measured (a direct upload to this website reports none). It goes to them alone: a snapshot of the
 * whole view for every part would redraw the room while the reader scrolls.
 */
function report_upload_percent(item, percent, phase = "upload") {
  const via_cloud = Boolean(item.upload_via_cloud);
  if ((item.upload_percent ?? null) === percent && (percent === null || item.upload_phase === phase) && item.reported_via_cloud === via_cloud) return;
  item.upload_percent = percent;
  item.upload_phase = phase;
  item.reported_via_cloud = via_cloud;
  document.dispatchEvent(new CustomEvent("discuss:upload-percent", { detail: { id: item.id, percent, phase, via_cloud } }));
}

/**
 * How far a draft file in the composer or being sent has come; its percent is null when none is measured, and
 * `via_cloud` is set once a slow upload switched to the cloud space.
 */
function upload_progress(id) {
  const item = [...state.attachment_drafts, ...send_queue.flatMap(job => job.drafts)].find(draft => draft.id === id);
  return { percent: item?.upload_percent ?? null, phase: item?.upload_phase ?? "upload", via_cloud: Boolean(item?.upload_via_cloud) };
}

/**
 * Start uploading files as soon as they are in the composer, one after another, so sending has only the text left to
 * post. A failure here stays silent, as sending uploads the file again and reports there, except a video that cannot be
 * made small enough, which the sender should hear about before writing the message. The welcome page has no room yet.
 */
let preupload_chain = Promise.resolve();
function preupload_drafts(items) {
  const room = state.room;
  if (!room || room.archived) return;
  // The composer's files are one batch until the message is sent; once one goes to the cloud, the rest follow.
  const batch = state.attachment_drafts.find(draft => draft.upload_batch)?.upload_batch || { route: null };
  for (const item of items) {
    item.upload_batch ??= batch;
    // A file waiting its turn shows 0% rather than nothing, which reads as already in; only the relay measures a percent.
    if ((state.remote_rooms || can_open_local()) && !item.uploaded) report_upload_percent(item, 0);
    item.uploading = preupload_chain = preupload_chain.then(() => item.removed || item.uploaded ? null : upload_draft(room.id, "用户", item))
      .catch((error) => { if (error.video_too_large) notify("warning", error.message); })
      .finally(() => { item.uploading = null; if (item.removed) discard_draft_upload(item); });
  }
}

const media_draft_holds = new Map();

/** Take back a removed file uploaded ahead of sending; files never sent are also cleared by the site after a day. */
function discard_draft_upload(item, { abandoned_cloud = false } = {}) {
  item.removed = true;
  if (!abandoned_cloud && media_draft_holds.has(item.id)) return;
  item.compression?.abort();
  item.object_request?.abort();
  item.upload_request?.abort();
  // An object storage file stopped part way has its attachment on the site, though not yet `uploaded`.
  if (item.uploading || !item.room_id) return;
  const uploaded = item.uploaded || item.pending_object;
  const submission = !uploaded && item.use_object_upload ? item.cloud_upload_submission : null;
  if (!uploaded && !submission) return;
  const base = `/api/rooms/${encodeURIComponent(item.room_id)}/attachments`;
  const token = item.auto_cloud_attempted && item.use_object_upload ? false : undefined;
  item.uploaded = null;
  item.pending_object = null;
  item.use_object_upload = false;
  const scope = state.remote_rooms && attachment_cache_scope();
  const recover = submission ? request_json(`${base}?submission_id=${encodeURIComponent(submission)}${item.private_scope ? "&private_scope=1" : ""}`, undefined, token)
    .then(result => result.attachments.find(file => !file.message_id)?.id) : Promise.resolve(uploaded);
  recover.then(id => {
    if (!id) return;
    const path = `${base}/${encodeURIComponent(id)}`;
    return request_json(`${path}/discard`, {}, token).then(() => { if (scope && scope === attachment_cache_scope()) remove_room_cache(path); });
  }).catch(() => null);
}

/** Upload once per actual uploader, retaining receipts across ambiguous send failures. */
async function upload_message_attachments(room_id, actor, drafts) {
  const identifiers = [];
  for (const [index, item] of drafts.entries()) {
    // A file still uploading from the composer finishes first, so it is not sent twice.
    if (item.uploading) await item.uploading;
    if (!item.uploaded || item.actor !== actor || item.room_id !== room_id || (item.upload_file && item.upload_file !== item.file)) {
      if (state.room?.id === room_id) state.upload_status = t('正在上传 {value1}/{value2} · {value3}', { value1: index + 1, value2: drafts.length, value3: item.file.name });
      render_attachment_drafts();
      publish_view();
      const pending = item.uploading = upload_draft(room_id, actor, item);
      try { await pending; }
      finally {
        if (item.uploading === pending) item.uploading = null;
        if (item.removed) discard_draft_upload(item);
      }
    }
    identifiers.push(item.uploaded);
    // The sending card (or the queue tray's row) shows each file as uploading until it is in; its status says what is left.
    const job = send_queue.find(job => job.drafts === drafts);
    if (job && !job.preview.files[index].uploaded) {
      job.preview.files[index].uploaded = true;
      job.preview = { ...job.preview, files: [...job.preview.files] };
      publish_view();
    }
  }
  return identifiers;
}

/** Give only this request card its own in-memory copies of draft preview URLs. */
function snapshot_media_references(ids, roles) {
  return ids.flatMap(id => {
    const draft = state.attachment_drafts.find(item => item.id === id);
    return draft ? [{ id, name: draft.file.name, role: roles[id], type: draft.file.type, src: URL.createObjectURL(draft.file) }] : [];
  });
}

/** Preview an input reference without fetching or publishing it as a message attachment. */
function preview_media_reference(item) {
  state.image_viewer?.([{ id: item.id, file_name: item.name, content_type: item.type, local_url: item.src }], 0);
}

/** Keep the selected draft files available until the media job has finished using them. */
async function upload_composer_media_inputs(room_id, draft_ids) {
  const current = state.room?.id === room_id ? state.attachment_drafts : null;
  const drafts = current && draft_ids.map(id => current.find(item => item.id === id));
  if (!drafts || drafts.some(item => !item || item.removed || !item.file.type.startsWith("image/")))
    throw new Error(t("参考图已变更，请重新选择后生成。"));
  const scope = file_cache_scope();
  for (const item of drafts) {
    const hold = media_draft_holds.get(item.id);
    media_draft_holds.set(item.id, hold ? { ...hold, uses: hold.uses + 1 } : { item, room_id, scope, uses: 1 });
  }
  try {
    const ids = await upload_message_attachments(room_id, "用户", drafts);
    if (ids.some(id => !id)) throw new Error(t("参考图未上传完成，请重试。"));
    return ids;
  } catch (error) {
    release_composer_media_inputs(room_id, draft_ids);
    throw error;
  }
}

/** Release only this job's claim so removing a draft cannot interrupt another job using it. */
function release_composer_media_inputs(room_id, draft_ids) {
  for (const id of draft_ids) {
    const hold = media_draft_holds.get(id);
    if (!hold || hold.room_id !== room_id || --hold.uses) continue;
    media_draft_holds.delete(id);
    if (hold.item.removed && hold.scope === file_cache_scope()) discard_draft_upload(hold.item);
  }
}

/** Intercept only actual file drops; ordinary text dragging keeps its default behavior. */
function drop_attachments(event) {
  if (!event.dataTransfer?.types.includes("Files")) return;
  // While files hover the composer, its box shows a drop hint (CSS reads data-drop-hint).
  const box = event.currentTarget.querySelector(".channel-composer") || event.currentTarget;
  if (event.type === "dragleave") {
    if (!event.currentTarget.contains(event.relatedTarget)) box.removeAttribute("data-drop-hint");
    return;
  }
  event.preventDefault();
  if (event.type === "dragover") {
    box.dataset.dropHint = t("松开以添加附件");
    return;
  }
  box.removeAttribute("data-drop-hint");
  add_attachments(event.dataTransfer.files, event.target);
}

/** Paste screenshots without replacing normal clipboard text handling. */
function paste_attachments(event) {
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) return;
  event.preventDefault();
  add_attachments(files, event.target);
}

/** What a preview button carries, so the preview opens at once instead of first asking the site about the file. */
function attachment_preview_attributes(file) {
  const name = escape_html(file.file_name);
  return `data-preview-attachment="${escape_html(file.id)}" data-attachment-room="${escape_html(file.room_id)}" data-file-name="${name}" data-content-type="${escape_html(file.content_type)}" data-file-size="${Number(file.size) || 0}" data-created-at="${escape_html(file.created_at || "")}" data-message-id="${Number(file.message_id) || 0}"${file.thumbnail_url && !SHARE ? ' data-thumbnail="1"' : ""}${attachment_local_title(file, true)} aria-label="${escape_html(t("预览 {name}", { name: file.file_name }))}"`;
}

function attachment_local_title(file, preview = false) {
  if (!file.local_path || !can_open_local()) return "";
  const path = escape_html(file.local_path);
  return ` title="${path}"${preview ? ` data-local-path="${path}"` : ""}`;
}

/** A download link's attributes, including metadata for cloud loading and deferred downloads. */
function attachment_download_link(file) {
  const url = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  const by_blob = files_by_blob();
  return { href: by_blob ? "#" : `${url}?download=1`,
    ...(by_blob || can_cloud_load_attachment(file) ? { "data-relay-href": url } : {}),
    "data-file-name": file.file_name, "data-attachment-room": file.room_id,
    "data-attachment-id": file.id, "data-file-size": Number(file.size) || 0, "data-storage": file.storage || "" };
}

function attachment_download_attributes(file) {
  return Object.entries(attachment_download_link(file)).map(([key, value]) => `${key}="${escape_html(value)}"`).join(" ");
}

/**
 * Turn `[图片 #n]` / `[文件 #n]` in a rendered message into a link to its n-th attachment: a preview for what the page
 * can show, a download for the rest. Text outside the attachment count stays as written.
 * When `inlined` is passed, each image's first reference also places that image in a two-column grid right after its
 * paragraph or list item (so mid-sentence references never split a line and adjacent screenshots sit side by side);
 * a paragraph or table cell holding only newly inlined images becomes that grid itself.
 */
const INLINE_FLUSH_AFTER = /^<\/(?:p|h[1-6])>$/i;
const INLINE_FLUSH_BEFORE = /^(?:<\/(?:li|td|th|blockquote|div|dd|dt)>|<(?:ul|ol|p|blockquote|pre|table|hr|div|h[1-6])(?:\s|>))/i;
const PLACEHOLDER_PATTERN = /\[(图片|文件) #(\d{1,4}|[0-9a-f]{32})\]/g;

function inline_image_grid(items, show_badge) {
  const cards = items.map(({ file, number }) => attachment_image_markup(file, { inline: true, badge: show_badge ? `#${number}` : "" })).join("");
  return `<div class="attachment-inline-grid" data-count="${items.length}">${cards}</div>`;
}

function link_attachment_placeholders(html, files = [], inlined = null) {
  // A share page made without its attachments says so, rather than showing a tag that looks like it should open.
  const omitted = (kind, number) => `<span class="attachment-placeholder is-omitted" title="${escape_html(t("分享时未包含附件"))}">${escape_html(kind === "图片"
    ? t("[图片 #{number} · 未包含在分享中]", { number }) : t("[文件 #{number} · 未包含在分享中]", { number }))}</span>`;
  if (!files?.length) return SHARE ? html.replace(/\[(图片|文件) #(\d{1,4})\]/g, (match, kind, number) => omitted(kind, number)) : html;
  // A message saved since files were numbered across the room names them by that number; an older one by its place
  // in the message, which shows as every placeholder fitting a place while not every one fits a number.
  const numbers = [...html.matchAll(/\[(?:图片|文件) #(\d{1,4})\]/g)].map(([, number]) => Number(number));
  const by_number = numbers.every(number => files.some(file => file.number === number)) || !numbers.every(number => number <= files.length);
  const show_badge = files.filter(file => file.content_type.startsWith("image/")).length > 1;
  const resolve_placeholder = (match, kind, reference, pending = null) => {
    const by_id = reference.length === 32;
    const file = by_id ? files.find(item => item.id === reference) : by_number ? files.find(item => item.number === Number(reference)) : files[Number(reference) - 1];
    const number = by_id ? file?.number ?? (files.indexOf(file) + 1) : reference;
    if (!file) return SHARE && !by_id ? omitted(kind, number) : match;
    if (pending && kind === "图片" && file.content_type.startsWith("image/") && !file.cleared_at && file.storage !== "object" && !inlined.has(file.id)) {
      inlined.add(file.id);
      pending.push({ file, number });
    }
    const previewable = file.content_type.startsWith("image/") || file.content_type === "application/pdf" || is_preview_attachment(file);
    // The stored `[图片 #n]` / `[文件 #n]` is protocol text; only the shown label follows the page language.
    const label = escape_html(kind === "图片" ? t("[图片 #{number}]", { number }) : t("[文件 #{number}]", { number }));
    if (file.cleared_at) return `<span class="attachment-placeholder is-cleared" title="${escape_html(file.storage === "object" ? (Date.parse(file.expires_at || "") <= Date.parse(file.cleared_at || "") ? t("这个临时文件已过期，已自动删除") : t("这个临时文件已删除")) : t("原文件已由房主清理以释放空间"))}">${label}</span>`;
    if (file.storage === "object") return file.stored && !SHARE
      ? `<a class="attachment-placeholder" href="#" data-object-href="${escape_html(`/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`)}" data-file-name="${escape_html(file.file_name)}" title="${escape_html(t("下载 {name}", { name: file.file_name }))}">${label}</a>`
      : `<span class="attachment-placeholder is-cleared" title="${escape_html(file.file_name)}">${label}</span>`;
    return previewable ? `<button type="button" class="attachment-placeholder" ${attachment_preview_attributes(file)} title="${escape_html(file.file_name)}">${label}</button>`
      : `<a class="attachment-placeholder" ${attachment_download_attributes(file)} download title="${escape_html(t("下载 {name}", { name: file.file_name }))}">${label}</a>`;
  };
  if (!inlined) return html.replace(PLACEHOLDER_PATTERN, (match, kind, reference) => resolve_placeholder(match, kind, reference));
  const output = [];
  let pending = [], code_depth = 0, local_file_link = false, bare_start = -1, bare_close = "", bare_only_images = false;
  for (const token of html.match(/<[^>]+>|[^<]+/g) || []) {
    if (token[0] === "<") {
      if (token.startsWith('<button type="button" class="markdown-file-link" ')) local_file_link = true;
      else if (token === "</button>") local_file_link = false;
      if (/^<(?:pre|code)(?:\s|>)/i.test(token)) code_depth += 1;
      else if (/^<\/(?:pre|code)>$/i.test(token)) code_depth = Math.max(0, code_depth - 1);
      if (code_depth === 0 && /^<p(?:\s|>)/i.test(token)) {
        if (pending.length) { output.push(inline_image_grid(pending, show_badge)); pending = []; }
        bare_start = output.length;
        bare_close = "</p>";
        bare_only_images = true;
        output.push(token);
      } else if (code_depth === 0 && /^<div\s+class="markdown-cell"(?:\s|>)/i.test(token)) {
        if (pending.length) { output.push(inline_image_grid(pending, show_badge)); pending = []; }
        output.push(token);
        bare_start = output.length;
        bare_close = "</div>";
        bare_only_images = true;
      } else if (code_depth === 0 && INLINE_FLUSH_AFTER.test(token)) {
        if (pending.length && bare_close === "</p>" && /^<\/p>$/i.test(token) && bare_start >= 0 && bare_only_images) {
          output.length = bare_start;
          output.push(inline_image_grid(pending, show_badge));
        } else {
          output.push(token);
          if (pending.length) output.push(inline_image_grid(pending, show_badge));
        }
        pending = [];
        bare_start = -1;
        bare_close = "";
        bare_only_images = false;
      } else if (code_depth === 0 && INLINE_FLUSH_BEFORE.test(token)) {
        if (pending.length && bare_close === "</div>" && /^<\/div>$/i.test(token) && bare_start >= 0 && bare_only_images) {
          output.length = bare_start;
          output.push(inline_image_grid(pending, show_badge));
        } else if (pending.length) {
          output.push(inline_image_grid(pending, show_badge));
        }
        pending = [];
        bare_start = -1;
        bare_close = "";
        bare_only_images = false;
        output.push(token);
      } else {
        if (bare_start >= 0 && !/^<br\s*\/?>$/i.test(token)) bare_only_images = false;
        output.push(token);
      }
      continue;
    }
    if (code_depth > 0 || local_file_link) { output.push(token); continue; }
    let last_index = 0, built = "";
    PLACEHOLDER_PATTERN.lastIndex = 0;
    for (let match; (match = PLACEHOLDER_PATTERN.exec(token));) {
      const gap = token.slice(last_index, match.index);
      if (bare_only_images && gap.trim()) bare_only_images = false;
      const before = pending.length;
      const link = resolve_placeholder(match[0], match[1], match[2], pending);
      last_index = match.index + match[0].length;
      const punctuation = link !== match[0] && token.slice(last_index).match(/^[，。！？、；：,.!?;:]+/)?.[0];
      built += gap + (punctuation ? `<span class="attachment-reference-end">${link}${punctuation}</span>` : link);
      if (punctuation) {
        last_index += punctuation.length;
        bare_only_images = false;
      }
      if (bare_only_images && pending.length === before) bare_only_images = false;
    }
    const tail = token.slice(last_index);
    if (bare_only_images && tail.trim()) bare_only_images = false;
    output.push(built + tail);
  }
  if (pending.length) output.push(inline_image_grid(pending, show_badge));
  return output.join("");
}

// The largest box a message image shows in (frontend/markdown.css `.attachment-image img`).
const ATTACHMENT_IMAGE_MAX_WIDTH = 360, ATTACHMENT_IMAGE_MAX_HEIGHT = 320;
// Round the layout box in CSS so its intrinsic size still responds to the available width.
const ROUND_MEDIA_HEIGHT = ' style="height: calc-size(auto, round(up, size, 1px))"';

/**
 * The size an image the site measured shows at, as CSS variables on its button: the image and its loading box both
 * take it, so the image arriving pushes nothing below it down (2026-11-17: a screenshot growing from the 160×120 box
 * to 320px moved the cards under it on a phone). An image without a size keeps the box and its own height.
 */
function attachment_image_style(file) {
  const width = Number(file.width), height = Number(file.height);
  if (!(width > 0 && height > 0)) return "";
  const shown = Math.max(1, Math.floor(Math.min(width, ATTACHMENT_IMAGE_MAX_WIDTH, ATTACHMENT_IMAGE_MAX_HEIGHT * width / height)));
  return ` style="--image-width: ${shown}px; --image-natural-width: ${width}px; --image-ratio: ${width} / ${height}; --image-ratio-num: ${(width / height).toFixed(4)}"`;
}

/** Render immutable file cards shared by messages, original-message dialogs, and themes. */
/** Where the smaller copy of an image attachment is read. */
function attachment_thumbnail_route(file) {
  return `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/thumbnail`;
}

/** A file whose bytes the owner cleared: name, size and an image's kept thumbnail; nothing to open or download. */
function cleared_attachment_markup(file) {
  const name = escape_html(file.file_name);
  const thumb = file.thumbnail_url && !SHARE ? attachment_thumbnail_route(file) : "";
  const local = thumb && relay_files.get(thumb);
  const source = !thumb ? "" : typeof local === "string" ? `src="${escape_html(local)}"` : files_by_blob() ? `data-relay-src="${thumb}"` : `src="${thumb}"`;
  const icon = source ? `<img ${source} alt="${name}" loading="lazy" class="attachment-cleared-thumb">` : attachment_file_icon(file.file_name);
  // A cloud space file goes when its retention days are over or someone deletes it from the cloud space.
  const object = file.storage === "object";
  const lapsed = object && Date.parse(file.expires_at || "") <= Date.parse(file.cleared_at || "");
  const title = !object ? t("原文件已由房主清理以释放空间") : lapsed ? t("这个临时文件已过期，已自动删除") : t("这个临时文件已删除");
  const note = !object ? t("已清理 · {size}", { size: attachment_size(file.size) }) : lapsed ? t("临时文件 · {size} · 已过期", { size: attachment_size(file.size) }) : t("临时文件 · {size} · 已删除", { size: attachment_size(file.size) });
  return `<div class="attachment-file is-cleared" title="${escape_html(title)}"><span class="attachment-file-main">${icon}<span class="attachment-name"><span>${name}</span><small>${escape_html(note)}</small></span></span></div>`;
}

/**
 * A file kept in object storage: no preview or player, as its bytes are not on the site; a download asks the site for a
 * short-lived link first (download_object_file).
 */
function object_attachment_markup(file) {
  const name = escape_html(file.file_name);
  const kind = attachment_kind(file.file_name)[0];
  // A message cannot take a file whose upload was never confirmed, so one shown unconfirmed (an imported room's) has no
  // file to give. A share page carries no object storage files.
  const note = !file.stored ? t("{kind} · {size} · 文件已不在对象存储中", { kind, size: attachment_size(file.size) }) : SHARE ? t("临时文件 · {size} · 未包含在分享中", { size: attachment_size(file.size) })
    : expired(file) ? t("临时文件 · {size} · 已过期", { size: attachment_size(file.size) }) : "";
  if (note) return `<div class="attachment-file is-cleared" data-object-state="${file.stored ? "shared" : "unavailable"}"><span class="attachment-file-main">${attachment_file_icon(file.file_name)}<span class="attachment-name"><span title="${name}">${name}</span><small>${escape_html(note)}</small></span></span></div>`;
  const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  const label = escape_html(t("下载 {name}", { name: file.file_name }));
  const link = `href="#" data-object-href="${escape_html(path)}" data-file-name="${name}"`;
  if (/^(audio|video)\//.test(file.content_type)) return object_media_markup(file, link, label);
  return `<div class="attachment-file" data-object-state="stored"${attachment_local_title(file)}><a class="attachment-file-main" ${link} aria-label="${label}">${attachment_file_icon(file.file_name)}<span class="attachment-name"><span title="${name}">${name}</span><small>${escape_html(t("临时文件 · {size}", { size: attachment_size(file.size) }))}${expiry_markup(file) ? ` · ${expiry_markup(file)}` : ""}</small></span></a>
    ${attachment_actions(file)}</div>`;
}

/**
 * A temporary cloud video or audio plays in place like a computer's file (user #24195); its bytes load only when asked,
 * through a short-lived signed link, so drawing a message signs nothing.
 */
function object_media_markup(file, link, label) {
  const name = escape_html(file.file_name);
  const tag = file.content_type.startsWith("video/") ? "video" : "audio";
  const skinned = Boolean(customElements.get(`${tag}-player`));
  const poster = tag === "video" ? 'poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" ' : "";
  const height = !skinned && tag === "video" ? ROUND_MEDIA_HEIGHT : "";
  const media = `<${tag} ${poster}${skinned ? "" : "controls "}preload="none" playsinline aria-label="${name}"${height}></${tag}>`;
  const expiry = expiry_markup(file);
  const size = `<small>${escape_html(t("临时文件 · {size}", { size: attachment_size(file.size) }))}${expiry ? ` · ${expiry}` : ""}</small>`;
  return `<div class="attachment-media attachment-${tag}" data-object-state="stored"${attachment_local_title(file)}>${skinned ? `<${tag}-player><${tag}-skin class="attachment-player">${media}</${tag}-skin></${tag}-player>` : media}
    <span class="attachment-media-failed">${escape_html(t("浏览器无法播放这个文件的格式，请点下面的文件名下载后用本机软件打开。"))}</span>
    <div class="attachment-media-bar"><button type="button" class="attachment-media-name" data-attachment-load ${attachment_data_attributes(file)}>${escape_html(t("点击加载媒体"))}<small>${attachment_size(file.size)}</small></button><a class="attachment-media-name" ${link} title="${label}">${name}${size}</a>${attachment_actions(file)}</div></div>`;
}

// What a cloud space file can be looked at as: the type only picks the viewer, anything else is downloaded.
const CLOUD_PREVIEW_TYPES = /^(image|video|audio)\/|^application\/pdf$/;
// A player whose link expired asks for a new one at most this often, so a file that cannot play does not loop.
const CLOUD_RELINK_MIN_MS = 5000;

/** Whether a cloud space file opens in a viewer. */
function cloud_previewable(file) {
  return CLOUD_PREVIEW_TYPES.test(String(file?.content_type || ""));
}

/** A cloud space file's content route on the site: a copied file names its own, an attachment has its room's. */
function cloud_content_route(file) {
  return file.kind === "cloud_file" && file.url ? file.url
    : `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
}

/** A short-lived (600 s) link straight to the storage, signed by the site for this file. */
async function cloud_link(file, download = false) {
  return (await request_json(`${cloud_content_route(file)}?link=1${download ? "&download=1" : ""}`)).url;
}

/**
 * Look at a cloud space file without downloading it: an image in the image viewer, audio or video in a player that the
 * browser reads in parts, a PDF in a new tab (the file preview reads files whole, too much for these). Nothing of the
 * file is fetched before this, so messages never sign links just to be drawn.
 */
async function preview_cloud_file(file, images = []) {
  const type = String(file.content_type || "");
  if (type === "application/pdf") {
    // Opened before the link is read, so the browser does not take it for a popup.
    const tab = window.open("", "_blank");
    try {
      window.discuss_view?.write_tab_loading?.(tab, { title: file.file_name, label: t("正在打开…") });
      const url = await cloud_link(file);
      // The storage's page gets no handle back to this one.
      if (tab) { tab.opener = null; tab.location.href = url; }
      else window.location.assign(url);
    } catch (error) { tab?.close(); throw error; }
    return;
  }
  if (type.startsWith("image/") && state.image_viewer) {
    const index = images.findIndex(item => item.id === file.id);
    const sources = (index < 0 ? [file] : images).map(item => ({ ...item, cloud_preview: !item.room_attachment }));
    return state.image_viewer(sources, Math.max(0, index));
  }
  return open_cloud_player(file);
}

/**
 * Play a cloud space file (or show an image on the classic page) over the page. A link expires after ten minutes: when
 * the player then fails, it asks for a new link and carries on from where it was.
 */
async function open_cloud_player(file) {
  const type = String(file.content_type || "");
  const tag = type.startsWith("video/") ? "video" : type.startsWith("audio/") ? "audio" : "img";
  const overlay = document.createElement("div");
  overlay.className = "cloud-player";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", file.file_name || "");
  overlay.innerHTML = `<div class="cloud-player-bar"><span>${escape_html(file.file_name || "")}</span><button type="button" class="cloud-player-close" aria-label="${escape_html(t("关闭"))}">×</button></div>
    <div class="cloud-player-stage">
      <div class="cloud-player-loading" role="status" hidden><canvas aria-hidden="true"></canvas><span>${escape_html(t("正在打开…"))}</span></div>
      ${tag === "img" ? `<img class="cloud-player-media" alt="${escape_html(file.file_name || "")}">` : `<${tag} class="cloud-player-media" controls autoplay playsinline></${tag}>`}
    </div>`;
  const stage = overlay.querySelector(".cloud-player-stage");
  const media = overlay.querySelector(".cloud-player-media");
  const loading = overlay.querySelector(".cloud-player-loading");
  let orb;
  let last_link = 0;
  const set_loading = (waiting) => {
    loading.hidden = !waiting;
    stage.classList.toggle("is-loading", waiting);
    if (waiting) orb ??= window.discuss_view?.mount_loading_orb?.(loading.firstElementChild, { state: "connecting", size: 64 });
    else { orb?.destroy(); orb = null; }
  };
  const close = () => {
    document.removeEventListener("keydown", on_key, true);
    set_loading(false);
    if (media.pause) media.pause();
    media.onloadedmetadata = null;
    media.removeAttribute("src");
    overlay.remove();
  };
  const on_key = (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
  const load = async (position = 0) => {
    last_link = Date.now();
    set_loading(true);
    const url = await cloud_link(file);
    if (!overlay.isConnected) return;
    if (tag !== "img") media.onloadedmetadata = position > 0 ? () => { media.currentTime = position; media.play?.().catch(() => {}); } : null;
    media.src = url;
  };
  for (const event of tag === "img" ? ["load"] : ["loadeddata", "canplay"]) {
    media.addEventListener(event, () => set_loading(false));
  }
  media.addEventListener("error", () => {
    if (!overlay.isConnected) return;
    if (Date.now() - last_link < CLOUD_RELINK_MIN_MS) {
      set_loading(false);
      notify("error", t("文件读取失败"));
      return;
    }
    load(tag === "img" ? 0 : media.currentTime || 0).catch(error => {
      if (!overlay.isConnected) return;
      set_loading(false);
      notify("error", error.message);
    });
  });
  overlay.addEventListener("click", (event) => { if (event.target === overlay || event.target === stage || event.target.closest(".cloud-player-close")) close(); });
  document.addEventListener("keydown", on_key, true);
  document.body.append(overlay);
  try { await load(); }
  catch (error) { if (overlay.isConnected) { close(); throw error; } }
}

/**
 * Download an object storage file: the site (on the paired computer too) answers a link straight to the storage, so the
 * bytes go neither through the site nor the relay. A file the storage cannot give (503) or no longer has (410) turns its
 * card unavailable instead of leaving a link that fails again.
 */
function download_object_file(event) {
  const link = event.target.closest?.("a[data-object-href]");
  if (!link) return;
  event.preventDefault();
  event.stopPropagation();
  const card = link.closest(".attachment-file");
  request_json(`${link.dataset.objectHref}?link=1&download=1`).then((result) => {
    const anchor = document.createElement("a");
    anchor.href = result.url;
    anchor.download = link.dataset.fileName || "";
    anchor.rel = "noopener";
    anchor.click();
  }).catch((error) => {
    if (card && [410, 503].includes(error.status)) {
      card.dataset.objectState = "unavailable";
      card.classList.add("is-cleared");
      card.querySelectorAll("a[data-object-href]").forEach(item => item.removeAttribute("href"));
      const note = card.querySelector(".attachment-name small");
      if (note) note.textContent = error.status === 410 ? t("文件已不在对象存储中") : t("对象存储暂不可用");
    }
    notify("error", error.message);
  });
}

const ATTACHMENT_ACTION_ICONS = {
  preview: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  cloud: '<path d="M12 13v8m-4-4 4-4 4 4"/><path d="M20 16.6A5 5 0 0 0 18 7h-1.3A8 8 0 1 0 4 15.3"/>',
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
};

/** Whether a sent file of this page's room can be copied to the account's cloud space (it stays on the computer too). */
function can_cloud_copy(file) {
  return Boolean(state.object_storage && !SHARE && file.id && file.room_id && !file.local_url && !file.cleared_at && file.storage !== "object");
}

// The attributes an attachment's controls carry, read back by attachment_action and the "⋯" menu.
function attachment_data_attributes(file) {
  return `data-attachment-room="${escape_html(file.room_id)}" data-attachment-id="${escape_html(file.id)}" data-file-name="${escape_html(file.file_name)}" data-content-type="${escape_html(file.content_type || "")}" data-file-size="${Number(file.size) || 0}" data-storage="${file.storage === "object" ? "object" : ""}" data-expires-at="${escape_html(file.expires_at || "")}"`;
}

/**
 * The one control on a file, media or cloud space attachment card (user 2026-11-28, #16463): a "⋯" at the same place on
 * every card, opening a menu of download, saving to the cloud space and landing in a project (attachment_menu_items).
 * Pressing the card itself still opens or downloads it; an image card has nothing, its viewer's toolbar has these.
 */
function attachment_actions(file) {
  const label = escape_html(t("{name} 的更多操作", { name: file.file_name }));
  return `<span class="attachment-actions"><button type="button" class="attachment-download attachment-more" data-attachment-more ${attachment_data_attributes(file)} aria-haspopup="menu" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ATTACHMENT_ACTION_ICONS.more}</svg></button></span>`;
}

/**
 * What one attachment's "⋯" menu offers, as `[action, label]`: a cloud space file previews (what a viewer shows, its card
 * itself downloads), downloads and lands in a project; a file of the room, with the cloud space set up, is saved there
 * (said with its progress while a copy is under way) and downloads: cloud first, as everywhere both appear (#16858).
 */
function attachment_menu_items(file) {
  check_cloud_copy(file);
  const keep = cloud_copy_item(file.id);
  const blocked = is_local_open_blocked(file.file_name);
  const local = can_open_local() && !file.cleared_at && !expired(file) ? [
    ["local-open", t("在本地打开"), blocked, blocked ? t("可执行文件不能直接打开，请在文件夹中查看") : ""],
    ["local-reveal", t("在文件夹中显示")],
  ] : [];
  if (file.storage === "object") {
    return [...(cloud_previewable(file) ? [["cloud-preview", t("预览")]] : []), ...(state.object_storage && !SHARE ? [keep] : []),
      ["object-download", t("下载")], ...local];
  }
  const cloud = !can_cloud_copy(file) ? [] : [keep];
  if (can_cloud_load_attachment(file)) cloud.push(["cloud-download", t("通过云盘下载")]);
  return [...cloud, ["download", t("下载")], ...local];
}

/**
 * The "转存到云盘" item of one attachment as `[action, label, disabled, title]`, as things stand (user #17059): kept
 * ("已转存到云盘", greyed out), under way (its percent, or "正在转存到云盘…" while the site gives none), or pressable,
 * with the reason of a failed try as its tooltip.
 */
function cloud_copy_item(id) {
  if (cloud_copied.has(id)) return ["cloud", t("已转存到云盘"), true, ""];
  if (cloud_copies.has(id)) return ["cloud", copy_progress_label(cloud_copies.get(id)), true, ""];
  return ["cloud", t("转存到云盘"), false, cloud_copy_failures.get(id) || ""];
}

/** A copy's progress in words: its percent once the site reports one, else that it is under way. */
const copy_progress_label = (percent) => percent > 0 ? t("正在转存到云盘 {percent}%", { percent }) : t("正在转存到云盘…");

let attachment_menu = null;
/** Close the open "⋯" menu, if any. */
function close_attachment_menu() {
  if (!attachment_menu) return;
  attachment_menu.menu.remove();
  attachment_menu.control.setAttribute("aria-expanded", "false");
  document.removeEventListener("pointerdown", attachment_menu.outside, true);
  document.removeEventListener("keydown", attachment_menu.key, true);
  window.removeEventListener("resize", close_attachment_menu);
  document.removeEventListener("scroll", close_attachment_menu, true);
  attachment_menu = null;
}

/** Open the "⋯" menu of one attachment card under its button (above it when there is no room below). */
function open_attachment_menu(control) {
  const reopening = attachment_menu?.control === control;
  close_attachment_menu();
  if (reopening) return;
  const data = control.dataset;
  const file = { room_id: data.attachmentRoom, id: data.attachmentId, file_name: data.fileName, content_type: data.contentType || "", size: Number(data.fileSize) || 0,
    ...(data.storage ? { storage: data.storage } : {}), ...(data.expiresAt ? { expires_at: data.expiresAt } : {}) };
  const menu = document.createElement("div");
  menu.className = "attachment-menu channel-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = attachment_menu_items(file).map(([action, label, disabled = false, title = ""]) => `<button type="button" role="menuitem" data-attachment-action="${action}" ${attachment_data_attributes(file)}${disabled ? " aria-disabled=\"true\"" : ""}${title ? ` title="${escape_html(title)}"` : ""}>${escape_html(label)}</button>`).join("");
  document.body.append(menu);
  // From the button to the right and down (user #17059); to the left where the right has no room, up where below has none.
  const box = control.getBoundingClientRect(), height = menu.offsetHeight, width = menu.offsetWidth;
  const below = box.bottom + 4 + height <= window.innerHeight;
  const rightward = box.left + width <= window.innerWidth - 4;
  menu.style.top = `${below ? box.bottom + 4 : Math.max(4, box.top - 4 - height)}px`;
  menu.style.left = `${Math.max(4, rightward ? box.left : box.right - width)}px`;
  control.setAttribute("aria-expanded", "true");
  const outside = (event) => { if (!menu.contains(event.target) && !control.contains(event.target)) close_attachment_menu(); };
  const key = (event) => { if (event.key === "Escape") { event.preventDefault(); close_attachment_menu(); control.focus(); } };
  attachment_menu = { menu, control, outside, key };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", key, true);
  window.addEventListener("resize", close_attachment_menu);
  document.addEventListener("scroll", close_attachment_menu, true);
  menu.querySelector("button")?.focus();
}

// Attachments being copied to the cloud space and the percent each has reached, so a second click waits for the first.
const cloud_copies = new Map();
// Attachments this page has kept in the cloud drive ("转存到云盘"): the image viewer shows them as already kept.
const cloud_copied = new Set();
// Attachments whose copy in the cloud drive this page has asked the site about, so it asks once: after a reload the page
// does not remember what it kept, the site does (GET …/cloud-copy).
const cloud_copy_checked = new Set();
// The reason the last try to keep an attachment failed, shown on its item until it is tried again.
const cloud_copy_failures = new Map();

/** Ask the site once whether this attachment already has a copy in the cloud drive, and show what it says. */
function check_cloud_copy(file) {
  if (!file?.id || !file.room_id || SHARE || !state.object_storage || cloud_copy_checked.has(file.id) || cloud_copies.has(file.id)) return;
  cloud_copy_checked.add(file.id);
  request_json(`/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/cloud-copy`).then((answer) => {
    if (answer?.kind === "cloud_file" || answer?.status === "completed") cloud_copied.add(file.id);
    else return;
    refresh_cloud_copy_controls(file.id);
  }).catch(() => { /* No copy yet (404), or the site cannot say: the item stays pressable. */ });
}

/** Bring every "转存到云盘" control of one attachment (an open menu included) in line with its state. */
function refresh_cloud_copy_controls(id) {
  const [, label, disabled, title] = cloud_copy_item(id);
  for (const control of document.querySelectorAll(`[data-attachment-action="cloud"][data-attachment-id="${CSS.escape(id)}"]`)) {
    if (control.getAttribute("role") === "menuitem") control.textContent = label;
    control.title = title || label;
    control.setAttribute("aria-label", label);
    control.setAttribute("aria-disabled", disabled ? "true" : "false");
  }
}

/**
 * The "转存到云盘" of the image viewer and the preview window for one attachment: null when there is no such button (no
 * cloud space set up, or a share page), else why it is greyed out, or "" when it can be pressed. The button stays in
 * place either way (user #16458).
 */
function attachment_cloud_block(file) {
  if (!state.object_storage || SHARE) return null;
  if (!file?.id) return t("只有消息里的附件可以从这里转存到云盘");
  if (cloud_copied.has(file.id)) return t("已转存到云盘");
  check_cloud_copy(file);
  if (cloud_copies.has(file.id)) return copy_progress_label(cloud_copies.get(file.id));
  // A temporary file in the cloud space is copied there as a drive file, on the cloud side.
  if (file.storage === "object" || file.cloud_preview) return expired(file) ? t("这个临时文件已过期") : "";
  return can_cloud_copy(file) ? "" : t("发送完成后才能转存到云盘");
}
// How often a copy's progress is asked for, and how long before the page stops asking (the site carries on regardless).
const CLOUD_COPY_POLL_MS = 1000, CLOUD_COPY_POLL_LIMIT_MS = 30 * 60 * 1000;

/** Show a copy's progress on every icon of that attachment, or the plain icon again once it is over (`percent` null). */
function show_cloud_copy(id, file_name, percent) {
  if (percent === null) cloud_copies.delete(id);
  else { cloud_copies.set(id, percent); cloud_copy_failures.delete(id); }
  refresh_cloud_copy_controls(id);
}

/**
 * Copy one attachment to the cloud space. The site answers at once with a task (or the copy it already has) and does the
 * upload itself, as a relayed request may wait only seconds; the page asks how far it has come until it is done.
 *
 * The work is handed to the file page's transfer list (frontend/transfers.js listens for "discuss:transfer" and marks
 * the event `accepted`), so it shows beside the page's other transfers; without the workspace it runs here alone. Either
 * way the cloud icon on the card shows the percent.
 */
async function copy_attachment_to_cloud(room_id, id, file_name) {
  const route = `/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(id)}/cloud-copy`;
  const work = async (report, remember_task = () => {}) => {
    let answer = await request_json(route, {});
    // The site's task, kept by the transfer list so a reload follows it on instead of calling it interrupted.
    if (answer.task_id) remember_task(answer.task_id, { room_id, attachment_id: id });
    const started = Date.now();
    // A cloud file view (`kind: "cloud_file"`) is a copy already made; anything else is a task to follow.
    while (answer.kind !== "cloud_file" && answer.status !== "completed") {
      if (answer.status === "failed") throw new Error(answer.error || t("转存到云盘失败"));
      if (Date.now() - started > CLOUD_COPY_POLL_LIMIT_MS) throw new Error(t("转存到云盘超时，请稍后在云空间里查看是否已完成"));
      report(Number(answer.progress) || 0);
      await new Promise(resolve => setTimeout(resolve, CLOUD_COPY_POLL_MS));
      answer = await request_json(route);
    }
    return answer;
  };
  const finish = (error = null) => {
    if (error) cloud_copy_failures.set(id, t("上次转存失败：{reason}", { reason: error.message }));
    else cloud_copied.add(id);
    show_cloud_copy(id, file_name, null);
    if (error) notify("error", t("“{name}”转存到云盘失败：{reason}", { name: file_name, reason: error.message }));
    else {
      notify("info", t("“{name}”已转存到云盘", { name: file_name }));
    }
  };
  show_cloud_copy(id, file_name, 0);
  let settle = () => {};
  const settled = new Promise((resolve) => { settle = resolve; });
  const detail = { name: file_name, kind: "copy", accepted: false,
    run: ({ progress = () => {}, task } = {}) => work((share) => { progress(share); show_cloud_copy(id, file_name, Math.min(99, Math.floor(share * 100))); }, task),
    done: (result) => { finish(); settle(result || null); },
    failed: (error, cancelled) => { if (cancelled) show_cloud_copy(id, file_name, null); else finish(error); settle(null); } };
  document.dispatchEvent(new CustomEvent("discuss:transfer", { detail }));
  if (detail.accepted) return settled;
  try { const result = await detail.run(); finish(); return result || null; }
  catch (error) { finish(error); return null; }
}

/**
 * Act on an attachment's "⋯" or one item of its menu: preview opens the viewer, download saves it, cloud keeps it in the
 * cloud drive. Any item closes the menu.
 */
function attachment_action(event) {
  const more = event.target.closest?.("[data-attachment-more]");
  if (more) {
    event.preventDefault();
    event.stopPropagation();
    open_attachment_menu(more);
    return;
  }
  const control = event.target.closest?.("[data-attachment-action]");
  if (!control) return;
  event.preventDefault();
  event.stopPropagation();
  close_attachment_menu();
  if (control.getAttribute("aria-disabled") === "true") return;
  const { attachmentAction: action, attachmentRoom: room_id, attachmentId: id, fileName: file_name } = control.dataset;
  const cloud_file = { room_id, id, file_name, content_type: control.dataset.contentType || "", size: Number(control.dataset.fileSize) || 0, storage: "object", room_attachment: true,
    ...(control.dataset.expiresAt ? { expires_at: control.dataset.expiresAt } : {}) };
  if (action === "local-open" || action === "local-reveal") {
    run_action(() => open_attachment_local(room_id, id, action === "local-open" ? "open" : "reveal"));
    return;
  }
  if (action === "cloud-preview") { run_action(() => preview_cloud_file(cloud_file)); return; }
  if (action === "cloud-download") { download_attachment_via_cloud(attachment_link_file(control)); return; }
  if (action === "object-download") {
    const link = document.querySelector(`.attachment-file [data-attachment-more][data-attachment-id="${CSS.escape(id)}"]`)?.closest(".attachment-file")?.querySelector("a[data-object-href]");
    link?.click();
    return;
  }
  if (action === "preview") {
    const card = control.closest(".attachment-file, .attachment-media, .attachment-image")?.querySelector("[data-preview-attachment]") || control.closest("[data-preview-attachment]");
    if (card) run_action(() => preview_attachment({ ...card.dataset, room_id: card.dataset.attachmentRoom, id: card.dataset.previewAttachment }));
    return;
  }
  if (action === "download") {
    const file = attachment_link_file(control);
    const link = attachment_download_link(file);
    run_action(() => download_attachment_link(file, link["data-relay-href"], link.href));
    return;
  }
  if (action !== "cloud" || cloud_copies.has(id)) return;
  copy_attachment_to_cloud(room_id, id, file_name);
}

/** A message image as its preview button, shown in the list or where the answer refers to it. */
function attachment_image_markup(file, { inline = false, badge = "" } = {}) {
  if (file.cleared_at) return cleared_attachment_markup(file);
  if (file.storage === "object") return object_attachment_markup(file);
  const original = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  const inline_attr = inline ? ` data-inline-image="${escape_html(file.id)}"` : "";
  const badge_attr = badge ? ` data-image-badge="${escape_html(badge)}"` : "";
  if (!SHARE && !file.thumbnail_url && large_relay_attachment(file) && !file.local_url && !relay_files.get(original)) {
    const name = escape_html(file.file_name);
    return `<div class="attachment-file"><button type="button" class="attachment-file-main" ${attachment_preview_attributes(file)}${inline_attr}${badge_attr}>
      ${attachment_file_icon(file.file_name)}<span class="attachment-name"><span title="${name}">${name}</span><small>${attachment_size(file.size)}</small></span></button>${inline ? "" : attachment_actions(file)}</div>`;
  }
  // The smaller copy, where the image has one, unless the original is already here (a share page carries originals only).
  const url = file.thumbnail_url && !SHARE && !relay_files.own?.has(original) ? attachment_thumbnail_route(file) : original;
  // `local_url`: this page's own copy of a file still being sent (the sending card).
  const local_preview = file.local_url || relay_files.get(url);
  const source = typeof local_preview === "string" ? `src="${escape_html(local_preview)}"` : files_by_blob() ? `data-relay-src="${url}"` : `src="${url}"`;
  // Nothing lies over the picture (user 2026-11-28, #16458): saving and copying are in the image viewer's toolbar.
  return `<button type="button" class="attachment-image" ${attachment_preview_attributes(file)}${inline_attr}${badge_attr}${attachment_image_style(file) || ROUND_MEDIA_HEIGHT}>
      <img ${source} alt="${escape_html(file.file_name)}" loading="lazy"></button>`;
}

function attachment_markup(files = []) {
  if (!files.length) return "";
  return `<div class="message-attachments">${files.map(file => {
    if (file.cleared_at) return cleared_attachment_markup(file);
    if (file.storage === "object") return object_attachment_markup(file);
    const url = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
    const name = escape_html(file.file_name);
    const preview_attributes = attachment_preview_attributes(file);
    // Files of the computer's rooms are not on this website: they are read through the relay once shown or clicked.
    const local_preview = file.content_type.startsWith("image/") && relay_files.get(url);
    const source = typeof local_preview === "string" ? `src="${escape_html(local_preview)}"` : files_by_blob() ? `data-relay-src="${url}"` : `src="${url}"`;
    const download = attachment_download_attributes(file);
    if (file.content_type.startsWith("image/")) return attachment_image_markup(file);
    // Audio and video play in place with the browser's own controls; a format it cannot decode still has its download.
    if (/^(audio|video)\//.test(file.content_type)) {
      const tag = file.content_type.startsWith("video/") ? "video" : "audio";
      // The Vue workspace registers the Video.js players (Chinese labels, speed, full screen); the classic page has none.
      const skinned = Boolean(customElements.get(`${tag}-player`));
      // A transparent poster lets the themed surface show before the browser decodes the first frame.
      const poster = tag === "video" ? 'poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" ' : "";
      const manual = large_relay_attachment(file);
      const height = !skinned && tag === "video" ? ROUND_MEDIA_HEIGHT : "";
      const media = `<${tag} ${manual ? "" : source} ${poster}${skinned ? "" : "controls "}preload="${manual ? "none" : "metadata"}" playsinline aria-label="${name}"${height}></${tag}>`;
      const load = manual ? `<button type="button" class="attachment-media-name" data-attachment-load ${attachment_data_attributes(file)}>${escape_html(t("点击加载媒体"))}<small>${attachment_size(file.size)}</small></button>` : "";
      return `<div class="attachment-media attachment-${tag}"${attachment_local_title(file)}>${skinned ? `<${tag}-player><${tag}-skin class="attachment-player">${media}</${tag}-skin></${tag}-player>` : media}
        <span class="attachment-media-failed">${escape_html(t("浏览器无法播放这个文件的格式，请点下面的文件名下载后用本机软件打开。"))}</span>
        <div class="attachment-media-bar">${load}<a class="attachment-media-name" ${download} download title="${escape_html(t("下载 {name}", { name: file.file_name }))}">${name}<small>${attachment_size(file.size)}</small></a>${attachment_actions(file)}</div></div>`;
    }
    const content = `${attachment_file_icon(file.file_name)}<span class="attachment-name"><span title="${name}">${name}</span><small>${attachment_kind(file.file_name)[0]} · ${attachment_size(file.size)}</small></span>`;
    const previewable = file.content_type === "application/pdf" || is_preview_attachment(file);
    return `<div class="attachment-file"${attachment_local_title(file)}>${previewable
      ? `<button type="button" class="attachment-file-main" ${preview_attributes}>${content}</button>`
      : `<a class="attachment-file-main" ${download} download aria-label="${escape_html(t("下载 {name}", { name: file.file_name }))}">${content}</a>`}
      ${attachment_actions(file)}</div>`;
  }).join("")}</div>`;
}

/** Read the directory first. Shared pages and older services use the whole-file viewer. */
async function read_zip_directory(room_id, path, root, attachment) {
  if (SHARE) return null;
  const route = attachment ? `/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(attachment.id)}/zip` : "";
  try {
    const result = route ? await request_json(route) : await manage_room_files(room_id, { op: "zip-list", path, root });
    return result.entries.map(entry => ({ ...entry, read: () => route
      ? read_room_file(route + "?entry=" + encodeURIComponent(entry.path).replace(/[.'!()*]/g, char => "%" + char.charCodeAt(0).toString(16)))
      : read_project_zip_entry(room_id, path, root, entry) }));
  } catch (error) {
    if (error.status === 404 || (!route && /文件操作只能为|file operation must be/i.test(error.message))) return null;
    throw error;
  }
}

/** Read just the chosen entry; check every part belongs to the same archive version. */
async function read_project_zip_entry(room_id, path, root, entry) {
  if (entry.size > 64 * 1024 * 1024) throw new Error(t('压缩包内单个文件最多预览 64 MiB'));
  const bytes = new Uint8Array(entry.size);
  let offset = 0, version;
  do {
    const part = await manage_room_files(room_id, { op: "zip-entry", path, root, entry_path: entry.path, offset });
    const chunk = base64_to_bytes(part.data);
    if (part.offset !== offset || part.total !== bytes.length || (offset && version !== part.version)
        || offset + chunk.length > bytes.length || (!chunk.length && offset < bytes.length)) throw new Error(t('无法读取这个压缩包条目'));
    version = part.version;
    bytes.set(chunk, offset);
    offset += chunk.length;
  } while (offset < bytes.length);
  return bytes;
}

/** Close previews and release document workers and in-flight canvas renders. */
function close_attachment_preview() {
  const preview = state.attachment_preview;
  state.attachment_preview = null;
  preview?.render_task?.cancel();
  if (preview?.task) preview.task.destroy().catch(() => {});
  element("attachment-image")?.removeAttribute("src");
}

/** Open images or the local PDF.js reader without leaving the discussion. */
/**
 * An attachment's address for reading its bytes: its route on this website, or, for the computer's rooms, a Blob URL
 * read through the relay (cached, so a thumbnail already shown costs nothing).
 */
async function attachment_url(file, { relay_only = false, via_cloud = false, download = false, signal, takeover = true, on_cloud, on_copy } = {}) {
  signal?.throwIfAborted();
  // A cloud space file is read straight from the storage through a link the site signs when it is opened.
  if (file.cloud_preview || file.storage === "object") return cloud_link(file, download);
  const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  if (via_cloud) {
    if (!state.object_storage) throw new Error(t('对象存储未配置'));
    if (!can_use_attachment_cloud()) throw new Error(t('需要管理员登录'));
    if (Number(file.size) > OBJECT_MAX_BYTES) {
      throw new Error(t('附件过大，无法通过中转整包读取，请在电脑的本地网页下载'));
    }
    const interrupted = takeover !== false && abort_relay_file(path, CLOUD_SWITCH);
    try {
      const url = await temporary_attachment_url(file, download, on_copy);
      signal?.throwIfAborted();
      return download ? url : backfill_attachment_image(file, path, url);
    } finally {
      if (!download && interrupted && signal?.aborted) resume_attachment_images(file, path);
    }
  }
  if (relay_only && files_by_blob()) {
    if (Number(file.size) > relay_whole_file_limit()) {
      throw new Error(t('附件过大，无法通过中转整包读取，请在电脑的本地网页下载'));
    }
    return relay_file_url(path, { urgent: true, size: Number(file.size) });
  }
  return files_by_blob() || (!relay_only && large_relay_attachment(file))
    ? requested_attachment_url(file, path, download, { on_cloud, signal }) : path;
}

function attachment_relay_fallback(file, url, { signal } = {}) {
  if (!file || opened_on_this_computer() || SHARE || file.storage === "object" || !/^https?:\/\//i.test(url)
      || new URL(url).origin === location.origin) return null;
  return () => open_attachment_url(file, { signal, relay_only: true });
}

/** Keep ordinary preview URLs, but sign an external cloud preview again with download disposition. */
function attachment_url_is_external(url) {
  return /^https?:\/\//i.test(url) && new URL(url).origin !== location.origin;
}

function attachment_preview_download_url(file, url) {
  if (attachment_url_is_external(url)) {
    return attachment_url(file, { via_cloud: true, download: true });
  }
  if (can_cloud_load_attachment(file)) {
    const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
    if (!url || new URL(url, location.origin).href === new URL(path, location.origin).href) return timed_attachment_download(file, path);
  }
  return url || attachment_url(file, { download: true });
}

function large_relay_attachment(file) {
  const limit = (state.object_threshold_mib || 20) * 1024 * 1024;
  return Boolean(!opened_on_this_computer() && !SHARE && file.storage !== "object" && Number(file.size) > limit);
}

function can_use_attachment_cloud() {
  return !opened_on_this_computer() && !SHARE && state.object_storage
    && Boolean(state.remote_rooms || state.entry_account || state.admin?.logged_in);
}

/** Whether a remote browser can manually load a normal local attachment through the temporary outbound cloud route. */
function can_cloud_load_attachment(file) {
  if (!can_use_attachment_cloud() || !file?.id || !file.room_id) return false;
  if (file.storage === "object" || file.cloud_preview || file.local_url || file.cleared_at) return false;
  const size = Number(file.size);
  return size > 0 && size <= OBJECT_MAX_BYTES;
}

function can_cloud_open_attachment(file) {
  return can_cloud_load_attachment(file) && file.html_kind !== "multi" && !/\.zip$/i.test(file.file_name)
    && (is_preview_attachment(file) || /^(image\/|video\/|audio\/|application\/pdf$)/i.test(file.content_type || ""));
}

/** A preview waiter can leave without cancelling the card's shared relay read. */
function wait_for_attachment_read(pending, signal) {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      signal.removeEventListener("abort", abort);
      settle(value);
    };
    const abort = () => finish(reject, signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending.then(value => finish(resolve, value), error => finish(reject, error));
  });
}

async function open_attachment_url(file, { signal, relay_only = false, takeover = true, on_cloud, on_cloud_transfer, on_progress, whole = false } = {}) {
  signal?.throwIfAborted();
  const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  const shared_copy = !relay_only && temporary_attachment_copies.has(temporary_attachment_route(file));
  const interrupted = !shared_copy && takeover !== false && abort_relay_file(path);
  const show = url => {
    signal?.throwIfAborted();
    return backfill_attachment_image(file, path, url);
  };
  try {
    if (takeover === false) {
      const shared = relay_files.get(path);
      if (shared) return typeof shared === "string" ? shared : wait_for_attachment_read(shared, signal);
    }
    if (shared_copy) {
      on_cloud?.();
      try { return await attachment_url(file, { via_cloud: true, signal, takeover: false }); }
      catch {
        signal?.throwIfAborted();
        on_cloud?.(false);
        const shared = relay_files.get(path);
        if (typeof shared === "string") return show(shared);
        if (shared) return show(await wait_for_attachment_read(shared, signal));
      }
    }
    const size = Number(file.size);
    const ordinary = relay_only || can_cloud_open_attachment(file) && (!files_by_blob() || size <= relay_whole_file_limit());
    if (whole && signal && !relay_only && !files_by_blob() && on_cloud_transfer && ordinary && !large_relay_attachment(file)
        && size <= HOSTED_DOWNLOAD_MEMORY_LIMIT) {
      const read = (read_signal, progress) => hosted_attachment_blob(path, read_signal, progress);
      const bytes = await adaptive_attachment_read(file, signal, read, { on_cloud, on_cloud_transfer, on_progress });
      return show(typeof bytes === "string" ? bytes : transient_attachment_url(bytes, signal));
    }
    if (!signal || !files_by_blob() || SHARE || file.cloud_preview || file.storage === "object" || size > relay_whole_file_limit() && !relay_only) {
      return show(await attachment_url(file, { relay_only: ordinary, on_cloud, signal }));
    }
    const cached_url = relay_files.get(path);
    if (typeof cached_url === "string") return show(cached_url);
    const scope = attachment_cache_scope();
    const cached = scope && !removed_attachment_path(path) ? await lookup_cached_attachment(scope, path) : null;
    signal.throwIfAborted();
    const read = (read_signal, progress) => relay_room_bytes(path, {
      parallel: RELAY_URGENT_PARTS, size, signal: read_signal, on_progress: progress,
    });
    const bytes = cached?.blob || (ordinary && !relay_only && takeover && on_cloud_transfer
      ? await adaptive_attachment_read(file, signal, read, {
        on_cloud, on_cloud_transfer, on_progress,
        ...(/^image\//i.test(file.content_type || "") ? { paint: decode_cloud_image } : {}),
      })
      : await read(signal, on_progress));
    signal.throwIfAborted();
    if (typeof bytes === "string") return show(bytes);
    const blob = bytes;
    if (scope !== attachment_cache_scope() || removed_attachment_path(path)) throw new Error(t('附件读取失败'));
    const saved = relay_files.get(path);
    if (typeof saved === "string") return show(saved);
    const url = URL.createObjectURL(blob);
    relay_files.set(path, url);
    if (cached && !cached.blob) keep_cached_attachment(scope, path, blob, cached.epoch);
    return show(url);
  } finally {
    if (interrupted && signal?.aborted) resume_attachment_images(file, path);
  }
}

function transient_attachment_url(blob, signal) {
  const url = URL.createObjectURL(blob);
  if (signal.aborted) URL.revokeObjectURL(url);
  else signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
  return url;
}

const temporary_attachment_copies = new Map();

/** Keep only the in-flight copy shared; the site reuses its temporary copy and signs each download afresh. */
async function requested_attachment_url(file, path, download = false, { on_cloud, signal } = {}) {
  const size = Number(file.size);
  const large = large_relay_attachment(file);
  if (large && can_use_attachment_cloud() && size <= OBJECT_MAX_BYTES) {
    on_cloud?.();
    try { return await temporary_attachment_url(file, download); }
    catch {
      signal?.throwIfAborted();
      on_cloud?.(false);
      // Use the original route if the temporary copy is unavailable.
    }
  }
  if (!files_by_blob()) return download ? `${path}?download=1` : path;
  if (large && size > relay_whole_file_limit()) {
    throw new Error(t('附件过大，无法通过中转整包读取，请在电脑的本地网页下载'));
  }
  return relay_file_url(path, { urgent: true, size });
}

function temporary_attachment_route(file) {
  return `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/cloud-copy?purpose=outbound`;
}

async function temporary_attachment_url(file, download, on_copy) {
  const route = temporary_attachment_route(file);
  let copy = temporary_attachment_copies.get(route);
  if (!copy) {
    copy = wait_for_attachment_copy(route).finally(() => temporary_attachment_copies.delete(route));
    temporary_attachment_copies.set(route, copy);
  }
  const cloud_file = await copy;
  on_copy?.();
  const room = encodeURIComponent(file.room_id);
  const status = await request_json(`/api/rooms/${room}/cloud-files/${encodeURIComponent(cloud_file.id)}/content?link=1&download=${download ? 1 : 0}`, undefined, false);
  return status.url;
}

async function wait_for_attachment_copy(route) {
  const started = Date.now();
  let result = await request_json(route, {}, false);
  const delays = [250, 500, 1000];
  let poll = 0;
  while (result.status !== "completed" || !result.cloud_file) {
    if (result.status === "failed") throw new Error(server_text(result.error_text, result.error) || t('转存到云盘失败'));
    if (Date.now() - started > CLOUD_COPY_POLL_LIMIT_MS) throw new Error(t('附件临时中转超时，请重试'));
    await new Promise(resolve => setTimeout(resolve, delays[Math.min(poll++, delays.length - 1)]));
    result = await request_json(route, undefined, false);
  }
  return result.cloud_file;
}

/**
 * A reader of byte ranges of an attachment of the computer's rooms through the relay ({ length, read(begin, end) }, `read`
 * resolving to a Uint8Array), or null where the file is read whole (this website, a share page).
 */
function attachment_range_reader(file, { signal } = {}) {
  if (!state.remote_rooms || SHARE || !(Number(file.size) > 0)) return null;
  const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content`;
  return { length: Number(file.size), read: (begin, end) => signal ? relay_room_range(path, begin, end, signal) : relay_room_range(path, begin, end) };
}

/** Read bytes `begin` up to `end` of a room file through the relay, in as many parts as the relay's frame needs. */
async function relay_room_range(path, begin, end, signal) {
  signal?.throwIfAborted();
  const scope = relay_attachment_path(path) && attachment_cache_scope();
  if (scope && !removed_attachment_path(path)) {
    const cached = await lookup_cached_attachment(scope, path);
    signal?.throwIfAborted();
    if (scope !== attachment_cache_scope() || removed_attachment_path(path)) throw new Error(t('附件读取失败'));
    if (cached?.blob) return new Uint8Array(await cached.blob.slice(begin, end).arrayBuffer());
  }
  const parts = [];
  for (let offset = begin; offset < end;) {
    const answer = await relay_file_part(path, offset, signal);
    signal?.throwIfAborted();
    if (answer.status >= 400) throw Object.assign(new Error(server_text(answer.body?.error_text, answer.body?.error) || t('文件读取失败')), { status: answer.status });
    if (typeof answer.body_base64 !== "string") throw new Error(t('文件读取失败'));
    const bytes = base64_to_bytes(answer.body_base64).subarray(0, end - offset);
    if (!bytes.length) throw new Error(t('文件读取失败'));
    parts.push(bytes);
    offset += bytes.length;
  }
  const result = new Uint8Array(end - begin);
  parts.reduce((offset, bytes) => { result.set(bytes, offset); return offset + bytes.length; }, 0);
  return result;
}

/** The address of an image attachment's smaller copy, or "" when it has none; read as attachment_url reads files. */
function attachment_thumbnail_url(file) {
  if (file.preview_thumbnail) return file.preview_thumbnail;
  if (!file.thumbnail_url || SHARE) return "";
  const path = file.kind === "cloud_file" ? file.thumbnail_url : attachment_thumbnail_route(file);
  const cached = relay_files.get(path);
  if (typeof cached === "string") return cached;
  return files_by_blob() ? relay_file_url(path, { urgent: !file.prefetch }) : path;
}

/** The image attachments of the shown messages of a file's room, in transcript order, for stepping through in the viewer. */
function room_images(file) {
  const images = [];
  for (const message of state.messages) {
    if (message.withdrawn) continue;
    for (const item of message.attachments || []) {
      if (item.cleared_at || item.storage === "object" || item.room_id !== file.room_id || !String(item.content_type || "").startsWith("image/") || images.some(image => image.id === item.id)) continue;
      images.push({ room_id: item.room_id, id: item.id, file_name: item.file_name, content_type: item.content_type, size: Number(item.size) || 0,
        created_at: message.created_at || "", message_id: message.id, ...(item.thumbnail_url && !SHARE ? { thumbnail_url: item.thumbnail_url } : {}),
        ...(can_open_local() && item.local_path ? { local_path: item.local_path } : {}) });
    }
  }
  return images;
}

async function preview_attachment(input) {
  const { room_id, id } = input;
  // DOM datasets use camelCase; API records use snake_case.
  const file_name = input.file_name || input.fileName, content_type = input.content_type || input.contentType;
  const file_size = input.file_size ?? input.fileSize ?? input.size, created_at = input.created_at || input.createdAt;
  const message_id = Number(input.message_id ?? input.messageId) || 0;
  close_attachment_preview();
  const preview = { page: 1, zoom: 1, render_version: 0 };
  state.attachment_preview = preview;
  // A button rendered by attachment_markup names the file; an older caller passes only its ID.
  const known = file_name && content_type;
  const thumbnail = input.thumbnail_url || (input.thumbnail === "1" ? attachment_thumbnail_route({ room_id, id }) : "");
  const local_path = can_open_local() && (input.local_path || input.localPath);
  const file = known ? { room_id, id, file_name, content_type, size: Number(file_size) || 0, created_at: created_at || "", message_id,
    ...(thumbnail ? { thumbnail_url: thumbnail } : {}), ...(local_path ? { local_path } : {}) }
    : await request_json(`/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(id)}`);
  if (state.attachment_preview !== preview) return;
  // The Vue workspace opens the preview window at once and reads the file there, with its loading animation; PDF
  // opens there too. The classic page reads first and keeps its dialog.
  if ((is_preview_attachment(file) || file.content_type === "application/pdf" || (input.from_share && !file.content_type.startsWith("image/"))) && state.text_preview) {
    state.attachment_preview = null;
    if (typeof input.source === "boolean") state.text_preview(file, input.source);
    else state.text_preview(file);
    return;
  }
  if (file.content_type.startsWith("image/") && state.image_viewer) {
    state.attachment_preview = null;
    const images = room_images(file);
    const index = images.findIndex(item => item.id === file.id);
    state.image_viewer(index >= 0 ? images : [file], Math.max(0, index));
    return;
  }
  file.url = file.download_url = files_by_blob() || large_relay_attachment(file) ? await attachment_url(file) : file.url || await attachment_url(file);
  if (state.attachment_preview !== preview) return;
  if (is_preview_attachment(file)) {
    state.attachment_preview = null;
    location.assign(file.download_url);
    return;
  }
  preview.file = file;
  const is_pdf = file.content_type === "application/pdf";
  element("attachment-title").textContent = file.file_name;
  element("attachment-download").href = file.download_url;
  element("attachment-image").hidden = is_pdf;
  element("attachment-canvas").hidden = true;
  element("attachment-pdf-controls").hidden = !is_pdf;
  element("attachment-preview-status").textContent = is_pdf ? t('正在读取 PDF…') : "";
  if (!element("attachment-dialog").open) element("attachment-dialog").showModal();
  if (!is_pdf) { element("attachment-image").src = file.url; return; }
  try {
    const pdf = await import("/pdfjs/pdf.min.mjs");
    if (state.attachment_preview !== preview) return;
    pdf.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
    preview.task = pdf.getDocument({ url: file.url, cMapUrl: "/pdfjs/cmaps/", cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/", wasmUrl: "/pdfjs/wasm/", iccUrl: "/pdfjs/iccs/",
      isEvalSupported: false, enableXfa: false, disableRange: true, disableStream: true });
    preview.document = await preview.task.promise;
    if (state.attachment_preview === preview) await render_attachment_pdf();
  } catch (error) {
    if (state.attachment_preview === preview) element("attachment-preview-status").textContent = t('无法预览此 PDF：{value1}。可下载原文件查看。', { value1: error.message });
  }
}

/** Render only the selected PDF page, bounding canvas allocation and cancelling stale work. */
async function render_attachment_pdf() {
  const preview = state.attachment_preview;
  if (!preview?.document) return;
  const version = ++preview.render_version;
  const previous = preview.render_task;
  previous?.cancel();
  if (previous) await previous.promise.catch(() => {});
  try {
    const page = await preview.document.getPage(preview.page);
    if (state.attachment_preview !== preview || version !== preview.render_version) return;
    const canvas = element("attachment-canvas"), original = page.getViewport({ scale: 1 });
    const fit = Math.min((element("attachment-viewer").clientWidth - 40) / original.width, 1.6);
    const viewport = page.getViewport({ scale: fit * preview.zoom });
    const density = Math.min(window.devicePixelRatio || 1, 2, PDF_CANVAS_LIMIT / Math.max(viewport.width, viewport.height));
    canvas.width = Math.ceil(viewport.width * density);
    canvas.height = Math.ceil(viewport.height * density);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    element("attachment-page").textContent = `${preview.page} / ${preview.document.numPages}`;
    element("attachment-previous").disabled = preview.page === 1;
    element("attachment-next").disabled = preview.page === preview.document.numPages;
    element("attachment-preview-status").textContent = "";
    preview.render_task = page.render({ canvasContext: canvas.getContext("2d"), viewport,
      transform: [density, 0, 0, density, 0, 0] });
    await preview.render_task.promise;
    if (state.attachment_preview === preview && version === preview.render_version) canvas.hidden = false;
  } catch (error) {
    if (state.attachment_preview === preview && version === preview.render_version && error.name !== "RenderingCancelledException")
      element("attachment-preview-status").textContent = t('PDF 页面读取失败：{value1}', { value1: error.message });
  }
}

/** Bind the shared picker, paste/drop handlers, and accessible preview dialog once. */
function bind_attachment_controls() {
  element("choose-attachments").addEventListener("click", () => element("attachment-input").click());
  element("attachment-input").addEventListener("change", event => { add_attachments(event.target.files, attachment_target); attachment_target = null; event.target.value = ""; });
  for (const event of ["dragover", "dragleave", "drop"]) element("message-form").addEventListener(event, drop_attachments);
  element("message-input").addEventListener("paste", paste_attachments);
  element("message-input").addEventListener("input", render_attachment_drafts);
  document.addEventListener("click", event => {
    preview_clicked_attachment(event);
    const remove = event.target.closest("[data-remove-attachment]");
    if (remove) remove_attachment(remove.dataset.removeAttachment);
  });
  element("close-attachment").addEventListener("click", () => element("attachment-dialog").close());
  element("attachment-dialog").addEventListener("close", close_attachment_preview);
  element("attachment-image").addEventListener("error", () => { element("attachment-preview-status").textContent = t('图片读取失败，可下载原文件查看'); });
  for (const [id, delta] of [["attachment-previous", -1], ["attachment-next", 1]]) element(id).addEventListener("click", () => {
    const preview = state.attachment_preview;
    if (preview?.document) { preview.page = Math.max(1, Math.min(preview.document.numPages, preview.page + delta)); render_attachment_pdf(); }
  });
  for (const [id, factor] of [["attachment-zoom-out", 0.8], ["attachment-zoom-in", 1.25]]) element(id).addEventListener("click", () => {
    const preview = state.attachment_preview;
    if (preview) { preview.zoom = Math.max(0.5, Math.min(3, preview.zoom * factor)); render_attachment_pdf(); }
  });
}

/** Show exact original content and let the reader follow the reply chain. */
async function show_message(message_id) {
  const message = await request_json(`/api/rooms/${state.room.id}/messages/${message_id}`);
  element("detail-title").textContent = `#${message.id} · ${display_name(message.author)}`;
  const source = SOURCE_LABELS[message.source] || message.source;
  const summary = message.summary ? t('回答摘要 · {value1}\n{value2}\n\n完整正文\n', { value1: display_name(message.summary_by), value2: message.summary }) : "";
  const detail = element("detail-body");
  const time = document.createElement("time");
  time.dateTime = message.created_at;
  time.dataset.displayTime = "";
  time.textContent = format_display_datetime(message.created_at);
  detail.replaceChildren(`${source} · ${message_provenance(message)} · `, time, `\n\n${summary}${message.text}`);
  element("detail-body").insertAdjacentHTML("beforeend", attachment_markup(message.attachments));
  if (message.reply_to) {
    const link = document.createElement("button");
    link.textContent = t('↳ 查看被回复的原文 #{value1}', { value1: message.reply_to });
    link.addEventListener("click", () => run_action(() => show_message(message.reply_to)));
    element("detail-body").append(link);
  }
  if (!element("message-dialog").open) element("message-dialog").showModal();
}

/** Read numeric limits from the shared classic/modern form controls. */
function read_limits(prefix) {
  return Object.fromEntries(["max_rounds", "max_minutes"].map(key => {
    const value = element(`${prefix}-limit-${key}${prefix === "topic" ? "-input" : ""}`).value;
    return [key, Number(value)];
  }));
}

/** Rounds against the limit: the current segment, with rounds the user appended shown as M+N (M is the original limit). */
function limit_rounds(limits = {}) {
  const done = limits.segment_rounds ?? limits.completed_rounds ?? 0;
  const cap = limits.round_cap ?? limits.max_rounds ?? 0;
  const total = limits.extra_rounds ? `${limits.max_rounds}+${limits.extra_rounds}` : "";
  return { done, cap, total, text: cap ? t('{value1} / {value2}{value3} 轮', { value1: done, value2: cap, value3: total ? `（${total}）` : "" }) : t('{value1} 轮', { value1: done }) };
}

/** Describe configured boundaries and actual progress without implying completion. */
function limits_label(limits = {}) {
  const finished = state.room?.phase === "concluded";
  const rounds = limits.round_cap || limits.max_rounds ? limit_rounds(limits).text : t('{value1} 轮 · 未设轮次上限', { value1: limits.completed_rounds || 0 });
  const duration = limits.max_minutes ? t('总时长 {value1} 分钟', { value1: limits.max_minutes }) : t('未设总时长');
  const progress = finished ? t('讨论已收束') : !limits.started_at ? t('尚未计时') : t('已用 {value1} 分钟{value2}', { value1: Math.floor((limits.elapsed_seconds || 0) / 60), value2: limits.remaining_seconds == null ? "" : t(' · 剩余 {value1} 分钟', { value1: Math.ceil(limits.remaining_seconds / 60) }) });
  const status = finished ? "" : limits.reached ? t('已达上限，停止新增安排') : "";
  const action = t('到限暂停');
  return `${rounds}；${duration}；${progress}。${action}${status ? `；${status}` : ""}。`;
}

/** Why a discussion ended, from the stop reason and the limits it ran under; anything else is the user ending it. */
function stop_reason_label({ stop_reason, max_rounds, max_minutes } = {}) {
  return { round_limit: t('达到轮次上限（{value1} 轮）', { value1: max_rounds }), time_limit: t('达到时长上限（{value1} 分钟）', { value1: max_minutes }),
    goal_done: t('主持人确认目标已完成') }[stop_reason] || t('用户结束了讨论');
}

/** Read private member files only inside the controller, never in a presentation snapshot. */
function member_credentials(room_id) {
  try { return JSON.parse(localStorage.getItem(MEMBER_ACCESS_PREFIX + room_id) || "{}"); }
  catch { return {}; }
}

/** Persist accepted owner/member credentials before discarding the original retry record. */
function save_room_credentials(room, token, members = []) {
  if (token) localStorage.setItem(`discuss-access:${room.id}`, token);
  const saved = member_credentials(room.id);
  for (const member of members) {
    const public_member = (room.members || room.free?.members || []).find(item => item.name === member.name);
    saved[member.name] = { token: member.token, access: member.access, id: public_member?.id };
  }
  localStorage.setItem(MEMBER_ACCESS_PREFIX + room.id, JSON.stringify(saved));
}

/** Public administrator state for the account UI; the session token never leaves the controller. */
function admin_snapshot() {
  const { loaded, local, devices, registered, setup_available, logged_in, profile, identity_version } = state.admin;
  return { loaded, local, devices, registered, setup_available, logged_in, identity_version, profile: profile && { ...profile } };
}

/** Build only non-secret status metadata for the currently selected room. */
function access_snapshot() {
  const room = state.room;
  if (!room) return { can_manage: false, members: [], notice: "", error: "" };
  const saved = member_credentials(room.id);
  return { can_manage: has_room_control(room.id),
    members: (room.members || room.free?.members || []).filter(member => member.status !== "removed").map(member => ({
      name: member.name, access: member.access, available: member.status === "active" && Boolean(saved[member.name]?.token)
        && (!saved[member.name].id || saved[member.name].id === member.id),
    })) };
}

/** Generate a separate random credential for each declared participant instance; `cli` members are woken locally. */
function creation_members(experts) {
  return Object.entries(experts || {}).map(([name, capability]) => ({ name, token: crypto.randomUUID() + crypto.randomUUID(),
    adapter: "", access: capability === "cli" ? "runner" : capability, session_mode: "new" }));
}

/** Capture public form choices separately from the private credentials added at submission. */
function room_creation_payload(folder_id) {
  const common = { title: element("new-room-title").value, goal: element("new-room-goal").value,
    host: element("new-room-host").value, user_request: element("new-room-user_request").value,
    experts: read_expert_inputs("new-expert-modes"), limits: read_limits("new-room"), folder_id };
  // Rooms carry their task in the conversation, so no opening brief is sent.
  return { ...common, user_request: "", mode: "free", host: common.host || "用户",
    ...(String(state.create_host_strategy || "").trim() ? { host_strategy: String(state.create_host_strategy).trim() } : {}) };
}

/** Retain an unresolved creation instead of silently replacing it with a new request. */
function prepare_room_request(signature) {
  if (state.pending_room?.signature === signature) return state.pending_room;
  const saved = stored_launches().find(record => record.signature === signature);
  if (saved) return state.pending_room = { signature, id: saved.id, token: saved.input.token, members: saved.input.room?.members };
  if (state.pending_room && localStorage.getItem(LAUNCH_PENDING_PREFIX + state.pending_room.id)) {
    throw new Error(t('上次启动结果尚未确认，请先继续原请求；如要放弃重试，请移除对应待办。原房间不会被删除。'));
  }
  state.pending_room = { signature, id: new_submission_id(), token: crypto.randomUUID() };
  return state.pending_room;
}

/** Warm only the quick member settings before switching out of the creation view. */
async function preload_room_models(room_id) {
  if (!state.launch.available) return;
  const generation = directory_source_generation;
  const version = room_config_version(room_id);
  let timeout;
  try {
    const models = await Promise.race([local_launch_request("room-models", { room_id, quick: true }),
      new Promise(resolve => { timeout = setTimeout(resolve, ROOM_PRELOAD_LIMIT_MS, null); })]);
    if (models && generation === directory_source_generation && version === room_config_version(room_id)) {
      cache_room_entry(preloaded_room_models, room_id, models);
    }
  } catch { /* The room opens with its creation data even if settings are unavailable. */ }
  finally { clearTimeout(timeout); }
}

/**
 * Show creation progress locally without blocking or later hijacking navigation. The new-room panel passes `accepted`,
 * called once the form is valid so it closes at once while the new room shows as being created, and `rejected`, called
 * when nothing was made and no retry record remains, so the form can come back as it was filled in.
 */
async function submit_room(event, folder_id = null, { accepted = null, rejected = null, auto_archive = 0 } = {}) {
  event.preventDefault();
  if (state.directory_pending.has("create-room")) return;
  const payload = room_creation_payload(folder_id);
  // Media settings need a runner registration even when the room has no automatically woken members.
  const launchable = state.launch.available || (!computer_rooms_only() && Boolean(state.launch.relay));
  const options = creation_launch_options();
  const launching = Object.values(payload.experts).includes("cli") || Boolean(options.workflow)
    || (launchable && Boolean(options.scheduler || options.image_generation || options.video_generation || options.model_generation || state.launch.workspace.cwd || state.launch.workspace.local_project));
  if (launching && !launchable) throw new Error(t('本机唤醒的成员需要连接本机服务；也可改为手动接入'));
  const launch_draft = launching ? options : null;
  const max_rounds = state.create_chain_rounds;
  const launch_summary = launch_draft && { scheduler: Boolean(launch_draft.scheduler), image_generation: launch_draft.image_generation,
    image_mode: launch_draft.image_mode, video_generation: launch_draft.video_generation, model_generation: launch_draft.model_generation, model_specialist: launch_draft.model_specialist,
    host_workflows: launch_draft.host_workflows, host_permissions: launch_draft.host_permissions,
    api_max_requests: launch_draft.api_max_requests ?? DEFAULT_API_MAX_REQUESTS,
    participants: Object.fromEntries(Object.entries(payload.experts).filter(([, mode]) => mode === "cli")
      .map(([name]) => [name, { adapter: launch_draft.participants[name]?.adapter }])) };
  // A discussion is only a way to push the room forward: the room is created as a free room, then opened with these limits.
  const discussion = state.create_discussion ? { goal: payload.goal.trim(), named_followup: state.named_followup,
    limits: read_limits("new-room") } : null;
  if (discussion && !(launching && payload.host && payload.experts[payload.host] === "cli")) throw new Error(t('开启讨论需要一位由本机唤醒的 AI 主持人；请先添加并设为主持人'));
  const goal = state.create_goal ? { ...state.create_goal, objective: state.create_goal.objective.trim() } : null;
  if (goal && !goal.objective) throw new Error(t('请填写 Goal 目标'));
  if (goal && !(launching && payload.host && payload.experts[payload.host] === "cli")) throw new Error(t('开启 Goal 需要一位由本机唤醒的 AI 主持人；请先添加并设为主持人'));
  // The key joins the signature only when a discussion or goal is requested, so recovered requests keep matching their stored signature.
  const signed = (current_payload, current_draft) => JSON.stringify(discussion ? { payload: current_payload, launch_draft: current_draft, discussion }
    : goal ? { payload: current_payload, launch_draft: current_draft, goal } : { payload: current_payload, launch_draft: current_draft });
  const signature = signed(payload, launch_draft);
  if (!launching) element("room-dialog").close();
  const pending = prepare_room_request(signature);
  const previous_room = state.room?.id;
  if (accepted) {
    accepted();
    // Marked as the welcome state so a directory refresh does not open another room while this one is being made.
    state.welcome = true;
    run_action(() => select_room(null));
  }
  const navigation = state.navigation_version;
  const generation = directory_source_generation;
  const still_creating = () => accepted && !state.room && state.navigation_version === navigation;
  const token = pending.token;
  pending.members ||= creation_members(payload.experts);
  // The website tracks the capability cli; a manual expert is a local reader and writer whose delivery lives in its member record.
  const experts = Object.fromEntries(Object.entries(payload.experts || {}).map(([name, mode]) => [name, mode === "manual" ? "cli" : mode]));
  const input = { ...(launch_draft || {}), room: { ...payload, ...(payload.experts ? { experts } : {}), members: pending.members, submission_id: pending.id }, token };
  const open_created = id => { state.archive_view = false; return select_room(id); };
  let room, opening = null;
  try {
    room = await update_directory({ key: "create-room", label: t('「{value1}」创建', { value1: payload.title }),
      error_message: launching ? error => `「${payload.title}」${error.message}` : null,
      // `quick_start`: the finished room will offer its workflow choice (none chosen, nothing said yet), so the placeholder lays it out too (#25207).
      apply: () => { state.creating_room = { ...payload, launch_summary, free: { max_rounds }, opened: Boolean(accepted), submission_id: pending.id, quick_start: !options.workflow && !discussion && !goal }; },
      rollback: () => {
        state.creating_room = null;
        // Someone who moved on to another room stays there.
        if (still_creating() && previous_room) run_action(() => select_room(previous_room));
      },
      save: async () => {
        const created = (await submit_local_launch(input, payload.title, !launching, signature, max_rounds)).room;
        if (generation === directory_source_generation) {
          if (!room_views.has(created.id)) cache_room_entry(room_views, created.id, created);
          seed_empty_history(created);
          if (still_creating()) await preload_room_models(created.id);
        }
        return created;
      },
      commit: saved => {
        state.creating_room = null;
        if (!state.rooms.some(existing => existing.id === saved.id)) state.rooms = [...state.rooms, saved];
        // The panel's room opens in the same update that ends its placeholder; a discussion or goal then starts in it.
        if (still_creating()) opening = open_created(saved.id);
      } });
  } catch (error) {
    if (accepted && state.room?.id === previous_room && !localStorage.getItem(LAUNCH_PENDING_PREFIX + pending.id)) rejected?.();
    throw error;
  }
  state.pending_room = null;
  if (signed(room_creation_payload(folder_id), launching ? creation_launch_options() : null) === signature) {
    element("room-form").reset();
    render_expert_inputs("new-expert-modes", default_experts());
    if (launching) element("room-dialog").close();
  }
  if (launching) clear_launch_overrides(launch_draft);
  const auto_destroy = state.create_auto_destroy || 0;
  state.create_auto_destroy = 0;
  const starting = (async () => {
    // The room is made either way: a failed setting is only a warning, and the discussion or goal still starts.
    if (auto_destroy) await set_auto_destroy(room.id, auto_destroy)
      .catch(error => notify("warning", t('房间已建好，但自动销毁没有设置成功，可在“房间”页重新设置：{value1}', { value1: error.message })));
    // An auto-destroy chosen in the form wins: an archived room is never destroyed, so both together would drop it.
    if (auto_archive && !auto_destroy) await request_json(`/api/rooms/${room.id}/auto-archive`, { actor: "用户", days: auto_archive })
      .then(() => patch_directory_room(room.id, { archive_after_days: auto_archive }))
      .catch(error => notify("warning", t('房间已建好，但自动存档没有设置成功：{value1}', { value1: error.message })));
    if (discussion) await open_discussion_after_creation(room.id, discussion);
    if (goal) await open_goal_after_creation(room.id, goal);
  })();
  await Promise.all([opening, starting]);
  if (opening && (discussion || goal) && state.room?.id === room.id) await refresh_room();
  if (!accepted && state.navigation_version === navigation) await open_created(room.id);
}

/**
 * Show the new-room welcome page in the middle, leaving no room selected until the user picks or creates one. Opened for
 * a folder (a hosted account's "new conversation" in one), the room its first message creates goes into that folder
 * with the folder's project directories.
 */
function open_welcome(folder = null) {
  state.welcome = true;
  state.welcome_folder = folder?.id ? { id: folder.id, directories: [...(folder.directories || [])] } : null;
  return select_room(null);
}

/** Whether a member woken through the local service, or the paired computer, can start right away. */
function launch_ready(name) {
  if (!state.launch.available) return Boolean(state.launch.relay?.clients?.[platform_of(name)]);
  const profile = state.launch.profiles[name] || {};
  if (profile.adapter === "api") return Boolean(profile.base_url && profile.api_protocol && profile.api_key_ref && profile.model);
  return Boolean(profile.adapter && (profile.adapter === "antigravity" ? profile.ipc_directory : profile.executable));
}

/** Create a room from the welcome page's first message: the new-room panel's saved defaults, the first AI in its list
 * that can start as the only member and host, the message's first line as the title; then send the message there. */
async function quick_create_room(text) {
  text = String(text || "").trim();
  // The files picked on the welcome page go with the first message; opening the new room would otherwise drop them.
  const drafts = state.attachment_drafts;
  if (!text && !visible_attachment_drafts(text, drafts).length) return;
  state.attachment_drafts = [];
  try {
    const folder = state.welcome_folder;
    const refresh = reset_create_form(folder);
    const epoch = create_form_epoch;
    await refresh;
    if (epoch !== create_form_epoch || create_form_edited) return;
    const roster = read_expert_inputs("new-expert-modes");
    if (Object.keys(roster).length) {
      if (Object.entries(roster).some(([name, mode]) => mode === "cli" && !launch_ready(name)))
        throw new Error(t('还没有可直接唤醒的 AI：请先配置本机 AI 的接入'));
    } else {
      const name = Object.keys(IDENTITIES).find(item => item !== "用户" && LAUNCH_CLIENTS[item] && (default_launch_entry(item), launch_ready(item)));
      if (!name) throw new Error(t('还没有可直接唤醒的 AI：请先配置本机 AI 的接入'));
      write_view_expert("new-expert-modes", name, "cli");
      write_view_field("new-room-host", name, { publish: false });
    }
    const title = text.split("\n")[0] || drafts[0].file.name;
    write_view_field("new-room-title", title.slice(0, ROOM_TITLE_MAX_LENGTH), { publish: false });
    if (state.create_discussion) write_view_field("new-room-goal", (text || title).slice(0, ROOM_GOAL_MAX_LENGTH), { publish: false });
    if (state.create_goal) state.create_goal = { ...state.create_goal, objective: text || title };
    await submit_room({ preventDefault() {} }, folder?.id || null);
  } finally {
    // Still on the welcome page (creation failed): the files stay in its composer for another try.
    if (!state.room) { state.attachment_drafts = drafts; render_attachment_drafts(); }
  }
  if (!state.room) return;
  if (state.room.archived) { release_files(drafts); return; }
  element("message-input").value = text;
  state.attachment_drafts = drafts;
  await send_message({ preventDefault() {} });
}

/** Open and start the discussion of a room just created; a failure leaves the room as an ordinary free room. */
async function open_discussion_after_creation(room_id, { goal, named_followup, limits }) {
  const path = `/api/rooms/${room_id}`;
  try {
    const current = await request_json(`${path}/discussion`);
    await request_json(`${path}/discussion`, { action: "start", revision: current.revision,
      ...(goal ? { goal } : {}), limits, named_followup });
  } catch (error) {
    notify("warning", t('房间已创建，但开启讨论失败：{value1}；可在右侧成员栏重试', { value1: error.message }));
  }
}

// How long an idle room waits before the goal wakes the host, unless the owner chose otherwise (backend/goal_room.py).
const GOAL_IDLE_SECONDS = 120;

/** Open the goal of a room just created; a failure leaves the room as an ordinary free room. */
async function open_goal_after_creation(room_id, { objective, max_continues, max_minutes, idle_seconds = GOAL_IDLE_SECONDS }) {
  const path = `/api/rooms/${room_id}/goal`;
  try {
    const current = await request_json(path);
    await request_json(path, { action: "start", revision: current.revision, objective, max_continues, max_minutes, idle_seconds });
    state.create_goal = null;
  } catch (error) {
    notify("warning", t('房间已创建，但开启 Goal 失败：{value1}；可在右侧成员栏重试', { value1: error.message }));
  }
}

/** Keep a pairing code from a scanned link (#pair=CODE) for the settings form, and take it out of the address bar. */
function take_pairing_code() {
  const match = (location.hash || "").match(/(?:^#|&)pair=([0-9A-Za-z-]{12,16})/);
  if (!match) return;
  state.device.pairing_code = match[1].toUpperCase();
  state.device.pairing_machine = new URLSearchParams(location.hash.slice(1)).get("machine") || "";
  state.device.pairing_fp = (location.hash.match(/(?:^#|&)fp=([0-9a-f]{32})/) || [])[1] || "";
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  notify("info", t('已读取配对码：打开 设置 → 账号，点“配对”'));
}

/** Take the code and computer fingerprint from a scanned pairing link; answers the code, or "" when it is not one. */
function take_scanned_pairing(text) {
  const hash = String(text || "").split("#")[1] || "";
  const code = (hash.match(/(?:^|&)pair=([0-9A-Za-z-]{12,16})/) || [])[1];
  if (!code) return "";
  state.device.pairing_code = code.toUpperCase();
  state.device.pairing_machine = new URLSearchParams(hash).get("machine") || "";
  state.device.pairing_fp = (hash.match(/(?:^|&)fp=([0-9a-f]{32})/) || [])[1] || "";
  return state.device.pairing_code;
}

/** Read a site-bound connection without exposing its credential to the shared view snapshot. */
function restore_local_connection() {
  const fragment = new URLSearchParams(location.hash?.slice(1) || "");
  const incoming = fragment.get("codiscuss-connect");
  if (incoming !== null) history.replaceState(null, "", `${location.pathname}${location.search}`);
  const saved = incoming ?? localStorage.getItem(LOCAL_CONNECTION_KEY);
  if (!saved) return null;
  try {
    const value = JSON.parse(saved);
    const endpoint = new URL(value.endpoint);
    if (value.site !== location.origin || endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1"
        || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash
        || !/^[a-f0-9]{64}$/.test(value.token)) throw new Error("invalid connection");
    const connection = { site: value.site, endpoint: endpoint.origin, token: value.token };
    if (incoming !== null) localStorage.setItem(LOCAL_CONNECTION_KEY, JSON.stringify(connection));
    return connection;
  } catch {
    throw new Error(t('本机连接链接无效或无法保存，请重新运行连接命令；尚未发送启动请求'));
  }
}

/** Use the local bridge directly, or the paired computer when this device has none; plaintext never goes to the public server. */
async function local_launch_request(action, payload, signal) {
  if (SHARE) throw Object.assign(new Error(t('分享页面不包含这部分内容')), { preflight: true });
  // A website without rooms of its own reaches the computer only through the relay; pairing itself still needs the local bridge.
  if (relay_machine && (!local_connection || computer_rooms_only() && action !== "machine-link")) return relay_command(action, payload, signal);
  // Only the computer's own page has a local service at this address; elsewhere the computer is reached through the relay alone.
  // An account entry on the computer forwards to the local website, which then reports itself as local under another address.
  if (!local_connection && !state.admin.local && !["127.0.0.1", "localhost"].includes(location.hostname)) throw Object.assign(new Error(COMPUTER_UNREACHABLE), { preflight: true });
  const headers = { "Content-Type": "application/json", "X-CoDiscuss-Local": "1" };
  if (local_connection) headers["X-CoDiscuss-Connection"] = local_connection.token;
  let response;
  try {
    // A bridged website's request carries its own credential header; the page's own site may sit behind an account entry,
    // whose sign-in is a cookie.
    response = await fetch(`${local_connection?.endpoint || ""}/api/local/${action}`, {
      method: payload === undefined ? "GET" : "POST", headers, credentials: local_connection ? "omit" : "same-origin", redirect: "error",
      body: payload === undefined ? undefined : JSON.stringify(payload),
      ...(signal ? { signal } : payload === undefined || MODEL_CATALOG_ACTIONS.has(action)
        ? { signal: AbortSignal.timeout(MODEL_CATALOG_ACTIONS.has(action) ? MODEL_CATALOG_TIMEOUT_MS : LOCAL_CONNECTION_TIMEOUT_MS) } : {}) });
  } catch (error) {
    if (!local_connection) throw error;
    throw new Error(t('无法连接本机服务：请在这台电脑运行 codiscuss local open，并允许浏览器访问本机网络，再重试原请求'));
  }
  // A proxy or tunnel in between may answer with a page instead of JSON; its status says more than the browser's parse error.
  const raw = await response.text();
  let result;
  try { result = JSON.parse(raw); }
  catch { throw new Error(t('本机服务返回了无法识别的内容（HTTP {status}）：{excerpt}', { status: response.status, excerpt: raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) })); }
  // `code` names a refusal the page acts on (e.g. a workflow changed since it was loaded); the text alone is for people.
  // `files` and `spots` list what a website deploy refused (runner/site_deploy.mjs).
  if (!response.ok) throw Object.assign(new Error(server_text(result.error_text, result.error) || t('本机启动请求失败')), { status: response.status, launch: result.launch, code: result.code, files: result.files, spots: result.spots,
    ...(action === "room-patch" ? { conflicts: result.conflicts ?? result.details?.conflicts } : {}) });
  return result;
}

/** Use the same owner action through the local bridge or the paired computer. */
async function room_patch(room_id, execution_id, op, revision) {
  if (!has_room_control(room_id)) throw new Error(t('只有房主可应用或撤销提案'));
  const result = await local_launch_request("room-patch", { room_id, execution_id, op,
    token: localStorage.getItem(`discuss-access:${room_id}`) || undefined,
    ...(op === "check" ? {} : { revision, submission_id: new_submission_id() }) });
  if (op !== "check" && state.room?.id === room_id) void refresh_room({ quiet_history: true }).catch(() => {});
  return result;
}

/** Load a newly created system room into the directory cache before handing it to room navigation. */
async function show_steward_room(room_id, navigation = ++state.navigation_version) {
  if (!state.rooms.some((room) => room.id === room_id)) {
    const room = await request_json(`/api/rooms/${room_id}`);
    if (navigation !== state.navigation_version) return;
    if (!state.rooms.some((item) => item.id === room_id)) state.rooms = [...state.rooms, room];
  }
  document.dispatchEvent(new CustomEvent("discuss:open-steward", { detail: room_id }));
}

/** Open the current computer's steward, creating its room without posting a task if needed. */
async function open_steward() {
  const navigation = ++state.navigation_version;
  try {
    const status = await local_launch_request("steward", {});
    if (navigation !== state.navigation_version) return;
    if (!check_steward_configuration(status, { opened: true })) return;
    const { room_id } = status.room_id ? status : await local_launch_request("steward", { open: true, lang: window.codiscuss_i18n?.locale });
    if (navigation === state.navigation_version) await show_steward_room(room_id, navigation);
  } catch (error) {
    if (error.code === "steward_not_configured") {
      if (navigation === state.navigation_version) check_steward_configuration({ configured: false }, { opened: true });
    } else notify("error", error.message);
  }
}

/** Explain the prerequisite and open the exact setting instead of submitting a platform task. */
/** Open MOSS's setup page when no software is chosen yet; a request that was blocked on it also says why. */
function check_steward_configuration(status, { opened = false } = {}) {
  if (status.configured !== false) return true;
  document.dispatchEvent(new Event("discuss:steward-setup"));
  // The user who opened MOSS sees the setup page itself, which says what to do; a notice would only repeat it.
  if (!opened) notify("warning", t("请先在“MOSS”页面选择软件"));
  return false;
}

async function ensure_steward_configured() {
  try { return check_steward_configuration(await local_launch_request("steward", {})); }
  catch (error) { notify("error", error.message); return false; }
}

/** Send one platform task and offer to open its result without leaving the current page. */
async function request_steward(skill, context = {}, { confirmed = false } = {}) {
  if (!await ensure_steward_configured()) return;
  try {
    const { room_id } = await local_launch_request("steward-request", {
      skill, context, lang: window.codiscuss_i18n?.locale, submission_id: new_submission_id(),
      ...(confirmed ? { confirmed: true } : {}),
    });
    notify("info", t("已发送给 MOSS"), {
      duration: 20000,
      actions: [{ label: t("打开 MOSS"), onClick: () => show_steward_room(room_id).catch(error => notify("error", error.message)) }],
    });
  } catch (error) {
    if (error.code === "steward_not_configured") check_steward_configuration({ configured: false });
    else notify("error", error.message);
  }
}

// Relayed answers and files are converted in plain loops: a per-character callback takes tens of milliseconds a megabyte.
function bytes_to_base64(bytes) {
  // Characters converted per String.fromCharCode call, below engines' argument limits.
  const chunk = 0x8000;
  const view = new Uint8Array(bytes);
  let text = "";
  for (let index = 0; index < view.length; index += chunk) text += String.fromCharCode.apply(null, view.subarray(index, index + chunk));
  return btoa(text);
}

function base64_to_bytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The AES-GCM key shared with the paired computer for one command; mirrors relay_cipher in runner/remote_launch.mjs. */
async function relay_cipher(private_key, public_jwk) {
  const peer = await crypto.subtle.importKey("jwk", public_jwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, private_key, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode(RELAY_CIPHER_INFO) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}


// ---- Device trust (.dev/plans/远程访问安全加固/PROTOCOL.md): this browser's own signing key, pairing by a code shown on a
// trusted screen, and passkey confirmations. The paired computer decides; the website only forwards. ----
const DEVICE_DB = "codiscuss-device";
const PASSKEY_TIMEOUT_MS = 60000;
let device_identity_promise = null;

function bytes_to_b64url(bytes) {
  return bytes_to_base64(new Uint8Array(bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64url_to_bytes(text) {
  const base = String(text || "").replaceAll("-", "+").replaceAll("_", "/");
  return base64_to_bytes(base + "=".repeat((4 - base.length % 4) % 4));
}

/** Open the browser's store for the device key; a browser without one keeps the key for this page only. */
function device_store(mode, use) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DEVICE_DB, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const transaction = opening.result.transaction("keys", mode), request = use(transaction.objectStore("keys"));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    };
  });
}

/** This browser's signing key, created once and never exportable; its id is the first 32 hex digits of SHA-256 of the public key. */
function device_identity() {
  device_identity_promise ||= (async () => {
    let saved = await device_store("readonly", store => store.get("device")).catch(() => null);
    if (!saved) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
      saved = { private_key: pair.privateKey, public_jwk: { kty, crv, x, y }, raw: bytes_to_b64url(raw),
        id: Array.from(digest.slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("") };
      await device_store("readwrite", store => store.put(saved, "device")).catch(() => {});
    }
    state.device.id = saved.id;
    return saved;
  })();
  return device_identity_promise;
}

/** A short device name from the browser's own description, e.g. "iPhone · Safari". */
function device_label(agent = navigator.userAgent) {
  const text = String(agent || "");
  const system = /iPhone/.test(text) ? "iPhone" : /iPad/.test(text) ? "iPad" : /Android/.test(text) ? "Android" : /Windows/.test(text) ? "Windows"
    : /Mac OS X|Macintosh/.test(text) ? "Mac" : /Linux/.test(text) ? "Linux" : "";
  const browser = /Edg\//.test(text) ? "Edge" : /Chrome\//.test(text) ? "Chrome" : /Firefox\//.test(text) ? "Firefox" : /Safari\//.test(text) ? "Safari" : "";
  return [system, browser].filter(Boolean).join(" · ") || t('未知设备');
}

// Which computer this browser paired with and that computer's key fingerprint: nothing secret, the key itself stays in IndexedDB.
const PAIRED_KEY = "codiscuss-paired";

function paired_record() {
  try { return JSON.parse(localStorage.getItem(PAIRED_KEY) || "null"); } catch { return null; }
}

/** The fingerprint of a computer's two keys, as the computer prints it in its pairing QR code. */
async function machine_fingerprint(machine) {
  const ecdh = machine.public_key, sign = machine.sign_key;
  if (!ecdh || !sign) return "";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ecdh.x}.${ecdh.y}.${sign.x}.${sign.y}`)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** This device's signed credential for one request to the website: computer, device, time, and a signature over method, path and time. */
async function device_credential(method, path) {
  const record = paired_record();
  if (!record) return "";
  const device = await device_identity();
  const time = Math.floor(Date.now() / 1000);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, device.private_key, new TextEncoder().encode(`${method}\n${path}\n${time}`));
  return `${record.machine_id}.${device.id}.${time}.${bytes_to_b64url(signature)}`;
}

let paired_devices_seq = 0;
let paired_devices_inflight = null;

function paired_devices_machine() {
  return state.admin.local ? "local" : relay_machine?.id || "";
}

function remember_paired_devices(machine, result) {
  if (!machine || !Array.isArray(result?.devices)) return;
  state.device.list = { machine, data: result, at: Date.now() };
  publish_view();
}

/** Quietly preload paired devices after launch settings connect so opening Settings does not reflow. */
function preload_paired_devices() {
  if (SHARE || state.launch.projects_restricted) return null;
  const machine = paired_devices_machine();
  if (!machine || (!state.admin.local && state.device.needs)) return null;
  const seq = ++paired_devices_seq;
  const request = (state.admin.local ? local_launch_request("devices", {}) : relay_command_once("device-list", {}))
    .then((result) => {
      if (seq === paired_devices_seq && machine === paired_devices_machine()) remember_paired_devices(machine, result);
      return result;
    });
  paired_devices_inflight = { seq, machine, promise: request };
  request.catch(() => {}).finally(() => { if (paired_devices_inflight?.seq === seq) paired_devices_inflight = null; });
  return request;
}

/** This browser no longer counts as paired: the computer revoked it, or it is being unpaired here. */
function forget_pairing() {
  paired_devices_seq += 1;
  paired_devices_inflight = null;
  state.device.list = null;
  recent_relay_times.length = relay_time_reports.length = 0;
  const clearing = purge_cached_attachments(pairing_scope());
  clear_relay_memory();
  try { localStorage.removeItem(PAIRED_KEY); } catch { /* Nothing stored. */ }
  state.admin.logged_in = false;
  state.device.needs = state.admin.devices ? "pairing" : state.device.needs;
  publish_view();
  return clearing;
}

/** Run a device action on the paired computer, or on this computer's own service from its local page. */
async function device_request(action, payload = {}) {
  const machine = paired_devices_machine();
  if (action === "device-list" && paired_devices_inflight && paired_devices_inflight.machine === machine) {
    try { return await paired_devices_inflight.promise; } catch { /* Fall through to foreground read. */ }
  }
  if (action === "device-list") {
    const seq = ++paired_devices_seq;
    const result = relay_machine && !state.admin.local ? await relay_command(action, payload) : await local_launch_request("devices", {});
    if (seq === paired_devices_seq && machine === paired_devices_machine()) remember_paired_devices(machine, result);
    return result;
  }
  if (action === "device-revoke") paired_devices_seq += 1;
  if (relay_machine && !state.admin.local) return relay_command(action, payload);
  if (action === "device-revoke") return local_launch_request("devices", { revoke: payload.device_id });
  throw new Error(t('请在已配对的设备上操作'));
}

/**
 * Pair this browser at the computer: the code shown on the computer's screen authenticates this browser's key, and the
 * passkey is created in the same step (its challenge is bound to the code and the key). A scanned QR code also carries
 * the computer's key fingerprint, so a website handing over other keys is caught here.
 */
async function pair_this_device(code, machine_id) {
  const id = String(state.device.pairing_machine || machine_id || "").trim();
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(t('电脑编号无效'));
  const machine = await request_json("/api/guest/" + id + "/key");
  if (machine?.id !== id) throw new Error(t('电脑编号无效'));
  if (!machine?.sign_key) throw new Error(t('网站上还没有绑定电脑，或电脑的 codiscuss 版本过旧'));
  const normal = String(code || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (normal.length !== 12) throw new Error(t('配对码是 12 位字母和数字'));
  const fingerprint = await machine_fingerprint(machine);
  if (state.device.pairing_fp && state.device.pairing_fp !== fingerprint) throw new Error(t('网站给出的电脑身份与二维码不符，已停止配对；请在电脑前重新扫码'));
  const device = await device_identity();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(normal), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const proof = bytes_to_b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(`codiscuss-pair-v1\n${machine.id}\n${device.raw}`)));
  const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`codiscuss-pair-passkey\n${normal}\n${device.raw}`)));
  // WebAuthn must run on the user's tap, so everything above is ready before the dialog asks for it.
  return passkey_prompt({ title: t('配对这台设备'), description: t('用这台设备的面容、指纹或设备密码确认，完成与电脑的配对。之后打开网页即可使用，无需账号和密码。'), confirm_label: t('继续'),
    run: async () => {
      // A refused passkey still asks the computer, which accepts it only when this code was made to allow no passkey.
      let refused = null;
      const created = await (typeof navigator.credentials?.create === "function" ? navigator.credentials.create({ publicKey: { challenge, rp: { id: location.hostname, name: "AI CoDiscuss" },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `codiscuss · ${device_label()}`, displayName: `AI CoDiscuss · ${device_label()}` },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { userVerification: "required", residentKey: "preferred" }, attestation: "none", timeout: PASSKEY_TIMEOUT_MS } })
        : Promise.reject(Object.assign(new Error("passkeys unavailable"), { name: "NotSupportedError" })))
        .catch(error => {
          // A browser without a working credential manager (e.g. Android without Google Play services) pairs by its device key alone.
          if (PASSKEY_UNAVAILABLE.has(error?.name)) return null;
          if (error?.name !== "NotAllowedError") throw passkey_error(error);
          refused = error;
          return null;
        });
      const passkey = created && { id: bytes_to_b64url(created.rawId), client_data_json: bytes_to_b64url(created.response.clientDataJSON),
        attestation_object: bytes_to_b64url(created.response.attestationObject) };
      const answer = await pair_exchange(machine, { public_key: device.public_jwk, label: device_label(), proof, passkey, origin: location.origin });
      if (answer.status >= 400 && refused && answer.body?.need === "passkey") throw passkey_error(refused);
      if (answer.status >= 400) throw new Error(server_text(answer.body?.error_text, answer.body?.error) || t('配对失败'));
      const old_scope = pairing_scope();
      if (old_scope !== pairing_scope({ machine_id: machine.id, fingerprint })) {
        clear_relay_memory();
        purge_cached_attachments(old_scope);
      }
      localStorage.setItem(PAIRED_KEY, JSON.stringify({ machine_id: machine.id, fingerprint }));
      Object.assign(state.device, { needs: "", pairing_code: "", pairing_fp: "", pairing_machine: "" });
      state.admin.logged_in = true;
      publish_view();
      notify(passkey ? "info" : "warning", passkey ? t('这台设备已与电脑配对') : t('这台设备已与电脑配对（经电脑允许不用通行密钥）：不需要每天确认，也不能续期，到期须回电脑前重新配对'));
      // The owner's profile, settings and the computer's rooms load now that the computer accepts this device.
      await load_admin_state();
      await load_launch_settings();
      if (computer_rooms_only()) connect_computer_rooms();
    } });
}

/** Send the unsigned pairing request through the website's pairing entry and wait for the computer's answer. */
async function pair_exchange(machine, payload) {
  const id = crypto.randomUUID();
  const { key, envelope } = await seal_relay_request(machine, id, { action: "device-pair", payload });
  const path = `/api/machines/${encodeURIComponent(machine.id)}/pair`;
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, envelope, wait: PAIR_WAIT_MS }) });
  const result = await response.json();
  if (!response.ok) throw new Error(server_text(result.error_text, result.error) || t('配对请求被网站拒绝'));
  if (result.status === "done") {
    const answer = await open_relay_response(key, id, result.response);
    relay_recovered(machine);
    return answer;
  }
  if (result.status === "offline") throw offline_error(machine);
  // Without the live relay, the request waits in the queue; its answer is sealed for this browser alone.
  for (const started = Date.now(); Date.now() - started < RELAY_COMMAND_WAIT_MS;) {
    await new Promise(resolve => setTimeout(resolve, RELAY_COMMAND_POLL_MS));
    const command = await (await fetch(`/api/machines/${encodeURIComponent(machine.id)}/commands/${id}`)).json();
    if (command.status === "done") {
      const answer = await open_relay_response(key, id, command.response);
      relay_recovered(machine);
      return answer;
    }
  }
  throw new Error(t('电脑没有及时答复配对请求，请确认它开机并运行 codiscuss 后重试'));
}

/** The page's own passkey confirmation: WebAuthn needs the user's tap, so options are fetched first and the call runs on the tap. */
function passkey_prompt({ title, description, confirm_label, run }) {
  return new Promise((resolve, reject) => {
    state.device.prompt = { title, description, confirm_label, run: async () => {
      state.device.prompt = null;
      publish_view();
      try { resolve(await run()); } catch (error) { reject(error); }
    }, cancel: () => { state.device.prompt = null; publish_view(); reject(Object.assign(new Error(t('已取消')), { cancelled: true })); } };
    publish_view();
  });
}

// Errors meaning this browser cannot create passkeys at all, as opposed to the user cancelling.
const PASSKEY_UNAVAILABLE = new Set(["NotReadableError", "NotSupportedError", "UnknownError"]);

/** Say in plain words why the browser refused a passkey step; its own message is English and names no cause. */
function passkey_error(error) {
  if (error?.name === "NotAllowedError") return new Error(t('没有完成通行密钥确认：已取消，或这台设备上没有这个网站可用的通行密钥'));
  if (error?.name === "InvalidStateError") return new Error(t('这台设备已经为这个网站创建过通行密钥'));
  if (error?.name === "SecurityError") return new Error(t('当前网址不能使用通行密钥，请用正式网站地址打开'));
  return error;
}

/** Ask this device's passkey to sign a challenge; returns the assertion fields the computer or website checks. */
async function passkey_assertion(options) {
  const credential = await navigator.credentials.get({ publicKey: { challenge: b64url_to_bytes(options.challenge), rpId: options.rp_id,
    allowCredentials: (options.allow || []).map(id => ({ type: "public-key", id: b64url_to_bytes(id) })), userVerification: "required", timeout: PASSKEY_TIMEOUT_MS } })
    .catch(error => { throw passkey_error(error); });
  return { id: bytes_to_b64url(credential.rawId), client_data_json: bytes_to_b64url(credential.response.clientDataJSON),
    authenticator_data: bytes_to_b64url(credential.response.authenticatorData), signature: bytes_to_b64url(credential.response.signature) };
}

/** Show a pairing code for a new device; only this computer's own page can, so new devices are added in front of it. */
async function invite_device(temporary, without_passkey = false, origin) {
  if (!state.admin.local) throw new Error(t('新设备只能在电脑前添加：请在电脑本机网页打开 设置 → 账号 → 添加设备'));
  return local_launch_request("device-pairing", { temporary, without_passkey, origin });
}

// Requests made together while the device is locked share one confirmation.
let unlocking = null;

/** Unlock this device for a day with its passkey; the computer asks once a day, on the first request. */
function unlock_this_device() {
  unlocking ||= (async () => {
    const options = await relay_command("passkey-challenge", { purpose: "unlock" });
    return passkey_prompt({ title: t('确认是你'), description: t('用面容、指纹或设备密码确认后，这台设备 24 小时内可以操作电脑上的房间。'), confirm_label: t('确认'),
      run: async () => relay_command("device-unlock", { challenge_id: options.challenge_id, assertion: await passkey_assertion(options) }) });
  })().finally(() => { unlocking = null; });
  return unlocking;
}

// Requests made together while the device is expired share one renewal.
let renewing = null;

/** Extend this device's trust by thirty days with its passkey. */
function renew_this_device() {
  renewing ||= (async () => {
    const options = await relay_command("passkey-challenge", { purpose: "renew" });
    return passkey_prompt({ title: t('续期这台设备'), description: t('这台设备的授权已到期或快到期。用面容、指纹或设备密码确认后，再获得 30 天授权。'), confirm_label: t('用通行密钥确认'),
      run: async () => {
        await relay_command("device-renew", { challenge_id: options.challenge_id, assertion: await passkey_assertion(options) });
        state.device.needs = "";
        publish_view();
        notify("info", t('已续期 30 天'));
      } });
  })().finally(() => { renewing = null; });
  return renewing;
}

/**
 * React to what the computer asked for: pair or renew this device (shown in settings), or unlock it for the day and
 * run the request once more. Returns true when the request should be retried.
 */
async function meet_device_need(error) {
  if (error.need === "unlock") {
    await unlock_this_device();
    return true;
  }
  // An expired device that may still renew asks for its passkey at once, then carries on; cancelling leaves the button in settings.
  if (error.need === "renew") {
    clear_relay_memory();
    purge_cached_attachments(pairing_scope());
    try {
      await renew_this_device();
      return true;
    } catch (failure) { if (!failure.cancelled) notify("error", failure.message); }
  }
  if (error.need === "pairing" && state.admin.devices) forget_pairing();
  if (error.need === "pairing" || error.need === "renew") {
    if (state.device.needs !== error.need) notify("warning", error.need === "pairing" ? t('这台设备还没有与电脑配对：打开 设置 → 账号，扫描或输入配对码') : t('这台设备的授权已到期：打开 设置 → 账号 用通行密钥续期'));
    state.device.needs = error.need;
    publish_view();
  }
  return false;
}

/**
 * Seal one request so that only the paired computer can read it and seal the answer. This browser signs it with its
 * device key; only a pairing request goes unsigned. The send time lets the computer refuse a replay.
 */
const recent_relay_times = [];
const relay_time_reports = [];
let relay_feedback_timer;
function queue_relay_report(machine, report) {
  if (relay_machine?.id !== machine.id) return;
  relay_time_reports.push(report);
  if (relay_time_reports.length > 64) relay_time_reports.shift();
  if (!relay_feedback_timer) relay_feedback_timer = setTimeout(() => {
    relay_feedback_timer = null;
    if (relay_time_reports.length && relay_machine?.id === machine.id) relay_exchange("timing-report", {}).catch(() => {});
  }, 1500);
}

function record_relay_time(machine, id, category, total, result, local) {
  if (relay_machine?.id !== machine.id || !Number.isFinite(local)) return;
  const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a >= b ? Math.round(a - b) : null;
  const milliseconds = n => Number.isFinite(n) && n >= 0 && n <= 600000 ? Math.round(n) : null;
  const report = { id, total, worker: milliseconds(result.worker_ms), relay: milliseconds(result.roundtrip_ms),
    d1: milliseconds(result.d1_ms), rpc: milliseconds(result.rpc_ms), db: /^[A-Z]{3}$/.test(result.primary_colo) ? result.primary_colo : null,
    dc: /^[A-Z]{3}$/.test(result.device_colo) ? result.device_colo : null, mc: /^[A-Z]{3}$/.test(result.machine_colo) ? result.machine_colo : null };
  if (["thumbnail", "attachment", "room-files", "room-media", "room-upload"].includes(category)) {
    const bytes = Number.isSafeInteger(result.frame_bytes) && result.frame_bytes >= 0 ? result.frame_bytes : null;
    recent_relay_times.unshift({ id, category, bytes, mobile: delta(total, report.worker), site: delta(report.worker, report.relay),
    link: delta(report.relay, local), local, dc: report.dc, mc: report.mc });
    recent_relay_times.splice(12);
    window.dispatchEvent(new Event("relay-timing"));
  }
  queue_relay_report(machine, report);
}

async function seal_relay_request(machine, id, request) {
  const encoder = new TextEncoder();
  // The computer it is meant for is signed too, so the request cannot be passed on to another paired computer.
  const body = JSON.stringify({ ...request, machine: machine.id, sent_at: Date.now() });
  let plain = { body };
  if (request.action !== "device-pair") {
    const device = await device_identity();
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, device.private_key, encoder.encode(`${id}\n${body}`));
    plain = { body, device_id: device.id, signature: bytes_to_b64url(signature) };
  }
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const key = await relay_cipher(ephemeral.privateKey, machine.public_key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) }, key, encoder.encode(JSON.stringify(plain)));
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
  return { key, envelope: { key: { kty, crv, x, y }, iv: bytes_to_base64(iv), data: bytes_to_base64(data) } };
}

/** Open the computer's answer to one request as { status, body }; answers over the relay connection are compressed. */
async function open_relay_response(key, id, sealed, purpose = "response") {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64_to_bytes(sealed.iv), additionalData: new TextEncoder().encode(`${id}:${purpose}`) },
    key, base64_to_bytes(sealed.data));
  const bytes = sealed.encoding === "gzip" ? await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer() : plain;
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * Hand one request to the paired computer over its open relay connection. A computer that is not connected fails at once;
 * one that does not answer within `wait` leaves the outcome unconfirmed, and nothing is resent automatically.
 */
async function relay_exchange(action, payload, wait, trace, signal) {
  const machine = relay_machine;
  if (!machine) throw new Error(t('没有可用的已配对电脑，请在电脑上运行 codiscuss 并连接网站'));
  const id = crypto.randomUUID();
  if (trace) {
    if (trace.id) trace.log("discarded:retried");
    trace.id = id;
    trace.start = performance.now();
    trace.log("started", 0);
  }
  const target = computer_rooms_only() ? { target: "computer" } : {};
  const reports = relay_time_reports.slice(0, 16);
  const { key, envelope } = await seal_relay_request(machine, id, { action, payload, ...target, timing_version: 1,
    ...(reports.length ? { timing_reports: reports } : {}) });
  const sent = performance.now();
  function report_failure(failure, result = {}) {
    if (action !== "timing-report") queue_relay_report(machine, { id, at: Date.now(), operation: action, failure, connection: result.connection, relay_close: result.relay_close, worker: result.worker_ms, rpc: result.rpc_ms, status: result.status,
      total: Math.round(performance.now() - sent) });
  }
  signal?.throwIfAborted();
  const result = await request_json(`/api/machines/${encodeURIComponent(machine.id)}/relay`, { id, envelope, ...(wait ? { wait } : {}) }, undefined, undefined, null, { signal })
    .catch(error => {
      signal?.throwIfAborted();
      report_failure(error.status ? "site_http" : ["TimeoutError", "AbortError"].includes(error.name) ? "browser_timeout" : "fetch_failed", { status: error.status });
      // A request given up in the network may still have reached the computer, so its outcome is unconfirmed. Safari
      // reports the timeout as a plain AbortError ("Fetch is aborted"); the timeout is this request's only abort.
      if (error.name === "TimeoutError" || error.name === "AbortError") throw Object.assign(new Error(t('结果待确认：电脑「{value1}」未在限时内答复，请稍后查看房间，确认是否已生效后再重试', { value1: machine.name })),
        { unconfirmed: true, launch: { stage: "unconfirmed" } });
      throw error.status === 401 ? Object.assign(error, { need: "pairing" }) : error;
    });
  if (result.status === "done") {
    const total = Math.round(performance.now() - sent);
    const answer = await open_relay_response(key, id, result.response);
    for (const report of reports) {
      const index = relay_time_reports.indexOf(report);
      if (index !== -1) relay_time_reports.splice(index, 1);
    }
    relay_recovered(machine);
    if (result.response.timing) {
      try {
        const timing = await open_relay_response(key, id, result.response.timing, "timing");
        record_relay_time(machine, id, timing.category, total, result, timing.computer_ms);
      } catch { /* Optional diagnostics cannot invalidate the authenticated business response. */ }
    }
    if (trace) {
      trace.bytes = Math.floor(result.response.data.replace(/=+$/, "").length * 3 / 4);
      trace.received_at = performance.now();
    }
    return answer;
  }
  const offline_reason = result.reason === "machine_unregistered" ? "machine_unregistered" : "offline";
  report_failure(result.status === "offline" ? offline_reason : "relay_timeout", result);
  if (result.status === "offline") throw offline_error(machine);
  throw Object.assign(new Error(t('结果待确认：电脑「{value1}」未在限时内答复，请稍后查看房间，确认是否已生效后再重试', { value1: machine.name })),
    { unconfirmed: true, launch: { stage: "unconfirmed" } });
}

/** Queue one operation for the paired computer on the website and poll for its answer; used when the relay is unavailable. */
async function queued_relay_command(action, payload, limit, signal) {
  const machine = relay_machine, id = crypto.randomUUID();
  const { key, envelope } = await seal_relay_request(machine, id, { action, payload });
  const path = `/api/machines/${encodeURIComponent(machine.id)}/commands`;
  await request_json(path, { id, envelope }, undefined, undefined, null, { signal }).catch(error => { throw error.status === 401 ? Object.assign(error, { need: "pairing" }) : error; });
  for (const started = Date.now(); Date.now() - started < limit;) {
    await new Promise(resolve => setTimeout(resolve, RELAY_COMMAND_POLL_MS));
    signal?.throwIfAborted();
    const command = await request_json(`${path}/${id}`, undefined, undefined, undefined, null, { signal });
    if (command.status === "done") {
      const answer = await open_relay_response(key, id, command.response);
      relay_recovered(machine);
      return answer;
    }
  }
  throw Object.assign(new Error(t('电脑「{value1}」未在限时内答复，请确认它开机并运行 codiscuss 后重试', { value1: machine.name })), { launch: { stage: "unconfirmed" } });
}

/** Run one local-service operation on the paired computer; a write confirmation the computer asks for runs it once more. */
async function relay_command(action, payload, signal) {
  try { return await relay_command_once(action, payload, signal); }
  catch (error) {
    if (!signal?.aborted && await meet_device_need(error)) return relay_command_once(action, payload, signal);
    throw error;
  }
}

/** Run one local-service operation on the paired computer and answer as the local bridge would. */
async function relay_command_once(action, payload, signal) {
  // The folder dialog would open on the computer where nobody sees it.
  if (action === "pick-directory") throw new Error(t('请直接输入电脑上的完整路径'));
  const limit = payload === undefined ? RELAY_SETTINGS_WAIT_MS : MODEL_CATALOG_ACTIONS.has(action)
    ? MODEL_CATALOG_TIMEOUT_MS + RELAY_SETTINGS_WAIT_MS : RELAY_COMMAND_WAIT_MS;
  let answer;
  // A website without the relay, or a computer not connected to it (an older codiscuss), still serves the queue.
  try { answer = await relay_exchange(action, payload, limit, undefined, signal); }
  catch (error) { if (signal?.aborted || computer_rooms_only() || (error.status !== 404 && !error.offline)) throw error; }
  const { status, body } = answer ?? await queued_relay_command(action, payload, limit, signal);
  if (status >= 400) throw Object.assign(new Error(server_text(body.error_text, body.error) || t('本机操作失败')), { status, launch: body.launch, need: body.need, room_id: body.room_id, code: body.code,
    ...(action === "room-patch" ? { conflicts: body.conflicts ?? body.details?.conflicts } : {}) });
  return body;
}

/** Read or write one room route on the paired computer's local website, as its owner, and answer as request_json would. */
async function relay_room_request(path, payload, etag, trace, token = null) {
  try { return await relay_room_request_once(path, payload, etag, trace, token); }
  catch (error) {
    if (await meet_device_need(error)) return relay_room_request_once(path, payload, etag, trace, token);
    throw error;
  }
}

/** Read or write one room route on the paired computer once; a read with `etag` may answer 304 without a body. */
async function relay_room_request_once(path, payload, etag, trace, token = null) {
  let answer;
  for (let attempt = 0; ; attempt += 1) {
    try { answer = await relay_exchange("room-api", { method: payload === undefined ? "GET" : "POST", path, body: payload, ...(etag ? { etag } : {}), ...(token ? { token } : {}) }, undefined, trace); break; }
    catch (error) {
      // Only reads are asked again: a write whose outcome is unconfirmed must not be sent twice.
      const transient = error.unconfirmed || error.offline || error instanceof TypeError;
      if (payload !== undefined || !transient || attempt >= RELAY_READ_RETRY_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, RELAY_READ_RETRY_MS[attempt]));
    }
  }
  if (answer.status >= 400) throw Object.assign(new Error(server_text(answer.body?.error_text, answer.body?.error) || t('请求失败，请重试')),
    { preflight: answer.status < 500, status: answer.status, code: answer.body?.code, need: answer.body?.need, room_id: answer.body?.room_id,
      ...(answer.body?.code === "object_reserved" ? { attachment_id: answer.body.attachment_id } : {}) });
  return answer;
}

/**
 * Read one part of a room file through the relay, asked again after a dropped or timed-out exchange as other reads
 * are: a large image takes several parts, and one lost frame would otherwise leave it failed until the page reloads.
 */
async function relay_file_part(path, offset, signal) {
  const scope = attachment_cache_scope();
  for (let attempt = 0; ; attempt += 1) {
    try {
      const answer = await relay_exchange("room-api", { method: "GET", path, offset }, undefined, undefined, signal);
      if (answer.status >= 400 && answer.body?.need) throw Object.assign(new Error(server_text(answer.body.error_text, answer.body.error)), { need: answer.body.need });
      return answer;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.need === "pairing" || error.need === "renew") {
        if (scope && scope === attachment_cache_scope()) {
          if (error.need === "pairing") {
            if (state.admin.devices) forget_pairing();
          } else {
            state.device.needs = "renew";
            clear_relay_memory();
            purge_cached_attachments(scope);
            publish_view();
          }
        }
        throw error;
      }
      if (attempt >= RELAY_READ_RETRY_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, RELAY_READ_RETRY_MS[attempt]));
    }
  }
}

/**
 * Read a whole file of the computer's rooms through the relay; larger files come in several parts of the first part's
 * size. `parallel` parts after the first are asked at once: a file the user opened waits for the network once per
 * round, not once per part (2026-11-26: a phone opening a 1 MB screenshot or a large PDF waited part after part).
 */
async function relay_room_bytes(path, { parallel = 1, size = 0, signal, on_progress } = {}) {
  if (SHARE) return share_file_blob(path);
  const record = relay_attachment_path(path) ? sample_attachment_direct("read") : null;
  const finish = blob => { if (!signal?.aborted) record?.(blob.size); return blob; };
  let total = size, in_flight_bytes = 0, completed_bytes = 0, part_bytes = RELAY_EXPECTED_PART_BYTES;
  const spans = [];
  const progress = () => {
    if (!signal?.aborted) on_progress?.(total > 0 ? Math.min(1, completed_bytes / total) : 0, in_flight_bytes, completed_bytes);
  };
  const read_part = async (offset) => {
    signal?.throwIfAborted();
    const expected = Math.max(0, Math.min(part_bytes, total - offset));
    in_flight_bytes += expected;
    progress();
    try {
      const answer = await relay_file_part(path, offset, signal);
      if (answer.status >= 400) throw Object.assign(new Error(server_text(answer.body?.error_text, answer.body?.error) || t('文件读取失败')), { status: answer.status });
      if (typeof answer.body_base64 !== "string") throw new Error(t('文件读取失败'));
      const bytes = base64_to_bytes(answer.body_base64);
      total = answer.total;
      // Older runners may use a different part grid. Count the union, not duplicate speculative bytes.
      let begin = offset, end = offset + bytes.length, index = 0;
      while (index < spans.length && spans[index][1] < begin) index++;
      while (index < spans.length && spans[index][0] <= end) {
        const [left, right] = spans.splice(index, 1)[0];
        begin = Math.min(begin, left);
        end = Math.max(end, right);
        completed_bytes -= right - left;
      }
      spans.splice(index, 0, [begin, end]);
      completed_bytes += end - begin;
      return { bytes, total, type: answer.content_type };
    } finally {
      in_flight_bytes -= expected;
      progress();
    }
  };
  const attachment = relay_attachment_path(path);
  const limit = relay_whole_file_limit();
  const first_read = read_part(0);
  const ahead = new Map();
  if (parallel > 1 && Number.isSafeInteger(size) && (!attachment || size <= limit)) {
    for (let offset = RELAY_EXPECTED_PART_BYTES; offset < size && ahead.size < RELAY_FIRST_PARTS - 1; offset += RELAY_EXPECTED_PART_BYTES) {
      ahead.set(offset, read_part(offset).then(part => ({ part }), error => ({ error })));
    }
  }
  const first = await first_read, step = first.bytes.length;
  part_bytes = step;
  // Whole-file relay reads hold a Blob in this browser. Range-capable previews use their own reader.
  if (attachment && first.total > limit) {
    throw new Error(t('附件过大，无法通过中转整包读取，请在电脑的本地网页下载'));
  }
  // A previous runner may return a different part size. Drop speculative offsets outside its grid.
  if (ahead.size && (step !== RELAY_EXPECTED_PART_BYTES || size !== first.total)) {
    await Promise.all(ahead.values());
    ahead.clear();
  }
  if (step >= first.total) return finish(new Blob([first.bytes], { type: first.type }));
  if (!step) throw new Error(t('文件读取失败'));
  const offsets = [];
  for (let offset = step; offset < first.total; offset += step) offsets.push(offset);
  const parts = new Array(offsets.length);
  let next = 0;
  const read_rest = async () => {
    for (let index; (index = next++) < offsets.length;) {
      const prefetched = ahead.has(offsets[index]) ? await ahead.get(offsets[index]) : null;
      if (prefetched?.error) throw prefetched.error;
      const part = prefetched?.part ?? await read_part(offsets[index]);
      if (part.total !== first.total || part.bytes.length !== Math.min(step, first.total - offsets[index])) throw new Error(t('文件读取失败'));
      parts[index] = part.bytes;

    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, offsets.length)) }, read_rest));
  return finish(new Blob([first.bytes, ...parts], { type: first.type }));
}

/** Send one part of an upload, again after a loss on the way (network, timeout, the relay reconnecting). */
async function relay_upload_part(payload, signal) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      signal?.throwIfAborted();
      const answer = await relay_exchange("room-upload", payload, RELAY_UPLOAD_WAIT_MS, undefined, signal);
      if (answer.status >= 400) throw Object.assign(new Error(server_text(answer.body?.error_text, answer.body?.error) || t('附件上传失败')), { status: answer.status, refused: true });
      return answer;
    } catch (error) {
      const lost = !error.refused && (error.unconfirmed || error.offline || error instanceof TypeError || error.status >= 500 || error.status === 429);
      if (!lost || attempt >= RELAY_UPLOAD_RETRY_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, RELAY_UPLOAD_RETRY_MS[attempt]));
    }
  }
}

/**
 * Send a file to a room route on the computer in parts, a few at a time; the computer hands it to its website whole.
 * Parts it already has are not sent again when the same file is tried again (relay_uploads). `on_progress` gets the
 * share of parts the computer has confirmed, from where a resumed try starts.
 */
async function relay_upload(path, data, on_progress, signal) {
  const bytes = new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data);
  const total = Math.max(1, Math.ceil(bytes.length / RELAY_UPLOAD_PART_BYTES));
  let upload = relay_uploads.get(data);
  if (upload?.path !== path || upload.total !== total) relay_uploads.set(data, upload = { path, total, id: crypto.randomUUID(), done: new Set() });
  const part_size = index => Math.max(0, Math.min(RELAY_UPLOAD_PART_BYTES, bytes.length - index * RELAY_UPLOAD_PART_BYTES));
  let completed = Array.from(upload.done, part_size).reduce((sum, value) => sum + value, 0), in_flight = 0;
  const prior = completed;
  const record = sample_attachment_direct("upload");
  const progress = () => {
    if (!signal?.aborted) on_progress?.(bytes.length ? completed / bytes.length : 1, in_flight, completed);
  };
  progress();
  // Rounds: the parts not yet taken; then the parts the computer says it lacks (it restarted, or a part's answer went
  // astray). A computer too old to say which starts over once, under a new id.
  for (let round = 0; round < RELAY_UPLOAD_ROUNDS; round += 1) {
    const queue = [...Array(total).keys()].filter((index) => !upload.done.has(index));
    // Every part taken but no answer for the file (the last answer was lost): the last part asks for it again.
    if (!queue.length) queue.push(total - 1);
    let finished = null, missing = null, failure = null;
    const send = async () => {
      for (let index; !failure && (index = queue.shift()) !== undefined;) {
        const payload = { id: upload.id, path, index, total, size: bytes.length,
          data: bytes_to_base64(bytes.subarray(index * RELAY_UPLOAD_PART_BYTES, (index + 1) * RELAY_UPLOAD_PART_BYTES)) };
        const pending = upload.done.has(index) ? 0 : part_size(index);
        in_flight += pending;
        progress();
        try {
          const answer = await relay_upload_part(payload, signal);
          completed += pending;
          upload.done.add(index);
          if (answer.body?.attachment) finished = answer.body;
          else if (Array.isArray(answer.body?.missing)) missing = answer.body.missing;
        } catch (error) { failure = error; }
        finally { in_flight -= pending; progress(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(RELAY_UPLOAD_PARALLEL, queue.length) }, send));
    if (finished) {
      relay_uploads.delete(data);
      if (!signal?.aborted) record(bytes.length - prior);
      return finished;
    }
    if (failure) throw failure;
    if (missing) for (const index of missing) upload.done.delete(index);
    else relay_uploads.set(data, upload = { path, total, id: crypto.randomUUID(), done: new Set() });
    completed = Array.from(upload.done, part_size).reduce((sum, value) => sum + value, 0);
  }
  throw new Error(t('附件上传失败'));
}

// Images larger than THUMBNAIL_MIN_BYTES get a smaller copy for messages, THUMBNAIL_WIDTH wide and at most
// THUMBNAIL_MAX_SIDE tall (the site's limit), kept when it is under half the original (2026-11-26: phone screenshots of
// about 1 MB each filled the relay while a room opened).
const THUMBNAIL_MIN_BYTES = 200 * 1024, THUMBNAIL_WIDTH = 720, THUMBNAIL_MAX_SIDE = 1600, THUMBNAIL_QUALITY = 0.82;
// Attachments a smaller copy was tried for on this page; copies are made and sent one at a time.
const thumbnail_attempts = new Set();
let thumbnail_chain = Promise.resolve();

/**
 * Encode the smaller copy of a decoded image (an <img> or ImageBitmap): WebP, or JPEG for an opaque PNG or JPEG
 * when the browser cannot write WebP. Null when it saves too little.
 */
async function encode_thumbnail(source, file) {
  const width = source.naturalWidth || source.width, height = source.naturalHeight || source.height;
  if (!(width > 0 && height > 0)) return null;
  const scale = Math.min(1, THUMBNAIL_WIDTH / width, THUMBNAIL_MAX_SIDE / height);
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
  const context = canvas.getContext("2d");
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const encode = (type) => new Promise(resolve => canvas.toBlob(resolve, type, THUMBNAIL_QUALITY));
  let blob = await encode("image/webp");
  if (blob?.type !== "image/webp") {
    if (file.content_type === "image/png") {
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let alpha = 3; alpha < pixels.length; alpha += 4) {
        if (pixels[alpha] !== 255) return null;
      }
    } else if (file.content_type !== "image/jpeg") return null;
    blob = await encode("image/jpeg");
  }
  return blob && blob.size < file.size / 2 ? blob : null;
}

/**
 * Make and store the smaller copy of one image attachment from the image already decoded on this page, once per page.
 * The site keeps the first copy any participant's page sends; a page without the right to send one is refused quietly.
 */
function store_attachment_thumbnail(file, source) {
  // The sending card's local preview has no room-scoped attachment yet.
  if (SHARE || !file.room_id || !file.id || file.thumbnail_url || thumbnail_attempts.has(file.id) || !/^image\/(png|jpeg|webp)$/.test(file.content_type || "")
      || !(Number(file.size) > THUMBNAIL_MIN_BYTES)) return;
  thumbnail_attempts.add(file.id);
  thumbnail_chain = thumbnail_chain.then(async () => {
    const blob = await encode_thumbnail(source, file);
    if (!blob) return;
    const path = `/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/thumbnail`;
    await post_room_file(path, blob, localStorage.getItem(`discuss-access:${file.room_id}`));
  }).catch(() => {});
}

/** An original message image that has shown on the page and has no smaller copy yet gets one from what was decoded. */
function thumbnail_from_shown_image(event) {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  const button = image.closest(".attachment-image[data-preview-attachment]");
  if (!button || button.dataset.thumbnail || !image.currentSrc) return;
  store_attachment_thumbnail({ id: button.dataset.previewAttachment, room_id: button.dataset.attachmentRoom,
    content_type: button.dataset.contentType, size: Number(button.dataset.fileSize) }, image);
}
if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("load", thumbnail_from_shown_image, true);

/** Send file bytes to a room route on this website, or on the paired computer while its rooms are shown. */
async function post_room_file(path, body, token, on_progress, { direct = false, signal } = {}) {
  if (state.remote_rooms) return relay_upload(path, body, on_progress, signal);
  const record = sample_attachment_direct("upload");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("POST", path);
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    if (token) xhr.setRequestHeader("X-Discussion-Token", token);
    if (direct) xhr.setRequestHeader("X-CoDiscuss-Local", "1");
    let recorded = false;
    const remember = bytes => { if (!recorded) { recorded = true; record(bytes); } };
    xhr.upload.onprogress = event => {
      if (!event.lengthComputable || !event.total || signal?.aborted) return;
      if (event.loaded === event.total) remember(event.loaded);
      on_progress?.(event.loaded / event.total);
    };
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    xhr.onabort = () => reject(signal?.reason || new DOMException("Aborted", "AbortError"));
    xhr.onerror = () => reject(new Error(t('附件上传失败')));
    xhr.onload = () => {
      const result = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300 && result) {
        remember(body.size ?? body.byteLength ?? 0);
        resolve(result);
      } else reject(new Error(server_text(result?.error_text, result?.error) || t('附件上传失败')));
    };
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(body);
  });
}

/** Read the bytes of a room file from this website, or from the paired computer while its rooms are shown. */
async function read_room_file(path) {
  if (files_by_blob()) {
    if (relay_attachment_path(path) && attachment_cache_scope()) {
      const scope = attachment_cache_scope();
      const existing = relay_files.get(path);
      if (existing) {
        const url = await relay_file_url(path, { urgent: true });
        if (!url || scope !== attachment_cache_scope()) throw new Error(t('附件读取失败'));
        return new Uint8Array(await (await fetch(url)).arrayBuffer());
      }
      const cached = removed_attachment_path(path) ? null : await lookup_cached_attachment(scope, path);
      if (scope !== attachment_cache_scope()) throw new Error(t('附件读取失败'));
      const blob = cached?.blob || await relay_room_bytes(path);
      if (scope !== attachment_cache_scope()) throw new Error(t('附件读取失败'));
      if (cached && !cached.blob && !removed_attachment_path(path)) keep_cached_attachment(scope, path, blob, cached.epoch);
      return new Uint8Array(await blob.arrayBuffer());
    }
    return new Uint8Array(await (await relay_room_bytes(path)).arrayBuffer());
  }
  const record = relay_attachment_path(path) ? sample_attachment_direct("read") : null;
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(t('附件读取失败'));
  const bytes = new Uint8Array(await response.arrayBuffer());
  record?.(bytes.byteLength);
  return bytes;
}

// IndexedDB is origin-isolated. Keep Blob bodies separate from small LRU records so a hit only updates metadata.
const RELAY_ATTACHMENT_PATH = /^\/api\/rooms\/[^/?#]+\/attachments\/[^/?#]+\/(?:content|thumbnail)$/;
const relay_attachment_path = path => RELAY_ATTACHMENT_PATH.test(new URL(path, location.origin).pathname);
const RELAY_CACHE_LIMIT = 200 * 1024 * 1024;
function relay_whole_file_limit() {
  return Math.max(RELAY_CACHE_LIMIT, (Number(state.attachment_limit_mib) || 0) * 1024 * 1024);
}
const RELAY_CACHE_FILE_LIMIT = 20 * 1024 * 1024;
const relay_cache_checks = new Map();
const relay_file_reads = new Map();
const relay_removed_paths = new Set();
let relay_cache_database, relay_memory_machine_id = "";
const RELAY_CACHE_READ_TIMEOUT_MS = 300;

function pairing_scope(record = paired_record()) {
  return record?.machine_id ? JSON.stringify([record.machine_id, record.fingerprint || ""]) : "";
}

function set_relay_machine(machine) {
  if (machine && relay_memory_machine_id !== machine.id) {
    clear_relay_memory();
    relay_memory_machine_id = machine.id;
  }
  if (relay_machine?.id !== machine?.id) {
    recent_relay_times.length = relay_time_reports.length = 0;
    clearTimeout(relay_feedback_timer);
    relay_feedback_timer = null;
  }
  relay_machine = machine;
}

function attachment_cache_scope() {
  if (SHARE || !state.remote_rooms || state.device.needs || !relay_machine) return "";
  const record = paired_record();
  return record?.machine_id === relay_machine.id ? pairing_scope(record) : "";
}

function attachment_cache_open() {
  if (!relay_cache_database) {
    relay_cache_database = new Promise((resolve, reject) => {
      const open = indexedDB.open("codiscuss-relay-attachments", 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore("bodies");
        open.result.createObjectStore("state");
        open.result.createObjectStore("usage", { keyPath: "order", autoIncrement: true }).createIndex("file", "key", { unique: true });
      };
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error());
      open.onsuccess = () => {
        open.result.onversionchange = () => { open.result.close(); relay_cache_database = null; };
        resolve(open.result);
      };
    }).catch(() => null);
  }
  return relay_cache_database;
}

const cache_result = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** Serialize body, eviction order, byte count and invalidation epochs across tabs. Failures roll back together. */
async function attachment_transaction(work) {
  try {
    const db = await attachment_cache_open();
    if (!db) return null;
    const tx = db.transaction(["bodies", "usage", "state"], "readwrite");
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    const operation = work(tx.objectStore("bodies"), tx.objectStore("usage"), tx.objectStore("state"))
      .catch(error => { try { tx.abort(); } catch {} throw error; });
    return (await Promise.all([operation, done]))[0];
  } catch { return null; }
}

/** A stalled browser database must not hold up a relay read. A late result has no display side effects. */
async function lookup_cached_attachment(scope, path, latest = false) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), RELAY_CACHE_READ_TIMEOUT_MS); });
  try { return await Promise.race([cached_attachment(scope, path, false, latest), timeout]); }
  finally { clearTimeout(timer); }
}

function cached_attachment(scope, path, touch_only = false, latest = false) {
  return attachment_transaction(async (bodies, usage, state_store) => {
    let key = [scope, path];
    const files = usage.index("file");
    let item;
    if (latest) {
      const range = IDBKeyRange.bound(key, [scope, path + "\uffff"]);
      const versions = await cache_result(files.getAll(range));
      item = versions.reduce((last, entry) => !last || entry.order > last.order ? entry : last, null);
      if (item) key = item.key;
    } else item = await cache_result(files.get(key));
    if (!item) return { epoch: await cache_result(state_store.get(scope)) };
    const blob = touch_only ? null : await cache_result(bodies.get(key));
    usage.delete(item.order);
    if (!touch_only && !blob) {
      const total = await cache_result(state_store.get("bytes")) || 0;
      state_store.put(total - item.size, "bytes");
      return { epoch: await cache_result(state_store.get(scope)) };
    }
    usage.add({ key, size: item.size });
    return touch_only ? null : latest ? { blob, version: key[1].slice(path.length), epoch: await cache_result(state_store.get(scope)) } : { blob };
  });
}

function keep_cached_attachment(scope, path, blob, epoch) {
  if (!blob.size || blob.size > RELAY_CACHE_FILE_LIMIT) return;
  return attachment_transaction(async (bodies, usage, state_store) => {
    const key = [scope, path];
    if ((await cache_result(state_store.get(scope))) !== epoch || await cache_result(usage.index("file").getKey(key)) !== undefined) return;
    let total = (await cache_result(state_store.get("bytes")) || 0) + blob.size;
    while (total > RELAY_CACHE_LIMIT) {
      const oldest = (await cache_result(usage.getAll(null, 1)))[0];
      if (!oldest) break;
      bodies.delete(oldest.key);
      usage.delete(oldest.order);
      total -= oldest.size;
    }
    bodies.add(blob, key);
    usage.add({ key, size: blob.size });
    state_store.put(total, "bytes");
  });
}

function purge_cached_attachments(scope, prefix = "") {
  if (!scope) return;
  return attachment_transaction(async (bodies, usage, state_store) => {
    // A read started before deletion (possibly in another tab) cannot reinsert its late response.
    state_store.put((await cache_result(state_store.get(scope)) || 0) + 1, scope);
    const range = IDBKeyRange.bound([scope, prefix], [scope, prefix + "\uffff"]);
    const items = await cache_result(usage.index("file").getAll(range));
    let total = await cache_result(state_store.get("bytes")) || 0;
    for (const item of items) {
      bodies.delete(item.key);
      usage.delete(item.order);
      total -= item.size;
    }
    state_store.put(total, "bytes");
  });
}

function clear_relay_memory(prefix = "") {
  for (const [path, value] of relay_files) {
    if (!path.startsWith(prefix)) continue;
    abort_relay_file(path);
    if (typeof value === "string" && value.startsWith("blob:")) URL.revokeObjectURL(value);
    relay_files.delete(path);
    relay_files.own?.delete(path);
  }
  if (!prefix) relay_removed_paths.clear();
}

function removed_attachment_path(path) {
  const attachment = path.slice(0, path.lastIndexOf("/") + 1);
  const room = attachment.slice(0, attachment.lastIndexOf("/", attachment.length - 2) + 1);
  return relay_removed_paths.has(room) || relay_removed_paths.has(attachment);
}

function remove_room_cache(prefix) {
  const scope = attachment_cache_scope();
  if (!scope || relay_removed_paths.has(prefix)) return;
  relay_removed_paths.add(prefix);
  clear_relay_memory(prefix);
  purge_cached_attachments(scope, prefix);
}

/** Vertical distance to the visible part of the transcript in the viewport. */
function relay_box_distance(box) {
  const rect = box.getBoundingClientRect();
  const viewport = box.closest(".channel-transcript")?.getBoundingClientRect();
  return Math.max(0, Math.max(0, viewport?.top ?? 0) - rect.bottom,
    rect.top - Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight));
}

function queue_relay_file(path, read, urgent, box, interest) {
  const kind = path.endsWith("/thumbnail") ? "thumbnail" : "original";
  const limit = kind === "thumbnail" ? RELAY_THUMBNAIL_CONCURRENCY : RELAY_FILE_CONCURRENCY;
  return new Promise((resolve, reject) => {
    const start = (priority, size) => {
      if (!priority) relay_file_running[kind]++;
      read(priority ? RELAY_URGENT_PARTS : 1, size).then(resolve, reject).finally(() => {
        if (priority) return;
        relay_file_running[kind]--;
        let next, best = Infinity;
        for (const entry of relay_file_queue) {
          if (entry.kind !== kind) continue;
          const distance = entry.boxes.size ? Math.min(...Array.from(entry.boxes, relay_box_distance)) : Infinity;
          if (!next || distance < best) { next = entry; best = distance; }
        }
        if (next) relay_file_queue.splice(relay_file_queue.indexOf(next), 1)[0].start(false);
      });
    };
    if (urgent || relay_file_running[kind] < limit) start(urgent);
    else relay_file_queue.push({ path, kind, start, boxes: interest?.boxes || new Set(box ? [box] : []), pinned: interest?.pinned ?? !box, cancel: () => resolve(null) });
  });
}

// An image a project Markdown file shows, read through the computer (`read_room_media`) by the same loader as message
// images: `/api/rooms/<room>/project-media/<root>/<reading>/<path>`, where `<reading>` changes when the file is read
// again, so changed images are read again too. It names no route of the website.
const PROJECT_MEDIA_PATH = /^\/api\/rooms\/([^/?#]+)\/project-media\/([^/?#]+)\/[^/?#]+\/([^?#]+)$/;

/** The loader address of one image a project Markdown file shows (see PROJECT_MEDIA_PATH). */
function project_media_route(room_id, root, path, reading = 0) {
  if (!files_by_blob() && !watch_project_media) {
    watch_project_media = true;
    sync_room_media_observer();
  }
  return `/api/rooms/${encodeURIComponent(room_id)}/project-media/${encodeURIComponent(String(root))}/${reading}/${encodeURIComponent(path)}`;
}

/** The address the image viewer shows a project Markdown image from, read now even if its box is still loading. */
function project_media_url(path) {
  return files_by_blob() ? relay_file_url(path, { urgent: true }) : Promise.resolve(path);
}

/** The bytes of one project Markdown image: the computer's smaller copy on another device, the file itself here. */
async function read_project_media(path) {
  const [, room, root, file] = PROJECT_MEDIA_PATH.exec(path).map(decodeURIComponent);
  const media = await read_room_media(room, file, /^\d+$/.test(root) ? Number(root) : root);
  try { return await (await fetch(media.url)).blob(); }
  finally { if (media.blob) URL.revokeObjectURL(media.url); }
}

/** Drop an unfinished relay read without touching a completed object URL. */
function abort_relay_file(path, reason) {
  const read = relay_file_reads.get(path);
  relay_file_reads.delete(path);
  const checking = relay_cache_checks.delete(path);
  const index = relay_file_queue.findIndex(entry => entry.path === path);
  if (index >= 0) relay_file_queue.splice(index, 1)[0].cancel();
  const unfinished = typeof relay_files.get(path) !== "string";
  if (unfinished) relay_files.delete(path);
  read?.abort(reason);
  return unfinished && Boolean(read || checking || index >= 0);
}

/** Read once, sharing both in-flight reads and completed object URLs with the viewer. */
function relay_file_url(path, { urgent = false, size = 0, box = null, cloud = null, on_progress } = {}) {
  if (!relay_files.has(path)) {
    const controller = new AbortController(), { signal } = controller;
    relay_file_reads.set(path, controller);
    const scope = relay_attachment_path(path) ? attachment_cache_scope() : "";
    const cacheable = scope && !removed_attachment_path(path);
    const interest = controller.interest = { urgent, size, boxes: new Set(box ? [box] : []), pinned: !box };
    const read_network = () => queue_relay_file(path, (parallel, promoted_size) => {
      if (PROJECT_MEDIA_PATH.test(path)) return read_project_media(path);
      const read = (read_signal, progress) => relay_room_bytes(path, { parallel, size: promoted_size || interest.size, signal: read_signal, on_progress: progress });
      return cloud ? adaptive_attachment_read(cloud.file, signal, read, cloud) : read(signal, on_progress);
    }, interest.urgent, box, interest);
    const read = async () => {
      if (SHARE && !PROJECT_MEDIA_PATH.test(path)) return relay_room_bytes(path, { signal });
      if (!cacheable) return read_network();
      relay_cache_checks.set(path, interest);
      const cached = await lookup_cached_attachment(scope, path);
      if (relay_cache_checks.get(path) !== interest) return null;
      relay_cache_checks.delete(path);
      if (scope !== attachment_cache_scope()) return null;
      if (cached?.blob) return cached.blob;
      const blob = await read_network();
      if (blob && typeof blob !== "string" && cached && relay_files.get(path) === pending && scope === attachment_cache_scope())
        keep_cached_attachment(scope, path, blob, cached.epoch);
      return blob;
    };
    const pending = read().then(blob => {
      if (!blob || relay_files.get(path) !== pending || (scope && attachment_cache_scope() !== scope)) {
        if (relay_files.get(path) === pending) relay_files.delete(path);
        return "";
      }
      if (typeof blob === "string") {
        relay_files.delete(path);
        return blob;
      }
      const url = URL.createObjectURL(blob);
      relay_files.set(path, url);
      return url;
    }).catch(error => {
      if (relay_files.get(path) === pending) relay_files.delete(path);
      if (signal.aborted) return "";
      throw error;
    }).finally(() => {
      if (relay_file_reads.get(path) === controller) relay_file_reads.delete(path);
    });
    relay_files.set(path, pending);
  } else {
    if (typeof relay_files.get(path) === "string" && !relay_files.own?.has(path) && relay_attachment_path(path)) {
      const scope = attachment_cache_scope();
      if (scope) cached_attachment(scope, path, true);
    }
    const interest = relay_file_reads.get(path)?.interest;
    if (interest) {
      if (urgent) { interest.urgent = true; interest.size = size || interest.size; }
      if (box) interest.boxes.add(box);
      else interest.pinned = true;
    }
    const index = relay_file_queue.findIndex(entry => entry.path === path);
    if (index >= 0) {
      const entry = relay_file_queue[index];
      if (urgent) relay_file_queue.splice(index, 1)[0].start(true, size);
      else if (box) entry.boxes.add(box);
      else entry.pinned = true;
    }
  }
  return Promise.resolve(relay_files.get(path));
}

/** Release a queued read when its last interested box leaves the prefetch area. */
function release_relay_box(box, path) {
  const checking = relay_cache_checks.get(path);
  if (checking?.boxes.delete(box) && !checking.boxes.size && !checking.pinned) {
    abort_relay_file(path);
    return;
  }
  const interest = relay_file_reads.get(path)?.interest;
  if (interest?.boxes.delete(box) && !interest.boxes.size && !interest.pinned) abort_relay_file(path);
}

/** Read a relayed image or media file once it nears the screen. */
// The box around a relayed image is watched, not the image: an image waiting for its file is hidden (display: none,
// markdown.css) behind a spinner, and a hidden element never intersects, so watching it left the image unread forever
// (2026-11-16, iPhone: a message's own screenshots kept spinning).
const relay_media_boxes = new WeakMap();
const relay_media_reads = new WeakMap();
const relay_media_box = (media) => media.closest(".attachment-image, .attachment-media") || media;
const relay_media_observer = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  const nearest = [...entries].sort((a, b) => Number(a.isIntersecting) - Number(b.isIntersecting)
    || relay_box_distance(a.target) - relay_box_distance(b.target));
  for (const entry of nearest) {
    for (const media of relay_media_boxes.get(entry.target) || []) {
      if (entry.isIntersecting) load_relay_media(media);
      else release_relay_media(media);
    }
  }
}, { rootMargin: RELAY_MEDIA_MARGIN }) : null;

/** Watch the visible box of one relayed image or media element until it nears the screen. */
function watch_relay_media(media) {
  const box = relay_media_box(media);
  const watched = relay_media_boxes.get(box) || [];
  if (watched.includes(media)) return;
  relay_media_boxes.set(box, [...watched, media]);
  relay_media_observer.observe(box);
}

function release_relay_media(media) {
  relay_media_reads.get(media)?.();
  release_relay_box(relay_media_box(media), media.dataset.relaySrc);
}

/**
 * Resolve once the reader has stopped scrolling the transcript (it carries data-reader-scrolling meanwhile). An image
 * growing from its spinner box to its own height above the screen pushes what the reader sees down; landing after the
 * scroll, that growth is offset in the same frame (by the page on WebKit, by the browser elsewhere), where in the middle
 * of a touch scroll on an iPhone it could only jump (2026-11-17 recording: 320px).
 */
function transcript_settled(scroller) {
  if (!scroller?.hasAttribute("data-reader-scrolling")) return Promise.resolve();
  return new Promise(resolve => scroller.addEventListener("reader-settled", resolve, { once: true }));
}

function finish_relay_media(media, url) {
  if (!media.isConnected || media.getAttribute("src")) return;
  relay_media_reads.get(media)?.();
  media.src = url;
  const box = relay_media_box(media);
  if (relay_media_boxes.get(box)?.every(item => item.getAttribute("src"))) {
    relay_media_observer?.unobserve(box);
    relay_media_boxes.delete(box);
  }
  delete media.dataset.relayFailed;
  const container = media.closest(".attachment-media");
  if (container) {
    delete container.dataset.failed;
    const retry = container.querySelector("[data-attachment-load]");
    if (retry) retry.hidden = true;
  }
}

function pending_attachment_images(path) {
  return document.querySelectorAll(`img[data-relay-src="${CSS.escape(path)}"]:not([src])`);
}

/** Let visible cards restart when a cancelled foreground preview leaves no usable URL. */
function resume_attachment_images(file, path) {
  if (typeof relay_files.get(path) === "string" || temporary_attachment_copies.has(temporary_attachment_route(file))) return;
  for (const media of pending_attachment_images(path)) {
    if (media.dataset.relayFailed) continue;
    relay_media_reads.get(media)?.();
    if (!relay_media_observer) {
      load_relay_media(media);
      continue;
    }
    const box = relay_media_box(media);
    relay_media_observer.unobserve(box);
    if (relay_media_boxes.get(box)?.includes(media)) relay_media_observer.observe(box);
    else watch_relay_media(media);
  }
}

/** Give waiting cards the same URL without putting temporary signed links in either cache. */
function backfill_attachment_image(file, path, url) {
  if (url && files_by_blob() && /^image\//i.test(file.content_type || "")) {
    for (const media of pending_attachment_images(path)) {
      const show = () => {
        if (!media.isConnected || media.getAttribute("src")) return;
        if (attachment_url_is_external(url)) media.addEventListener("error", () => {
          media.dataset.relayFailed = "1";
          media.removeAttribute("src");
        }, { once: true });
        finish_relay_media(media, url);
      };
      const scroller = media.closest(".channel-transcript");
      if (scroller?.hasAttribute("data-reader-scrolling")) transcript_settled(scroller).then(show);
      else show();
    }
  }
  return url;
}

/** Give one relayed image or media element its file; one that cannot be read keeps its name. */
async function load_relay_media(media) {
  if (!media.isConnected || media.getAttribute("src") || relay_media_reads.has(media)) return;
  if (media.tagName === "IMG" && media.dataset.relayFailed) return;
  const path = media.dataset.relaySrc, box = relay_media_box(media);
  const mark_failed = () => {
    if (media.isConnected && !media.getAttribute("src")) {
      media.dataset.relayFailed = "1";
      if (media.tagName !== "IMG") show_attachment_media_error(media, t("媒体加载失败，请重试或下载。"));
    }
  };
  // A Markdown file's images all queue when it opens, so time spent waiting behind the others would count against
  // the later ones; they are not timed (#26089).
  const deadline = media.closest("[data-markdown-image]") ? 0
    : setTimeout(() => { mark_failed(); release_relay_media(media); }, RELAY_MEDIA_TIMEOUT_MS);
  const release = () => {
    clearTimeout(deadline);
    if (relay_media_reads.get(media) === release) relay_media_reads.delete(media);
  };
  relay_media_reads.set(media, release);
  const image = media.tagName === "IMG";
  const control = image ? box : box.querySelector("[data-attachment-more]") || box.querySelector("a[data-attachment-id]");
  const file = control && path.endsWith("/content") && relay_attachment_path(path) ? attachment_link_file(control) : null;
  if (file && !image && !file.content_type) file.content_type = `${media.tagName.toLowerCase()}/unknown`;
  const cloud = file && can_cloud_open_attachment(file) ? {
    file, native: !image, paint: image ? decode_cloud_image : (url, signal) => load_cloud_media_metadata(media.tagName, url, signal),
  } : null;
  try {
    const url = await relay_file_url(path, { box, ...(cloud ? { size: file.size, cloud } : {}) });
    if (!url || relay_media_reads.get(media) !== release) return;
    const scroller = media.closest(".channel-transcript");
    // Decoded first, the image has its size the moment it gets its file, so the growth and its offset share one frame.
    if (scroller && media.tagName === "IMG") await Promise.race([Object.assign(new Image(), { src: url }).decode().catch(() => null),
      new Promise(resolve => setTimeout(resolve, RELAY_MEDIA_DECODE_MS))]);
    await transcript_settled(scroller);
    if (relay_media_reads.get(media) === release) {
      if (attachment_url_is_external(url)) media.addEventListener("error", () => {
        media.dataset.relayFailed = "1";
        media.removeAttribute("src");
      }, { once: true });
      finish_relay_media(media, url);
    }
  } catch { if (relay_media_reads.get(media) === release) mark_failed(); }
  finally { release(); }
}

/** Show images of the computer's rooms as they appear; one that cannot be read keeps its name. */
// Only the added nodes are searched: a whole-document query on every change walks the entire transcript.
function show_relay_images(records) {
  const selector = ":is(img, video, audio)[data-relay-src]:not([src]):not([data-relay-failed])";
  for (const record of records) {
    // A node taken off the page before it neared the screen is no longer watched.
    if (relay_media_observer) for (const node of record.removedNodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      for (const image of node.matches("[data-relay-src]") ? [node] : node.querySelectorAll("[data-relay-src]")) {
        const box = relay_media_box(image);
        release_relay_media(image);
        relay_media_observer.unobserve(box);
        relay_media_boxes.delete(box);
      }
    }
    for (const node of record.addedNodes) {
      if (node.nodeType !== Node.ELEMENT_NODE || !node.isConnected) continue;
      for (const image of node.matches(selector) ? [node] : node.querySelectorAll(selector)) {
        // A project Markdown file's images are read as soon as it opens, in document order through the shared queue
        // (user 2026-12-04, #26089): its preview scrolls inside its own box, which clips the observer's margin to
        // nothing, so each image only started reading once it was already on screen.
        if (relay_media_observer && !image.closest("[data-markdown-image]")) watch_relay_media(image);
        else load_relay_media(image);
      }
    }
  }
}

let room_media_observer = null, observed_relay_media = false, observed_project_editor = null;
let watch_project_media = false;

const DIRECT_ATTACHMENT_IMAGE = ".attachment-image > img[src]:not([data-relay-src])";
const DIRECT_ATTACHMENT_MEDIA = ".attachment-media :is(video, audio)[src]:not([data-relay-src])";
const direct_attachment_hints = new WeakMap();
const native_attachment_observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) if (isIntersecting) sync_native_attachment_hint(target);
}, { rootMargin: "0px" }) : null;

function sync_native_attachment_hint(media) {
  if (files_by_blob()) return;
  const image = media.matches?.(DIRECT_ATTACHMENT_IMAGE);
  if (!image && !media.matches?.(DIRECT_ATTACHMENT_MEDIA)) return;
  const source = media.getAttribute("src");
  if (!source?.startsWith("/api/rooms/") || !source.endsWith("/content")) return;
  const ready = () => image ? media.complete : media.readyState > 0 || Boolean(media.error);
  const current = direct_attachment_hints.get(media);
  if (current?.source === source) {
    if (ready()) {
      current.finish(image ? media.naturalWidth > 0 : !media.error);
      native_attachment_observer?.unobserve(media);
    }
    return;
  }
  current?.finish(false);
  if (ready()) { native_attachment_observer?.unobserve(media); return; }
  const box = image ? media.parentElement : media.closest(".attachment-media")?.querySelector("a[data-attachment-id]");
  if (!box) return;
  const offscreen = () => {
    const rect = media.getBoundingClientRect();
    return rect.bottom <= 0 || rect.top >= globalThis.innerHeight;
  };
  const finish = attachment_first_hint(attachment_link_file(box), () => !media.isConnected || ready() || offscreen(),
    { kind: image ? "image" : media.tagName.toLowerCase() });
  direct_attachment_hints.set(media, { source, finish });
}

/** Reflect the browser's state without showing a spinner for a decoded cache hit. */
function sync_direct_attachment_image(image) {
  if (!image.matches?.(DIRECT_ATTACHMENT_IMAGE)) return;
  const box = image.parentElement;
  box.toggleAttribute("data-img-loading", !image.complete);
  if (image.complete && !image.naturalWidth) box.dataset.imgFailed = t("图片读取失败");
  else delete box.dataset.imgFailed;
}

/** Apply the initial state to new markup, and pick up non-bubbling image load and error events. */
function watch_direct_attachment_images() {
  const sync_tree = (node) => {
    if (node.nodeType !== Node.ELEMENT_NODE || !node.isConnected) return;
    for (const media of [node, ...node.querySelectorAll(DIRECT_ATTACHMENT_IMAGE + ", " + DIRECT_ATTACHMENT_MEDIA)]) {
      sync_direct_attachment_image(media);
      if (!files_by_blob() && media.matches?.(DIRECT_ATTACHMENT_IMAGE + ", " + DIRECT_ATTACHMENT_MEDIA)) {
        if (native_attachment_observer) native_attachment_observer.observe(media);
        else sync_native_attachment_hint(media);
      }
    }
  };
  for (const name of ["load", "error", "loadedmetadata"]) {
    document.addEventListener(name, event => {
      sync_direct_attachment_image(event.target);
      sync_native_attachment_hint(event.target);
    }, true);
  }
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) sync_tree(node);
      for (const node of record.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || node.isConnected) continue;
        for (const media of [node, ...node.querySelectorAll(DIRECT_ATTACHMENT_IMAGE + ", " + DIRECT_ATTACHMENT_MEDIA)]) {
          native_attachment_observer?.unobserve(media);
          direct_attachment_hints.get(media)?.finish(false);
          direct_attachment_hints.delete(media);
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  sync_tree(document.body);
}

/** Watch the full transcript only when its attachments use blob URLs. On local pages, watch just the file preview. */
function sync_room_media_observer() {
  const relay = files_by_blob();
  const project_editor = !relay && watch_project_media ? document.body.querySelector(":scope > .project-editor") : null;
  room_media_observer?.disconnect();
  if (relay || watch_project_media) {
    room_media_observer ||= new MutationObserver(records => {
      if (observed_relay_media) return show_relay_images(records);
      show_relay_images(records.filter(record => record.target !== document.body));
      if (records.some(record => record.target === document.body)
          && document.body.querySelector(":scope > .project-editor") !== observed_project_editor) sync_room_media_observer();
    });
    // FilePreview's modal is teleported directly to body. Only watch its mount/unmount on a local page.
    room_media_observer.observe(document.body, { childList: true, subtree: relay });
    if (project_editor) room_media_observer.observe(project_editor, { childList: true, subtree: true });
  }
  if (observed_project_editor && !observed_project_editor.isConnected) {
    show_relay_images([{ addedNodes: [], removedNodes: [observed_project_editor] }]);
  }
  const added = relay && !observed_relay_media ? document.body : project_editor;
  if (added) show_relay_images([{ addedNodes: [added], removedNodes: [] }]);
  observed_relay_media = relay;
  observed_project_editor = project_editor;
}

/**
 * A format the browser cannot decode (AVI, WMV, some MOV) hides its player and says so, leaving the download link;
 * media errors do not bubble, so this listens in the capture phase.
 */
function mark_failed_media(event) {
  if (!["VIDEO", "AUDIO"].includes(event.target?.tagName)) return;
  const media = event.target;
  const error = media.error;
  if (error?.code === 1) return;
  const message = error?.code === 2 ? t("媒体加载失败，请重试或下载。")
    : media.readyState < HTMLMediaElement.HAVE_METADATA ? t("媒体加载失败或格式不支持，请重试或下载。")
    : t("浏览器无法播放这个文件的格式，请点下面的文件名下载后用本机软件打开。");
  show_attachment_media_error(media, message);
}

function show_attachment_media_error(media, message) {
  const box = media.closest(".attachment-media");
  if (!box) return;
  const label = box.querySelector(".attachment-media-failed");
  if (label) {
    let text = label.querySelector(".attachment-media-failed-text");
    if (!text) {
      text = document.createElement("span");
      text.className = "attachment-media-failed-text";
      label.replaceChildren(text);
    }
    text.textContent = message;
  }
  box.dataset.failed = "1";
  const retry = box.querySelector("[data-attachment-load]");
  let load = box.querySelector("[data-cloud-load]");
  if (!load && label) {
    const link = box.querySelector(".attachment-media-bar a[data-attachment-id]");
    const file = link ? attachment_link_file(link) : null;
    if (file && can_cloud_load_attachment(file)) {
      load = document.createElement("button");
      load.type = "button";
      load.className = "attachment-media-cloud-load";
      load.dataset.attachmentLoad = "";
      load.dataset.cloudLoad = "1";
      Object.assign(load.dataset, { attachmentRoom: file.room_id, attachmentId: file.id, fileName: file.file_name || "", fileSize: String(file.size || 0), storage: "" });
      load.textContent = t("通过云盘打开");
      label.append(load);
    }
  }
  if (retry) retry.hidden = false;
  if (load) load.hidden = false;
}

function load_requested_attachment_media(event) {
  const button = event.target.closest?.("[data-attachment-load]");
  if (!button || button.disabled) return;
  const box = button.closest(".attachment-media");
  const media = box?.querySelector("audio, video");
  if (!media) return;
  event.preventDefault();
  const file = attachment_link_file(button);
  open_requested_attachment_media(media, box, button, file);
}

/** Time only a requested inline open, not media that a message happens to preload. */
function open_requested_attachment_media(media, box, button, file) {
  const manual_cloud = button.dataset.cloudLoad === "1";
  const label_text = button.textContent;
  button.disabled = true;
  if (manual_cloud) button.textContent = t("正在通过云盘打开…");
  let first_hint, cloud_finish, cloud_started;
  const original = new AbortController();
  const observe = typeof MutationObserver === "function" ? new MutationObserver(() => { if (!media.isConnected) release(); }) : null;
  const release = () => {
    first_hint?.(false);
    cloud_finish?.("cancelled");
    original.abort();
    observe?.disconnect();
    globalThis.removeEventListener?.("pagehide", release);
    media.removeEventListener("loadedmetadata", success);
    media.removeEventListener("error", failed);
    button.disabled = false;
    if (manual_cloud) button.textContent = label_text;
  };
  const success = () => { first_hint?.(true); cloud_finish?.("native"); release(); };
  const failed = () => { cloud_finish?.("failed"); release(); };
  const show = async () => {
    try {
      if (manual_cloud) cloud_started = Date.now();
      const url = manual_cloud ? await attachment_url(file, { via_cloud: true, signal: original.signal })
        : file.storage === "object" ? await cloud_link(file)
        : await open_attachment_url(file, {
          signal: original.signal, on_cloud: (enabled = true) => { cloud_started = enabled ? Date.now() : undefined; },
          on_cloud_transfer: finish => { cloud_finish = finish; },
        });
      if (original.signal.aborted || !media.isConnected) return;
      if (!url.startsWith("blob:")) first_hint = attachment_first_hint(file, () => !media.isConnected || media.readyState > 0,
        { kind: media.tagName.toLowerCase(), cloud: manual_cloud || attachment_url_is_external(url), signal: original.signal, started: cloud_started });
      delete box.dataset.failed;
      button.hidden = true;
      media.preload = "metadata";
      media.src = url;
      media.load();
    } catch (error) {
      if (original.signal.aborted || !media.isConnected) return;
      failed();
      show_attachment_media_error(media, error.message || t("媒体加载失败，请重试或下载。"));
    }
  };
  media.addEventListener("loadedmetadata", success);
  media.addEventListener("error", failed);
  if (files_by_blob()) observe?.observe(document.body, { subtree: true, childList: true });
  else for (let parent = media.parentNode; parent; parent = parent.parentNode) {
    observe?.observe(parent, { childList: true });
    if (parent === document.body) break;
  }
  globalThis.addEventListener?.("pagehide", release);
  show();
}

function attachment_link_file(control) {
  const data = control.dataset;
  return { room_id: data.attachmentRoom, id: data.attachmentId || data.previewAttachment, size: Number(data.fileSize) || 0,
    file_name: data.fileName, content_type: data.contentType, storage: data.storage };
}

const CLOUD_LOAD_HINT_MS = 6_000, HOSTED_DOWNLOAD_MEMORY_LIMIT = 64 * 1024 * 1024;
const CLOUD_SWITCH = Symbol("slow attachment cloud switch");
const ADAPTIVE_MIB = 1024 * 1024, ADAPTIVE_MIN = 256 * 1024;
const ADAPTIVE_IDLE_MS = 15 * 60_000, ADAPTIVE_BREAK_MS = 90_000;
const CLOUD_MIN_SAVED_SECONDS = 1.5, CLOUD_MIN_SAVED_SHARE = 0.4;
const CLOUD_QUIET_MIN_SECONDS = 3, CLOUD_QUIET_MAX_SECONDS = 6, CLOUD_COPY_PACE_HALF_LIFE_MS = 30_000;
const DIRECT_SAMPLE_BYTES = 32 * 1024, DIRECT_SAMPLE_MS = 50, DIRECT_STREAM_PROBE = 128 * 1024;
const DIRECT_REPROBE_EVERY = 4;
const ATTACHMENT_EARLY_CHECKS_MS = [300, 800, 1000, 1500, 2000, 2500, 3000];
const attachment_network_windows = new Map();
let attachment_trace_serial = 0;
let direct_sample_epoch = 0, direct_resource_after = 0;
globalThis.navigator?.connection?.addEventListener?.("change", reset_attachment_network);
globalThis.addEventListener?.("offline", reset_attachment_network);
globalThis.addEventListener?.("online", reset_attachment_network);

function attachment_network_key(direction) {
  const route = state.remote_rooms ? "relay" : state.entry_account ? "account" : "direct";
  return JSON.stringify([route, room_site(), route === "account" ? state.entry_account : "", direction]);
}

function attachment_network_window(direction) {
  const key = attachment_network_key(direction), now = Date.now();
  for (const [name, item] of attachment_network_windows) {
    if (now - item.last >= ADAPTIVE_IDLE_MS) attachment_network_windows.delete(name);
  }
  let item = attachment_network_windows.get(key);
  if (!item) {
    item = { samples: new Map(), rates: new Map(), first: new Map(), active: 0, exploring: false, known: false, pause_until: 0,
      direct_rate: 0, predictions: 0 };
    attachment_network_windows.set(key, item);
  }
  item.last = now;
  return { item, live: () => key === attachment_network_key(direction) && attachment_network_windows.get(key) === item };
}

function reset_attachment_network() {
  attachment_network_windows.clear();
  direct_sample_epoch++;
  direct_resource_after = globalThis.performance?.now() ?? 0;
}

function keep_attachment_direct_rate(direction, bytes, elapsed) {
  if (bytes < DIRECT_SAMPLE_BYTES || elapsed < DIRECT_SAMPLE_MS || !Number.isFinite(bytes / elapsed)) return;
  const { item } = attachment_network_window(direction);
  const rate = bytes * 1000 / elapsed;
  item.direct_rate = item.direct_rate ? 0.7 * item.direct_rate + 0.3 * rate : rate;
}

function sample_attachment_direct(direction) {
  const key = attachment_network_key(direction), epoch = direct_sample_epoch, started = Date.now();
  return bytes => {
    if (epoch === direct_sample_epoch && key === attachment_network_key(direction)) {
      keep_attachment_direct_rate(direction, bytes, Date.now() - started);
    }
  };
}

function observe_direct_attachment_images() {
  if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes("resource")) return;
  new PerformanceObserver(list => {
    if (SHARE || state.remote_rooms) return;
    for (const entry of list.getEntries()) {
      if (entry.initiatorType !== "img" || !entry.transferSize || entry.responseStatus === 304
          || entry.transferSize < entry.encodedBodySize || entry.startTime < direct_resource_after) continue;
      const url = new URL(entry.name, location.origin);
      if (url.origin !== location.origin || !relay_attachment_path(url.pathname)) continue;
      keep_attachment_direct_rate("read", entry.encodedBodySize, entry.responseEnd - entry.requestStart);
    }
  }).observe({ type: "resource" });
}

observe_direct_attachment_images();

function cloud_savings_required(direct) {
  return Math.max(CLOUD_MIN_SAVED_SECONDS, CLOUD_MIN_SAVED_SHARE * direct);
}

function cloud_saves_enough(direct, cloud) {
  return direct - cloud >= cloud_savings_required(direct);
}

function attachment_cloud_model(item, direction, hot) {
  const key = hot ? "hot" : "cold";
  if (!item.samples.has(key)) {
    const [base, rate] = direction === "upload" ? [1, 3] : hot ? [0.5, 6] : [1.2, 3];
    item.samples.set(key, { base, pace: 1 / rate });
  }
  return item.samples.get(key);
}

/** Signed links only measure the copy, not the full download. Age out that lower bound separately. */
function attachment_cloud_seconds(model, mib) {
  const floor = model.copy_pace ? model.copy_pace * 2 ** (-(Date.now() - model.copy_at) / CLOUD_COPY_PACE_HALF_LIFE_MS) : 0;
  return model.base + mib * Math.max(model.pace, floor);
}

function note_attachment_rate(item, concurrent, observed, start, end) {
  const prior = item.rates.get(concurrent);
  if (!prior) {
    if (observed > 0) item.rates.set(concurrent, { rate: observed, change: 0, end });
    return;
  }
  if (start < prior.end) return; // Parallel transfers must not count the same time window twice.
  prior.end = end;
  const change = observed >= prior.rate * 3 ? 1 : observed <= prior.rate / 3 ? -1 : 0;
  if (change && change === prior.change) { reset_attachment_network(); return; }
  prior.change = change;
  if (!change) prior.rate = 0.7 * prior.rate + 0.3 * observed;
}

function attachment_read_rate(read, item, bytes, count) {
  const now = Date.now(), dt = (now - read.at) / 1000;
  if (bytes > read.bytes && dt > 0) {
    const observed = (bytes - read.bytes) / dt;
    read.rate = read.rate ? read.rate + (1 - 2 ** (-dt / 3)) * (observed - read.rate) : bytes * 1000 / (now - read.start);
    Object.assign(read, { at: now, bytes });
  }
  const window = read.window, elapsed = (now - window.at) / 1000;
  if (count !== window.count) read.window = { count, at: now, bytes };
  else if (elapsed >= Math.max(8, 2 * (item.gap || 0))) {
    note_attachment_rate(item, count, (bytes - window.bytes) / elapsed, window.at, now);
    read.window = { count, at: now, bytes };
  }
  // Let actual part arrivals set the sample interval. Between arrivals decay only beyond ordinary relay spacing.
  const idle = Math.max(0, (now - read.at) / 1000 - Math.max(2.5, 1.5 * (item.gap || 0)));
  return read.rate * 2 ** (-idle / 2);
}

/** Measure one network read, holding any exploration slot until the cloud result is known. */
function attachment_switch(file, direction, on_switch, { hot = false } = {}) {
  const size = Number(file.size);
  if (!(size > 0)) return null;
  const { item, live } = attachment_network_window(direction);
  const model = attachment_cloud_model(item, direction, hot), now = Date.now(), mib = size / ADAPTIVE_MIB;
  const read = { start: now, at: now, bytes: 0, rate: 0, window: { at: now, bytes: 0, count: ++item.active } };
  const trace = attachment_switch_trace(direction, size, now);
  const session = { item, live, model, size, mib, hot, trace, started_at: now };
  const probe = Math.min(size, direction === "read" && state.remote_rooms ? RELAY_EXPECTED_PART_BYTES : DIRECT_STREAM_PROBE);
  let bytes = 0, last_byte = now, hits = 0, timer, running = true, reprobe = false;
  const estimate = () => attachment_cloud_seconds(model, mib);
  const stop = () => {
    if (!running) return;
    running = false;
    item.active--;
    clearTimeout(timer);
  };
  const available = () => live() && Date.now() >= item.pause_until && (item.known || !item.exploring);
  const start_cloud = (direct, basis) => {
    if (!available()) return false;
    Object.assign(session, { direct, cloud_at: Date.now(), owns_probe: !item.known });
    if (session.owns_probe) item.exploring = true;
    if (bytes) keep_attachment_direct_rate(direction, bytes, session.cloud_at - now);
    trace("decision", { route: "cloud", ...basis, direct_ms: Math.round(direct * 1000) });
    stop();
    on_switch();
    return true;
  };
  const evaluate = trigger => {
    if (!running || !live()) { stop(); return; }
    const elapsed = (Date.now() - now) / 1000;
    if (!elapsed) return;
    const smoothed = bytes ? attachment_read_rate(read, item, bytes, item.active) : 0;
    const rate = bytes && elapsed <= 2 ? bytes / elapsed : smoothed;
    const ceiling = probe / elapsed, recent_rate = reprobe && elapsed < 1 ? 0 : item.direct_rate;
    const predicted_rate = Math.min(recent_rate || Infinity, ceiling);
    const left = !bytes ? size / predicted_rate : rate > 0 ? (size - bytes) / rate : null;
    const cloud = estimate(), worthwhile = size >= ADAPTIVE_MIN && left != null && cloud_saves_enough(left, cloud);
    const basis = { trigger, basis: bytes ? "progress" : predicted_rate < ceiling ? "recent-rate" : "first-part-ceiling",
      bytes, direct_ms: left == null ? null : Math.round(left * 1000), cloud_ms: Math.round(cloud * 1000) };
    hits = worthwhile ? hits + 1 : 0;
    if (worthwhile && (!bytes || elapsed <= 2 || hits >= 2) && start_cloud(left, basis)) return;
    const quiet_after = Math.min(CLOUD_QUIET_MAX_SECONDS, Math.max(CLOUD_QUIET_MIN_SECONDS, 2.5 * (item.gap || 0)));
    const quiet = size >= ADAPTIVE_MIN && (Date.now() - last_byte) / 1000 >= quiet_after
      && (!bytes || left == null || left >= CLOUD_MIN_SAVED_SECONDS);
    const fallback = Math.max(CLOUD_QUIET_MIN_SECONDS, cloud + CLOUD_MIN_SAVED_SECONDS, cloud / (1 - CLOUD_MIN_SAVED_SHARE));
    if (quiet && start_cloud(Math.max(left ?? 0, fallback), { ...basis, basis: "quiet" })) return;
    trace("decision", { route: "direct", ...basis, blocked: !available() });
  };
  const tick = () => {
    evaluate("timer");
    if (running) {
      const elapsed = Date.now() - now;
      const next = ATTACHMENT_EARLY_CHECKS_MS.find(at => at > elapsed);
      timer = setTimeout(tick, next == null ? 1000 : next - elapsed);
    }
  };
  const progress = (share, _in_flight = 0, completed = share * size) => {
    if (!running || !live()) return;
    const first = !bytes && completed > 0;
    if (completed > bytes) {
      const gap = (Date.now() - last_byte) / 1000;
      if (gap > 0) item.gap = item.gap ? 0.7 * item.gap + 0.3 * gap : gap;
      last_byte = item.last = Date.now();
    }
    bytes = Math.max(bytes, Math.min(size, completed));
    if (bytes >= size) stop();
    else if (first) evaluate("first-progress");
  };
  const preflight = () => {
    if (!running || size < ADAPTIVE_MIN) return;
    const cloud = estimate(), predicted = item.direct_rate ? size / item.direct_rate : null;
    const basis = { trigger: "preflight", basis: predicted == null ? "no-sample" : "recent-rate",
      direct_ms: predicted == null ? null : Math.round(predicted * 1000), cloud_ms: Math.round(cloud * 1000) };
    if (predicted != null && available() && cloud_saves_enough(predicted, cloud)) {
      if (++item.predictions % DIRECT_REPROBE_EVERY !== 0 && start_cloud(predicted, basis)) return;
      reprobe = true;
      basis.basis = "reprobe";
    }
    trace("decision", { route: "direct", ...basis, blocked: !available() });
  };
  timer = setTimeout(tick, ATTACHMENT_EARLY_CHECKS_MS[0]);
  return { preflight, progress, stop, finish: (result, elapsed, ready) => finish_attachment_switch(session, result, elapsed, ready) };
}

function attachment_switch_trace(direction, bytes, started) {
  if (bytes < ADAPTIVE_MIN) return () => {};
  const id = ++attachment_trace_serial;
  const trace = (event, fields) => console.debug("[attachment-switch]", {
    id, direction, size: bytes, event, elapsed_ms: Date.now() - started, ...fields,
  });
  trace("start");
  return trace;
}

function finish_attachment_switch(read, result, elapsed, ready = result === "complete") {
  const { item, live, model, size, mib, hot, direct, cloud_at, owns_probe } = read;
  if (cloud_at == null || read.finished) return;
  read.finished = true;
  const now = Date.now();
  read.trace(ready ? "cloud-ready" : "cloud-result", {
    result, switch_ms: cloud_at - read.started_at, cloud_ready_ms: ready ? now - read.started_at : null,
  });
  if (!live()) return;
  if (owns_probe) item.exploring = false;
  if (result === "cancelled") return;
  const seconds = elapsed ?? (now - cloud_at) / 1000;
  item.last = now;
  const native = result === "native";
  const native_budget = direct - cloud_savings_required(direct);
  // Signing hands off the body to the browser. The uncertain band is neither a success sample nor a proven loss.
  const native_spent = native && !(seconds + 0.8 < native_budget) && seconds >= native_budget;
  const useful = result === "complete" && cloud_saves_enough(direct, seconds);
  if (native && !hot && size >= ADAPTIVE_MIN) {
    model.copy_pace = Math.max(0, seconds - model.base) / mib;
    model.copy_at = now;
  } else if (result === "complete" && size >= ADAPTIVE_MIN) {
    const pace = Math.max(0.1, seconds - model.base) / mib;
    model.pace = 0.7 * model.pace + 0.3 * pace;
    model.copy_pace = 0;
    item.known = true;
  }
  if (result === "failed" || (!native && !useful) || native_spent) {
    item.pause_until = now + ADAPTIVE_BREAK_MS;
  }
}

/** On a winning switch, keep the caller's queue slot and transfer the result, never a cached signed URL. */
async function adaptive_attachment_read(file, signal, read, { paint, native = false, on_cloud, on_cloud_transfer, on_progress } = {}) {
  const original = new AbortController();
  const stop = () => original.abort(signal.reason);
  signal.throwIfAborted();
  const transfer = attachment_switch(file, "read", () => original.abort(CLOUD_SWITCH), { hot: cloud_copied.has(file.id) });
  signal.addEventListener("abort", stop, { once: true });
  try {
    transfer?.preflight();
    original.signal.throwIfAborted();
    const bytes = await read(original.signal, (...progress) => {
      if (original.signal.aborted) return;
      transfer?.progress(...progress);
      on_progress?.(...progress);
    });
    original.signal.throwIfAborted();
    return bytes;
  } catch (error) {
    if (original.signal.reason !== CLOUD_SWITCH) throw error;
    try {
      signal.throwIfAborted();
      on_cloud?.();
      const started = Date.now();
      let copy_seconds;
      const url = await wait_for_attachment_read(temporary_attachment_url(file, false, () => { copy_seconds = (Date.now() - started) / 1000; }), signal);
      if (paint) await paint(url, signal);
      if (on_cloud_transfer) on_cloud_transfer(result => transfer.finish(result, result === "native" ? copy_seconds : undefined, result === "complete" || result === "native"));
      else transfer.finish(native ? "native" : "complete", native ? copy_seconds : undefined, true);
      return url;
    } catch (failure) {
      transfer.finish(signal.aborted ? "cancelled" : "failed");
      signal.throwIfAborted();
      on_cloud?.(false);
      return await read(signal, on_progress);
    }
  } finally {
    transfer?.stop();
    signal.removeEventListener("abort", stop);
  }
}

async function decode_cloud_image(url, signal) {
  const image = new Image();
  image.src = url;
  try { await wait_for_attachment_read(image.decode(), signal); }
  finally { if (signal.aborted) image.removeAttribute("src"); }
}

async function load_cloud_media_metadata(tag, url, signal) {
  const media = document.createElement(tag);
  media.preload = "metadata";
  const ready = new Promise((resolve, reject) => {
    media.onloadedmetadata = resolve;
    media.onerror = () => reject(new Error(t("媒体加载失败，请重试或下载。")));
  });
  media.src = url;
  try { await wait_for_attachment_read(ready, signal); }
  finally {
    media.onloadedmetadata = media.onerror = null;
    media.removeAttribute("src");
    media.load();
  }
}

function attachment_first_hint(file, ready, { kind = "preview", cloud = false, signal, started = Date.now() } = {}) {
  if (!can_cloud_load_attachment(file)) return () => {};
  const { item, live } = attachment_network_window("read");
  const direct = item.first.get(kind), remote = item.first.get(kind + ":cloud");
  const size = Number(file.size), model = attachment_cloud_model(item, "read", cloud_copied.has(file.id));
  const estimate = attachment_cloud_seconds(model, size / ADAPTIVE_MIB);
  const worth_hinting = size >= ADAPTIVE_MIN && item.direct_rate && cloud_saves_enough(size / item.direct_rate, estimate);
  const deadline = worth_hinting ? 0 : direct == null || remote == null ? CLOUD_LOAD_HINT_MS : Math.max(4500, 1.5 * direct, remote + 2500);
  let finished = false;
  const timer = cloud ? null : setTimeout(() => {
    if (live() && !signal?.aborted && !ready()) notify("info", t("附件加载较慢，可手动通过云盘打开或下载"));
  }, deadline);
  return success => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (!success || !live() || signal?.aborted) return;
    const key = kind + (cloud ? ":cloud" : ""), elapsed = Date.now() - started;
    const previous = item.first.get(key);
    item.first.set(key, previous == null ? elapsed : 0.7 * previous + 0.3 * elapsed);
  };
}

/** Read hosted downloads with progress and a hard bound even if the response size differs from its metadata. */
async function hosted_attachment_blob(path, signal, on_progress) {
  const record = sample_attachment_direct("read");
  const response = await fetch(path, { signal, cache: "no-store" });
  if (!response.ok || !response.body) throw new Error(t('文件下载失败'));
  const total = Number(response.headers.get("Content-Length")), parts = [];
  const reader = response.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > HOSTED_DOWNLOAD_MEMORY_LIMIT) { await reader.cancel(); throw new Error(t('文件下载失败')); }
    parts.push(value);
    on_progress?.(total > 0 ? received / total : 0, 0, received);
  }
  if (!signal?.aborted) record(received);
  return new Blob(parts, { type: response.headers.get("Content-Type") || "" });
}

/** Return exactly one download address after the original read or its cloud replacement wins. */
async function timed_attachment_download(file, path) {
  const paired = Boolean(state.remote_rooms), size = Number(file.size);
  const direct = `${path}?download=1`;
  if (!can_cloud_load_attachment(file)) return paired ? requested_attachment_url(file, path, true) : direct;
  if (size > (paired ? relay_whole_file_limit() : HOSTED_DOWNLOAD_MEMORY_LIMIT)) {
    try { return await cloud_attachment_download_url(file); }
    catch (error) {
      if (paired) throw error;
      notify("warning", t("云空间暂时用不了（{reason}），改用普通下载", { reason: error.message }));
      return direct;
    }
  }
  const cached = paired && relay_files.get(path);
  if (typeof cached === "string") return cached;
  const request = new AbortController();
  const transfer = attachment_switch(file, "read", () => request.abort(CLOUD_SWITCH), { hot: cloud_copied.has(file.id) });
  try {
    transfer?.preflight();
    request.signal.throwIfAborted();
    const blob = paired ? await relay_room_bytes(path, { parallel: RELAY_URGENT_PARTS, size, signal: request.signal, on_progress: transfer?.progress })
      : await hosted_attachment_blob(path, request.signal, transfer?.progress);
    request.signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return url;
  } catch (error) {
    if (request.signal.reason !== CLOUD_SWITCH) { if (paired) throw error; return direct; }
    try {
      const started = Date.now();
      let copy_seconds;
      const url = await attachment_url(file, { via_cloud: true, download: true, on_copy: () => { copy_seconds = (Date.now() - started) / 1000; } });
      transfer?.finish("native", copy_seconds);
      notify("info", t('“{name}”下载较慢，已通过云盘下载', { name: file.file_name }));
      return url;
    } catch (failure) {
      transfer?.finish("failed");
      if (paired) return relay_file_url(path, { urgent: true, size });
      return direct;
    }
  } finally {
    transfer?.stop();
  }
}

async function download_attachment_link(file, relay_path, direct_path) {
  const anchor = document.createElement("a");
  anchor.href = relay_path ? await timed_attachment_download(file, relay_path) : direct_path;
  anchor.download = file.file_name || "";
  anchor.click();
}

let cloud_download_serial = 0;

async function cloud_attachment_download_url(file) {
  if (!can_cloud_load_attachment(file)) return attachment_url(file, { via_cloud: true, download: true });
  const id = `cloud-attachment-download:${++cloud_download_serial}`;
  notify("info", t('正在通过云盘下载“{name}”…', { name: file.file_name }), { id });
  try {
    return await attachment_url(file, { via_cloud: true, download: true });
  } catch (error) {
    notify("info", "", { id, dismiss: true });
    throw error;
  }
}

async function download_attachment_via_cloud(file) {
  try {
    const url = await cloud_attachment_download_url(file);
    await download_attachment_link(file, null, url);
  } catch (error) { notify("error", error.message); }
}

/** Download through the temporary cloud route when applicable, with the original route as fallback. */
function download_relay_file(event) {
  const link = event.target.closest?.("a[data-relay-href]");
  if (!link) return;
  event.preventDefault();
  event.stopPropagation();
  run_action(() => download_attachment_link(attachment_link_file(link), link.dataset.relayHref));
}

/** The website of the rooms shown: the computer's own local website while its rooms are shown, otherwise this one. */
function room_site() {
  return state.remote_rooms && state.remote_site ? state.remote_site : location.origin;
}

/** Learn the computer's local website, so room links and member instructions name it rather than this website. */
async function load_remote_site() {
  const answer = await relay_exchange("computer-site");
  state.remote_site = answer.body?.site || "";
}

/** Whether this website keeps no rooms of its own and lists only the paired computer's (the Cloudflare site). */
function computer_rooms_only() {
  return state.admin.computer_rooms === true;
}

/** Show the paired computer's rooms, or an empty directory while it cannot be reached; the list opens at its first room. */
async function show_computer_rooms(remote) {
  if (remote) {
    // The room list and the room likely to open are read beside the computer's address rather than after it.
    let guess = new URLSearchParams(location.search).get("room");
    try { guess ||= localStorage.getItem(LAST_ROOM_KEY); } catch { /* Storage may be unavailable. */ }
    const paths = ["/api/rooms", ...guess ? [`/api/rooms/${guess}`, latest_batch_path(guess, 0, MESSAGE_FIRST_BATCH)] : []];
    paths.forEach(path => prefetch(path, async () => {
      const timing = ROOM_TIMING_ENABLED ? { start: performance.now(), log() {} } : null;
      const answer = await relay_room_request(path, undefined, undefined, timing);
      if (timing) answer.timing = { id: timing.id, start: timing.start, bytes: timing.bytes, received_at: timing.received_at };
      return answer;
    }));
    try { await load_remote_site(); }
    catch (error) { prefetched.clear(); throw error; }
  }
  if (state.remote_rooms !== Boolean(remote)) clear_relay_memory();
  state.remote_rooms = Boolean(remote);
  sync_room_media_observer();
  // The two lists share no rooms, so nothing read from one may be shown for the other.
  room_views.clear();
  recent_room_models.clear();
  preloaded_room_models.clear();
  state.launch.room_models = null;
  message_histories.clear();
  reset_earlier_reads();
  directory_source_generation++;
  state.remote_online = null;
  state.rooms = [];
  set_folder_directory({});
  live_updates.source?.close();
  live_updates.source = null;
  live_updates.connected = false;
  live_updates.revisions = "";
  live_updates.snapshot = null;
  start_live_updates({ refresh: false });
  // Opening no room reads the chosen directory and then opens its first room.
  try { await select_room(undefined); }
  finally { prefetched.clear(); }
}

let computer_retry = null, computer_attempt = 0;
/**
 * Once signed in, find the paired computer and show its rooms. This is the only way the computer's rooms appear; until
 * they do, it tries again by itself, backing off while the computer stays away. `reload: false` reuses settings just read.
 */
async function connect_computer_rooms({ reload = true } = {}) {
  if (!state.admin.logged_in || computer_connecting) return;
  computer_connecting = true;
  clearTimeout(computer_retry);
  computer_retry = null;
  try {
    if (reload) await load_launch_settings();
    if (relay_machine && !state.remote_rooms) await show_computer_rooms(true);
  } catch (error) { console.warn("Connecting to the computer failed:", error.message); }
  finally {
    computer_connecting = false;
    if (state.remote_rooms) computer_attempt = 0;
    else if (state.admin.logged_in && !document.hidden) {
      const delay = RECONNECT_DELAYS_MS[Math.min(computer_attempt, RECONNECT_DELAYS_MS.length - 1)];
      computer_attempt += 1;
      computer_retry = setTimeout(() => { computer_retry = null; connect_computer_rooms(); }, delay);
    }
  }
}

/** The relay's change notices for the computer's rooms, shaped like the website's update stream. */
function relay_event_source() {
  const target = new EventTarget();
  const emit = (type, data) => target.dispatchEvent(Object.assign(new Event(type), { data }));
  const path = `/api/machines/${encodeURIComponent(relay_machine.id)}/relay`;
  const url = `${location.origin.replace(/^http/, "ws")}${path}`;
  let ping, socket = null;
  target.readyState = 0;
  target.close = () => { clearInterval(ping); target.readyState = 2; socket?.close(); };
  // The device signs the socket as it signs requests; the credential travels as a subprotocol, never in the URL.
  device_credential("GET", path).then(credential => {
    if (target.readyState === 2) return;
    socket = new WebSocket(url, [RELAY_PROTOCOL, ...(credential ? [`d.${credential}`] : [])]);
    listen_relay_socket(socket, target, emit, value => { ping = value; });
  }).catch(() => { target.readyState = 2; emit("error"); });
  return target;
}

/** Turn the relay socket's frames into the update stream's events. */
function listen_relay_socket(socket, target, emit, set_ping) {
  let ping;
  socket.addEventListener("open", () => {
    target.readyState = 1;
    ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), RELAY_PING_MS);
    set_ping(ping);
    emit("open");
    emit("ready");
  });
  socket.addEventListener("message", event => {
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (frame.type === "change") emit("change", JSON.stringify({ rooms: frame.rooms }));
    if (frame.type === "presence") {
      // The computer coming back (after a restart, say) is read at once rather than at the next poll.
      const back = frame.online && state.remote_online === false;
      state.remote_online = Boolean(frame.online);
      publish_view();
      if (back) { reset_attachment_network(); emit("ready"); }
    }
  });
  socket.addEventListener("close", () => {
    reset_attachment_network();
    clearInterval(ping);
    target.readyState = 2;
    emit("error");
  });
}

/** Read this browser's submitted requests; credentials never enter the presentation snapshot. */
function stored_launches() {
  const records = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(LAUNCH_PENDING_PREFIX)) continue;
    try {
      const record = JSON.parse(localStorage.getItem(key));
      if (record?.input?.token && record.id && key === LAUNCH_PENDING_PREFIX + record.id) records.push(record);
    } catch { /* An unreadable local draft must not block other discussions. */ }
  }
  return records;
}

/** Share only recovery labels and safe room references with both renderers. */
function refresh_launch_recoveries() {
  state.launch.recoveries = stored_launches().map(({ id, title, room_id, error, direct }) => ({ id, title, room_id, error, direct: Boolean(direct) }));
  const container = element("launch-recoveries");
  if (container) {
    container.hidden = !state.launch.recoveries.length;
    container.innerHTML = state.launch.recoveries.map(item => `<section><strong>${escape_html(item.title)}</strong>
      <p>${escape_html(item.error || t('启动结果尚未确认；原请求已保存在此浏览器中。'))}</p><div class="topic-actions">
      <button class="button primary" data-launch-retry="${escape_html(item.id)}">${escape_html(t("继续本次启动"))}</button>
      ${item.room_id ? `<button class="button secondary" data-launch-room="${escape_html(item.room_id)}">${escape_html(t("查看原房间"))}</button>` : ""}
      <button class="button secondary" data-launch-discard="${escape_html(item.id)}">${escape_html(t("移除待办"))}</button></div></section>`).join("")
      + `<p>${escape_html(t("移除待办不会删除房间或停止讨论。"))}</p>`;
  }
  publish_view();
}

/** Persist the complete submitted input before any request can create or start a room. */
async function submit_local_launch(input, title, direct = false, signature, max_rounds = state.create_chain_rounds) {
  const id = input.room?.submission_id || `room-${input.room_id}`;
  const key = LAUNCH_PENDING_PREFIX + id;
  const previous = localStorage.getItem(key);
  const relay = !direct && !state.launch.available && !computer_rooms_only() ? state.launch.relay?.id : undefined;
  const record = previous ? JSON.parse(previous) : { id, title, input, room_id: input.room_id, direct, signature, ...(relay ? { machine_id: relay } : {}) };
  if (previous && JSON.stringify(record.input) !== JSON.stringify(input)) throw new Error(t('此房间有未完成的原启动请求，请先继续该请求，不要替换配置'));
  record.attempt_id = crypto.randomUUID();
  try { localStorage.setItem(key, JSON.stringify(record)); }
  catch { throw new Error(t('此浏览器无法保存启动请求，请启用本地存储后重试；尚未发送本次启动')); }
  refresh_launch_recoveries();
  try {
    const result = record.direct ? { room: await request_json("/api/rooms", record.input.room, record.input.token), status: "created" }
      : record.machine_id ? await relay_launch_request(record.input, record.machine_id) : await local_launch_request("launch", record.input);
    save_room_credentials(result.room, record.input.token, record.input.room?.members || []);
    localStorage.removeItem(key);
    refresh_launch_recoveries();
    const names = [...(record.input.room?.members || []).map(member => member.name), ...Object.keys(result.room?.experts || {})];
    const [descriptions, labels, budget] = await Promise.all([
      send_descriptions(result.room?.id, record.input.token, Object.fromEntries(names.map(name => [name, description_draft(name)]))),
      send_labels(result.room?.id, record.input.token, Object.fromEntries(names.map(name => [name, label_drafts[name]]))),
      send_chain_rounds(result.room?.id, record.input.token, max_rounds),
    ]);
    if (result.room) {
      if (descriptions?.descriptions) result.room.descriptions = { ...result.room.descriptions, ...descriptions.descriptions };
      if (labels?.labels) result.room.labels = { ...result.room.labels, ...labels.labels };
      if (budget?.max_rounds !== undefined) result.room.free = { ...result.room.free, max_rounds: budget.max_rounds };
    }
    for (const name of names) { delete description_drafts[name]; delete label_drafts[name]; }
    return result;
  } catch (error) {
    const stage = error.launch?.stage || (record.direct && error.preflight ? "not_started" : undefined);
    const prefix = stage === "not_started" ? (previous ? t('本次请求未执行，原启动结果仍待确认：') : t('本次请求未执行：')) : stage === "created" ? t('房间已创建，启动结果待确认：')
      : stage === "started" ? t('自动推进已启用，接入结果待确认：') : t('启动结果尚未确认，请沿用原请求重试：');
    error.message = prefix + error.message;
    const latest = localStorage.getItem(key);
    const owns_attempt = latest && JSON.parse(latest).attempt_id === record.attempt_id;
    if (owns_attempt && stage === "not_started" && !previous) localStorage.removeItem(key);
    else if (owns_attempt) {
      record.error = error.message;
      record.room_id = error.launch?.room_id || record.room_id;
      if (record.room_id) save_room_credentials({ id: record.room_id }, record.input.token, record.input.room?.members || []);
      localStorage.setItem(key, JSON.stringify(record));
    }
    refresh_launch_recoveries();
    throw error;
  }
}

/** Explicitly replay one saved request without adopting newly edited client defaults. */
async function resume_launch(id) {
  const record = stored_launches().find(item => item.id === id);
  if (!record || state.directory_pending.has(`launch-${id}`)) return;
  state.directory_pending.set(`launch-${id}`, true);
  publish_view();
  try {
    const result = await submit_local_launch(record.input, record.title, record.direct, record.signature);
    if (state.pending_room?.id === id && state.pending_room.signature === JSON.stringify({
      payload: room_creation_payload(record.input.room?.folder_id ?? null), launch_draft: record.direct ? null : creation_launch_options() })) {
      element("room-form").reset();
      render_expert_inputs("new-expert-modes", default_experts());
      element("room-dialog").close();
    }
    if (!record.direct) clear_launch_overrides(record.input);
    notify("info", result.status === "running" ? t('已核对原启动，实际执行请查看进度回执') : t('已核对原房间状态；不会自动恢复已暂停或结束的讨论'));
    if (state.pending_room?.id === id) state.pending_room = null;
    await select_room(result.room.id);
  } catch (error) { notify("error", error.message); }
  finally { state.directory_pending.delete(`launch-${id}`); render_launch_settings(); publish_view(); }
}

/** Remove only a browser retry intent, leaving remote rooms and running work untouched. */
function discard_launch(id) {
  localStorage.removeItem(LAUNCH_PENDING_PREFIX + id);
  if (state.pending_room?.id === id) state.pending_room = null;
  refresh_launch_recoveries();
}

/**
 * The connected computer's version, compared with this page's only on a self-hosted site. The local site is told apart
 * by the server's own report, not by the host name: a self-hosted site opened through an SSH tunnel is also 127.0.0.1.
 * The Cloudflare online site (computer rooms only) never compares.
 */
function self_hosted_computer_version(settings) {
  return local_connection && !state.admin.local && !computer_rooms_only() ? String(settings.version || "") : "";
}

/**
 * Load reusable client settings once; this neither registers rooms nor starts AI. `relay_known` is called once the paired
 * computer is known (or settings end), so the computer's rooms can be read beside its settings instead of after them.
 */
async function load_launch_settings({ relay_known = () => {} } = {}) {
  const local = state.admin.local || ["127.0.0.1", "localhost"].includes(location.hostname);
  recent_room_models.clear();
  preloaded_room_models.clear();
  state.launch.room_models = null;
  state.launch.model_catalogs = {};
  state.launch.connect_command = local ? "codiscuss local open" : `codiscuss local connect "${location.origin}"`;
  try {
    local_connection = null;
    take_pairing_code();
    local_connection = restore_local_connection();
    state.launch.remote = Boolean(local_connection);
    if (local_connection) state.launch.connect_command = `codiscuss local connect "${location.origin}"`;
    if (!local && (!local_connection || computer_rooms_only())) {
      // Pair first, so the computer this page runs on can then be reached through the relay like any other device.
      state.launch.relay = await load_relay_machine();
      // An online computer that publishes a command key does everything the local service would; an older one only creates rooms.
      // The previous one stays in use until this answer arrives, so requests made meanwhile still reach the computer.
      // A website without rooms of its own asks the relay itself, which knows at once whether the computer is connected;
      // the website's own record of the computer's last heartbeat can lag behind when that heartbeat is slow to arrive.
      set_relay_machine(state.launch.relay?.public_key && (state.launch.relay.online || computer_rooms_only()) ? state.launch.relay : null);
      if (!relay_machine) return;
      state.launch.remote = true;
    }
    relay_known();
    const template_version = room_templates_version;
    const experience_scope = sync_experience_scope(), experience_order = ++experience_request;
    const settings = await local_launch_request("settings");
    await window.codiscuss_i18n?.sync_channel_locale?.(settings.channel_locale, patch => local_launch_request("settings", patch))
      .catch(error => notify("error", error.message));
    // Software this computer can run only without its sandbox starts every new card at the one level it offers.
    receive_experience(settings.host_experience, experience_scope, experience_order);
    state.launch.full_access_only = settings.full_access_only || [];
    state.launch.os_platform = settings.os_platform || "";
    // The user's own 主持策略, offered as chips after the built-in ones; a save on its way keeps the list it showed.
    if (!state.host_strategy_presets_pending) state.launch.host_strategies = Array.isArray(settings.host_strategies) ? settings.host_strategies : [];
    for (const profile of Object.values(settings.participants || {})) if (full_only_hint(profile.adapter)) profile.project_access = "full";
    // Keep the saved machine defaults so every new form can start from them again.
    state.launch.saved_profiles = JSON.parse(JSON.stringify(settings.participants || {}));
    state.launch.create_preferences = { ...settings.create_preferences, ...create_preferences_pending };
    state.create_relay_rounds = state.launch.create_preferences.relay_rounds ?? 0;
    if (template_version === room_templates_version) read_room_template_settings({ room_templates: [], default_room_template_id: "", ...settings });
    const create_open = editing_create_launch();
    Object.assign(state.launch, { available: true, profiles: create_open && create_form_edited ? state.launch.profiles : settings.participants, projects: settings.projects || [], projects_restricted: settings.projects_restricted === true, local_open: settings.local_open === true, user_home: settings.user_home || "", api_providers: settings.api_providers || {}, api_keys: settings.api_keys || {}, managed_api_keys: settings.managed_api_keys || [],
      presets: (settings.presets || []).map(item => ({ scope: "global", ...item })), builtin_presets: settings.builtin_presets || [], hidden_builtins: settings.hidden_builtins || [], skilled_presets: settings.skilled_presets || [], skilled_project_presets: settings.skilled_project_presets || [], workflows: (settings.workflows || []).map(item => ({ scope: "global", ...item })), card_platforms: settings.platforms || [], description_templates: settings.description_templates || {},
      scheduler_providers: settings.scheduler_providers || {}, invite_site: settings.invite_site || null, error: "",
      notice: relay_machine ? t('经电脑「{value1}」执行本机操作', { value1: relay_machine.name }) : local_connection ? t('已连接本机服务，讨论保存在当前网站') : "" });
    state.launch.computer_version = self_hosted_computer_version(settings);
    Object.values(state.launch.profiles).forEach(fill_api_key);
    move_browser_description_templates();
    if (create_open) {
      if (!create_form_edited) restore_create_defaults();
    } else if (!active_room_template_id) {
      const { templates, default_id } = room_template_view();
      apply_create_preferences(templates.find(item => item.id === default_id));
    }
    flush_create_preferences();
    load_room_models();
    load_storage();
    preload_paired_devices();
  } catch (error) {
    // An unpaired or expired device keeps its way to the computer: pairing and renewal go through it.
    // A website without rooms of its own reaches the computer only through the relay, so one failed request keeps it.
    if (!computer_rooms_only() && error.need !== "pairing" && error.need !== "renew") set_relay_machine(null);
    // The relay answering that the computer is not connected is shown as the computer being offline.
    if (computer_rooms_only() && !state.remote_rooms) state.remote_online = error.offline ? false : null;
    state.launch.remote = Boolean(local_connection);
    Object.assign(state.launch, { available: false, room_models: null, computer_version: "", error: error.message });
    // Without a reachable local service, launches can still go through the paired computer.
    state.launch.relay = await load_relay_machine();
    if (state.launch.relay) state.launch.error = "";
  }
  finally { refresh_launch_recoveries(); render_launch_settings(); publish_view(); relay_known(); }
}

/**
 * The computer bound to this site: the one this browser paired with, else the most recently seen. Its keys are public;
 * a paired browser checks them against the fingerprint it pinned when it paired.
 */
async function load_relay_machine() {
  if (state.admin.local) return null;
  if (!state.admin.devices && !state.admin.logged_in) return null;
  try {
    const record = paired_record();
    if (!record?.machine_id) return null;
    const machines = (await request_json("/api/machines")).machines;
    // A paired browser talks only to the computer it paired with: a website that no longer lists it must not swap in another.
    if (record?.machine_id && !machines.some(item => item.id === record.machine_id)) {
      clear_relay_memory();
      purge_cached_attachments(pairing_scope(record));
      notify("error", t('网站上找不到与这台设备配对的电脑，已停止连接；如果电脑确实换过绑定，请在电脑前重新扫码配对'));
      return null;
    }
    const machine = machines.find(item => item.id === record.machine_id);
    if (machine && record?.machine_id === machine.id && record.fingerprint && record.fingerprint !== await machine_fingerprint(machine)) {
      clear_relay_memory();
      purge_cached_attachments(pairing_scope(record));
      notify("error", t('网站给出的电脑身份与配对时不符，已停止连接；请在电脑前重新扫码配对'));
      return null;
    }
    return machine;
  } catch {
    // A failed read says nothing about the pairing, so the computer known so far stays in use.
    return state.launch.relay ?? null;
  }
}

/** Hand a room creation to the paired computer through the website and wait for it to finish. */
async function relay_launch_request(input, machine_id) {
  const id = input.room.submission_id;
  let launch = await request_json("/api/remote-launches", { id, machine_id, request: input });
  for (let waited = 0; ["pending", "claimed"].includes(launch.status) && waited < RELAY_WAIT_MS; waited += RELAY_POLL_MS) {
    await new Promise(resolve => setTimeout(resolve, RELAY_POLL_MS));
    launch = await request_json(`/api/remote-launches/${encodeURIComponent(id)}`);
  }
  if (launch.status === "failed") throw Object.assign(new Error(launch.error), { launch: { stage: launch.result.stage, room_id: launch.result.room_id } });
  const name = state.launch.relay?.name || t('电脑');
  if (launch.status !== "done") throw Object.assign(new Error(t('{value1}{value2}，请保持它开机并运行 codiscuss，稍后在待办中继续', { value1: name, value2: launch.status === "pending" ? t('尚未接手') : t('仍在启动') })), { launch: { stage: "unconfirmed" } });
  return { room: await request_json(`/api/rooms/${launch.result.room_id}`, undefined, input.token), status: launch.result.status };
}

/** Re-check the local connection and explain when nothing has been connected yet. */
async function retry_launch_connection() {
  await load_launch_settings();
  if (state.launch.available || state.launch.error) return;
  state.launch.error = t('尚未检测到本机连接，请先在运行 AI 的电脑上执行上方命令并完成网页授权。');
  publish_view();
}

// The members the last room-models answer named, kept for the outside-directory warning.
let members_seen = null;

/** Read saved choices for the active room without using drafts or delaying discussion refreshes. */
/** The parts of the computer's room-models answer the page keeps. */
function room_models_fields(result) {
  const extra_directory_entries = result.extra_directories || [];
  return { participants: result.participants, registered: result.registered,
    scheduler: result.scheduler || null, project_directory: result.project_directory || "",
    extra_directory_entries, extra_directories: extra_directory_entries.map(extra_directory_path), read_only_roots: result.read_only_roots || [],
    workflow: result.workflow || null,
    project_workflows: (result.project_workflows || []).map(item => ({ scope: "project", ...item })),
    project_experts: (result.project_experts || []).map(item => ({ scope: "project", ...item })),
    project_roots: result.project_roots || [],
    host_workflows: Boolean(result.host_workflows), host_permissions: result.host_permissions || null, api_max_requests: result.api_max_requests,
    draft_key: result.draft_key || "",
    image_generation: Boolean(result.image_generation), image_mode: result.image_mode || "api", image_configured: Boolean(result.image_configured),
    video_generation: Boolean(result.video_generation), model_specialist: result.model_specialist || "", model_generation: Boolean(result.model_generation), model_configured: Boolean(result.model_configured), video_configured: Boolean(result.video_configured) };
}

async function load_room_models(force = false) {
  const room = state.room;
  // The saved project directory also applies to rooms containing only manual members.
  const woken = (room?.members || []).filter(member => member.access === "runner").map(member => member.name);
  if (!state.launch.available || !room) return;
  const version = room_config_version(room.id);
  // The woken names are part of the key; each new execution may run another model, which only its session log tells, so the latest executions are too.
  const executions = (room.free?.members || []).map(member => member.execution?.id || 0).join(",");
  const revision = `${woken.join(",")}:${executions}`;
  const previous = state.launch.room_models;
  if (!force && previous?.room_id === room.id && previous.revision === revision
    && (previous.loading || previous.participants)) return;
  // The last answer stays on screen while the new one is read.
  const same_room = previous?.room_id === room.id;
  const current = { participants: null, project_directory: "", extra_directories: [], project_workflows: [], project_experts: [], project_roots: [], ...(same_room ? previous : {}), room_id: room.id, revision, loading: true, error: "" };
  const preloaded = preloaded_room_models.get(room.id);
  preloaded_room_models.delete(room.id);
  if (preloaded) Object.assign(current, room_models_fields(preloaded), { loading: false });
  state.launch.room_models = current;
  state.launch.project_workflows = current.project_workflows || [];
  state.launch.project_roots = current.project_roots || [];
  publish_view();
  const active = () => state.launch.room_models === current && state.room?.id === room.id;
  const live = () => active() && version === room_config_version(room.id);
  // agy is run to name its default model, which takes seconds; everything else is shown first and agy follows.
  try {
    const result = preloaded || await local_launch_request("room-models", { room_id: room.id, quick: true });
    if (live() && result.room_id === room.id) {
      for (const [name, profile] of Object.entries(result.participants || {})) {
        const prior = current.participants?.[name];
        if (profile.defaults_pending && prior?.adapter === profile.adapter && prior.default_model) {
          profile.default_model = prior.default_model;
          profile.default_effort = prior.default_effort;
        }
      }
      Object.assign(current, room_models_fields(result), { read_at: Date.now() });
      state.launch.project_workflows = current.project_workflows || [];
      state.launch.project_roots = current.project_roots || [];
      // Compared with the last answer for this room, which a reload clears from the state but not from here.
      if (members_seen?.room_id === room.id) warn_outside_members(members_seen.participants, result.participants);
      members_seen = { room_id: room.id, participants: result.participants };
    }
  } catch (error) {
    // Unavailable or older bridges leave the model unknown; the failure is kept so the page can say so, and the next refresh retries.
    if (live()) Object.assign(current, { revision: "", error: error.message || t('读取失败') });
  } finally {
    current.loading = false;
    if (active()) { mark_launch_changed(); publish_view(); }
  }
  const pending = Object.entries(current.participants || {}).filter(([, profile]) => profile.defaults_pending).map(([name]) => name);
  if (!pending.length || !live()) return;
  try {
    const result = await local_launch_request("room-models", { room_id: room.id });
    if (live() && result.room_id === room.id) current.participants = result.participants;
  } catch {
    // A slow agy that fails to answer keeps its model unknown rather than guessed.
    if (live()) for (const name of pending) current.participants[name] = { ...current.participants[name], defaults_pending: false, defaults_failed: true };
  } finally { if (live()) { mark_launch_changed(); publish_view(); } }
}

/** Read this computer's saved choices again, as after a failed read. */
function reload_room_models() {
  load_storage();
  return load_room_models(true);
}

const STORAGE_FRESH_MS = 30000;
const STORAGE_GIB = 1024 ** 3;
const STORAGE_MIB = 1024 ** 2;
const STORAGE_KIB = 1024;
let storage_request_seq = 0;
const storage_notice_memory = new Map();
const storage_cleaning_keys = new Set();

function format_storage_size(bytes) {
  const safe = Math.max(0, Number(bytes) || 0);
  for (const [unit, label] of [[STORAGE_GIB, "GiB"], [STORAGE_MIB, "MiB"], [STORAGE_KIB, "KiB"]]) {
    if (safe >= unit) {
      const value = safe / unit;
      return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/\.?0+$/, "")} ${label}`;
    }
  }
  return `${Math.round(safe)} B`;
}

/** Track the warning episode and last display day for this account and computer. */
function announce_storage_warning(level, restricted) {
  const account = state.entry_account || state.admin.profile?.username || "";
  const computer = relay_machine?.id || local_connection?.endpoint || "local";
  const key = `codiscuss:storage-notice:${JSON.stringify([computer, restricted, account])}`;
  let previous = storage_notice_memory.get(key);
  try { previous ??= JSON.parse(localStorage.getItem(key)); } catch { /* Use memory when storage is unavailable. */ }
  previous ||= {};
  if (!level) {
    try { localStorage.removeItem(key); storage_notice_memory.delete(key); }
    catch { storage_notice_memory.set(key, {}); }
    return false;
  }
  const now = new Date();
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  const upgrade = level === "over" && previous.level === "warning";
  const downgrade = level === "warning" && previous.over === day;
  const show = upgrade || (!downgrade && previous[level] !== day);
  const next = { ...previous, level, ...(show ? { [level]: day } : {}) };
  try { localStorage.setItem(key, JSON.stringify(next)); storage_notice_memory.delete(key); }
  catch { storage_notice_memory.set(key, next); }
  return show;
}

function apply_storage_snapshot(result) {
  const restricted = state.launch.projects_restricted === true;
  if (restricted && result && Object.hasOwn(result, "warning_reason")) {
    const { warning_reason, ...snapshot } = result;
    state.launch.storage = snapshot;
  } else {
    state.launch.storage = result;
  }
  state.launch.storage_read_at = Date.now();
  state.launch.storage_error = "";
  const limits = result?.limits || result?.thresholds || {};
  const warn_bytes = Number(limits.warn_bytes ?? limits.home_warn_bytes ?? limits.home_warn ?? result?.home_warn) || 8 * STORAGE_GIB;
  const limit_bytes = Number(limits.home_bytes ?? limits.home_limit_bytes ?? limits.home_limit ?? result?.home_limit) || 10 * STORAGE_GIB;
  const total_bytes = Number(result?.total_bytes || 0);
  if (!result) return;
  const over = result.over_limit || total_bytes >= limit_bytes;
  const level = over ? "over" : result.warning || total_bytes >= warn_bytes ? "warning" : "";
  if (!announce_storage_warning(level, restricted)) return;
  const params = { used: format_storage_size(total_bytes), limit: format_storage_size(limit_bytes) };
  if (restricted) {
    notify("warning", over
      ? t("当前账号的存储占用已达到上限。请到各房间的「房间 → 存储空间」清理临时文件或附件，也可销毁旧房间或联系管理员。")
      : t("当前账号的存储占用已接近上限。请到各房间的「房间 → 存储空间」清理临时文件或附件，也可销毁旧房间或联系管理员。"));
    return;
  }
  notify("warning", result.warning_reason || (over
    ? t("本机 .codiscuss 存储已达到上限。请在管理面板的“存储”页清理临时文件。")
    : t("本机 .codiscuss 数据已占 {used}，接近 {limit} 上限。请在管理面板的“存储”页清理临时文件。", params)));
}

/** Read local or paired-computer storage usage without blocking room actions; late answers are ignored. */
async function load_storage(force = false) {
  if (SHARE || !state.launch.available) return null;
  if (!force && state.launch.storage && Date.now() - (state.launch.storage_read_at || 0) < STORAGE_FRESH_MS) return state.launch.storage;
  const seq = ++storage_request_seq;
  state.launch.storage_loading = true;
  publish_view();
  try {
    const result = await local_launch_request("storage");
    if (seq !== storage_request_seq) return null;
    apply_storage_snapshot(result);
    return state.launch.storage;
  } catch (error) {
    if (seq === storage_request_seq) state.launch.storage_error = error.message || "";
    return null;
  } finally {
    if (seq === storage_request_seq) {
      state.launch.storage_loading = false;
      publish_view();
    }
  }
}

/** Clean finished execution temp files on the local or paired computer, refreshing the snapshot afterwards. */
/** Every sent file of a room with its size and whether it was cleared; the owner's view for choosing what to free. */
async function read_attachment_usage(room_id) {
  return request_json(`/api/rooms/${encodeURIComponent(room_id)}/attachments/usage`);
}

/** Free the original bytes of the chosen sent files; their records, numbers and thumbnails stay. */
async function clear_attachments(room_id, ids) {
  return request_json(`/api/rooms/${encodeURIComponent(room_id)}/attachments/clear`, { ids });
}

async function clean_storage(target = {}) {
  if (SHARE || !state.launch.available) return false;
  const payload = target && typeof target === "object"
    ? Object.fromEntries(Object.entries(target).filter(([, value]) => Boolean(value)))
    : {};
  const key = payload.room_id || payload.room_key || "__all__";
  if (storage_cleaning_keys.has(key)) return false;
  storage_cleaning_keys.add(key);
  state.launch.storage_cleaning = [...storage_cleaning_keys];
  publish_view();
  try {
    const result = await local_launch_request("storage-clean", payload);
    const freed = Number(result?.freed_bytes ?? result?.removed_bytes ?? 0) || 0;
    const removed = Number(result?.removed_dirs ?? result?.removed ?? result?.cleaned ?? 0) || 0;
    const skipped = Number(result?.skipped ?? result?.failed ?? 0) || 0;
    if (result?.storage) {
      storage_request_seq += 1;
      apply_storage_snapshot(result.storage);
    } else {
      await load_storage(true);
    }
    if (removed > 0 || freed > 0) {
      if (freed > 0) {
        notify(skipped ? "warning" : "info", skipped
          ? t("已清理 {count} 个临时目录，释放 {size}；另有 {skipped} 项暂无法清理", { count: removed, size: format_storage_size(freed), skipped })
          : t("已清理 {count} 个临时目录，释放 {size}", { count: removed, size: format_storage_size(freed) }));
      } else {
        notify(skipped ? "warning" : "info", skipped
          ? t("已清理 {count} 个临时目录；另有 {skipped} 项暂无法清理", { count: removed, skipped })
          : t("已清理 {count} 个临时目录", { count: removed }));
      }
    } else if (skipped > 0) {
      notify("warning", t("没有可立即清理的已结束临时目录；有 {skipped} 项暂无法清理", { skipped }));
    } else {
      notify("info", t("没有可清理的已结束执行临时文件"));
    }
    return true;
  } catch (error) {
    notify("error", error.message);
    return false;
  } finally {
    storage_cleaning_keys.delete(key);
    state.launch.storage_cleaning = [...storage_cleaning_keys];
    publish_view();
  }
}

/** Read a directory or file from the room's saved project through the authenticated local connection. */
function read_room_files(room_id, path = "", offset = 0, query = "", root = 0, folders = null) {
  return local_launch_request("room-files", { room_id, path, offset, ...(query ? { query } : { root }), ...(folders ? { folders } : {}), token: localStorage.getItem(`discuss-access:${room_id}`) });
}

// Files "在本地打开" refuses to start, the same list the computer checks (runner/discussion_launch.mjs): opening one would
// run it. "在文件夹中显示" works for every file.
const LOCAL_OPEN_BLOCKED = /\.(?:exe|msi|msp|msu|com|scr|pif|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|msc|reg|lnk|url|inf|jar|sh|bash|zsh|command|csh|ksh|app|apk|dmg|pkg|deb|rpm|appimage|py|pyw|pyz|appref-ms|application|msix|msixbundle|appx|appxbundle|scf|settingcontent-ms|ws|wsc|sct|jnlp|xll|chm|tool|terminal|workflow|fileloc)$/i;

/**
 * Whether this page may open the room's files with the computer's own programs: the administrator's local page on the
 * computer itself (not a container, a hosted account, an account entry, the relay or a share page), as the computer
 * reports in its settings (`local_open`).
 */
function can_open_local() {
  return Boolean(opened_on_this_computer() && !SHARE && !state.entry_account && !local_connection && !relay_machine
    && state.launch.available && state.launch.local_open === true && !state.launch.projects_restricted);
}

/** Whether "在本地打开" is refused for this file name because opening it would run it. */
function is_local_open_blocked(name) {
  return LOCAL_OPEN_BLOCKED.test(String(name || ""));
}

/**
 * Open one file or folder of the room's projects on this computer: `action` "open" with its default program, "reveal"
 * in the file manager with it selected. `root` is an index of the room's directories or an account folder's id.
 */
async function open_project_local(room_id, { path = "", root = 0, action = "open" } = {}) {
  if (!can_open_local()) throw new Error(t('仅限在本机管理员本地网页中打开本地文件'));
  return local_launch_request("open-file", { room_id, path, root, action, token: localStorage.getItem(`discuss-access:${room_id}`) });
}

const pending_local_attachment_opens = new Map();
async function open_attachment_local(room_id, attachment_id, action) {
  if (!can_open_local()) throw new Error(t('仅限在本机管理员本地网页中打开本地文件'));
  const key = `${room_id}/${attachment_id}/${action}`;
  if (!pending_local_attachment_opens.has(key)) {
    const pending = local_launch_request("open-file", { room_id, attachment_id, action,
      token: localStorage.getItem(`discuss-access:${room_id}`) }).finally(() => pending_local_attachment_opens.delete(key));
    pending_local_attachment_opens.set(key, pending);
  }
  return pending_local_attachment_opens.get(key);
}

/**
 * Change the room's project or draft folders from the file page: `payload.op` is one of the runner's file operations
 * (`roots`, `mkdir`, `rename`, `delete`, `paste`, `read`, `save`, `trash`, `restore`, `new-project`, `delete-root`), with
 * `root` (an index of the room's directories or an account folder's id) and a relative `path`.
 */
function manage_room_files(room_id, payload) {
  return local_launch_request("room-files", { room_id, ...payload, token: localStorage.getItem(`discuss-access:${room_id}`) });
}

/**
 * Copy one project file, or a folder packed as a ZIP, to the account's cloud space; the computer does it in the background
 * and answers `{ task_id, status, progress }`, followed with `project_cloud_status`.
 */
function save_project_to_cloud(room_id, { path, root, kind }) {
  return local_launch_request("project-cloud", { room: room_id, path, root, kind, token: localStorage.getItem(`discuss-access:${room_id}`) });
}

/** How far a cloud copy has come: `{ status: "running" | "completed" | "failed", stage, progress, error }`. */
function project_cloud_status(task_id) {
  return local_launch_request("project-cloud-status", { task_id });
}

/**
 * Upload one file too large for the file page's part upload into a project folder through the cloud space: the computer
 * checks the target and reserves a transfer copy, this page sends the file straight to the storage (progress, cancel),
 * then the computer lands it in the folder and frees the copy.
 *
 * Args:
 *   room_id: the room whose project takes it. target: { root, path } of the folder. file: the browser File.
 *   options: { on_progress(share), signal } for the transfer to the storage.
 * Returns:
 *   The landing task, followed with `project_cloud_status`; done, it carries the file's `path` in the project.
 */
async function upload_project_via_cloud(room_id, { root, path }, file, { on_progress = () => {}, signal, conflict } = {}) {
  const token = localStorage.getItem(`discuss-access:${room_id}`);
  const { task_id, upload } = await local_launch_request("project-cloud-upload", { room: room_id, root, path, name: file.name, size: file.size,
    content_type: file.type || "application/octet-stream", submission_id: new_submission_id(), token });
  const item = { file, removed: false };
  signal?.addEventListener("abort", () => { item.removed = true; item.object_request?.abort(); });
  await send_to_object_storage(upload, item, on_progress);
  if (item.removed) throw Object.assign(new Error(t("已取消")), { cancelled: true });
  return local_launch_request("project-cloud-land", { room: room_id, task_id, ...(conflict ? { conflict } : {}), token });
}

/**
 * Put a file straight into the account's cloud space, not through any room (its "U 盘"): the site reserves it, this page
 * sends it to the storage (progress, cancel by `signal`), then the site checks it is there.
 */
async function upload_to_cloud_space(file, { on_progress = () => {}, signal, folder_id = null, relative_dir = "", submission_id = "" } = {}) {
  const base = "/api/rooms/cloud-attachments";
  // A folder's files go under `folder_id` at `relative_dir` (made as needed); a fixed `submission_id` makes a retry the same file.
  const { cloud_file, upload } = await request_json(`${base}/upload`, { file_name: file.name, size: file.size,
    content_type: file.type || "application/octet-stream", submission_id: submission_id || new_submission_id(),
    ...(folder_id ? { folder_id } : {}), ...(relative_dir ? { relative_dir } : {}) });
  const item = { file, removed: false };
  signal?.addEventListener("abort", () => { item.removed = true; item.object_request?.abort(); });
  if (upload) await send_to_object_storage(upload, item, on_progress);
  if (item.removed) throw Object.assign(new Error(t("已取消")), { cancelled: true });
  // The reserved record comes back too, so its ID is known whatever the confirmation carries.
  return { ...await request_json(`${base}/${encodeURIComponent(cloud_file.id)}/complete`, {}), reserved: cloud_file };
}

/**
 * Keep the small picture of a cloud drive file the page made (WebP or JPEG, at most 480 px and 64 KiB). It goes as JSON
 * (`{ data: base64 }`), the way every room request travels through the relay, not as a file upload.
 */
async function save_cloud_thumbnail(id, blob) {
  const data = bytes_to_base64(new Uint8Array(await blob.arrayBuffer()));
  return request_json(`/api/rooms/cloud-attachments/${encodeURIComponent(id)}/thumbnail`, { data });
}

/** Where a cloud drive file's small picture is read: its route here, or a copy read through the relay. */
function cloud_thumbnail_url(id) {
  const path = `/api/rooms/cloud-attachments/${encodeURIComponent(id)}/thumbnail`;
  return files_by_blob() ? relay_file_url(path, { urgent: false }) : path;
}

/**
 * Download a project file or folder through the cloud space, for a page away from the computer: the computer puts a
 * transfer copy there (a folder as one ZIP; the same version is copied once however often it is asked for), then the
 * browser downloads it straight from the storage. `follow(task_id, on_progress)` waits for the computer's task.
 */
async function download_project_via_cloud(room_id, { path, root, kind }, follow) {
  const task = await local_launch_request("project-cloud", { room: room_id, path, root, kind, purpose: "outbound",
    token: localStorage.getItem(`discuss-access:${room_id}`) });
  const done = task.status === "completed" ? task : await follow(task.task_id);
  if (!done) return;
  const file = done.cloud_file;
  if (!file?.id) throw new Error(t("文件下载失败"));
  const anchor = document.createElement("a");
  anchor.href = await cloud_link({ ...file, kind: "cloud_file" }, true);
  anchor.download = file.file_name || "";
  anchor.rel = "noopener";
  anchor.click();
}

// How often a computer's cloud task is asked about, and for how long, when no list shows its progress.
const CLOUD_TASK_POLL_MS = 1000, CLOUD_TASK_POLL_LIMIT_MS = 2 * 60 * 60 * 1000;

/** Wait for a cloud task of the computer to finish; resolves with it, rejects with its failure. */
async function follow_project_cloud_task(task_id) {
  const started = Date.now();
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, CLOUD_TASK_POLL_MS));
    const task = await project_cloud_status(task_id);
    if (task.status === "failed") throw new Error(server_text(task.error_text, task.error) || t("文件下载失败"));
    if (task.status === "completed") return task;
    if (Date.now() - started > CLOUD_TASK_POLL_LIMIT_MS) throw new Error(t("转存到云盘超时，请稍后在云空间里查看是否已完成"));
  }
}

/**
 * Download one project file the way the file page does: away from the computer, a file larger than the threshold goes
 * through the cloud space (no relay); otherwise the plain download.
 */
async function download_project_entry(room_id, { path, root, size }) {
  const threshold = (state.object_threshold_mib || state.attachment_limit_mib) * 1024 * 1024;
  if (!state.object_storage || opened_on_this_computer() || !(Number(size) > threshold)) return download_project_file(room_id, path, root);
  notify("info", t("正在经云空间准备下载，完成后浏览器会开始下载。"));
  try { return await download_project_via_cloud(room_id, { path, root, kind: "file" }, follow_project_cloud_task); }
  catch (error) {
    // The cloud space full, unreachable or gone: the plain download still works, within its own limits and errors.
    notify("warning", t("云空间暂时用不了（{reason}），改用普通下载", { reason: error.message }));
    return download_project_file(room_id, path, root);
  }
}

// Upload parts: small enough for the relay's frame when the computer is reached through it, larger on the computer itself.
const PROJECT_UPLOAD_RELAY_PART_BYTES = 128 * 1024;
const PROJECT_UPLOAD_LOCAL_PART_BYTES = 3 * 1024 * 1024;

const PROJECT_UPLOAD_RETRY_MS = [1000, 3000];

/**
 * Upload one file into a folder of the room's projects in parts, one at a time; `conflict` (`replace` / `keep_both`)
 * says what happens to a file of the same name. `on_progress(share)` follows the parts the computer took.
 */
async function upload_project_file(room_id, { root, path, file, conflict, on_progress = () => {} }) {
  if (file.size > state.attachment_limit_mib * 1024 * 1024) throw new Error(t('单个文件不能超过 {value1} MiB', { value1: state.attachment_limit_mib }));
  const relayed = Boolean(relay_machine && (!local_connection || computer_rooms_only()));
  const part_bytes = relayed ? PROJECT_UPLOAD_RELAY_PART_BYTES : PROJECT_UPLOAD_LOCAL_PART_BYTES;
  const total = Math.max(1, Math.ceil(file.size / part_bytes)), upload_id = crypto.randomUUID().replaceAll("-", "");
  let answer = null;
  for (let index = 0; index < total; index += 1) {
    const bytes = new Uint8Array(await file.slice(index * part_bytes, (index + 1) * part_bytes).arrayBuffer());
    const part = { op: "upload", root, path, name: file.name, upload_id, index, total, size: file.size, data: bytes_to_base64(bytes), ...(conflict ? { conflict } : {}) };
    // A part lost on the way (the relay reconnecting) is sent again; the computer answers a resent last part with the file it wrote.
    for (let attempt = 0; ; attempt += 1) {
      try { answer = await manage_room_files(room_id, part); break; }
      catch (error) {
        if (attempt >= PROJECT_UPLOAD_RETRY_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, PROJECT_UPLOAD_RETRY_MS[attempt]));
      }
    }
    on_progress((index + 1) / total);
  }
  return answer;
}

/** Send one raw file to the local computer, with native byte progress and cancellation. */
function upload_project_file_local(room_id, { root, path, file, relative_path = file.name, conflict, on_progress, signal }) {
  if (!can_open_local()) return Promise.reject(new Error(t('仅限本机管理员本地网页直接上传项目文件')));
  const query = new URLSearchParams({ room_id, root, path, name: relative_path, ...(conflict ? { conflict } : {}) });
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("POST", `/api/local/project-upload?${query}`);
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-CoDiscuss-Local", "1");
    xhr.upload.onprogress = (event) => { if (event.lengthComputable && event.total) on_progress?.(event.loaded / event.total); };
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    xhr.onabort = () => reject(signal?.reason || new DOMException("Aborted", "AbortError"));
    xhr.onerror = () => reject(new Error(t('附件上传失败')));
    xhr.onload = () => {
      const result = xhr.response;
      if (xhr.status === 201 && result?.ok || xhr.status === 409 && result?.conflict) resolve(result);
      else reject(new Error(server_text(result?.error_text, result?.error) || t('附件上传失败')));
    };
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}

/** Save one file of the room's projects to this device: a download address on the computer, else the whole file through the relay. */
async function download_project_file(room_id, path, root = 0) {
  const media = await read_room_media(room_id, path, root, () => {}, true);
  const link = document.createElement("a");
  link.href = media.url;
  link.download = path.split("/").pop() || "file";
  document.body.append(link);
  link.click();
  link.remove();
  if (media.blob) setTimeout(() => URL.revokeObjectURL(media.url), 60000);
}

/**
 * Download one project folder, with everything under it, as a ZIP. Files are read one by one like single downloads;
 * past FOLDER_DOWNLOAD_MAX_BYTES, or when one cannot be read, a file is listed in 未包含的文件.txt instead.
 */
async function download_project_folder(room_id, path, root = 0) {
  const base = path ? `${path}/` : "", listed = [];
  const walk = async folder => {
    let offset = 0;
    do {
      const page = await read_room_files(room_id, folder, offset, "", root);
      for (const entry of page.entries || []) {
        if (entry.kind === "directory") await walk(entry.path);
        else if (entry.kind === "file") listed.push(entry);
      }
      offset = page.next_offset;
    } while (offset);
  };
  await walk(path);
  // Another device reads every file through the relay and holds it all in memory, so it takes far less.
  const limit = state.launch.available ? FOLDER_DOWNLOAD_MAX_BYTES : FOLDER_DOWNLOAD_RELAYED_MAX_BYTES;
  const total = listed.reduce((sum, entry) => sum + (entry.size || 0), 0);
  if (listed.length > FOLDER_DOWNLOAD_MAX_FILES || total > limit) {
    throw new Error(t('这个文件夹有 {count} 个文件、共 {size}，超过一次下载的上限（{files} 个文件、{limit}）；请下载其中的子文件夹。',
      { count: listed.length, size: attachment_size(total), files: FOLDER_DOWNLOAD_MAX_FILES, limit: attachment_size(limit) }));
  }
  const files = {}, omitted = [];
  for (const [index, entry] of listed.entries()) {
    const name = entry.path.startsWith(base) ? entry.path.slice(base.length) : entry.path;
    try {
      const media = await read_room_media(room_id, entry.path, root, () => {}, true);
      files[name] = new Uint8Array(await (await fetch(media.url)).arrayBuffer());
      if (media.blob) URL.revokeObjectURL(media.url);
    } catch { omitted.push(name); }
    if ((index + 1) % FOLDER_DOWNLOAD_PROGRESS_EVERY === 0) notify("info", t('已读取 {done} / {count} 个文件', { done: index + 1, count: listed.length }));
  }
  if (omitted.length) files["未包含的文件.txt"] = new TextEncoder().encode(`${omitted.join("\n")}\n`);
  await window.discuss_backup.download_files(files, path.split("/").pop() || room_title(room_id));
}

/** A room's name for messages that list rooms by id. */
function room_title(room_id) {
  return state.rooms.find((room) => room.id === room_id)?.title || room_id;
}

/** Read the selected member's local skill catalog through the same owner-authenticated connection. */
function read_member_skills(room_id, name) {
  return local_launch_request("room-skills", { room_id, name, token: localStorage.getItem(`discuss-access:${room_id}`) });
}

/**
 * Open one image, video or audio file of the room's project for the preview's viewer and players. The computer's own
 * page gets a short-lived address its website streams from disk (seeking reads only what is needed); another device
 * gets the whole file through the relay in parts, up to the computer's limit, as a Blob URL the caller revokes.
 * `{ url, content_type, size, blob }`; `on_progress(loaded, total)` follows a relayed read. With `download` any
 * regular file is read, and the computer's address saves it instead of showing it.
 */
async function read_room_media(room_id, path, root = 0, on_progress = () => {}, download = false) {
  const token = localStorage.getItem(`discuss-access:${room_id}`);
  const preview = !download && /\.(png|jpe?g|webp)$/i.test(path);
  const scope = preview && attachment_cache_scope();
  const room_prefix = `/api/rooms/${encodeURIComponent(room_id)}/project-previews/`;
  const prefix = `${room_prefix}${root}/${encodeURIComponent(path)}/`;
  const cached = scope && !relay_removed_paths.has(room_prefix) ? await lookup_cached_attachment(scope, prefix, true) : null;
  const input = { room_id, path, root, token, ...(download ? { download: true } : preview ? { preview: true } : {}) };
  const first = await local_launch_request("room-media", { ...input, offset: 0, ...(cached?.blob ? { known_preview: cached.version } : {}) });
  if (first.url) return { url: `${local_connection?.endpoint || ""}${first.url}`, content_type: first.content_type, size: first.size, blob: false };
  const unchanged = first.unchanged && cached?.blob && cached.version === first.preview_version;
  const blob = unchanged ? cached.blob : await read_media_parts(first, input, on_progress);
  if (scope && (scope !== attachment_cache_scope() || relay_removed_paths.has(room_prefix))) throw new Error(t('文件读取失败'));
  if (!unchanged && first.preview_version && cached) keep_cached_attachment(scope, prefix + first.preview_version, blob, cached.epoch);
  return { url: URL.createObjectURL(blob), content_type: blob.type, size: first.size, blob: true, preview: Boolean(first.preview_version) };
}

// Thumbnails the file page's icon view has shown, by room, folder, path and file version: a Blob URL, or "" for none.
const room_thumbnails = new Map();
const ROOM_THUMBNAIL_LIMIT = 600;

/**
 * The address of the small copy of one project image the computer made for the file page's icon view, or "" where it
 * made none (the page keeps the file's icon). `version` is the listing's size and modification time, so a changed file
 * is read again.
 */
async function read_room_thumbnail(room_id, path, root = 0, version = "") {
  const key = JSON.stringify([room_id, root, path, version]);
  if (room_thumbnails.has(key)) return room_thumbnails.get(key);
  const answer = await local_launch_request("room-media", { room_id, path, root, thumbnail: true, token: localStorage.getItem(`discuss-access:${room_id}`) });
  const url = answer.data ? URL.createObjectURL(new Blob([base64_to_bytes(answer.data)], { type: answer.content_type })) : "";
  room_thumbnails.set(key, url);
  if (room_thumbnails.size > ROOM_THUMBNAIL_LIMIT) {
    const [oldest, address] = room_thumbnails.entries().next().value;
    room_thumbnails.delete(oldest);
    if (address) URL.revokeObjectURL(address);
  }
  return url;
}

/** Assemble up to three subsequent ranges at a time; retain ordering and reject a changed file or representation. */
async function read_media_parts(first, input, on_progress) {
  const bytes = base64_to_bytes(first.data || ""), step = bytes.length, total = first.total;
  if (!Number.isSafeInteger(total) || total < step || (!step && total)) throw new Error(t('文件读取失败'));
  const parts = [bytes], count = step ? Math.ceil(total / step) : 1;
  let next = 1, loaded = step;
  on_progress(loaded, total);
  async function read_next() {
    for (let index; (index = next++) < count;) {
      const offset = index * step;
      const part = await local_launch_request("room-media", { ...input, offset });
      if (part.version !== first.version || part.total !== total || part.preview_version !== first.preview_version)
        throw new Error(t('文件在读取时发生了变化，请重试'));
      const data = base64_to_bytes(part.data || "");
      if (part.offset !== offset || data.length !== Math.min(step, total - offset)) throw new Error(t('文件读取失败'));
      parts[index] = data;
      loaded += data.length;
      on_progress(loaded, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, count - 1) }, read_next));
  return new Blob(parts, { type: first.content_type });
}

/**
 * The address of one HTML file of the room's project opened straight from this computer's disk, with the files beside
 * it, sandboxed (the local website's page ticket); null where the page is not this computer's own (another device, a
 * connected website), which reads the page through `read_room_page` instead (user 2026-11-26, #12397).
 */
async function local_page_info(room_id, path, root = 0, inject = "", stage_id) {
  if (!opened_on_this_computer() || SHARE || state.entry_account || state.launch.projects_restricted || local_connection || relay_machine) return null;
  let answer;
  try {
    answer = await local_launch_request("room-page", { room_id, path, root, preview_op: "start-local", ...(stage_id ? { stage_id } : {}), ...(inject ? { inject } : {}), token: localStorage.getItem(`discuss-access:${room_id}`) });
  } catch (error) {
    // A loopback address can still be a proxy. Let both preview callers fall back if the server refuses the ticket.
    if (error.status === 403) return null;
    throw error;
  }
  // The computer's website names the page on its own origin (a *.localhost host), so it is opened as given.
  return /^http:\/\/p[0-9a-f]{16}\.localhost:\d+\/__codiscuss_start\//.test(answer.url || "")
    && typeof answer.view_url === "string" && new URL(answer.url).origin === new URL(answer.view_url).origin
    ? { url: answer.url, view_url: answer.view_url, html_kind: answer.html_kind } : null;
}

/** Old callers opening a tab only need the address. */
async function local_page_url(room_id, path, root = 0, inject = "", stage_id) {
  return (await local_page_info(room_id, path, root, inject, stage_id))?.url ?? null;
}

/** Open the narrow file reader over the existing encrypted room-page transport. */
function direct_project_preview() {
  return !SHARE && !relay_machine && !local_connection && !["127.0.0.1", "localhost"].includes(location.hostname);
}

function uses_direct_project_preview() {
  return !state.admin.local && direct_project_preview();
}

function direct_project_preview_request(room_id, payload, signal) {
  return request_json(`/api/rooms/${encodeURIComponent(room_id)}/project-preview`, payload, localStorage.getItem(`discuss-access:${room_id}`), undefined, null, { signal });
}

async function open_project_preview(room_id, path, root, stage_id, opened) {
  const token = localStorage.getItem(`discuss-access:${room_id}`);
  const call = direct_project_preview()
    ? (payload, signal) => direct_project_preview_request(room_id, payload, signal)
    : (payload, signal) => local_launch_request("room-page", { ...payload, room_id, token }, signal);
  const started = !stage_id && opened ? opened.started : Date.now();
  const result = !stage_id && opened ? opened.result : await call({ preview_op: "open", ...(stage_id ? { stage_id } : { path, root }) });
  let base;
  try { base = new URL(result.base); } catch { /* Old runners do not return a preview base. */ }
  if (!base || base.protocol !== "https:" || base.pathname !== "/" || base.username || base.password || base.search || base.hash
      || !result.preview_id || !result.entry || !Number.isSafeInteger(result.part_bytes) || result.part_bytes < 1) throw new Error(t('未配置可用的 HTTPS 预览域名'));
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const random_label = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => alphabet[byte & 31]).join("");
  const make_url = label => {
    const url = new URL("/__codiscuss_shell", base);
    url.hostname = "p-" + label + "." + base.hostname;
    url.hash = new URLSearchParams({ room: location.origin, entry: "/" + result.entry.split("/").map(encodeURIComponent).join("/"),
      lang: window.codiscuss_i18n?.locale?.startsWith("en") ? "en" : "zh" }).toString();
    return { url: url.href, origin: url.origin };
  };
  return { ...make_url(/^[a-z2-7]{16}$/.test(result.label ?? "") ? result.label : random_label()),
    preview_base: base.origin, exclusive_address: () => make_url(random_label()), files: result.files,
    expires_at: started + 30 * 60 * 1000, part_bytes: Math.min(result.part_bytes, 2 * 1024 * 1024),
    call: (op, fields, signal) => call({ ...fields, preview_id: result.preview_id, preview_op: op }, signal),
    decode: string => base64_to_bytes(string).buffer };
}

/** Pick the byte order from the BOM even when its two bytes came in separate parts. */
function decode_project_html(parts) {
  const first = parts[0];
  const second_byte = first?.length === 1 ? parts[1]?.[0] : first?.[1];
  const encoding = first?.[0] === 0xff && second_byte === 0xfe ? "utf-16le"
    : first?.[0] === 0xfe && second_byte === 0xff ? "utf-16be" : "utf-8";
  const decoder = new TextDecoder(encoding);
  return parts.map(part => decoder.decode(part, { stream: true })).join("") + decoder.decode();
}

/** Standalone rooms can report the page kind and read a single file on the same origin, without loading a shell. */
async function read_direct_room_page(room_id, path, root) {
  const call = payload => direct_project_preview_request(room_id, payload);
  const started = Date.now();
  const result = await call({ preview_op: "open", path, root });
  const { preview_id, entry, html_kind, part_bytes, files } = result;
  if (html_kind === "multi") return { multi_file: true, html_kind, text: null, preview_open: { started, result } };
  if (html_kind !== "single" || !preview_id || !entry || !Number.isSafeInteger(part_bytes) || part_bytes < 1) throw new Error(t('页面读取失败'));
  const key = { preview_id, preview_path: entry };
  const stat = files && Object.hasOwn(files, entry) ? { status: 200, ...files[entry] } : await call({ ...key, preview_op: "stat" });
  const { status, bytes: size, version } = stat;
  if (status !== 200 || !version || !Number.isSafeInteger(size) || size < 0 || size > 64 * 1024 * 1024) throw new Error(t('页面读取失败'));
  const parts = [];
  for (let offset = 0; offset < size;) {
    const length = Math.min(size - offset, part_bytes, 2 * 1024 * 1024);
    const part = await call({ ...key, preview_op: "read", version, offset, length });
    if (part.status === 409 || (part.status === 200 && part.version !== version)) throw new Error(t('页面在读取时发生了变化，请重试'));
    const bytes = part.status === 200 ? base64_to_bytes(part.data || "") : null;
    if (bytes?.length !== length) throw new Error(t('页面读取失败'));
    parts.push(bytes);
    offset += length;
  }
  return { text: decode_project_html(parts), html_kind, size };
}

/**
 * Read an HTML entry as written through the relay, or get a marker that its resources require local preview.
 */
async function read_room_page(room_id, path, root = 0) {
  if (uses_direct_project_preview() && /\.html?$/i.test(path)) return read_direct_room_page(room_id, path, root);
  const parts = [];
  let offset = 0, answer, version = "";
  do {
    answer = await local_launch_request("room-page", { room_id, path, root, offset, ...(offset > 0 && version ? { version } : {}), token: localStorage.getItem(`discuss-access:${room_id}`) });
    if (answer.multi_file === true) return { multi_file: true, html_kind: "multi", text: null, modified_at: answer.modified_at };
    if (version && answer.version !== version) throw new Error(t('页面在读取时发生了变化，请重试'));
    version = answer.version;
    const bytes = base64_to_bytes(answer.data || "");
    if (!bytes.length && offset < answer.total) throw new Error(t('页面读取失败'));
    if (bytes.length) parts.push(bytes);
    offset += bytes.length;
  } while (offset < answer.total);
  return { text: decode_project_html(parts), missing: answer.missing || [], skipped: answer.skipped || [], modified_at: answer.modified_at };
}

/**
 * Read what a member did in one execution, or in one private chat turn (`{chat_id}`), from the computer's own log; the
 * details never pass through the website.
 */
function read_execution_details(room_id, execution_id, { chat_id, revision, wait, signal, wakeup_text } = {}) {
  return local_launch_request("execution-details", { room_id, ...(chat_id ? { chat_id } : { execution_id }), revision, wait,
    ...(wakeup_text ? { wakeup_text: true } : {}), token: localStorage.getItem(`discuss-access:${room_id}`) }, signal);
}

/** The owner's private chat with one member, as the website keeps it (owner only). */
function read_member_chat(room_id, member_id) {
  return request_json(`/api/rooms/${room_id}/members/${member_id}/chat`);
}

/** Say one line to a member in private; a retry with the same submission_id is the same line. */
async function send_member_chat(room_id, member_id, text, submission_id, kind, files = []) {
  for (const item of files) {
    if (!item.uploaded) await upload_draft(room_id, "用户", item);
    if (!item.uploaded) throw new Error(t('附件上传失败'));
  }
  return request_json(`/api/rooms/${room_id}/members/${member_id}/chat`,
    { text, submission_id, kind, ...(files.length ? { attachment_ids: files.map(item => item.uploaded) } : {}) });
}

/** Read private bytes only on user action, without adding them to the public attachment browser cache. */
async function download_private_attachment(file) {
  let object_url;
  try {
    const path = file.download_url;
    const token = localStorage.getItem(`discuss-access:${file.room_id}`);
    let url = path;
    if (file.storage === "object") url = await cloud_link(file, true);
    else if (state.remote_rooms || (token && !can_open_local())) {
      if (file.size > (state.remote_rooms ? relay_whole_file_limit() : HOSTED_DOWNLOAD_MEMORY_LIMIT)) {
        throw new Error(t('附件过大，无法通过中转整包读取，请在电脑的本地网页下载'));
      }
      let blob;
      if (state.remote_rooms) blob = await relay_room_bytes(path, { size: file.size });
      else {
        const response = await fetch(path, { headers: { "X-Discussion-Token": token }, cache: "no-store" });
        if (!response.ok) throw new Error(t('文件下载失败'));
        blob = await response.blob();
      }
      url = typeof blob === "string" ? blob : (object_url = URL.createObjectURL(blob));
    }
    await download_attachment_link(file, null, url);
  } catch (error) { notify("error", error.message); }
  finally { if (object_url) setTimeout(() => URL.revokeObjectURL(object_url), 1000); }
}

/** Stop a private chat line that is waiting or running. */
function stop_member_chat(room_id, chat_id) {
  return request_json(`/api/rooms/${room_id}/chats/${chat_id}`, { action: "stop" });
}

function decide_chat_approval(room_id, chat_id, request_id, decision) {
  return request_json(`/api/rooms/${room_id}/chats/${chat_id}/approval`, { action: "decide", request_id, decision });
}

/**
 * Pause a member's running room execution from the private chat without ending it: the runner stops the software's
 * turn and resumes the same execution in the same session with the owner's next line.
 */
function pause_execution(room_id, execution_id) {
  return request_json(`/api/rooms/${room_id}/executions/${execution_id}`, { action: "pause" });
}

/**
 * Describe registered launch choices: the card's choice, else what the member's session last ran with, else what the software's settings select;
 * anything unknown is "默认". `brief` leaves out a differing setting, for one-line places that put the full text in a tooltip.
 */
function participant_model(name, room, saved, brief = false) {
  // Nothing to say beats a placeholder: a manual member's settings live in its own session and unread ones are not guessed.
  const member = (room?.members || []).find(item => item.name === name);
  if (member?.access !== "runner") return "";
  const profile = saved?.room_id === room.id ? saved.participants?.[name] : null;
  if (!profile) return "";
  // Only an agy member without a chosen model depends on the default that is read later.
  if (!profile.model && !profile.actual_model && !profile.default_model && profile.defaults_pending) return t('读取中…');
  // App members choose in their own chat, so only their session log knows.
  const app = ["codex", "antigravity"].includes(profile.adapter);
  // What the session last actually ran with comes first, so a member that says or is set to another model cannot mislead;
  // a different setting (it applies from the next run, or the software ignored it) is named beside it.
  const model = (app ? profile.actual_model : profile.actual_model || profile.model || profile.default_model) || t('默认');
  // agy's default effort belongs to its default model, so any other model keeps its own default instead.
  const default_effort = profile.adapter === "antigravity_cli" && model !== profile.default_model ? "" : profile.default_effort;
  const effort = (app ? profile.actual_effort : profile.actual_effort || profile.effort || default_effort) || t('默认');
  const supports_speed = window.discuss_backup?.adapter_profile(profile.adapter)?.service_tiers;
  // A thread setting cannot confirm or override the known per-turn choice.
  const current_tier = profile.actual_service_tier_source === 'thread' && !profile.model_pending && profile.service_tier
    ? profile.service_tier : profile.actual_service_tier ?? (profile.service_tier || profile.default_service_tier);
  // Fast and Ultrafast are shown by the speed badge beside the member, so the model line does not repeat them.
  const shown_tier = brief && profile.model_pending ? profile.service_tier : current_tier;
  const tier = supports_speed && !["priority", "ultrafast"].includes(shown_tier) ? service_tier_label(shown_tier) : "";
  const shown = model === t('默认') && effort === t('默认') && !tier ? t('默认') : [model, effort, tier].filter(Boolean).join(" · ");
  if (brief || app || !profile.actual_model) return shown;
  // A change not yet started with is named with when it applies, whether or not it can be told from what last ran.
  if (profile.model_pending) {
    const setting = `${profile.model || (profile.default_model ? t('软件默认 · {value1}', { value1: profile.default_model }) : t('软件默认模型'))} · ${profile.effort || default_effort || t('默认')}`;
    const target = [setting, supports_speed && !["priority", "ultrafast"].includes(profile.service_tier) ? service_tier_label(profile.service_tier) : ""].filter(Boolean).join(" · ");
    return profile.model_pending === "window"
      ? t('{shown}（设置为 {model}，它自己的窗口关闭后生效）', { shown, model: target })
      : t('{shown}（设置为 {model}，下次生效）', { shown, model: target });
  }
  if (profile.model) return profile.model !== profile.actual_model ? t('{shown}（设置为 {model}）', { shown, model: profile.model }) : shown;
  // Left to the software's default: only a default read as a model ID (by asking the software) can be told from what last ran.
  const follows = window.discuss_backup?.adapter_profile(profile.adapter)?.defaults_by_query && profile.default_model;
  return follows && profile.default_model !== profile.actual_model
    ? t('{shown}（设置为 {model}）', { shown, model: t('软件默认 · {value1}', { value1: profile.default_model }) }) : shown;
}

/** Display an explicit speed tier, not a guessed effective one. */
function service_tier_label(tier) {
  return { default: t("标准"), priority: "Fast", ultrafast: "Ultrafast" }[tier] || "";
}

/** The acceleration a local member is configured to use, including an optimistic room edit. */
function participant_speed_tier(name, room, saved) {
  if (!room || saved?.room_id !== room.id || room.members?.find(member => member.name === name)?.access !== "runner") return "";
  const profile = saved.participants?.[name];
  if (!window.discuss_backup?.adapter_profile(profile?.adapter)?.service_tiers?.length) return "";
  const tier = profile.service_tier || profile.actual_service_tier || profile.default_service_tier;
  return tier === "priority" || tier === "ultrafast" ? tier : "";
}

/** Shared label and accessible hint for an acceleration badge. */
function speed_tier_badge(tier) {
  const ultra = tier === "ultrafast";
  return { tier, label: service_tier_label(tier),
    title: ultra ? t("已开启 Ultrafast 加速（较高额度消耗）") : t("已开启 Fast 加速（额外额度消耗）") };
}

/** A woken member's project files as 只读 / 可写; empty when the site does not decide them (App, its own agy project, a taken-over manual member, unread settings). */
function participant_files(name, room, saved) {
  const member = (room?.members || []).find(item => item.name === name);
  if (member?.access !== "runner") return "";
  const profile = saved?.room_id === room.id ? saved.participants?.[name] : null;
  if (!profile) return "";
  if (!ACCESS_CLIENTS.includes(profile.adapter) || profile.own_project || profile.project_access === "own") return "";
  return ACCESS_LABELS[profile.project_access] || t('只读');
}

/**
 * What a borrowed session means for its original window, shown when hovering "借用会话". The Apps take each task in
 * their own chat, and a taken-over Claude member gets it in its open window; a background resume works in a copy where
 * the adapter makes one (`copy_bound`), so the original never shows the room's turns.
 */
function participant_session_hint(name, room, saved) {
  const member = (room?.members || []).find(item => item.name === name);
  if (member?.access !== "runner" || member.session_mode !== "borrowed") return undefined;
  if (["codex", "antigravity"].includes(member.adapter)) return t('续接你已有的 App 会话：任务直接送进 App 里的这个会话，可在其中查看');
  const profile = saved?.room_id === room.id ? saved.participants?.[name] : null;
  if (member.adapter === "claude" && profile?.project_access === "own") {
    return t('续接你自己的会话：原窗口开着时任务直接送进该窗口；窗口关闭时改在后台续接，期间不要重新打开该会话');
  }
  if (window.discuss_backup.adapter_profile(member.adapter)?.copy_bound && profile?.project_access !== "own") {
    return t('从你已有的会话分叉而来；原会话里看不到房间里的后续记录');
  }
  return t('续接你已有的会话；它工作时请不要在原窗口继续操作');
}

/** Label how a member answers: the registered adapter says API / App; other locally woken members are CLI. */
function participant_access(name, room) {
  const member = (room?.members || []).find(item => item.name === name);
  if (member?.access === "external" || /^Custom-ext[0-9]*$/.test(name)) return "";
  const adapter = member?.adapter;
  if (member?.access === "manual") return t('手动启动');
  if (adapter === "api") return "API";
  if (["codex", "antigravity"].includes(adapter)) return "App";
  return "CLI";
}

// App and web clients keep model selection in the original conversation.
const MODEL_CLIENTS = ["codex_cli", "claude", "antigravity_cli"];
// Mirrors the adapters with access_levels in runner/adapters/profiles.mjs; this classic script cannot import it.
const ACCESS_CLIENTS = [...MODEL_CLIENTS, "api"];
const MODEL_SOURCE_LABELS = { "codex-app-server": t('来自 Codex CLI 模型列表'), "claude-cli": t('来自 Claude CLI 模型列表'), "antigravity-cli": t('来自 Antigravity CLI 模型列表') };

// The last list each software gave, kept in this browser per computer: a list shows at once and is replaced when the
// computer answers (through the relay that takes seconds). Only what a software reports about itself, never API settings.
const MODEL_CATALOG_STORE = "codiscuss.model_catalogs";
const MODEL_CATALOG_STORE_LIMIT = 12;

/** Where this browser keeps one software's list: its computer, account and catalog. */
const stored_catalog_key = (key) => JSON.stringify([state.launch.relay?.id || "local", state.entry_account || state.admin?.user?.id || state.admin?.profile?.username || "", key]);

/** Every list kept in this browser; empty when storage is blocked or holds something unreadable. */
function stored_catalogs() {
  try { return JSON.parse(localStorage.getItem(MODEL_CATALOG_STORE)) || {}; } catch { return {}; }
}

/** Keep a software's fresh list for the next visit, dropping the lists unused the longest. */
function store_catalog(key, { models, source, efforts, defaults }) {
  const kept = { ...stored_catalogs(), [key]: { at: Date.now(), models, source, efforts, defaults } };
  const newest = Object.entries(kept).sort(([, first], [, second]) => second.at - first.at).slice(0, MODEL_CATALOG_STORE_LIMIT);
  try { localStorage.setItem(MODEL_CATALOG_STORE, JSON.stringify(Object.fromEntries(newest))); } catch { /* The list is read again next time. */ }
}

/** Keep discoveries separate for each software executable, shared by its participant instances. */
function model_catalog_key(profile) {
  if (profile.adapter === "api") return JSON.stringify([profile.adapter, profile.base_url, profile.api_protocol, profile.api_key_ref]);
  if (profile.adapter === "antigravity_cli") return JSON.stringify([profile.adapter, profile.executable || "", profile.model || ""]);
  return JSON.stringify([profile.adapter, profile.executable || ""]);
}

/** Send a key directly to the local private store; never put plaintext in snapshots or saved drafts. */
async function save_launch_api_key(name, api_key) {
  const profile = state.launch.profiles[name];
  const base_url = profile.base_url;
  const result = await local_launch_request("api-key", { base_url, api_key });
  state.launch.api_keys = { ...state.launch.api_keys, [new URL(base_url).href.replace(/\/+$/, "")]: result.api_key_ref };
  if (state.launch.profiles[name] === profile && profile.base_url === base_url) profile.api_key_ref = result.api_key_ref;
  publish_view();
}

/** Ask the local service to send one tiny request with the current API profile; throws its reason on failure. */
async function check_launch_api(name) {
  const { base_url, api_protocol, model, api_key_ref } = state.launch.profiles[name] || {};
  await local_launch_request("api-check", { adapter: "api", base_url, api_protocol, model, api_key_ref });
}

/** Provide selectable software results without turning an unavailable list into a text field. */
const model_name_order = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/** Sort picker items by name without changing catalog or recommendation order at the source. */
function sort_model_items(items) {
  return [...items].sort((first, second) => model_name_order.compare(first.label, second.label)
    || (first.label < second.label ? -1 : Number(first.label > second.label)));
}

function launch_model_state(name, launch = state.launch, profile = launch.profiles[name] || {}, portable = false) {
  if (profile.adapter === "api") {
    const catalog = launch.model_catalogs?.[model_catalog_key(profile)];
    const preset = launch.api_providers?.[platform_of(name)];
    // Without the local service there are no presets, and two missing addresses are not an official match.
    const official = Boolean(preset) && profile.base_url?.replace(/\/$/, "") === preset.base_url;
    const models = catalog?.models || (official ? preset.models.map(id => ({ id, label: id })) : []);
    return { supported: true, items: sort_model_items(models.map(model => ({ label: model.id, value: model.id }))),
      loading: Boolean(catalog?.loading), error: catalog?.error || "", source: catalog ? t('来自 API 模型列表') : t('官方推荐，可输入其他模型 ID') };
  }
  const catalog = launch.model_catalogs?.[model_catalog_key(profile)];
  const models = catalog?.models || [];
  const selected = models.find(model => model.id === profile.model);
  const defaults = catalog?.defaults || {};
  // The list shows model IDs as they are; a list kept from last time needs no "reading" note while it is refreshed.
  const named_items = models.map(model => ({ label: model.id, value: model.id }));
  if (profile.model && !selected) named_items.push({ label: profile.model, value: profile.model, disabled: true });
  const items = [{ label: defaults.model ? t('软件默认 · {value1}', { value1: defaults.model }) : t('软件默认模型'), value: "__default__" }, ...sort_model_items(named_items)];
  // The model is known not to run here only when this software's list was read and lacks it; a software that also takes
  // models beyond its list (`models_open`, Claude's aliases) is never flagged. The local service refuses such a member.
  const open = Boolean(window.discuss_backup?.adapter_profile(profile.adapter)?.models_open);
  const unknown = Boolean(profile.model && !selected && models.length && !catalog?.error && !open);
  const loading = Boolean(catalog?.loading && !models.length);
  // "Software default" offers the levels of the model the software's own settings name, when the list has it.
  const effective = selected || (!profile.model && models.find(model => defaults.model ? model.id === defaults.model : model.is_default));
  const tiers = window.discuss_backup?.adapter_profile(profile.adapter)?.service_tiers || [];
  const speed_known = Array.isArray(effective?.service_tiers);
  const faster = speed_known ? tiers.filter(tier => tier !== "default" && effective.service_tiers.includes(tier)) : [];
  const service_tiers = portable && !speed_known ? tiers
    : faster.length || (profile.service_tier && tiers.includes(profile.service_tier)) ? ["default", ...faster] : [];
  // Keep the software's layout before and after the model catalog arrives. Only availability changes.
  // "Default" follows the software's own setting, so name the tier it resolves to (Codex config.toml `service_tier`).
  const default_tier = service_tier_label(defaults.service_tier);
  const service_tier_items = tiers.length ? [{ label: default_tier ? t("默认 · {value1}", { value1: default_tier }) : t("默认"), value: "__default__" }, ...tiers.map(value => {
    const disabled = speed_known && value !== "default" && !faster.includes(value);
    return { label: service_tier_label(value), value, disabled, ...(disabled ? { hint: t("所选模型不支持该速度档位") } : {}) };
  })] : [];
  return { supported: MODEL_CLIENTS.includes(profile.adapter), items, defaults, loading, refreshing: Boolean(catalog?.loading), unknown,
    efforts: effective?.efforts, speed_known, service_tiers, service_tier_items, source: MODEL_SOURCE_LABELS[catalog?.source] || catalog?.source || "",
    effort_note: !effective
      ? t('选择模型后显示可用思考强度；默认值由软件决定。') : t('所选模型不提供单独思考强度。'),
    error: catalog?.error || (!launch.available ? t('连接本机服务后读取模型列表') : !catalog ? t('尚未读取此软件的模型列表') : "") };
}

/** Read model metadata only; never launch an AI task or persist discovered choices as defaults. */
async function load_launch_models(name, force = false, profile = state.launch.profiles[name] || {}) {
  if (!state.launch.available || (!MODEL_CLIENTS.includes(profile.adapter) && profile.adapter !== "api")) return;
  if (profile.adapter === "api" && (!force || !profile.api_key_ref)) return;
  const catalogs = state.launch.model_catalogs ||= {}, key = model_catalog_key(profile);
  if (catalogs[key]?.loading || (!force && catalogs[key])) return;
  const fallback = profile.adapter === "antigravity_cli" ? catalogs[model_catalog_key({ ...profile, model: "" })] : null;
  const storage_key = stored_catalog_key(key);
  const stored = profile.adapter === "api" ? null : stored_catalogs()[storage_key];
  // What is on screen stays while the computer answers, so a refresh never empties the list.
  const previous = catalogs[key];
  const shown = [previous, fallback, stored].find(item => item?.models?.length);
  const current = { ...stored, ...previous, models: shown?.models || [], loading: true, error: "", source: previous?.source || stored?.source || "" };
  let failure = "";
  const input = profile.adapter === "api" ? { adapter: "api", base_url: profile.base_url, api_protocol: profile.api_protocol, model: profile.model || "discovery", api_key_ref: profile.api_key_ref }
    : { adapter: profile.adapter, ...(profile.executable ? { executable: profile.executable } : {}),
      ...(profile.adapter === "antigravity_cli" && profile.model ? { model: profile.model } : {}), ...(force ? { refresh: true } : {}) };
  catalogs[key] = current;
  mark_launch_changed();
  publish_view();
  try {
    const result = await local_launch_request("models", input);
    if (result.adapter !== input.adapter) throw new Error(t('模型列表与所选软件不一致'));
    failure = result.error || (!result.models?.length ? t('软件未返回可用模型，可使用默认模型') : "");
    // A failed refresh leaves the list kept from last time in place.
    if (result.models?.length || !current.models.length) {
      current.models = result.models || [];
      current.source = result.source || "";
      current.efforts = result.efforts ?? current.efforts;
      current.defaults = result.defaults || current.defaults || {};
      current.effort_error = result.effort_error || "";
      current.error = result.error || (!current.models.length ? t('软件未返回可用模型，可使用默认模型') : "");
    }
    if (result.models?.length && profile.adapter !== "api" && !result.error) store_catalog(storage_key, current);
  } catch (error) { failure = error.message; if (!current.models.length) current.error = failure; }
  finally {
    current.loading = false;
    // Asked for by the refresh button: say how it went; without a list the reason already shows under the picker.
    if (force && profile.adapter !== "api") {
      if (!failure) notify("info", t('模型列表已更新'));
      else if (current.models.length) notify("warning", t('刷新失败，继续使用当前列表：{value1}', { value1: failure }));
    }
    if (state.launch.model_catalogs === catalogs) { mark_launch_changed(); render_launch_settings(); publish_view(); }
  }
}

/** Accept a discovered model and clear an effort no longer supported by that model. */
function write_launch_model(name, value) {
  const model = value === "__default__" ? "" : value;
  write_launch_field(name, "model", model);
  const { efforts, speed_known, service_tiers } = launch_model_state(name);
  if (!efforts?.includes(state.launch.profiles[name].effort)) write_launch_field(name, "effort", "");
  const tier = state.launch.profiles[name].service_tier;
  if (tier && tier !== "default" && speed_known && !service_tiers.includes(tier)) write_launch_field(name, "service_tier", "");
  if (state.launch.profiles[name].adapter === "antigravity_cli") load_launch_models(name);
}

/** Reuse the key last saved on this machine for the same API root instead of asking again. */
function fill_api_key(profile) {
  if (profile?.adapter !== "api" || profile.api_key_ref || !profile.base_url) return;
  let root;
  try { root = new URL(profile.base_url).href.replace(/\/+$/, ""); } catch { return; }
  const ref = state.launch.api_keys?.[root];
  if (ref) profile.api_key_ref = ref;
}

/** A card woken by the local service on a platform without local software starts on its API, unless it already names an entry. */
function default_launch_entry(name) {
  const profile = state.launch.profiles[name];
  if (profile?.adapter === "api" || local_entry_ready(profile)) return;
  const local_software = LAUNCH_CLIENTS[name]?.some(item => item.value !== "api");
  if (provider_api_key(name) || (!local_software && !profile?.adapter)) write_launch_field(name, "adapter", "api");
}

/** Whether a profile names local software this computer can start. */
function local_entry_ready(profile) {
  return Boolean(profile?.adapter && profile.adapter !== "api" && (profile.adapter === "antigravity" ? profile.ipc_directory : profile.executable));
}

/** The key saved for a platform's official API address, or an empty string. */
function provider_api_key(name) {
  const base_url = state.launch.api_providers?.[platform_of(name)]?.base_url;
  if (!base_url) return "";
  try { return state.launch.api_keys?.[new URL(base_url).href.replace(/\/+$/, "")] || ""; } catch { return ""; }
}

/**
 * Whether a platform can join a room: its local software is set up or its API has a key. While this page cannot read the
 * computer's settings nothing can be known, and members can still be started by hand, so every platform stays available.
 */
function platform_configured(name) {
  const platform = platform_of(name);
  if (!state.launch.available) return true;
  const profile = state.launch.profiles[platform];
  return local_entry_ready(profile) || Boolean(profile?.adapter === "api" && profile.base_url && profile.api_key_ref) || Boolean(provider_api_key(platform));
}

/** A platform card's model and effort are usage preferences: remember them as that software's default, like other form
 * choices. Instances from presets and a card switched to another entry than the saved one keep theirs to this room. */
function remember_participant_choice(name, field, value) {
  const saved = state.launch.saved_profiles?.[name];
  if (!state.launch.available || platform_of(name) !== name || !saved || saved.adapter !== state.launch.profiles[name].adapter) return;
  if ((saved[field] || "") === value) return;
  if (value) saved[field] = value; else delete saved[field];
  participant_choices_pending = { ...participant_choices_pending, [name]: { ...participant_choices_pending[name], [field]: value } };
  flush_participant_choices();
}

/** Serialize choice saves so a slower earlier save cannot overwrite the latest pick. */
function flush_participant_choices() {
  if (participant_choices_saving || !Object.keys(participant_choices_pending).length) return;
  const patch = participant_choices_pending;
  participant_choices_pending = {};
  participant_choices_saving = local_launch_request("settings", { participant_choices: patch })
    .catch(error => notify("error", t('模型与强度偏好未保存：{value1}', { value1: error.message })))
    .finally(() => { participant_choices_saving = null; flush_participant_choices(); });
}

/** Keep software drafts separate from shared room records and from discussion advancement mode. */
function editing_create_launch() {
  return Boolean(element("room-dialog")?.open || element("create-discussion-form"))
    && !document.querySelector?.('.pb-invite-modal[data-state="open"]');
}

function write_launch_field(name, field, value) {
  if (editing_create_launch()) create_form_edited = true;
  mark_launch_changed();
  if (name === "workspace") state.launch.workspace[field] = value;
  else {
    state.launch.profiles[name] ||= {};
    if (["model", "effort", "service_tier"].includes(field)) value = value.trim();
    // Null removes the field, so an expert prompt follows its software's preset again.
    if (value === null) delete state.launch.profiles[name][field];
    else state.launch.profiles[name][field] = value;
    if (field === "adapter" && value === "api") {
      const profile = state.launch.profiles[name], preset = state.launch.api_providers?.[platform_of(name)];
      if (preset && !profile.base_url) Object.assign(profile, { base_url: preset.base_url, api_protocol: preset.api_protocol, model: preset.models[0] || "" });
      for (const key of ["effort", "service_tier", "session_id", "project_access", "project_id", "executable", "source_thread_id", "ipc_directory", "allowed_tools"]) delete profile[key];
    }
    if (field === "base_url") delete state.launch.profiles[name].api_key_ref;
    fill_api_key(state.launch.profiles[name]);
    if (["model", "effort", "service_tier"].includes(field)) remember_participant_choice(name, field, value);
  }
  if (field === "adapter") render_launch_settings();
  else render_launch_summaries();
  publish_view();
}

/** Put one instance's draft back exactly as it was, including fields that were never set. */
function restore_launch_profile(name, profile) {
  if (editing_create_launch()) create_form_edited = true;
  state.launch.profiles = { ...state.launch.profiles, [name]: JSON.parse(JSON.stringify(profile)) };
  render_launch_settings();
  publish_view();
}

/** Capture local overrides before asynchronous work or navigation can change the draft. */
function launch_options() {
  const { local_project, extra_directories, ...workspace } = state.launch.workspace;
  // Extra project directories go with a main one only, and rows left blank are dropped.
  const extras = workspace.cwd ? normalized_extra_directories(extra_directories) : [];
  // The paired computer resolves a project id to its own folder; a browser with the local service sends the folder itself.
  return JSON.parse(JSON.stringify({ participants: state.launch.profiles, ...workspace, ...(extras.length ? { extra_directories: extras } : {}),
    ...(!state.launch.available && local_project ? { local_project } : {}), entry: "web" }));
}

/** A new room also carries the optional smart scheduling choice; only a complete, enabled choice is sent. */
function creation_launch_options() {
  const { enabled, provider, model, api_key_ref } = state.launch.scheduler;
  return { ...launch_options(), ...(enabled && provider && model && api_key_ref ? { scheduler: { provider, model, api_key_ref } } : {}),
    ...(state.create_host_workflows ? { host_workflows: true, ...(state.create_host_permissions ? { host_permissions: state.create_host_permissions } : {}) } : {}),
    ...(state.create_workflow ? { workflow: create_workflow_binding(state.create_workflow) } : {}),
    ...(state.create_api_max_requests !== DEFAULT_API_MAX_REQUESTS ? { api_max_requests: state.create_api_max_requests } : {}),
    ...(state.create_image_generation ? { image_generation: true, image_mode: state.create_image_mode } : {}),
    ...(state.create_video_generation ? { video_generation: true } : {}), ...(state.create_model_generation ? { model_generation: true, ...(state.create_model_specialist ? { model_specialist: state.create_model_specialist } : {}) } : {}) };
}

/** The workflow binding a new room is launched with: its source (scope, project) and which member plays each card. */
function create_workflow_binding({ scope, project_id, id, members }) {
  return { id, scope, ...(scope === "project" && project_id ? { project_id } : {}), members };
}

/** Choose (or clear, with null) the workflow the new room starts with; the panel adds and removes its cards' members. */
function write_create_workflow(value) {
  state.create_workflow = value ? JSON.parse(JSON.stringify(value)) : null;
  create_form_edited = true;
  publish_view();
}

/** Whether the new room lets its members draw with this computer's image service. */
function write_create_image_generation(value) {
  state.create_image_generation = Boolean(value);
  write_form_preferences();
}

/** Change this form's media choices only. A room template captures them when explicitly saved. */
function write_create_media({ image_mode, video_generation, model_generation, model_specialist }) {
  if (model_specialist !== undefined || model_generation === false) state.create_model_specialist = model_specialist || "";
  if (image_mode !== undefined) state.create_image_mode = image_mode;
  if (video_generation !== undefined) state.create_video_generation = Boolean(video_generation);
  if (model_generation !== undefined) state.create_model_generation = Boolean(model_generation);
  write_form_preferences();
}

/** How many messages the hosts of two linked rooms may pass each other before the owner speaks again (0 = no limit). */
function write_create_relay_rounds(value) {
  state.create_relay_rounds = value;
  write_create_preferences({ relay_rounds: value });
  publish_view();
}

/** After how many days without activity the new room destroys itself (0 keeps it); chosen per room, never remembered. */
function write_create_auto_destroy(value) {
  state.create_auto_destroy = value;
  publish_view();
}

/** How many model requests one execution of the new room's API members may make (0 = no limit). */
function write_create_api_max_requests(value) {
  state.create_api_max_requests = value;
  write_form_preferences();
}

/**
 * Warn once when a member starts working outside every project directory of the room (it joined from another folder):
 * it only reads the room's directories, and its own changes are not compared with the others'. Only a change seen while
 * the room is open warns; the member card names the folder all along.
 */
function warn_outside_members(before, after) {
  for (const [name, profile] of Object.entries(after || {})) {
    if (!profile.outside_directory || before?.[name]?.outside_directory === profile.outside_directory) continue;
    const limit = profile.outside_enforced ? t('它对房间目录只读') : t('已要求它对房间目录只读，但它的软件或权限档位不受程序限制，仍可能修改');
    notify("warning", t('{value1} 在 {value2} 工作，不在本房间的项目目录内：{value3}；它自己目录里的改动不参与冲突提示。', { value1: display_name(name), value2: profile.outside_directory, value3: limit }));
  }
}

/** Invalidate any model snapshot started before this successful configuration write. */
async function write_room_configuration(action, payload) {
  const { room_id } = payload;
  const result = await local_launch_request(action, payload);
  room_config_versions.set(room_id, room_config_version(room_id) + 1);
  preloaded_room_models.delete(room_id);
  recent_room_models.delete(room_id);
  const current = state.launch.room_models;
  if (current?.room_id === room_id) current.revision = "";
  return result;
}

/** Give a room created without a project its main directory (set once; MOSS 主理人's working folder can be moved). */
async function set_room_project_directory(cwd) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  let result;
  try { result = await write_room_configuration("room-settings", { room_id, token, cwd }); }
  catch (error) { notify("error", error.message); throw error; }
  // MOSS 主理人's working folder takes its MEMORY.md along; say so when it could not (`memory_move`, #16648).
  if (result?.memory_move === "target_exists") notify("warning", t("工作目录已换，新目录里原本就有 MEMORY.md，两份都保留，旧目录的记忆没有搬过去。"));
  else if (result?.memory_move === "source_retained") notify("warning", t("记忆已复制到新的工作目录，但旧目录里的 MEMORY.md 没能删除。"));
  await reload_room_models();
  reload_workflows().catch(() => {});
}

function extra_directory_path(item) {
  return typeof item === "string" ? item : item.path;
}

function normalized_extra_directories(directories = []) {
  return directories.flatMap((item) => {
    const path = extra_directory_path(item).trim();
    if (!path) return [];
    return [typeof item === "string" ? path : { ...item, path }];
  });
}

/** Replace this room's extra project directories (the main one never changes); applies from each member's next execution. */
async function set_room_extra_directories(directories) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  try { await write_room_configuration("room-settings", { room_id, token, extra_directories: normalized_extra_directories(directories) }); }
  catch (error) { notify("error", error.message); throw error; }
  await reload_room_models();
  reload_workflows().catch(() => {});
}

/** Change how many model requests one execution of this room's API members may make; applies from the next one. */
async function set_room_api_max_requests(value) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  try { await write_room_configuration("room-settings", { room_id, token, api_max_requests: value }); }
  catch (error) { notify("error", error.message); throw error; }
  await reload_room_models();
}

/** Let this room's members draw with this computer's image service, or stop them; applies from each member's next execution. */
async function set_room_image_generation(enabled) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  let result;
  try { result = await write_room_configuration("room-settings", { room_id, token, image_generation: Boolean(enabled) }); }
  catch (error) { notify("error", error.message); throw error; }
  update_room_models(room_id, { image_generation: Boolean(result.image_generation) });
}

/**
 * Turn this room's smart scheduling on with `{provider, model, api_key_ref}`, change it, or turn it off with null;
 * the running service picks it up at its next check. Throws the local service's reason.
 */
async function set_room_scheduler(scheduler) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  const value = scheduler && { provider: scheduler.provider, model: scheduler.model, api_key_ref: scheduler.api_key_ref };
  const result = await write_room_configuration("room-settings", { room_id, token, scheduler: value });
  update_room_models(room_id, { scheduler: result.scheduler || null });
}

/** Change the saved room choices in place, so open settings stay open instead of the whole section being read again. */
function update_room_models(room_id, fields) {
  if (state.launch.room_models?.room_id !== room_id) return;
  Object.assign(state.launch.room_models, fields);
  mark_launch_changed();
  publish_view();
}

// Personal strategy saves go out one after another, so a slower earlier save cannot overwrite a later list.
let host_strategy_presets_chain = Promise.resolve();

/** The new room's 主持策略 text; a choice for this room only, so it marks the form edited instead of being remembered. */
function write_create_host_strategy(text) {
  state.create_host_strategy = String(text ?? "");
  create_form_edited = true;
  publish_view();
}

/**
 * Save this room's 主持策略 text ("" goes back to the global prompt); only the owner may. Shows at once. Saves of one room
 * go out one after another, so over a slow relay a later choice is never overtaken by an earlier one; the room takes each
 * answer in turn, and only the latest save decides what the row shows meanwhile and goes back with its reason on a refusal.
 * Resolves to false when it was not saved.
 */
async function set_room_host_strategy(text) {
  const room_id = state.room?.id;
  if (!room_id) return false;
  const write = { value: String(text ?? "").trim() };
  state.host_strategy_writes.set(room_id, write);
  publish_view();
  const queue = state.host_strategy_chains;
  const send = (queue.get(room_id) || Promise.resolve())
    .then(() => request_json(`/api/rooms/${encodeURIComponent(room_id)}/host-strategy`, { host_strategy: write.value }));
  queue.set(room_id, send.catch(() => {}));
  try {
    const result = await send;
    if (state.room?.id === room_id) state.room.host_strategy = typeof result?.host_strategy === "string" ? result.host_strategy : write.value;
    return true;
  } catch (error) {
    // An earlier refusal must not undo a newer choice that is still on its way.
    if (state.host_strategy_writes.get(room_id) === write) notify("error", t('主持策略未保存：{value1}', { value1: error.message }));
    return false;
  } finally {
    if (state.host_strategy_writes.get(room_id) === write) {
      state.host_strategy_writes.delete(room_id);
      queue.delete(room_id);
    }
    publish_view();
  }
}

/** Save the whole personal list after `previous`, in order; a refusal puts back the list it replaced, unless a later save already changed it. */
function write_host_strategy_presets(next, previous) {
  state.launch.host_strategies = next;
  state.host_strategy_presets_pending++;
  publish_view();
  const run = host_strategy_presets_chain.then(() => local_launch_request("settings", { host_strategies: next }));
  host_strategy_presets_chain = run.catch(() => {});
  return run.then(result => {
    if (Array.isArray(result?.host_strategies) && state.launch.host_strategies === next) state.launch.host_strategies = result.host_strategies;
    return true;
  }, error => {
    if (state.launch.host_strategies === next) state.launch.host_strategies = previous;
    notify("error", t('个人策略未保存：{value1}', { value1: error.message }));
    return false;
  }).finally(() => {
    state.host_strategy_presets_pending--;
    publish_view();
  });
}

/** Keep `text` as a personal strategy called `name`; the same name, in any letter case, overwrites it in place (as the computer compares). */
function save_host_strategy_preset(name, text) {
  const label = String(name ?? "").trim(), body = String(text ?? "").trim(), key = label.toLowerCase();
  if (!label || !body) return Promise.resolve(false);
  const previous = state.launch.host_strategies || [];
  const next = previous.some(item => item.name.trim().toLowerCase() === key)
    ? previous.map(item => item.name.trim().toLowerCase() === key ? { name: label, text: body } : item)
    : [...previous, { name: label, text: body }];
  return write_host_strategy_presets(next, previous);
}

/** Drop one personal strategy; rooms using its text keep their copy. */
function delete_host_strategy_preset(name) {
  const previous = state.launch.host_strategies || [];
  const key = String(name ?? "").trim().toLowerCase();
  if (!previous.some(item => item.name.trim().toLowerCase() === key)) return Promise.resolve(false);
  return write_host_strategy_presets(previous.filter(item => item.name.trim().toLowerCase() !== key), previous);
}

/** What the new room's host may do by itself: the ticked items as `{ items, room_limit }`, or true / false for all the single switch covered. */
function write_create_host_workflows(value) {
  const permissions = value && typeof value === "object" ? value : null;
  state.create_host_permissions = permissions;
  state.create_host_workflows = permissions ? permissions.items.length > 0 : Boolean(value);
  write_form_preferences();
}

/** Save what this room's host may do by itself: the ticked items as `{ items, room_limit }`, or true / false for the single switch. */
async function set_room_host_workflows({ room_id, permissions }) {
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  let result;
  try { result = await write_room_configuration("room-workflow", { room_id, token, action: "host", permissions }); }
  catch (error) {
    // A timed-out save may still have reached the computer, so the control falls back to what it actually holds.
    if (state.room?.id === room_id) await reload_room_models().catch(() => {});
    throw error;
  }
  update_room_models(room_id, { host_workflows: result.host_workflows, host_permissions: result.host_permissions });
  if (state.room?.id === room_id) await reload_room_models();
}

// Workflows: a host's SKILL.md plus agent cards, kept on this computer and enabled per room.

/** Read the global and current room's project workflow lists again after they changed. */
async function reload_workflows(options = {}) {
  const room_id = options.room_id !== undefined ? options.room_id : (state.room?.id || "");
  const payload = { action: "list", ...(room_id ? { room_id } : {}), ...(options.project_id ? { project_id: options.project_id } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.extra_directories?.length ? { extra_directories: options.extra_directories } : {}) };
  const result = await local_launch_request("workflows", payload);
  state.launch.workflows = (result.workflows || []).map(item => ({ scope: "global", ...item }));
  if (!room_id || state.room?.id === room_id) {
    state.launch.project_workflows = (result.project_workflows || []).map(item => ({ scope: "project", ...item }));
    state.launch.project_roots = result.project_roots || [];
    if (room_id && state.launch.room_models?.room_id === room_id) {
      update_room_models(room_id, { project_workflows: state.launch.project_workflows, project_roots: state.launch.project_roots });
    }
  }
  // The platforms cards may name on that computer; a card naming another cannot join until its platform changes.
  state.launch.card_platforms = result.platforms || [];
  publish_view();
  return state.launch.workflows;
}

/** A workflow card as an expert preset: the card ID is only the workflow's own handle. */
function workflow_preset({ card, needs_platform, ...preset }) {
  return { ...preset, _from_workflow: true };
}

/** Bind a workflow to this room after its cards were invited (or brought back); the host reads it from the next task. */
async function enable_room_workflow({ id, scope = "", project_id = "", members }) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  const wf = { id, ...(scope ? { scope } : {}), ...(project_id ? { project_id } : {}), members };
  await write_room_configuration("room-workflow", { room_id, token, action: "enable", workflow: wf });
  notify("info", t('工作流已启用，主持人下一次任务起按它组织工作'));
  await reload_room_models();
  reload_workflows().catch(() => {});
}

/**
 * Send away (`away`) or bring back (`back`) the members the room's workflow brought; the host and the workflow stay,
 * and each member keeps its session for when it comes back.
 */
async function move_workflow_members(action) {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  await write_room_configuration("room-workflow", { room_id, token, action });
  notify("info", action === "away" ? t('工作流已结束，它带来的成员已离开；打 / 选它可请回原成员') : t('工作流成员已请回，接着原来的会话工作'));
  await refresh_room();
  await reload_room_models();
}

/**
 * Reload the room's workflow after it was edited in the library: cards added since it was enabled join as members,
 * ones that left come back, and members of dropped cards stay as ordinary members.
 */
async function sync_room_workflow() {
  const room_id = state.room.id;
  const token = localStorage.getItem(`discuss-access:${room_id}`) || "";
  await write_room_configuration("room-workflow", { room_id, token, action: "sync" });
  notify("info", t('工作流已刷新，成员按最新卡片补齐'));
  await refresh_room();
  await reload_room_models();
}

/** Choose whether the new discussion's host writes named follow-ups for each expert between rounds. */
function write_named_followup(value) {
  state.named_followup = Boolean(value);
  write_form_preferences();
}

// The server's default round limit; a new room sends its own only when the form changed it.
const DEFAULT_CHAIN_ROUNDS = 10;
state.create_chain_rounds = DEFAULT_CHAIN_ROUNDS;

/** Change the new room's round limit; it is saved right after the room is created. */
function write_create_chain_rounds(value) {
  state.create_chain_rounds = value;
  write_form_preferences();
}

/** Choose whether a new room opens a discussion right away; the room itself is always the same collaboration room. */
function write_create_discussion(value) {
  state.create_discussion = Boolean(value);
  if (state.create_discussion) state.create_goal = null;
  write_form_preferences();
}

/** Turn the new room's goal on (with a patch of its fields) or off; a goal and a discussion exclude each other. */
function write_create_goal(patch) {
  const template = room_template_view().templates.find(item => item.id === active_room_template_id);
  state.create_goal = patch === null ? null : { objective: "", max_continues: template?.goal_max_continues ?? 0,
    max_minutes: template?.goal_max_minutes ?? 0, idle_seconds: template?.goal_idle_seconds ?? GOAL_IDLE_SECONDS, ...(state.create_goal || {}), ...patch };
  if (state.create_goal) state.create_discussion = false;
  write_form_preferences();
}

/** Change the smart scheduling draft; a new provider starts from its preset model and any key saved for its root. */
function write_scheduler(field, value) {
  const scheduler = state.launch.scheduler;
  mark_launch_changed();
  scheduler[field] = value;
  if (field === "provider" || (field === "enabled" && value && !scheduler.provider)) {
    scheduler.provider ||= Object.keys(state.launch.scheduler_providers || {})[0] || "";
    const preset = state.launch.scheduler_providers?.[scheduler.provider];
    scheduler.model = preset?.models[0] || "";
    scheduler.api_key_ref = preset ? state.launch.api_keys?.[preset.base_url] || "" : "";
  }
  write_form_preferences();
}

/** Ask the local service to send the decision model one tiny question; throws its reason on failure. */
async function check_scheduler(scheduler = state.launch.scheduler) {
  const { provider, model, api_key_ref } = scheduler;
  await local_launch_request("scheduler-check", { provider, model, api_key_ref });
}

/** Save a scheduling provider's key (the draft's by default) to the local private store, under its official root; returns its reference. */
async function save_scheduler_api_key(api_key, provider = state.launch.scheduler.provider) {
  const scheduler = state.launch.scheduler;
  const base_url = state.launch.scheduler_providers?.[provider]?.base_url;
  if (!base_url) throw new Error(t('请先选择智能调度供应商'));
  const result = await local_launch_request("api-key", { base_url, api_key });
  state.launch.api_keys = { ...state.launch.api_keys, [base_url]: result.api_key_ref };
  if (state.launch.scheduler === scheduler && state.launch.scheduler_providers[scheduler.provider]?.base_url === base_url) scheduler.api_key_ref = result.api_key_ref;
  publish_view();
  return result.api_key_ref;
}

/** Save the DeepSeek API key API members search with; every room on this computer shares it. */
async function save_search_api_key(api_key) {
  const base_url = "https://api.deepseek.com/v1";
  const result = await local_launch_request("api-key", { base_url, api_key });
  state.launch.api_keys = { ...state.launch.api_keys, [base_url]: result.api_key_ref };
  publish_view();
}

/** Describe effective placement and binding from the same explicit draft sent to the launcher. */
function launch_summary(name) {
  const profile = state.launch.profiles[name] || {};
  if (profile.adapter === "api") {
    const directory = profile.cwd || state.launch.workspace.cwd;
    return { client: `API · ${profile.model || t('待选择模型')}`, session: t('按房间记录接续'), cwd: display_path(directory) || t('未指定，只读写房间消息'),
      project: t('房间上下文'), access: !directory ? t('无项目目录') : launch_access(name) === "full" ? t('项目{value1}', { value1: ACCESS_LABELS.full }) : t('项目{value1}（文件工具，无命令行）', { value1: ACCESS_LABELS[launch_access(name)] || t('只读') }) };
  }
  if (!profile.adapter) return { client: t('尚未选择客户端'), session: t('尚未配置'),
    cwd: t('选择客户端后确定'), project: t('选择客户端后确定') };
  const cli_directory = ["codex_cli", "claude", "antigravity_cli"].includes(profile.adapter);
  const project_name = profile.project_name || state.launch.workspace.discussion_project;
  const project_id = profile.project_id;
  const metadata_only = ["codex_cli", "claude"].includes(profile.adapter);
  const fixed_project = profile.session_id && !metadata_only;
  const project = fixed_project ? t('沿用指定会话的项目') : metadata_only
    ? (project_name ? t('{value1}（任务说明，不切换软件项目）', { value1: project_name }) : t('不指定项目，按工作目录执行'))
    : profile.adapter === "codex" ? [project_name, project_id ? `ID: ${project_id}` : ""].filter(Boolean).join(" · ") || t('无项目聊天')
      : project_id || project_name || t('软件默认项目');
  const directory = profile.cwd || state.launch.workspace.cwd;
  const access = !cli_directory ? t('按 App 权限') : !directory ? t('无项目目录')
    : t('项目{value1}', { value1: ACCESS_LABELS[launch_access(name)] || t('只读') });
  const label = LAUNCH_CLIENTS[name]?.find(item => item.value === profile.adapter)?.label || t('尚未选择客户端');
  const choice = [profile.model, profile.effort && t('{value1} 档', { value1: profile.effort }), service_tier_label(profile.service_tier)].filter(Boolean).join(" · ");
  return { client: cli_directory && choice ? `${label} · ${choice}` : label,
    session: profile.session_id ? t('复用指定会话') : t('新建会话'),
    cwd: !cli_directory && profile.session_id ? t('沿用指定会话的目录')
      : display_path(directory) || (cli_directory ? t('本次讨论的私有目录') : t('由 App 项目确定')), project, access };
}


/** Only native CLI adapters and API members expose a project read/write choice in this page. */
function launch_can_set_access(name, launch = state.launch) {
  return ACCESS_CLIENTS.includes(launch.profiles[name]?.adapter);
}

function launch_access(name) {
  return state.launch.profiles[name]?.project_access || state.launch.workspace.project_access || "read";
}

/** Why only 全放开 can be chosen for this software here, or '' when every level it supports is open. */
function full_only_hint(adapter) {
  return state.launch.full_access_only?.includes(adapter) ? t('托管账号的后台环境无法启用这个软件的沙箱，只能使用全放开') : "";
}

/** Classic select options; an empty value inherits the launch-wide setting. */
const ACCESS_LABELS = { read: t('只读'), write: t('可写'), auto: t('自动'), full: t('全放开') };

// Mirrors access_options in runner/expert_prompts.mjs; agy and API show 自动 disabled, and the shared setting stays 只读 / 可写.
function access_options(value = "", inherit = "", adapter = "") {
  const levels = !inherit ? [["read", t('只读')], ["write", t('可写')]] : [["read", t('只读')], ["write", t('可写')], ["auto", t('自动')], ["full", t('全放开')]];
  const options = [...(inherit ? [["", inherit]] : []), ...levels];
  const disabled = key => key === "auto" && ["antigravity_cli", "api"].includes(adapter);
  return options.map(([key, label]) => `<option value="${key}" ${(value || (inherit ? "" : "read")) === key ? "selected" : ""}${disabled(key) ? " disabled" : ""}>${label}</option>`).join("");
}

/** Refresh classic readbacks without replacing the input currently being edited. */
function render_launch_summaries() {
  document.querySelectorAll("[data-launch-summary]").forEach(node => {
    const name = node.dataset.launchSummary;
    if (!LAUNCH_CLIENTS[name]) return;
    const summary = launch_summary(name);
    node.textContent = t('{value1} · 工作目录：{value2}（{value3}） · 项目：{value4}', { value1: summary.session, value2: summary.cwd, value3: summary.access, value4: summary.project });
  });
}

/** Consume only the successful launch's transient fields, preserving edits made while waiting. */
function clear_launch_overrides(draft) {
  mark_launch_changed();
  for (const [name, profile] of Object.entries(draft.participants)) {
    for (const field of ["session_id", "project_access"]) {
      if (state.launch.profiles[name]?.[field] === profile[field]) delete state.launch.profiles[name]?.[field];
    }
  }
  for (const field of ["cwd", "local_project", "discussion_project", "project_access"]) {
    if (state.launch.workspace[field] === draft[field]) delete state.launch.workspace[field];
  }
  if (JSON.stringify(state.launch.workspace.extra_directories) === JSON.stringify(draft.extra_directories)) delete state.launch.workspace.extra_directories;
  render_launch_settings();
  publish_view();
}

/** Browse for a folder on the computer running the local service; resolves to "" when cancelled. */
async function browse_local_directory() {
  return (await local_launch_request("pick-directory", {})).path || "";
}

/** List one page of folders another device may choose on the paired computer: the saved projects, or folders inside them. */
async function list_remote_directories(path = "", offset = 0) {
  return local_launch_request("browse-directory", { path, offset });
}

/** Let the user browse for the project folder on the computer running the local service. */
async function pick_launch_directory() {
  try {
    const path = await browse_local_directory();
    if (path) write_launch_field("workspace", "cwd", path);
  } catch (error) { notify("error", error.message); }
  publish_view();
}

/** Replace the named project directories kept on the computer running the local service. */
async function save_launch_projects(projects) {
  const result = await local_launch_request("projects", { projects });
  state.launch.projects = result.projects;
  publish_view();
}

/** Create a project folder for an account whose projects all sit in its own folder; returns the new project. */
/** A path on the computer as pages show it: the user's own folder is written `~`, so the account name stays off the page. */
function display_path(path) {
  const text = String(path || ""), home = String(state.launch.user_home || "").replace(/[\\/]+$/, "");
  const rest = text.slice(home.length);
  return home && text.toLowerCase().startsWith(home.toLowerCase()) && (!rest || /^[\\/]/.test(rest)) ? `~${rest}` : text;
}

async function create_launch_project(name) {
  const result = await local_launch_request("projects", { create: name });
  state.launch.projects = result.projects;
  publish_view();
  return result.created;
}

/** Take projects off an ordinary account's list; their folders and files stay on the computer. */
async function remove_launch_projects(ids) {
  const result = await local_launch_request("projects", { remove: ids });
  state.launch.projects = result.projects;
  publish_view();
}

/** Save machine defaults without per-discussion session IDs or project write access. */
async function save_launch_defaults() {
  // Defaults are per platform; an extra instance's model and effort apply to its own discussion only.
  const participants = Object.fromEntries(Object.entries(launch_options().participants).filter(([name]) => platform_of(name) === name).map(([name, profile]) => {
    const { session_id, project_access, ...defaults } = profile;
    return [name, defaults];
  }));
  try {
    await local_launch_request("settings", { participants });
    state.launch.saved_profiles = { ...state.launch.saved_profiles, ...JSON.parse(JSON.stringify(participants)) };
    notify("info", t('已保存本机软件配置，后续讨论可复用'));
  } catch (error) { notify("error", error.message); }
  render_launch_settings();
  publish_view();
}

/** Load the selected paused room's original connection paths after proving browser ownership. */
async function load_room_configuration() {
  const room_id = state.room.id;
  try {
    const token = localStorage.getItem(`discuss-access:${room_id}`);
    if (!token) throw new Error(t('此浏览器缺少房间凭据，请使用原浏览器或原接入配置'));
    const result = await local_launch_request('room-config', { room_id, token });
    if (state.room?.id === room_id) state.launch.repair = result;
  } catch (error) { if (state.room?.id === room_id) notify("error", error.message); }
  publish_view();
}

/** Edit only the connection field displayed for this room, separately from machine defaults. */
function write_room_connection(name, value) {
  const repair = state.launch.repair;
  if (repair?.room_id !== state.room?.id || !repair.participants[name]) return;
  const profile = repair.participants[name];
  profile[profile.adapter === 'antigravity' ? 'ipc_directory' : 'executable'] = value;
  publish_view();
}

/** Change Codex's entrypoint in this room's draft, retaining its private session binding. */
function write_room_adapter(name, value) {
  const repair = state.launch.repair;
  const profile = repair?.participants[name];
  if (repair?.room_id !== state.room?.id || !['codex', 'codex_cli'].includes(profile?.adapter)
    || !['codex', 'codex_cli'].includes(value)) return;
  profile.adapter = value;
  publish_view();
}

/** Save a version-checked connection change without automatically restarting the discussion. */
async function save_room_configuration() {
  const repair = state.launch.repair;
  if (repair?.room_id !== state.room?.id) return;
  const participants = Object.fromEntries(Object.entries(repair.participants).map(([name, profile]) => {
    const field = profile.adapter === 'antigravity' ? 'ipc_directory' : 'executable';
    return [name, { [field]: profile[field], ...(['codex', 'codex_cli'].includes(profile.adapter) ? { adapter: profile.adapter } : {}) }];
  }));
  try {
    const token = localStorage.getItem(`discuss-access:${repair.room_id}`);
    if (!token) throw new Error(t('此浏览器缺少房间凭据，请重新核对'));
    const result = await local_launch_request('room-config', { room_id: repair.room_id, token,
      version: repair.version, runtime_revision: repair.runtime_revision, participants });
    if (state.room?.id === repair.room_id) {
      state.launch.repair = result;
      notify('info', result.applied ? t('本场接入设置已保存，服务已采用；可在进度看板重启并核对实际发言。')
        : t('本场接入设置已保存；服务尚未确认采用，请先核对本机服务再重启。'));
      await refresh_room();
    }
  } catch (error) { if (state.room?.id === repair.room_id) notify("error", error.message); }
  publish_view();
}

/** Render the same local setup controls in the classic theme. */
/** Keep the classic form on the same read-only catalog contract as the role cards. */
function render_launch_model_fields(name) {
  const catalog = launch_model_state(name), profile = state.launch.profiles[name] || {};
  if (!catalog.supported) return "";
  const models = catalog.items.map(item => `<option value="${escape_html(item.value)}" ${item.value === (profile.model || "__default__") ? "selected" : ""} ${item.disabled ? "disabled" : ""}>${escape_html(item.label)}</option>`).join("");
  const efforts = [{ label: t('默认强度'), value: "" }, ...(catalog.efforts || []).map(value => ({ label: value, value }))];
  const strength = catalog.efforts?.length ? `<label>${escape_html(t("思考强度"))}<select data-launch-name="${name}" data-launch-field="effort">${efforts.map(item => `<option value="${item.value}" ${item.value === (profile.effort || "") ? "selected" : ""}>${item.label}</option>`).join("")}</select></label>` : "";
  return `<label>${escape_html(t("模型"))}<select data-launch-name="${name}" data-launch-field="model">${models}</select></label><p class="local-note">${escape_html(catalog.loading ? t('正在读取软件模型列表…') : catalog.error || catalog.source)}</p>${strength}`;
}

function render_launch_settings() {
  for (const id of ["local-launch-settings", "new-local-launch-settings"]) {
    const container = element(id);
    if (!container) continue;
    container.hidden = !state.launch.available;
    container.parentElement.hidden = false;
    container.innerHTML = Object.entries(LAUNCH_CLIENTS).map(([name, clients]) => {
      const profile = state.launch.profiles[name] || {};
      const fields = profile.adapter === "antigravity" ? [["ipc_directory", t('Sidecar IPC 目录')]]
        : [["executable", t('原生可执行文件路径')]];
      if (profile.adapter === "codex") fields.push(["source_thread_id", t('来源聊天 ID（新建会话时使用）')]);
      fields.push(["session_id", t('复用会话 ID（仅本次，可选）')], ["cwd", t('此 AI 的工作目录（可选）')], ["project_name", t('此 AI 的项目（可选）')]);
      if (["codex", "antigravity", "antigravity_cli"].includes(profile.adapter)) fields.push(["project_id", t('软件中的项目 ID（可选）')]);
      const summary = launch_summary(name);
      const permission = launch_can_set_access(name) ? `<label>${escape_html(t("此 AI 的项目文件"))}<select data-launch-name="${name}" data-launch-field="project_access">${access_options(profile.project_access, t('沿用本次设置'), profile.adapter)}</select></label>` : "";
      return `<fieldset><legend>${name}</legend><p class="local-note" data-launch-summary="${name}">${escape_html(t("{session} · 工作目录：{cwd}（{access}） · 项目：{project}", { session: summary.session, cwd: summary.cwd, access: summary.access, project: summary.project }))}</p><label>${escape_html(t("执行客户端"))}<select data-launch-name="${name}" data-launch-field="adapter"><option value="">${escape_html(t("选择 CLI / App"))}</option>${clients.map(client => `<option value="${client.value}" ${profile.adapter === client.value ? "selected" : ""}>${client.label}</option>`).join("")}</select></label>${render_launch_model_fields(name)}${fields.map(([field, label]) => `<label>${label}<textarea rows="1" data-launch-name="${name}" data-launch-field="${field}">${escape_html(Array.isArray(profile[field]) ? profile[field].join("\n") : profile[field] || "")}</textarea></label>`).join("")}${permission}</fieldset>`;
    }).join("") + (Object.keys(state.launch.profiles).some(name => launch_can_set_access(name)) ? `<label>${escape_html(t("本次 CLI 项目文件"))}<select data-launch-name="workspace" data-launch-field="project_access">${access_options(state.launch.workspace.project_access)}</select></label>` : "")
      + `<label>${escape_html(t("本次工作目录（可选）"))}<input data-launch-name="workspace" data-launch-field="cwd" value="${escape_html(state.launch.workspace.cwd || "")}"></label><label>${escape_html(t("本次 AI 项目（可选）"))}<input data-launch-name="workspace" data-launch-field="discussion_project" value="${escape_html(state.launch.workspace.discussion_project || "")}"></label>`;
  }
  for (const id of ["local-launch-notice", "new-local-launch-notice"]) {
    if (element(id)) element(id).textContent = [state.launch.error,
      !state.launch.available && state.launch.connect_command ? t('在这台电脑运行 {value1}，使用命令打开的网页完成连接。', { value1: state.launch.connect_command }) : ""].filter(Boolean).join(" ");
  }
  for (const id of ["local-launch-save", "new-local-launch-save"]) if (element(id)) element(id).disabled = !state.launch.available;
}

/** Persist a manually edited summary with the snapshot it was based on. */
async function save_context(event) {
  event.preventDefault();
  const room_id = state.room.id, version = state.context_edit_version;
  await request_json(`/api/rooms/${room_id}/state`, { actor: "用户", text: element("state-input").value, brief: element("brief-input").value, until: state.snapshot_id });
  if (state.room?.id === room_id) {
    if (version === state.context_edit_version) state.context_dirty = false;
    await refresh_room();
  }
  show_toast(t('讨论状态已保存，原始记录保持不变'));
}

/** Copy a participation entrypoint without bundling any discussion context. */
async function copy_context() {
  const members = access_snapshot().members;
  if (members.length === 1) return copy_member_join(members[0].name);
  select_tab("overview");
  show_toast(t('请在接入页选择具体成员的「参与说明」'));
}

/** Copy a bounded background startup contract without starting any external task. */
async function copy_background() {
  return copy_context();
}

/** Read the session revision and bind the write to that session and room. */
async function discussion_control(room_id, action, expected_session_id = null, payload = {}) {
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  const path = `/api/rooms/${room_id}/discussion`;
  const current = await request_json(path);
  if (expected_session_id !== null && current.session?.id !== expected_session_id) {
    throw new Error(t('讨论会话已变化，请刷新后重试'));
  }
  return request_json(path, { ...payload, action, revision: current.revision });
}

/** Pause the current discussion session. */
async function pause_discussion() {
  const room_id = state.room.id, session_id = state.room.session?.id;
  if (!session_id || state.room.session.status !== "active") throw new Error(t('当前没有可暂停的讨论'));
  await discussion_control(room_id, "pause", session_id);
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('讨论已暂停'));
}

/** Resume the paused session after reading its current revision. */
async function restart_discussion() {
  const room_id = state.room.id, session_id = state.room.session?.id;
  if (!session_id || state.room.session.status !== "paused") throw new Error(t('讨论会话已变化，请刷新后重试'));
  await discussion_control(room_id, "resume", session_id);
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('讨论已继续，由主持人检查队列并推进'));
}

/** Skip the selected assignment: the user posts a "skipped" answer for the expert, so the plan moves on to the next one like after any answer. */
async function skip_turn() {
  const room = state.room;
  const turn = room.current_turn;
  const room_id = room.id, session_id = room.session?.id;
  if (!session_id || !turn?.id || !["open", "pending"].includes(turn.status)) throw new Error(t('当前没有可跳过的发言安排，请刷新后核对'));
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  await request_json(`/api/rooms/${room_id}/turns/${turn.id}`, { actor: "用户", status: "cancelled" });
  if (state.room?.id !== room_id || state.room.session?.id !== session_id) return;
  await refresh_room();
  show_toast(t('已跳过本次发言'));
}

/** Turn this free room into a discussion within the given limits and start the run; the local service takes it over at its next check. */
async function start_room_discussion({ goal, max_rounds, max_minutes, named_followup = false }) {
  const room_id = state.room.id, path = `/api/rooms/${room_id}`;
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  const current = await request_json(`${path}/discussion`);
  if (state.room?.id !== room_id) return;
  await request_json(`${path}/discussion`, { action: "start", revision: current.revision,
    ...(goal ? { goal } : {}), limits: { max_rounds, max_minutes }, named_followup });
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('讨论已开启，由主持人推进；需本机接入程序保持运行'));
}

/** Open a goal from the page with the revision just read; the host is woken right away to start on it. */
async function start_room_goal({ objective, max_continues = 0, max_minutes = 0, idle_seconds = GOAL_IDLE_SECONDS }) {
  const room_id = state.room.id, path = `/api/rooms/${room_id}/goal`;
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  const current = await request_json(path);
  if (state.room?.id !== room_id) return;
  await request_json(path, { action: "start", revision: current.revision, objective, max_continues, max_minutes, idle_seconds });
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('Goal 已开启，主持人会持续推进；需本机接入程序保持运行'));
}

/** Change the open goal's objective or budgets. */
async function update_room_goal({ objective, max_continues = 0, max_minutes = 0, idle_seconds = GOAL_IDLE_SECONDS }) {
  const room_id = state.room.id;
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  await request_json(`/api/rooms/${room_id}/goal`, { action: "update", objective, max_continues, max_minutes, idle_seconds });
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('Goal 已更新'));
}

/** Pause, resume or end the open goal; only the owner controls it. */
async function goal_control(action) {
  const room_id = state.room.id;
  if (!has_room_control(room_id)) throw new Error(MANAGEMENT_LOGIN_HINT);
  await request_json(`/api/rooms/${room_id}/goal`, { action });
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast({ pause: t('Goal 已暂停，房间空闲时不再唤醒主持人'), resume: t('Goal 已继续'), clear: t('Goal 已结束，记录保留') }[action]);
}

/** Conclude the discussion and go on as a free room; every message and the conclusion stay. */
async function end_room_discussion() {
  const room_id = state.room.id, session_id = state.room.session?.id;
  if (!session_id) throw new Error(t('当前没有进行中的讨论'));
  await discussion_control(room_id, "end", session_id);
  if (state.room?.id !== room_id) return;
  await refresh_room();
  show_toast(t('讨论已结束，历史记录保留'));
}

/** Download JSON through a temporary object URL without exposing its contents in the page. */
function download_private_json(config, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(config, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Give one writable member only its own room-scoped credential. */
function download_member_access(name) {
  const room = state.room, access = access_snapshot();
  const member = access.members.find(item => item.name === name);
  if (!access.can_manage || !member?.available) throw new Error(t('当前浏览器没有此成员可下载的私有配置'));
  download_private_json({ site: room_site(), room: room.id, member: name, token: member_credentials(room.id)[name].token }, `member-${room.id}-${name}.json`);
  notify("info", t('已下载 {value1} 的私有配置', { value1: name }));
}

/** Copy the same room-scoped credential as one line of text for an agent that cannot take a file. */
async function copy_member_access_text(name) {
  const room = state.room, access = access_snapshot();
  const member = access.members.find(item => item.name === name);
  if (!access.can_manage || !member?.available) throw new Error(t('当前浏览器没有此成员可复制的凭证'));
  await copy_text(JSON.stringify({ site: room_site(), room: room.id, member: name, token: member_credentials(room.id)[name].token }));
  notify("info", t('已复制 {value1} 的凭证文本（含 token）', { value1: name }));
}

/** Copy a member-specific entry instruction; only the launch variant carries the credential, never conversation context. */
async function copy_member_join(name, with_credential = false) {
  const room = state.room, access = access_snapshot();
  const member = access.members.find(item => item.name === name);
  if (!access.can_manage || !member) throw new Error(t("请使用房主浏览器选择本房间成员"));
  if (with_credential && (member.access !== "manual" || !member.available)) throw new Error(t("当前浏览器没有此成员可复制的凭证"));
  const skills = `请调用 discuss-participant${room.host === name ? " 和 discuss-host" : ""}。`;
  let instruction;
  if (member.access === "runner") instruction = `${skills}等待本机程序交付有效任务，按 task 中的 access_file 和 execution 凭据操作；房间请求的回答必须绑定本次有效 execution_id。不要另建定时任务；只处理本次有效执行，失效或撤销后停止提交。下载的持久成员私有文件不能替代自动执行凭据。`;
  // The credential names the site and member, so the CLI fills them in; the room stays so a credential for another room is refused.
  else if (with_credential) instruction = `${skills}凭证文本在下方：每条 codiscuss 命令（包括第一条）都在同一命令内把它原样设为环境变量 DISCUSS_ACCESS（不回显），不用 --access-file；站点和身份由凭证补齐，命令里不必写。先执行 codiscuss room view ${room.id}，随后立即执行一次 codiscuss member register ${room.id} 完成注册（会话 ID 由程序自动附带，不要自己填写）。模型与思考强度在原软件中设置。${MANUAL_TRIGGER_INSTRUCTION}`;
  else instruction = `${skills}使用属于你的私有文件 member-${room.id}-${name}.json，由用户提供它在本机的实际完整路径；每条 codiscuss 命令都带 --access-file "实际完整路径"，站点和身份由该文件补齐，命令里不必写。先执行 codiscuss room view ${room.id}，随后立即执行一次 codiscuss member register ${room.id} 完成注册（会话 ID 由程序自动附带，不要自己填写）。不要读取或公开文件中的 token；若用户给的是凭证文本而非文件，把它设为环境变量 DISCUSS_ACCESS（不要回显）并省略 --access-file。模型与思考强度在原软件中设置。${MANUAL_TRIGGER_INSTRUCTION}`;
  const credential = with_credential ? `
凭证文本（含 token，仅限你使用）：${JSON.stringify({ site: room_site(), room: room.id, member: name, token: member_credentials(room.id)[name].token })}` : "";
  await copy_text(`请以 ${name} 身份参与房间。
${instruction}${credential}`);
  if (state.room?.id === room.id) notify("info", with_credential ? t("已复制 {name} 的启动指令（含 token）", { name }) : t("已复制 {name} 的参与说明", { name }));
}


/** Supply participation defaults for a new topic. */
function default_experts() { return {}; }

/** Preserve dynamic instance names in the hidden select that backs the visible host controls. */
function render_host_options(id, names, selected) {
  const control = element(id);
  control.innerHTML = ["用户", ...names].map(name => `<option value="${escape_html(name)}">${escape_html(display_name(name))}</option>`).join("");
  control.value = selected;
}

/** Owner stop for a free room: void the member's live execution and queued requests. */
async function interrupt_member(member_id) {
  return change_member({ member_id, action: "interrupt" });
}

/** The member's running executions, read before a stop voids them. */
function live_executions_of(member_id) {
  const member = (state.room?.free?.members || []).find(item => item.id === member_id);
  return (state.room?.free?.executions || []).filter(item => item.member === member?.name && ["dispatched", "started"].includes(item.status));
}

/** A stop the runner cannot carry out (a window or App) says at once where to stop it by hand. */
function warn_unstoppable(live) {
  if (live.some(item => item.capabilities?.stoppable === false)) notify("warning", stop_summary(live));
}

/**
 * How a voided execution's stop really went, from what the runner's adapter reported for it (`capabilities`): stopped
 * once the runner ended its software, stopping until it says so, and only voided where it cannot stop the software (a
 * window or App) or never reported (an older runner). See `.dev/docs/Design_适配能力.md`.
 */
function stop_label(execution) {
  if (execution.stop_result === "stopped") return t('已停止');
  if (execution.stop_result === "unconfirmed") return t('停止未确认');
  if (execution.stop_result === "unstoppable") return t('已作废');
  if (!execution.capabilities?.stoppable) return t('已作废');
  return t('正在停止');
}

/** What stopping some executions really did: who is stopping, who may keep generating, and whose software never said. */
function stop_summary(executions) {
  const names = items => [...new Set(items.map(item => display_name(item.member)))].join("、");
  const stopping = executions.filter(item => item.capabilities?.stoppable === true);
  const unstoppable = executions.filter(item => item.capabilities?.stoppable === false);
  const unknown = executions.filter(item => !item.capabilities);
  return [stopping.length ? t('正在停止 {value1}', { value1: names(stopping) }) : "",
    unstoppable.length ? t('{value1} 在自己的窗口或 App 里，本机停不了，仍会继续生成；要立即中断，请到它的窗口或 App 里手动停止', { value1: names(unstoppable) }) : "",
    unknown.length ? t('{value1} 的本次工作已作废', { value1: names(unknown) }) : ""].filter(Boolean).join("；");
}

/** Stop the whole free room: running work and everything still owed end; a new message starts again. */
/** The owner turns off the host's timed check-in shown on the free board. */
async function stop_host_checkin() {
  const room_id = state.room.id;
  await request_json(`/api/rooms/${room_id}/host-checkin`, { off: true });
  if (state.room?.id === room_id) await refresh_room();
}

async function stop_room() {
  const room_id = state.room.id;
  const live = (state.room.free?.executions || []).filter(item => ["dispatched", "started"].includes(item.status));
  await request_json(`/api/rooms/${room_id}/stop`, {});
  // Quiet when everything is stopping; a window or App that keeps generating is said at once.
  if (live.some(item => !item.capabilities?.stoppable)) notify("warning", stop_summary(live));
  if (state.room?.id === room_id) await refresh_room();
}

/**
 * Add the owner's interjection to one running execution; the runner passes it to the member's software at its next
 * check. A retry with the same submission_id is the same interjection.
 */
async function interject_execution(execution_id, text, submission_id) {
  const room_id = state.room.id;
  const result = await request_json(`/api/rooms/${room_id}/executions/${execution_id}`, { action: "interject", text, submission_id });
  if (state.room?.id === room_id) await refresh_room();
  return result.interjection;
}

/** Let the room proceed without stopping this execution. */
async function detach_execution({ room_id, execution_id }) {
  await request_json(`/api/rooms/${room_id}/executions/${execution_id}`, { action: "detach" });
  if (state.room?.id === room_id) await refresh_room().catch(() => {});
}

/** Answer a manual member's waiting retry: deliver now, or stop so the runner fails the execution. */
async function retry_delivery({ execution_id, action }) {
  const room_id = state.room.id;
  await request_json(`/api/rooms/${room_id}/executions/${execution_id}`, { action });
  if (state.room?.id === room_id) await refresh_room();
}

/** Take back the user's message, its text returning to an empty input for editing; once members started on it, see `stop_and_rewind`. */
async function retract_message(message_id) {
  const room_id = state.room.id;
  const message = state.messages.find(item => item.id === message_id);
  let result;
  try { result = await request_json(`/api/rooms/${room_id}/messages/${message_id}/retract`, {}); }
  catch (error) {
    if (error.status !== 409) throw error;
    result = await stop_and_rewind(room_id, message_id, error);
  }
  if (state.room?.id !== room_id) return;
  await refresh_room();
  if (state.room?.id !== room_id || element("message-input").value.trim() || state.attachment_drafts.length) return;
  await restore_taken_back(room_id, message, result.text);
}

/**
 * The files of a message that can come back into the composer: an object storage file is not read back whole (it may
 * be gigabytes, and its bytes are not on the site), so it is left out and the sender is told to add it again.
 */
function local_attachments(files) {
  const limit = (state.attachment_limit_mib || 50) * 1024 * 1024;
  const kept = files.filter(file => file.storage !== "object" && !file.cleared_at && Number(file.size) <= RELAY_CACHE_LIMIT
    && (can_open_local() || Number(file.size) <= limit || goes_to_object_storage(file)));
  if (kept.length < files.length) notify("warning", t('大附件未带回，需要重新添加'));
  return kept;
}

/**
 * A sent message's files and reply as composer drafts, for sending it again. The site keeps the files with the old
 * message, so they are read from it and become new drafts that upload again. Identify their labels in the original text,
 * so a label deleted in an edit still marks a draft to omit, not a legacy file that never had a label.
 */
async function message_draft_parts(room_id, message) {
  const files = await Promise.all(local_attachments(message?.attachments || []).map(async (file) => {
    const bytes = await read_room_file(`/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(file.id)}/content`);
    return { number: file.number, file: new File([bytes], file.file_name, { type: file.content_type || "" }) };
  }));
  const drafts = files.map(({ number, file }) => {
    const draft = measure_draft_image({ id: new_submission_id(), file, preview_url: /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : "", uploaded: null, actor: null });
    draft.placeholder = [`[图片 #${number}]`, `[文件 #${number}]`].find(placeholder => message.text.includes(placeholder));
    return draft;
  });
  let reply = null;
  if (message?.reply_to) {
    const quoted = state.messages.find(item => item.id === message.reply_to)
      || await request_json(`/api/rooms/${room_id}/messages/${message.reply_to}`).catch((error) => { release_files(drafts); throw error; });
    reply = { id: quoted.id, label: t('正在回复 #{value1} · {value2}', { value1: quoted.id, value2: display_name(quoted.author) }) };
  }
  return { drafts, reply };
}

/** Fill the composer with drafts from `message_draft_parts`; the files then take the room's current numbers. */
function fill_composer_parts(text, { drafts, reply }) {
  const start = attachment_base();
  const rebased = rebase_attachment_text(text, drafts, start);
  drafts.forEach((item, index) => { if (item.placeholder) item.placeholder = draft_placeholder(item, index + 1, start); });
  fill_composer(rebased, drafts, reply);
  preupload_drafts(visible_attachment_drafts(rebased, drafts));
  publish_view();
}

/** Put a taken-back message in the empty composer as it was sent: its text, its files and the message it replied to. */
async function restore_taken_back(room_id, message, text) {
  let parts = { drafts: [], reply: null };
  try { parts = await message_draft_parts(room_id, message); }
  catch (error) { notify("warning", t('撤回的消息里有附件或引用未能放回输入框：{value1}', { value1: error.message })); }
  if (state.room?.id !== room_id || element("message-input").value.trim() || state.attachment_drafts.length) { release_files(parts.drafts); return; }
  // A reply the owner already picked meanwhile stays.
  if (state.reply_to) parts.reply = { id: state.reply_to, label: element("reply-label").textContent };
  // The composer turns the excerpts written out after the text back into cards (ChannelDiscussion `composer_restored`).
  state.composer_restored++;
  fill_composer_parts(text, parts);
}

/**
 * Take back the latest message members already started on, like interrupting a turn: stop that work and rewind to just
 * before the message, cutting their sessions. Reads the rewind plan itself and sends its revision; anything wider (a later
 * message, or running work on other messages) is refused with the site's reason, which points to editing.
 */
async function stop_and_rewind(room_id, message_id, refusal) {
  const [plan, room] = await Promise.all([rewind_plan(message_id), request_json(`/api/rooms/${room_id}`)]);
  const own = new Set(room.free.requests.filter(item => item.message_id === message_id && item.execution_id).map(item => item.execution_id));
  const touched = plan.members.filter(member => member.executions.length);
  if (plan.messages !== 1 || touched.some(member => member.executions.some(id => !own.has(id)))) throw refusal;
  const taken = new Set(touched.flatMap(member => member.executions));
  const live = room.free.executions.filter(item => taken.has(item.id) && ["dispatched", "started"].includes(item.status));
  const text = state.messages.find(message => message.id === message_id)?.text ?? "";
  await request_json(`/api/rooms/${room_id}/rewind`, { message_id, revision: plan.revision });
  const kept = touched.filter(member => member.session === "kept").map(member => display_name(member.name));
  if (live.length) notify("info", t('已撤回；{value1}', { value1: stop_summary(live) })
    + t('{value1}；文件改动不会恢复', { value1: kept.length ? t('；{value1} 的会话未回退，仍记得这条消息', { value1: kept.join("、") }) : "" }));
  return { text };
}

/** Take back the owner's latest message, after a send still in flight is saved; the site refuses once a member started on it. */
async function retract_latest() {
  const room_id = state.room?.id;
  const last = send_queue.findLast(job => job.room_id === room_id);
  if (last) {
    try { await last.done; } catch { return; }
    if (state.room?.id !== room_id) return;
  }
  const latest = () => state.messages.findLast(item => item.author === "用户" && !item.relay_room && !item.withdrawn);
  while (!latest() && await load_earlier_messages({ bulk: true })) {
    if (state.room?.id !== room_id) return;
  }
  if (state.room?.id !== room_id) return;
  const message = latest();
  if (message) await retract_message(message.id);
}

/** What editing a message would take back, with the revision the rewind must carry. */
function rewind_plan(message_id) {
  return request_json(`/api/rooms/${state.room.id}/rewind?message_id=${message_id}`);
}

/** Return the room to just before a message, then send its edited text in its place through the normal composer. */
function notify_file_rewind(result) {
  const { restored, skipped_modified, skipped_untracked } = result.counts;
  if (!skipped_modified && !skipped_untracked) {
    notify("info", restored ? t('已还原 {count} 个文件', { count: restored }) : t('没有文件需要还原'));
    return;
  }
  const paths = result.skipped_modified.slice(0, 5).map(item => item.path).join("、");
  const note = result.skipped_untracked.some(item => item.reason === "restore_unconfirmed")
    ? t('无法确认部分文件的还原结果，请核对项目目录。')
    : result.skipped_untracked.some(item => item.reason === "stop_unconfirmed")
      ? t('无法确认相关执行已停止，未尝试还原文件。') : "";
  const summary = t('已还原 {restored} 个文件，跳过 {files} 个文件和 {runs} 次执行。请手工核对。', { restored, files: skipped_modified, runs: skipped_untracked });
  notify("warning", [summary, paths, note].filter(Boolean).join(" "));
}

/** Follow an accepted restore without holding the edited message or the composer open. */
async function watch_file_rewind(room_id, rewind_id) {
  const path = "/api/rooms/" + room_id + "/rewind/" + rewind_id + "/files";
  let delay = 1500;
  for (;;) {
    try {
      const { restore_result } = await request_json(path, undefined, undefined, undefined, null, { signal: AbortSignal.timeout(10000) });
      if (restore_result) return notify_file_rewind(restore_result);
    } catch (error) {
      if ([400, 401, 403, 404].includes(error.status)) return notify("warning", t('无法读取文件还原结果，请核对项目目录。'));
    }
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 15000);
  }
}

async function rewind_and_send({ message_id, revision, text, restore_files }) {
  if (element("message-input").value.trim() || state.attachment_drafts.length) throw new Error(t('输入框里还有草稿，请先发送或清空后再编辑这条消息'));
  const room_id = state.room.id;
  // The edit keeps the message's files and reply; they are read first, so a failed read leaves the room as it was.
  const parts = await message_draft_parts(room_id, state.messages.find(item => item.id === message_id));
  try {
    const rewind = await request_json(`/api/rooms/${room_id}/rewind`, {
      message_id, revision, ...(typeof restore_files === "boolean" ? { restore_files } : {}),
    });
    if (rewind.restore_files && rewind.execution_ids?.length) void watch_file_rewind(room_id, rewind.rewind_id);
  }
  catch (error) { release_files(parts.drafts); throw error; }
  if (state.room?.id !== room_id) { release_files(parts.drafts); return; }
  fill_composer_parts(text, parts);
  await send_message({ preventDefault() {} });
}

/**
 * Cut a room backup down to a fork at one message: history up to it (without retracted or rewound messages), the records
 * on that history, and a new room identity. Also returns, per member name, the executions the fork leaves out: any that
 * touched a later or withdrawn message, or was still running, so each local session branches before them.
 */
function fork_snapshot(snapshot, message_id, room_id, now = new Date().toISOString()) {
  const tables = snapshot.tables;
  const cutoff_message = tables.messages.find(row => row.id === message_id);
  const cutoff_time = cutoff_message ? Date.parse(cutoff_message.created_at) : Infinity;
  const withdrawn = new Set((tables.message_withdrawals || []).map(row => row.message_id));
  const kept = new Set(tables.messages.filter(row => row.id <= message_id && !withdrawn.has(row.id)).map(row => row.id));
  const on_kept = rows => (rows || []).filter(row => kept.has(row.message_id));
  const names = new Map((tables.room_members || []).map(member => [member.id, member.name]));
  const executions = {};
  for (const request of tables.member_requests || []) {
    const left_out = !kept.has(request.message_id) || (request.answer_id && !kept.has(request.answer_id)) || request.status === "delivering";
    if (request.execution_id && left_out) (executions[names.get(request.member_id)] ||= []).push(request.execution_id);
  }
  const [room] = tables.rooms;
  const covered = until => (until || 0) <= message_id;
  const before_cutoff = timestamp => !timestamp || Number.isNaN(Date.parse(timestamp)) || Date.parse(timestamp) <= cutoff_time;
  const sessions = (tables.discussion_sessions || []).filter(row => (row.started_message_id || 0) <= message_id);
  const session_ids = new Set(sessions.map(row => row.id));
  const source_by_plan = new Map((tables.task_message_sources || []).map(row => [row.session_request_id, row]));
  const candidate_requests = (tables.session_requests || []).filter(row => {
    if (!session_ids.has(row.session_id)) return false;
    const source = source_by_plan.get(row.id);
    if (source) return kept.has(source.message_id);
    return Date.parse(row.created_at) <= cutoff_time;
  });
  const candidate_request_ids = new Set(candidate_requests.map(row => row.id));
  const candidate_sources = (tables.task_message_sources || []).filter(row => session_ids.has(row.session_id)
    && candidate_request_ids.has(row.session_request_id));
  const retained_source_messages = new Set(candidate_sources.map(row => row.message_id));
  for (const source of tables.task_message_sources || []) {
    if (kept.has(source.message_id) && !retained_source_messages.has(source.message_id)) kept.delete(source.message_id);
  }
  const original_member_requests = new Map((tables.member_requests || []).map(row => [row.id, row]));
  const stopped_session_requests = new Set(candidate_requests.filter(row => ["open", "queued"].includes(row.status))
    .map(row => row.member_request_id).filter(Boolean));
  const member_requests = on_kept(tables.member_requests).map(row => row.answer_id && !kept.has(row.answer_id)
    ? { ...row, status: "cancelled", answer_id: null }
    : stopped_session_requests.has(row.id) ? { ...row, status: "cancelled" } : row);
  const kept_member_requests = new Set(member_requests.map(row => row.id));
  const session_requests = candidate_requests.map(row => {
    const original_request = original_member_requests.get(row.member_request_id);
    const answer_after_cutoff = original_request?.answer_id && !kept.has(original_request.answer_id);
    return { ...row, member_request_id: kept_member_requests.has(row.member_request_id) ? row.member_request_id : null,
      status: ["open", "queued"].includes(row.status) || answer_after_cutoff ? "cancelled" : row.status };
  });
  const session_request_ids = new Set(session_requests.map(row => row.id));
  const task_message_sources = candidate_sources.filter(row => kept.has(row.message_id)
    && session_request_ids.has(row.session_request_id)).map(row => ({ ...row,
    cause_message_id: kept.has(row.cause_message_id) ? row.cause_message_id : null,
    cause_request_id: kept_member_requests.has(row.cause_request_id) ? row.cause_request_id : null }));
  const session_tables = Object.fromEntries(["session_state", "session_limits", "session_round_budgets", "session_options", "session_pauses"]
    .map(name => [name, (tables[name] || []).filter(row => session_ids.has(row.session_id))]));
  session_tables.session_state = session_tables.session_state.map(row => ({ ...row,
    read_until: Math.min(row.read_until || 0, message_id), held_since: 0 }));
  session_tables.session_pauses = session_tables.session_pauses.map(row => ({ ...row, paused_at: 0 }));
  const conclusions = (tables.discussion_conclusions || []).filter(row => session_ids.has(row.session_id)
    && before_cutoff(row.concluded_at)).map(row => covered(row.state_until)
    ? row : { ...row, state: "", state_until: 0, brief: "" });
  const truncated_sessions = sessions.map(row => {
    const ended_after_cutoff = !row.ended_message_id || row.ended_message_id > message_id;
    return { ...row, status: "concluded", ended_message_id: ended_after_cutoff ? message_id : row.ended_message_id };
  });
  for (const session of truncated_sessions) {
    if (conclusions.some(row => row.session_id === session.id)) continue;
    const original_session = sessions.find(row => row.id === session.id);
    if (!original_session || !(["active", "paused"].includes(original_session.status) || !original_session.ended_message_id
      || original_session.ended_message_id > message_id)) continue;
    const limit = session_tables.session_limits.find(row => row.session_id === session.id) || {};
    const session_end = session.ended_message_id || message_id;
    const state_until = covered(room.state_until) && room.state_until > session.started_message_id
      && room.state_until <= session_end ? room.state_until : 0;
    const brief = (tables.room_briefs || []).find(row => covered(row.until) && before_cutoff(row.updated_at)
      && row.until > session.started_message_id && row.until <= session_end);
    conclusions.push({ session_id: session.id, room_id: room_id, stop_reason: "forked", max_rounds: limit.max_rounds || 0,
      max_minutes: limit.max_minutes || 0, brief: brief?.text || "", state: state_until ? room.state_text : "",
      state_until, concluded_at: now });
  }
  return { executions, body: { format: snapshot.format, version: snapshot.version, tables: { ...tables,
    rooms: [{ ...room, id: room_id, title: `${room.title}（分支）`, created_at: now,
      ...(covered(room.state_until) ? {} : { state_text: "", state_until: 0 }) }],
    room_directory: (tables.room_directory || []).map(row => ({ ...row, archived: 0 })),
    room_creations: [], room_folder_assignments: [], topic_folders: [], message_withdrawals: [],
    messages: tables.messages.filter(row => kept.has(row.id)),
    message_details: on_kept(tables.message_details), message_summaries: on_kept(tables.message_summaries),
    message_timings: on_kept(tables.message_timings), attachments: on_kept(tables.attachments),
    member_suggestions: on_kept(tables.member_suggestions), member_recommendations: on_kept(tables.member_recommendations),
    // A request answered after the fork point is unanswered in the fork.
    member_requests,
    discussion_sessions: truncated_sessions,
    discussion_conclusions: conclusions,
    session_requests,
    task_message_sources,
    ...session_tables,
    scheduler_decisions: (tables.scheduler_decisions || []).filter(row => !row.after_message_id || kept.has(row.after_message_id)),
    room_briefs: (tables.room_briefs || []).filter(row => covered(row.until) && before_cutoff(row.updated_at)),
    room_members: (tables.room_members || []).map(row => ({ ...row, read_until: Math.min(row.read_until || 0, message_id) })) } } };
}

/** Copy the fork's attachment files from the source room to their new IDs; returns how many could not be copied. */
async function copy_fork_files(source_id, room_id, token, mapping, source_token, files) {
  let missing = 0;
  const sizes = new Map(files.map(file => [file.id, Number(file.size)]));
  for (const [old_id, new_id] of Object.entries(mapping)) {
    const destination = `/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(new_id)}/import`;
    try {
      try {
        let result = await request_json(destination, { source_room: source_id, source_id: old_id }, token, undefined, null, { source_token });
        const deadline = Date.now() + CLOUD_COPY_POLL_LIMIT_MS;
        while (result.status === "running") {
          if (Date.now() >= deadline) throw new Error(t('附件临时中转超时，请重试'));
          await new Promise(resolve => setTimeout(resolve, CLOUD_COPY_POLL_MS));
          result = await request_json(destination, undefined, token);
        }
      } catch (error) {
        const legacy = [415, 501].includes(error.status) ||
          (error.status === 400 && error.message === t('附件内容与备份记录不一致'));
        if (!legacy || !(sizes.get(old_id) <= RELAY_CACHE_LIMIT)) throw error;
        const original = await read_room_file(`/api/rooms/${encodeURIComponent(source_id)}/attachments/${encodeURIComponent(old_id)}/content`);
        await post_room_file(destination, original, token);
      }
    } catch { missing++; }
  }
  return missing;
}

/**
 * Branch the room into a new one at a message, as Codex branches a chat: the new room keeps the history up to it, each
 * local member continues its own session from there, and the members come back with new credentials. The source room
 * and its sessions do not change; files are shared, since both rooms work in the same project directories.
 */
async function fork_room(message_id) {
  const source = state.room;
  if (!has_room_control(source.id)) throw new Error(t('此浏览器缺少房间控制凭据，请使用创建房间的浏览器或登录管理员'));
  // Without the room credential the local service or the relay acts with this browser's administrator authority.
  const source_token = localStorage.getItem(`discuss-access:${source.id}`) || "";
  const snapshot = await request_json(`/api/rooms/${encodeURIComponent(source.id)}/backup`);
  const room_id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const { body, executions } = fork_snapshot(snapshot, message_id, room_id);
  const token = crypto.randomUUID() + crypto.randomUUID();
  const result = await request_json("/api/rooms/import", body, token);
  save_room_credentials({ id: result.id }, token);
  const problems = [];
  const missing = await copy_fork_files(source.id, result.id, token, result.attachments, source_token, body.tables.attachments || []);
  if (missing) problems.push(t('{value1} 个附件未能复制', { value1: missing }));
  if (source.folder_id) await request_json(`/api/rooms/${result.id}/folder`, { actor: "用户", folder_id: source.folder_id })
    .catch(error => problems.push(t('未放入原文件夹：{value1}', { value1: error.message })));
  const local = state.launch.available
    ? await local_launch_request("room-fork", { room_id: result.id, token, source_room_id: source.id, source_token, executions })
      .catch(error => { problems.push(t('成员会话未分叉：{value1}', { value1: error.message })); return null; })
    : (problems.push(t('未连接本机服务，本机成员会话未分叉')), null);
  // The directory learns of the new room before it can be opened.
  await refresh_room();
  await select_room(result.id);
  const registered = new Set((local?.members || []).filter(member => member.status !== "failed").map(member => member.name));
  for (const member of (state.room.free?.members || []).filter(item => item.status === "away")) {
    if (member.access === "external" || (member.access === "runner" && !registered.has(member.name))) continue;
    // The fork's own notice below sums up who continues and who starts anew, so automatic members rejoin silently;
    // a manual member still says it must register again with its new start command.
    try { await change_member({ member_id: member.id, name: member.name, action: "rejoin", quiet: member.access === "runner" }); }
    catch (error) { problems.push(t('{value1} 未能请回：{value2}', { value1: member.name, value2: error.message })); }
  }
  const fresh = (local?.members || []).filter(member => member.status === "fresh").map(member => member.name);
  const failed = (local?.members || []).filter(member => member.status === "failed").map(member => `${member.name}（${member.error}）`);
  if (failed.length) problems.push(t('未分叉、保持离开：{value1}', { value1: failed.join("、") }));
  const done = t('已从 #{value1} 分支出新房间，原房间不变', { value1: message_id });
  // A partial fork says both the result and the problems in one warning instead of a separate notice.
  if (problems.length) notify("warning", t('{value1}，但{value2}', { value1: done, value2: problems.join("；") }));
  else notify("info", `${done}${fresh.length ? t('；{value1} 将以新会话开始', { value1: fresh.join("、") }) : ""}。`);
  publish_view();
}

/** Adopt smart scheduling's recommendation: interrupt the host now, or ask the member once the host is done. */
async function adopt_recommendation({ message_id, mode }) {
  const room_id = state.room.id;
  await request_json(`/api/rooms/${room_id}/recommendations/${message_id}`, { action: "adopt", mode });
  if (state.room?.id === room_id) await refresh_room();
}

/** Rate one smart-scheduling decision; rating null withdraws the verdict. */
async function rate_decision({ decision_id, rating, should_be = "", note = "" }) {
  const room_id = state.room.id;
  await request_json(`/api/rooms/${room_id}/scheduler-decisions/${decision_id}`, { rating, should_be, note });
  if (state.room?.id === room_id) await refresh_room();
}

/**
 * The owner rates one host dispatch; rating null withdraws it. Returns `{message_id, dispatch_feedback}` as saved,
 * which the card keeps itself (the transcript keeps each message as first read).
 */
function rate_dispatch(message_id, { rating, should_be = "", note = "" }) {
  return request_json(`/api/rooms/${state.room.id}/dispatch-feedback/${message_id}`, { rating, should_be, note });
}

/** The owner's rated dispatch as the site retains it now (dispatch, nearby messages, host version), to show or send. */
function load_dispatch_case(message_id) {
  return request_json(`/api/rooms/${state.room.id}/dispatch-feedback/${message_id}`);
}

/** Which software this computer has set up, as `platform:adapter`, for a feedback report; empty when unknown. */
function feedback_software() {
  if (!state.launch.available) return [];
  return Object.entries(state.launch.profiles || {}).filter(([name]) => platform_configured(name))
    .map(([name, profile]) => `${name}:${profile.adapter}`).sort();
}

/**
 * Send one feedback report from this browser to the official share site. Returns `{id}`, and with declared `files` also
 * `{upload_token, files: [{index}]}` for upload_feedback_file; throws the site's refusal.
 */
function send_feedback(report) {
  return share_site_request("POST", "/api/feedback", report);
}

/** Upload one declared feedback file as its raw bytes, reporting `on_progress(share)`; throws the site's refusal. */
function upload_feedback_file(feedback_id, index, file, upload_token, on_progress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", `${SHARE_SITE}/api/feedback/${encodeURIComponent(feedback_id)}/files/${index}`);
    request.setRequestHeader("Authorization", `Bearer ${upload_token}`);
    request.setRequestHeader("Content-Type", file.type);
    request.upload.onprogress = (event) => { if (event.lengthComputable) on_progress(event.loaded / event.total); };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) return resolve();
      let error = "";
      try { error = JSON.parse(request.responseText).error || ""; } catch { /* not JSON */ }
      reject(new Error(error || t('分享站拒绝了这次请求（{status}）', { status: request.status })));
    };
    request.onerror = () => reject(new Error(t('无法连接分享站')));
    request.send(file);
  });
}

/** Read what the decision model was given for one decision (state and questions), for the card's input view. */
async function load_decision_input(decision_id) {
  return request_json(`/api/rooms/${state.room.id}/scheduler-decisions/${decision_id}`);
}

/** One page of the room's smart-scheduling decisions, newest first, older than decision `before` when given. */
function load_decision_page(room_id, before = null) {
  return request_json(`/api/rooms/${room_id}/scheduler-decisions${before ? `?before=${before}` : ""}`);
}

/** Render independently configurable expert modes without changing identity names. */
function render_expert_inputs(container_id, experts) {
  element(container_id).innerHTML = [...new Set([...Object.keys(default_experts()), ...Object.keys(experts).filter(platform_of)])].map((name) =>
    `<label>${name}<select data-expert="${name}" aria-label="${escape_html(t("{name} 参与方式", { name: name }))}"><option value="">${escape_html(t("不参与"))}</option><option value="cli">${escape_html(t("本机唤醒"))}</option><option value="manual">${escape_html(t("手动接入"))}</option></select></label>`).join("");
  element(container_id).querySelectorAll("[data-expert]").forEach((control) => { control.value = experts[control.dataset.expert] || ""; });
}

/** Read only selected experts and their declared participation modes. */
function read_expert_inputs(container_id) {
  return Object.fromEntries(Array.from(element(container_id).querySelectorAll("[data-expert]"))
    .filter((control) => control.value).map((control) => [control.dataset.expert, control.value]));
}

/** Fill the topic edit draft from the room, preserving an unsaved draft. */
function render_topic() {
  const room = state.room;
  if (state.topic_dirty) return;
  for (const field of ["title", "goal", "focus", "user_request", "background", "boundaries"]) element(`topic-${field}-input`).value = room[field] || "";
  for (const key of ["max_rounds", "max_minutes"]) {
    const input = element(`topic-limit-${key}-input`);
    input.value = room.limits?.[key] || "";
    input.disabled = ["active", "paused"].includes(room.session?.status);
  }
}

/** Describe a pending turn by how its expert takes part. */
function turn_label(turn, room) {
  if (!turn) return t('尚未安排');
  if (turn.status === "pending") return room.experts[turn.expert] === "cli" ? t('待处理（本地 CLI）') : t('待处理');
  return TURN_LABELS[turn.status];
}

/** Explain only the action supported by the current phase and participation mode. */
function turn_guidance(turn, room) {
  if (["paused", "concluded"].includes(room.phase)) return t('话题已暂停或收束，原安排保留。恢复阶段后再通知或录入回答。');
  if (room.experts[turn?.expert] === "cli") return t('已接入的本地专家可自行检查安排，无需逐轮通知；尚未接入时先完成启动。此状态不表示后台任务已运行，只有实际联系后才确认已通知。');
  return t('手动专家需在其原会话中触发。复制通知不表示送达，实际联系后再确认已通知。');
}

/** Save owner-edited topic data; the host and members change only through member management. */
async function save_topic(event) {
  event.preventDefault();
  const room = state.room, version = state.topic_edit_version;
  const payload = { actor: "用户" };
  if (!["active", "paused"].includes(room.session?.status)) payload.limits = read_limits("topic");
  for (const field of ["title", "goal", "focus", "user_request", "background", "boundaries"]) payload[field] = element(`topic-${field}-input`).value;
  await request_json(`/api/rooms/${room.id}/topic`, payload);
  if (state.room?.id === room.id) {
    if (version === state.topic_edit_version) state.topic_dirty = false;
    await refresh_room();
  }
  show_toast(t('话题资料已保存'));
}

/** Bind the topic workflow separately from existing chat controls. */
function bind_host_controls() {
  element("edit-host-brief").addEventListener("click", () => select_tab("discussion"));
  element("new-local-launch-save").addEventListener("click", () => run_action(save_launch_defaults));
  element("topic-form").addEventListener("submit", (event) => run_action(() => save_topic(event)));
  element("topic-form").addEventListener("input", () => { state.topic_dirty = true; state.topic_edit_version++; });
}

/** Run a UI operation and surface its failure to the user. */
async function run_action(action) {
  try { await action(); } catch (error) { show_toast(error.message, true); }
  finally { publish_view(); }
}

/** Delegate room and message actions to their actual visible controls. */
function bind_delegated_actions() {
  element("room-list").addEventListener("click", (event) => {
    const management = event.target.closest("[data-manage-room]");
    if (management) {
      management.closest("details").open = false;
      return run_action(() => open_room_management(management.dataset.manageRoom, management.dataset.roomAction));
    }
    const button = event.target.closest("[data-room]");
    if (button) run_action(() => select_room(button.dataset.room));
  });
  element("messages").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.detail) run_action(() => show_message(button.dataset.detail));
    if (button.dataset.copyMessage) run_action(() => copy_text(`${room_site()}/r/${state.room.id}/messages/${button.dataset.copyMessage}`));
    if (button.dataset.reply) {
      state.reply_to = Number(button.dataset.reply);
      element("reply-label").textContent = t('正在回复 #{value1} · {value2}', { value1: state.reply_to, value2: display_name(button.dataset.author) });
      element("reply-preview").hidden = false;
      element("message-input").focus();
    }
  });
  document.querySelectorAll("[data-tab]").forEach((tab) => tab.addEventListener("click", () => select_tab(tab.dataset.tab)));
  // Rendered Markdown code blocks anywhere on the page (cards, previews, workflow skills) copy their own text.
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy-code]");
    if (button) copy_text(button.parentElement.querySelector("pre")?.textContent || "").catch((error) => show_toast(error.message, true));
  });
}

/** Show a targeted confirmation without changing the current channel or draft. */
async function open_room_management(id, action) {
  if (action === "backup") return backup_room(id);
  if (["up", "down"].includes(action)) return move_channel({ id, direction: action === "up" ? -1 : 1 });
  const room = state.rooms.find((item) => item.id === id);
  if (!room) return;
  state.management = { id, action };
  element("manage-title").textContent = { rename: t('重命名频道'), archive: t('存档频道'), restore: t('恢复频道'), delete: t('删除频道') }[action];
  element("manage-description").textContent = action === "delete" ? t('永久删除「{value1}」及其 {value2} 条消息、共识和发言安排。无法撤销。', { value1: room.title, value2: room.message_count }) :
    action === "archive" ? t('存档「{value1}」后移入已存档列表，保留记录并暂停未收束的讨论。', { value1: room.title }) : action === "restore" ? t('恢复「{value1}」到讨论列表；讨论阶段仍保持暂停或收束。', { value1: room.title }) : t('修改名称不会影响记录和阅读地址。');
  element("manage-input-label").hidden = action !== "rename";
  element("manage-input").value = action === "rename" ? room.title : "";
  element("manage-input").required = action === "rename";
  element("manage-submit").textContent = action === "delete" ? t('永久删除') : t('确认');
  element("manage-submit").disabled = false;
  element("manage-dialog").showModal();
}

/** Bind classic directory menus, confirmation forms and native drag targets. */
function bind_directory_controls() {
  element("archive-toggle").addEventListener("click", toggle_archives);
  element("close-manage").addEventListener("click", () => element("manage-dialog").close());
  element("manage-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const management = { ...state.management, title: element("manage-input").value };
    if (["archive", "restore", "rename", "delete"].includes(management.action)) {
      element("manage-dialog").close();
      run_action(() => manage_channel(management));
      return;
    }
    run_action(async () => {
      element("manage-submit").disabled = true;
      try {
        await manage_channel(management);
        element("manage-dialog").close();
      } finally { element("manage-submit").disabled = false; publish_view(); }
    });
  });
  element("room-list").addEventListener("pointerdown", start_directory_drag);
  element("room-list").addEventListener("keydown", (event) => {
    const handle = event.target.closest("[data-drag-handle]");
    if (!handle || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    run_action(() => move_channel({ id: handle.closest("[data-drag-room]").dataset.dragRoom, direction: event.key === "ArrowUp" ? -1 : 1 }));
  });
}

/** Capture a title or grip without turning a normal title click into a move. */
function start_directory_drag(event) {
  const handle = event.target.closest("[data-drag-handle], [data-drag-title]");
  if (!handle || handle.disabled || event.button !== 0 || state.dragged_room) return;
  const row = handle.closest("[data-drag-room], [data-drag-folder]");
  if (!row || state.folder_moves.has(row.dataset.dragRoom)) return;
  if (row.hasAttribute("data-drag-folder") && (state.folder_order_pending || state.folders.some(folder => folder.pending))) return;
  if (row.hasAttribute("data-drag-room") && state.directory_pending.has("room-order")) return;
  delete handle.dataset.suppressDragClick;
  handle.removeEventListener("click", suppress_directory_drag_click, true);
  if (event.pointerType === "touch" && handle.hasAttribute("data-drag-title")) return;
  event.stopPropagation();
  if (event.pointerType === "touch") return hold_directory_drag(event, handle, row);
  event.preventDefault();
  begin_directory_drag(event, handle, row);
}

/** Start a touch drag only after a still hold, so swiping over a grip or folder heading scrolls. */
function hold_directory_drag(event, handle, row) {
  const same = (other) => other.pointerId === event.pointerId;
  const release = () => {
    window.clearTimeout(timer);
    document.removeEventListener("pointermove", watch);
    document.removeEventListener("pointerup", stop);
    document.removeEventListener("pointercancel", stop);
  };
  const watch = (move) => { if (same(move) && Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) > DIRECTORY_TOUCH_SLOP) release(); };
  const stop = (end) => { if (same(end)) release(); };
  const timer = window.setTimeout(() => {
    release();
    if (state.dragged_room || handle.disabled || !handle.isConnected) return;
    begin_directory_drag(event, handle, row);
    handle.dataset.suppressDragClick = "true";
    render_directory_drag_preview(state.dragged_room, event);
  }, DIRECTORY_TOUCH_HOLD_MS);
  document.addEventListener("pointermove", watch);
  document.addEventListener("pointerup", stop);
  document.addEventListener("pointercancel", stop);
}

/** Keep an active touch drag from scrolling the page or opening the long-press menu. */
function block_directory_gesture(event) {
  event.preventDefault();
  if (event.type === "contextmenu") event.stopPropagation();
}

/** Capture the pointer and track the drag until it is dropped or cancelled. */
function begin_directory_drag(event, handle, row) {
  handle.addEventListener("click", suppress_directory_drag_click, true);
  state.dragged_room = { id: row.dataset.dragRoom || row.dataset.dragFolder, kind: row.hasAttribute("data-drag-folder") ? "folder" : "room", folder_id: row.closest("[data-room-folder]")?.dataset.roomFolder || null,
    origin_x: event.clientX, origin_y: event.clientY, pointer: event.pointerId, handle, row,
    list: handle.closest("[data-room-directory]"), target: null, moved: false, preview: null };
  handle.setPointerCapture(event.pointerId);
  handle.addEventListener("lostpointercapture", finish_directory_drag);
  document.addEventListener("pointermove", update_directory_drag);
  document.addEventListener("pointerup", finish_directory_drag);
  document.addEventListener("pointercancel", finish_directory_drag);
  document.addEventListener("keydown", cancel_directory_drag, true);
  document.addEventListener("touchmove", block_directory_gesture, { capture: true, passive: false });
  document.addEventListener("contextmenu", block_directory_gesture, true);
}

/** Consume only the pointer click generated by a completed drag, not a later click. */
function suppress_directory_drag_click(event) {
  const handle = event.currentTarget;
  if (handle.dataset.suppressDragClick && event.detail > 0) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  delete handle.dataset.suppressDragClick;
  handle.removeEventListener("click", suppress_directory_drag_click, true);
}

/** Show the dragged title beside the pointer while leaving the directory in place. */
function render_directory_drag_preview(drag, event) {
  if (!drag.preview) {
    drag.preview = document.createElement("div");
    drag.preview.className = "channel-drag-preview";
    drag.preview.textContent = drag.kind === "folder" ? ordered_folders().find((folder) => folder.order_id === drag.id)?.display_name : state.rooms.find((room) => room.id === drag.id)?.title;
    drag.preview.setAttribute("aria-hidden", "true");
    document.body.append(drag.preview);
    drag.row.classList.add("drag-source");
    drag.list.classList.add("directory-dragging");
  }
  const left = Math.max(DIRECTORY_DRAG_OFFSET, Math.min(event.clientX + DIRECTORY_DRAG_OFFSET, window.innerWidth - drag.preview.offsetWidth - DIRECTORY_DRAG_OFFSET));
  const top = Math.max(DIRECTORY_DRAG_OFFSET, Math.min(event.clientY + DIRECTORY_DRAG_OFFSET, window.innerHeight - drag.preview.offsetHeight - DIRECTORY_DRAG_OFFSET));
  drag.preview.style.transform = `translate(${left}px, ${top}px)`;
}

/** Clear both folder targets and within-folder insertion edges. */
function clear_directory_drop(drag) {
  drag.list.querySelectorAll("[data-drag-room]").forEach((row) => row.classList.remove("drop-before", "drop-after"));
  drag.list.querySelectorAll("[data-room-folder]").forEach((folder) => folder.classList.remove("drop-before", "drop-after"));
  drag.list.querySelectorAll("[data-drop-folder]").forEach((heading) => heading.classList.remove("drop-folder"));
  drag.target = null;
}

/** Highlight a folder assignment or an insertion edge without writing while moving. */
function update_directory_drag(event) {
  const drag = state.dragged_room;
  if (!drag || event.pointerId !== drag.pointer) return;
  if (!drag.moved && Math.hypot(event.clientX - drag.origin_x, event.clientY - drag.origin_y) < DIRECTORY_DRAG_THRESHOLD) return;
  drag.moved = true;
  drag.handle.dataset.suppressDragClick = "true";
  render_directory_drag_preview(drag, event);
  clear_directory_drop(drag);
  announce_room_drag(drag, "move", event);
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  if (!hit || !drag.list.contains(hit)) return;
  if (drag.kind === "folder") return update_folder_drop(drag, hit, event.clientY);
  const folder = hit.closest("[data-room-folder]");
  const folder_id = folder?.dataset.roomFolder || null;
  if (state.folders.some(item => item.id === folder_id && item.pending)) return;
  if (folder && folder_id !== drag.folder_id) {
    folder.querySelector("[data-drop-folder]")?.classList.add("drop-folder");
    drag.target = { action: "folder", folder_id };
    return;
  }
  if (state.directory_sort === "recent") return;
  const target = hit.closest("[data-drag-room]");
  if (!target || target.dataset.dragRoom === drag.id) return;
  const rooms = visible_rooms();
  if (directory_parent(rooms.find(room => room.id === drag.id), rooms) !== directory_parent(rooms.find(room => room.id === target.dataset.dragRoom), rooms)) return;
  const rect = target.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  drag.target = { action: "move", id: target.dataset.dragRoom, after };
  target.classList.add(after ? "drop-after" : "drop-before");
}

/** Reorder whole groups, including the virtual uncategorized group. */
function update_folder_drop(drag, hit, pointer_y) {
  const target = hit.closest("[data-room-folder]");
  if (!target || target.dataset.dragFolder === drag.id) return;
  const rect = target.getBoundingClientRect();
  const after = pointer_y > rect.top + rect.height / 2;
  const groups = ordered_folders();
  const index = groups.findIndex((folder) => folder.order_id === target.dataset.dragFolder);
  const before_id = after ? groups[index + 1]?.order_id ?? null : target.dataset.dragFolder;
  if (before_id === drag.id) return;
  drag.target = { action: "move_folder", before_id };
  target.classList.add(after ? "drop-after" : "drop-before");
}

/** Cancel a drag without changing the open conversation or its folder. */
function cancel_directory_drag(event) {
  if (event.key !== "Escape" || !state.dragged_room) return;
  event.preventDefault();
  event.stopPropagation();
  finish_directory_drag({ type: "pointercancel", pointerId: state.dragged_room.pointer });
}

/**
 * Tell the page where a dragged room is, so the open room's messages can take a reference to it (ChannelDiscussion.vue):
 * `codiscuss:room-drag` with { phase: "move" | "drop" | "cancel", id, title, x, y, touch }. Folders are not announced.
 */
function announce_room_drag(drag, phase, event) {
  if (drag.kind !== "room" || !drag.moved) return;
  const title = state.rooms.find((room) => room.id === drag.id)?.title || "";
  window.dispatchEvent(new CustomEvent("codiscuss:room-drag", { detail: { phase, id: drag.id, title, x: event.clientX, y: event.clientY, touch: event.pointerType === "touch" } }));
}

/** Save only completed drops and release all temporary pointer listeners. */
function finish_directory_drag(event) {
  const drag = state.dragged_room;
  if (!drag || event.pointerId !== drag.pointer) return;
  if (event.type === "pointerup" && drag.moved) update_directory_drag(event);
  announce_room_drag(drag, event.type === "pointerup" ? "drop" : "cancel", event);
  const target = drag.target;
  state.dragged_room = null;
  document.removeEventListener("pointermove", update_directory_drag);
  document.removeEventListener("pointerup", finish_directory_drag);
  document.removeEventListener("pointercancel", finish_directory_drag);
  document.removeEventListener("keydown", cancel_directory_drag, true);
  document.removeEventListener("touchmove", block_directory_gesture, true);
  document.removeEventListener("contextmenu", block_directory_gesture, true);
  drag.handle.removeEventListener("lostpointercapture", finish_directory_drag);
  clear_directory_drop(drag);
  drag.preview?.remove();
  drag.row.classList.remove("drag-source");
  drag.list.classList.remove("directory-dragging");
  if (drag.handle.hasPointerCapture(drag.pointer)) drag.handle.releasePointerCapture(drag.pointer);
  if (event.type !== "pointerup" || !target) return;
  if (target.action === "move_folder") return run_action(() => move_folder({ id: drag.id, before_id: target.before_id }));
  if (target.action === "folder") return run_action(() => manage_channel({ id: drag.id, action: "folder", folder_id: target.folder_id }));
  const rooms = visible_rooms();
  const index = rooms.findIndex((room) => room.id === target.id);
  const before_id = target.after ? rooms[index + 1]?.id ?? null : target.id;
  if (before_id !== drag.id) run_action(() => manage_channel({ id: drag.id, action: "move", before_id }));
}

/** Bind forms, filters, and explicit read/write actions. */
function bind_controls() {
  document.addEventListener("input", () => { state.navigation_version++; });
  const open_create = () => { reset_create_form(); element("room-dialog").showModal(); };
  const actions = { "new-room": open_create, "empty-create": open_create,
    "close-room-dialog": () => element("room-dialog").close(), "close-message-dialog": () => element("message-dialog").close(),
    "refresh": refresh_room, "cancel-reply": cancel_reply, "go-context": () => select_tab("discussion"),
    "copy-reading": () => copy_text(`${room_site()}/r/${state.room.id}`),
    "backup-room": () => backup_room(),
    "copy-reading-secondary": () => copy_text(`${room_site()}/r/${state.room.id}`),
    "copy-cli": () => copy_context(), "copy-background": copy_background };
  Object.entries(actions).forEach(([id, action]) => element(id).addEventListener("click", () => run_action(action)));
  const forms = { "message-form": send_from_composer, "room-form": submit_room, "state-form": save_context };
  Object.entries(forms).forEach(([id, action]) => element(id).addEventListener("submit", (event) => run_action(() => action(event))));
  element("search-form").addEventListener("submit", (event) => {
    event.preventDefault(); set_message_query(element("search-input").value.trim()); state.page = 1; run_action(refresh_room);
  });
  element("search-input").addEventListener("search", () => {
    set_message_query(element("search-input").value.trim()); state.page = 1; run_action(refresh_room);
  });
  element("mention-filter").addEventListener("click", () => {
    state.mention_only = !state.mention_only; state.page = 1;
    element("mention-filter").setAttribute("aria-pressed", String(state.mention_only)); run_action(refresh_room);
  });
  element("author-select").addEventListener("change", () => {
    element("mention-filter").textContent = `@ ${element("author-select").value === "用户" ? t('提到我') : element("author-select").value}`;
    if (state.mention_only) { state.page = 1; run_action(refresh_room); }
  });
  const edit_context = () => { state.context_dirty = true; state.context_edit_version++; };
  element("state-input").addEventListener("input", edit_context);
  element("brief-input").addEventListener("input", edit_context);
  element("message-input").addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); element("message-form").requestSubmit(); }
  });
}

/** Coalesce bursts and retain changes that arrive during a previous refresh. */
function queue_live_refresh(full = true, check_revision = false) {
  live_updates.dirty = true;
  live_updates.full ||= full;
  live_updates.force ||= full && !check_revision;
  if (!live_updates.enabled || document.hidden || live_updates.running || live_updates.timer !== null) return;
  live_updates.timer = setTimeout(flush_live_refresh, UPDATE_BATCH_MS);
}

/** Fetch committed state without disturbing drafts, filters or transcript position. */
async function flush_live_refresh() {
  live_updates.timer = null;
  if (!live_updates.enabled || document.hidden) return;
  if (state.dragged_room) {
    live_updates.timer = setTimeout(flush_live_refresh, UPDATE_DRAG_RETRY_MS);
    return;
  }
  live_updates.dirty = false;
  const { full, force } = live_updates;
  live_updates.full = false;
  live_updates.force = false;
  live_updates.running = true;
  try {
    // A refresh started meanwhile would discard the opening read, flashing an empty room before reading it all again.
    while (state.opening) await state.opening.catch(() => {});
    const read = shared_room_refresh(full, false, full && !force);
    room_timing_mark("refresh", { full, joined: read.joined });
    try { await read.promise; }
    finally {
      if (read.joined) {
        live_updates.dirty = true;
        live_updates.full ||= full;
        live_updates.force ||= force;
      }
    }
    if (full && state.observed_until !== null) { state.observed_until = null; publish_view(); }
    if (full) end_resuming();
  } catch (error) {
    end_resuming();
    console.warn("refresh failed", error);
    if (state.reconnecting) show_toast(t('仍未连接：{value1}', { value1: error.message }), true);
    set_connection(false);
  }
  finally {
    live_updates.running = false;
    if (live_updates.dirty) queue_live_refresh(false);
  }
}

/** Keep a low-frequency safety read, or retain the original polling when push is unavailable. */
function arm_update_poll() {
  clearTimeout(live_updates.poll_timer);
  if (!live_updates.enabled || document.hidden) return;
  live_updates.poll_timer = setTimeout(() => {
    poll_live_updates();
    arm_update_poll();
  }, live_updates.connected && state.connected ? REFRESH_INTERVAL_MS : FALLBACK_REFRESH_INTERVAL_MS);
}

/**
 * Polls check revisions before loading history; unchanged working rooms read only live progress.
 * A change elsewhere refreshes just the room list. The safety interval still catches missed invalidations.
 * A site without revisions is read in full as before.
 */
async function poll_live_updates() {
  if (computer_rooms_only() && !state.remote_rooms) return connect_computer_rooms();
  if (!live_updates.source && typeof EventSource !== "undefined") start_live_updates({ refresh: false });
  const room_id = state.room?.id || "";
  const working = (state.room?.free?.members || []).some((member) => WORKING_STATUSES.includes(member.execution?.status));
  if (!state.connected || Date.now() - live_updates.refreshed_at >= SAFETY_REFRESH_MS) return queue_live_refresh();
  let revisions;
  try { revisions = await request_json(`/api/revisions?rooms=${encodeURIComponent(room_id)}`); }
  catch { return queue_live_refresh(); }
  const [site, room] = live_updates.revisions.split(":");
  const next_room = `${room_id}=${revisions.rooms?.[room_id] ?? ""}`;
  if (`${revisions.site}` === site && next_room === room) {
    if (working) await refresh_live_progress(room_id, revisions.rooms[room_id]);
    return;
  }
  live_updates.revisions = `${revisions.site}:${next_room}`;
  queue_live_refresh(next_room !== room, true);
}

/** Merge progress only into matching executions; a concurrent state change or navigation requires a fresh snapshot. */
async function refresh_live_progress(room_id, revision) {
  const version = state.refresh_version;
  let progress;
  try { progress = await request_json(`/api/rooms/${room_id}/progress`); }
  catch { return queue_live_refresh(); }
  if (state.room?.id !== room_id || state.refresh_version !== version) return;
  if (progress.revision !== revision) return queue_live_refresh();
  const members = state.room.free.members;
  const live = members.map(member => member.execution).filter(execution => WORKING_STATUSES.includes(execution?.status));
  if (live.length !== progress.executions.length || live.some(execution =>
    !progress.executions.some(next => next.id === execution.id && next.status === execution.status))) return queue_live_refresh();
  const updates = new Map(progress.executions.map(execution => [execution.id, execution]));
  let changed = false;
  const merge = execution => {
    const next = updates.get(execution?.id);
    if (!next || Object.keys(next).every(key => Object.is(execution[key], next[key]))) return execution;
    changed = true;
    return { ...execution, ...next };
  };
  const next_members = members.map(member => {
    const execution = merge(member.execution);
    return execution === member.execution ? member : { ...member, execution };
  });
  const executions = (state.room.free.executions || []).map(merge);
  if (!changed) return;
  // The active room drives its own status lamp. Progress never rewrites the directory list.
  state.room = { ...state.room, free: { ...state.room.free, members: next_members, executions } };
  cache_room_entry(room_views, room_id, state.room);
  publish_view();
}

/** Subscribe once per visible page; every connection fetches changes missed while disconnected. */
function start_live_updates({ refresh = true } = {}) {
  // A share page has nothing live behind it.
  if (SHARE || document.hidden) return;
  live_updates.enabled = true;
  if (!live_updates.source && typeof EventSource !== "undefined" && (state.remote_rooms || !computer_rooms_only())) {
    const source = state.remote_rooms ? relay_event_source() : new EventSource("/api/updates");
    live_updates.source = source;
    source.addEventListener("open", () => {
      if (live_updates.source !== source) return;
      live_updates.connected = true;
      arm_update_poll();
    });
    source.addEventListener("ready", () => {
      if (live_updates.source === source) queue_live_refresh();
    });
    source.addEventListener("change", event => {
      if (live_updates.source !== source) return;
      let change;
      try { change = JSON.parse(event?.data || "{}"); } catch { /* Old or global notifications invalidate everything. */ }
      const rooms = change?.rooms;
      const named = Array.isArray(rooms) && rooms.length > 0;
      const current = named ? rooms.includes(state.room?.id) : !change?.directory;
      room_timing_mark("push", { current, running: live_updates.running, queued: live_updates.timer !== null });
      // A named room's details can change without advancing its directory revision.
      queue_live_refresh(current);
    });
    source.addEventListener("error", () => {
      if (live_updates.source !== source) return;
      const was_connected = live_updates.connected;
      live_updates.connected = false;
      // A closed stream is never retried by the browser; the next poll opens a new one.
      if (source.readyState === EventSource.CLOSED) live_updates.source = null;
      if (was_connected) arm_update_poll();
    });
  }
  arm_update_poll();
  if (refresh) queue_live_refresh();
}

/** Reopen the update stream and read the site now; used by the footer retry and, quietly, by automatic reconnects. */
async function reconnect_live_updates({ automatic = false } = {}) {
  // A share page has nothing live behind it.
  if (SHARE || document.hidden) return;
  state.reconnecting = !automatic;
  publish_view();
  live_updates.source?.close();
  live_updates.source = null;
  live_updates.connected = false;
  start_live_updates();
}

/** Release streams and scheduled reads while hidden or leaving the page. */
function stop_live_updates() {
  state.observed_until ??= Date.now();
  live_updates.enabled = false;
  live_updates.source?.close();
  live_updates.source = null;
  live_updates.connected = false;
  clearTimeout(live_updates.timer);
  clearTimeout(live_updates.poll_timer);
  live_updates.timer = null;
  live_updates.poll_timer = null;
}

let resuming_timer = null;
/** After a long stay in the background, show the opening load instead of old cards until the room is read again. */
let resuming_show_timer = null, resuming_awaited = false;
function begin_resuming() {
  if (!state.room || state.observed_until === null || Date.now() - state.observed_until < RESUME_LOADING_AFTER_MS) return;
  resuming_awaited = true;
  clearTimeout(resuming_show_timer);
  clearTimeout(resuming_timer);
  // Shown only if the read is still out after RESUME_LOADING_SHOW_MS: a fast read swaps the cards with no load in between.
  resuming_show_timer = setTimeout(() => {
    if (!resuming_awaited) return;
    state.resuming = true;
    resuming_timer = setTimeout(end_resuming, RESUME_LOADING_MAX_MS);
    publish_view();
  }, RESUME_LOADING_SHOW_MS);
}

/** Show the cards again: the room has been read, the read failed, or it took too long. */
function end_resuming() {
  resuming_awaited = false;
  clearTimeout(resuming_show_timer);
  clearTimeout(resuming_timer);
  if (!state.resuming) return;
  state.resuming = false;
  publish_view();
}

/** Initialize forms and the shared discussion controller. */
async function initialize() {
  if (SHARE) return initialize_share();
  const modern = element("modern-root");
  if (modern) {
    new MutationObserver(render_classic_directory).observe(modern, { attributeFilter: ["data-v-app"] });
    if (modern.hasAttribute("data-v-app")) render_classic_directory();
  }
  render_identities();
  bind_delegated_actions();
  bind_directory_controls();
  bind_controls();
  bind_attachment_controls();
  bind_host_controls();
  document.addEventListener("focusin", event => {
    if (event.target.dataset?.launchField === "model") load_launch_models(event.target.dataset.launchName);
  });
  document.addEventListener("input", event => {
    if (event.isTrusted && event.target.form?.id === "room-form") create_form_edited = true;
    const { launchName: name, launchField: field } = event.target.dataset || {};
    if (name && field === "model") write_launch_model(name, event.target.value);
    else if (name) write_launch_field(name, field, event.target.type === "checkbox" ? event.target.checked : event.target.value);
  });
  // Whether this website keeps rooms of its own decides how settings and rooms are read, so it is asked until it answers.
  // A paired device will look up its computer next, so that read goes out beside the administrator state.
  if (paired_record()) prefetch("/api/machines", () => request_json("/api/machines"));
  for (let attempt = 0; await load_admin_state(), !state.admin.loaded; attempt++) {
    // The early read went out while the website could not be reached, so a fresh one is made later.
    prefetched.delete("/api/machines");
    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]));
  }
  const relay_ready = new Promise(resolve => load_launch_settings({ relay_known: resolve }));
  watch_room_files();
  window.addEventListener("hashchange", () => {
    if (new URLSearchParams(location.hash.slice(1)).has("codiscuss-connect")) load_launch_settings();
  });
  window.addEventListener("storage", event => { if (!event.key || event.key.startsWith(LAUNCH_PENDING_PREFIX)) refresh_launch_recoveries(); });
  element("launch-recoveries").addEventListener("click", event => {
    const button = event.target.closest("button");
    if (button?.dataset.launchRetry) run_action(() => resume_launch(button.dataset.launchRetry));
    if (button?.dataset.launchDiscard) discard_launch(button.dataset.launchDiscard);
    if (button?.dataset.launchRoom) run_action(() => select_room(button.dataset.launchRoom));
  });
  if (computer_rooms_only()) {
    // The settings read through the computer goes on meanwhile; the rooms need only the computer found.
    await relay_ready;
    // The computer's rooms appear only through connecting, which keeps trying by itself, so nothing here can hide them.
    await connect_computer_rooms({ reload: false });
  }
  try {
    // Connecting has already opened the computer's rooms when it reached them.
    if (!computer_rooms_only() || !state.remote_rooms) {
      const result = computer_rooms_only() ? { rooms: [] } : await request_json("/api/rooms");
      state.rooms = result.rooms;
      state.destructions = result.destructions || [];
      settle_destructions();
      announce_away_destructions(state.destructions);
      state.last_room = result.last_room || "";
      set_folder_directory(result);
      await select_room(opening_room());
    }
    set_connection(true);
  } catch (error) { set_connection(false); show_toast(error.message, true); }
  state.rooms_loading = false;
  prefetched.clear();
  publish_view();
  if (moss_notification_link === "settings" || moss_notification_link === "private-settings") {
    const detail = moss_notification_link === "private-settings" ? "private" : "";
    moss_notification_link = null;
    const setup = () => document.dispatchEvent(new CustomEvent("discuss:steward-setup", { detail }));
    if (document.querySelector("#modern-root[data-v-app]")) setup();
    else document.getElementById("modern-script")?.addEventListener("load", setup, { once: true });
  }
  start_live_updates();
  migrate_local_share_links();
  share_job_refresh();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop_live_updates();
    else { begin_resuming(); start_live_updates(); load_admin_state(); share_job_refresh(); }
  });
  window.addEventListener("storage", event => { if (event.key === PAIRED_KEY || event.key === null) clear_relay_memory(); });
  window.addEventListener("pagehide", stop_live_updates);
  // The network coming back (a phone leaving a lift, a laptop waking) reconnects at once.
  window.addEventListener("online", () => { if (!state.connected) reconnect_live_updates({ automatic: true }); });
  window.addEventListener("pageshow", start_live_updates);
}

/** Coalesce synchronous controller changes without waiting for network responses. */
function publish_view() {
  if (view_publish_pending) return;
  view_publish_pending = true;
  queueMicrotask(flush_view_publish);
}

/** Finish a queued publication; synchronous bridge operations can make it visible before returning. */
function flush_view_publish() {
  if (!view_publish_pending) return;
  view_publish_pending = false;
  document.dispatchEvent(new CustomEvent("discuss:view"));
}

/** Start a browser-only diagnostic sequence. Callers provide only IDs, flags and protocol status. */
function browser_debug(event, data) {
  if (!document.getElementById?.("scrolldebug")) return null;
  const operation = ++browser_debug_operation;
  return (phase, details) => document.dispatchEvent(new CustomEvent("discuss:browser-debug", {
    detail: { event, data: { ...data, operation, phase, ...details } },
  }));
}
let browser_debug_operation = 0;

/** Read current form drafts without transferring ownership to either renderer. */
function file_cache_scope() {
  return JSON.stringify([location.origin, relay_machine?.id || local_connection?.endpoint || "local", state.entry_account || state.admin?.user?.id || ""]);
}

function view_snapshot() {
  // Searched inside their containers: a whole-document selector walks every transcript node on each publish.
  const containers = [element("controller-fields"), ...Array.from(document.body.children).filter((node) => node.localName === "dialog")];
  const fields = Object.fromEntries(containers.flatMap((container) => container ? Array.from(container.querySelectorAll("input[id], textarea[id], select[id]")) : [])
    .map((control) => [control.id, control.value]));
  const experts = Object.fromEntries(["new-expert-modes"].map((id) =>
    [id, element(id) ? read_expert_inputs(id) : {}]));
  const launch = shown_launch();
  bind_send_history(state.messages, state.room?.id);
  for (const id of state.room?.scheduler_routing || []) remember_routing(state.room.id, id, true);
  const sending_previews = room_sending_previews();
  const transcript = !state.query && state.room && state.message_history?.key === message_history_key(state.room.id) ? state.message_history : null;
  return { room_source: { computer: computer_rooms_only(), signed_in: state.admin.logged_in, remote: state.remote_rooms, online: state.remote_online },
    room_site: room_site(), rooms: ordered_rooms(), folders: state.folders.map(folder_display), folder_groups: ordered_folders(), room: shown_room(), archive_view: state.archive_view, directory_sort: state.directory_sort, messages: receipt_messages(), history_cards: state.history_cards, total: state.message_total,
    recipient_previews: [...recipient_previews.values()].filter(item => item.room_id === state.room?.id),
    routing_previews: [...routing_previews.values()].filter(item => item.room_id === state.room?.id).map(item => item.message_id),
    archive_pending: [...state.archive_changes.keys()], import_progress: structuredClone(state.import_progress),
    directory_pending: [...state.directory_pending.keys()], folder_pending: [...state.folder_moves.keys()], creating_room: state.creating_room,
    destroying: [...state.destroying.keys()], dissolving: [...state.dissolving], destructions: state.destructions, quotas: state.quotas || {}, quota_pins: visible_quota_pins(),
    can_set_quota_plan: Boolean(state.can_set_quota_plan),
    quota_plans: { ...state.quota_plans, ...Object.fromEntries([...quota_plan_writes].map(([account, write]) => [account, write.plan])) },
    connected: state.connected, reconnecting: state.reconnecting, rooms_loading: state.rooms_loading, observed_until: state.observed_until, resuming: state.resuming, backup_pending: Boolean(state.backup_pending), page: state.page, pages: state.pages, query: state.query,
    attachment_limit_mib: state.attachment_limit_mib, object_storage: state.object_storage, object_threshold_mib: state.object_threshold_mib || state.attachment_limit_mib,
    attachment_drafts: state.attachment_drafts.map(item => ({ id: item.id, file_name: item.file.name, size: item.file.size, content_type: item.file.type, preview_url: item.preview_url, placeholder: item.placeholder || "", cloud: goes_to_object_storage(item.file) })),
    upload_status: state.upload_status, sending_message: send_queue.some(job => job.room_id === state.room?.id), sending_previews, sending_preview: sending_previews[0] || null, queueing_previews: room_queueing_previews(), queue_reading: state.queue_reading, queue_taking: [...state.queue_taking],
    failed_sends: state.failed_sends.filter(job => job.room_id === state.room?.id).map((failed) => ({ id: failed.id, ...failed.preview })),
    mention_only: state.mention_only, host_only: state.host_only, authors: state.authors, card_kinds: state.card_kinds, query_options: state.query_options,
    source_filter: state.mention_only || state.host_only || state.authors.length > 0 || state.card_kinds.length > 0, messages_loading: Boolean(state.messages_loading), opening: Boolean(state.opening), messages_failure: state.messages_failure || "", reply_to: state.reply_to, queued_taken: state.queued_taken, composer_restored: state.composer_restored,
    has_earlier: Boolean(transcript?.has_earlier), loading_earlier: Boolean(transcript && earlier_read?.key === transcript.key),
    access: access_snapshot(), admin: admin_snapshot(), entry_account: state.entry_account || "",
    file_cache_scope: file_cache_scope(),
    create_image_mode: state.create_image_mode, create_video_generation: state.create_video_generation, create_model_generation: state.create_model_generation, create_model_specialist: state.create_model_specialist,
    device: { pairing_machine: state.device.pairing_machine, id: state.device.id, needs: state.device.needs, pairing_code: state.device.pairing_code,
      list: state.device.list,
      prompt: state.device.prompt ? { title: state.device.prompt.title, description: state.device.prompt.description, confirm_label: state.device.prompt.confirm_label } : null },
    share: SHARE ? { exported_at: SHARE.exported_at, home: SHARE_HOME } : null,
    managed_share_jobs: shown_share_jobs().sort((a,b) => b.created_at.localeCompare(a.created_at)),
    share_tasks: Object.fromEntries([...share_tasks].filter(([, draft]) => !draft.managed_id).map(([id, draft]) => [id, { phase: draft.phase, upload: draft.upload ? { ...draft.upload } : null }])),
    share_draft: share_draft ? { room_id: share_draft.room_id, title: share_draft.title, phase: share_draft.phase || "ready",
      materials: share_draft.materials, publication: share_draft.publication,
      spots: [...share_draft.spots || [], ...share_draft.include_files ? share_draft.file_spots || [] : []],
      files: { count: share_draft.files?.length || 0, bytes: (share_draft.files || []).reduce((total, file) => total + file.size, 0), included: Boolean(share_draft.include_files),
        kinds: share_draft.files ? share_file_kinds(share_draft) : [], carried: share_carried_files(share_draft, false).reduce((total, file) => total + file.size, 0),
        carried_count: share_carried_files(share_draft, false).length,
        site_left_out: (share_draft.files || []).filter(file => !file.site_type).map(file => file.file_name) },
      days: share_draft.days || SHARE_DEFAULT_DAYS, linked: Boolean(share_draft.linked || share_link(share_draft.room_id)), link: share_draft.link || null, cover_images: share_draft.cover_images || [], sites: share_draft.sites || [], card_defaults: share_draft.card_defaults || null, upload: share_draft.upload ? { ...share_draft.upload } : null } : null,
    share_links: SHARE ? {} : share_links(), share_days: SHARE_DAYS,
    tab: state.tab, snapshot_id: state.snapshot_id, context_dirty: state.context_dirty,
    theme: document.documentElement.dataset.theme, fields, experts, launch, active_room_template_id: launch.room_templates.some(item => item.id === active_room_template_id) ? active_room_template_id : "", named_followup: state.named_followup, create_discussion: state.create_discussion, create_goal: state.create_goal, create_chain_rounds: state.create_chain_rounds, create_host_workflows: state.create_host_workflows, create_host_permissions: state.create_host_permissions, create_workflow: state.create_workflow, create_api_max_requests: state.create_api_max_requests, create_auto_destroy: state.create_auto_destroy || 0, create_relay_rounds: state.create_relay_rounds ?? 0, create_image_generation: state.create_image_generation,
    create_host_strategy: state.create_host_strategy || "", host_strategies: state.launch.host_strategies || [],
    host_strategy_pending: Object.fromEntries([...(state.host_strategy_writes || [])].map(([room_id, write]) => [room_id, write.value])) };
}

/** Update a shared draft using the same input events as the original controls; `publish: false` leaves the views to keep their own copy. */
function write_view_field(id, value, { publish = true, user = true } = {}) {
  const control = element(id);
  if (!control || !control.matches("input, textarea, select")) return;
  if (user !== false && id.startsWith("new-room-")) create_form_edited = true;
  state.navigation_version++;
  if (id === "new-room-host" && platform_of(value)
      && !Array.from(control.options).some(option => option.value === value)) {
    control.insertAdjacentHTML("beforeend", `<option value="${escape_html(value)}">${escape_html(value)}</option>`);
  }
  control.value = value ?? "";
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
  if (user !== false && ["new-room-limit-max_rounds", "new-room-limit-max_minutes"].includes(id)) {
    write_form_preferences();
  }
  if (publish) publish_view();
}

/** A participation select for one AI name; instances beyond the platforms get their own control. */
function expert_control(container_id, name) {
  const container = element(container_id);
  let control = container?.querySelector(`[data-expert="${CSS.escape(name)}"]`);
  if (!control && container && platform_of(name)) {
    container.insertAdjacentHTML("beforeend", `<label>${escape_html(name)}<select data-expert="${escape_html(name)}" aria-label="${escape_html(t("{name} 参与方式", { name: name }))}"><option value="">${escape_html(t("不参与"))}</option><option value="cli">${escape_html(t("本地 CLI · 读写"))}</option><option value="manual">${escape_html(t("手动接入"))}</option></select></label>`);
    control = container.querySelector(`[data-expert="${CSS.escape(name)}"]`);
  }
  return control;
}

/** Add another instance of a platform to a topic draft; it starts from the platform's software settings. */
function add_view_instance(container_id, platform, value) {
  const taken = new Set(Object.keys(read_expert_inputs(container_id)));
  let name = platform;
  for (let number = 2; taken.has(name); number++) name = `${platform}-${number}`;
  const { session_id, ...profile } = state.launch.profiles[platform] || {};
  if (name !== platform) state.launch.profiles = { ...state.launch.profiles, [name]: structuredClone(profile) };
  write_view_expert(container_id, name, value);
  return name;
}

/** Update one expert's participation mode in a shared topic draft. */
function write_view_expert(container_id, name, value) {
  const control = expert_control(container_id, name);
  if (!control) return;
  if (container_id === "new-expert-modes") create_form_edited = true;
  control.value = value;
  control.dispatchEvent(new Event("input", { bubbles: true }));
  publish_view();
  // The create form immediately reads the new roster to repair the selected host.
  flush_view_publish();
}

/** Select a quoted message for both renderers without changing its text. */
function set_view_reply(message) {
  state.reply_to = message.id;
  element("reply-label").textContent = t('正在回复 #{value1} · {value2}', { value1: message.id, value2: display_name(message.author) });
  element("reply-preview").hidden = false;
}

/** Apply filters to the continuous transcript through the existing controller. */
async function filter_view({ query = state.query, options = state.query_options, mention = state.mention_only, host = state.host_only, authors = state.authors, kinds = state.card_kinds, page = 1 }) {
  const same_query = query.trim() === state.query && page === state.page
    && JSON.stringify(query.trim() && options ? { case: Boolean(options.case), word: Boolean(options.word), regex: Boolean(options.regex) } : null) === JSON.stringify(state.query_options);
  if (mention !== state.mention_only || host !== state.host_only
      || JSON.stringify(authors) !== JSON.stringify(state.authors)
      || JSON.stringify(kinds) !== JSON.stringify(state.card_kinds)) reset_earlier_reads();
  set_message_query(query.trim(), options);
  state.mention_only = mention;
  state.host_only = host;
  state.authors = [...authors];
  state.card_kinds = [...kinds];
  const filter = state.authors;
  // Text search runs at the site. Source filters run in the page and explicitly ask for all older candidates.
  const needs_history = !state.query && (mention || host || authors.length || kinds.length);
  if (same_query) {
    element("mention-filter").setAttribute("aria-pressed", String(mention));
    publish_view();
    if (needs_history) {
      if (!state.message_history) await state.opening;
      await load_source_filter_history(filter);
    }
    return;
  }
  state.page = page;
  const cached = state.room && message_history_for(message_history_key(state.room.id, state.query));
  state.messages_loading = !cached;
  state.messages_failure = "";
  element("search-input").value = state.query;
  element("mention-filter").setAttribute("aria-pressed", String(mention));
  if (cached) render_messages(cached);
  publish_view();
  const reading = refresh_room({ quiet_history: Boolean(cached) }), version = state.refresh_version;
  try { await reading; }
  catch (error) {
    if (cached) return;
    if (version === state.refresh_version) {
      state.messages_loading = false;
      state.messages_failure = error.message;
      publish_view();
    }
    throw error;
  }
  if (needs_history && version === state.refresh_version) await load_source_filter_history(filter);
}

/** Open the attachment a clicked image, file card or `[图片 #n]` tag names. */
function preview_clicked_attachment(event) {
  const preview = event.target.closest("[data-preview-attachment]");
  if (preview) run_action(() => preview_attachment({ ...preview.dataset, room_id: preview.dataset.attachmentRoom, id: preview.dataset.previewAttachment }));
}

/** Show and download room files read as bytes (the computer's rooms, a share page), and mark media the browser cannot play. */
function watch_room_files() {
  document.addEventListener("click", download_relay_file, true);
  document.addEventListener("click", load_requested_attachment_media, true);
  document.addEventListener("click", download_object_file, true);
  // Captured first, so an icon over an image does not also open the image.
  document.addEventListener("click", attachment_action, true);
  watch_direct_attachment_images();
  document.addEventListener("error", mark_failed_media, true);
  document.addEventListener("loadeddata", event => {
    const video = event.target;
    if (!video.matches?.(".attachment-video video")) return;
    // Inside the Video.js skin Chrome leaves the first frame undrawn until a seek, so the cover stayed black: seek a
    // hair in, then drop the transparent poster so the frame shows (user 2026-11-24).
    if (video.currentTime) { video.removeAttribute("poster"); return; }
    video.addEventListener("seeked", () => video.removeAttribute("poster"), { once: true });
    video.currentTime = 0.001;
  }, true);
  sync_room_media_observer();
}

/** Open the one room a share page carries, with no administrator, launcher, relay or live updates behind it. */
/**
 * On the share site every request takes a round trip to the site: start the ones an HTML demo needs (its file and the
 * frame it runs in, both small) as the page opens, so the demo is ready when the reader scrolls to it.
 */
function warm_share_demos() {
  if (!/^https?:$/.test(location.protocol)) return;
  const demos = Object.entries(SHARE.files || {}).filter(([, file]) => file.content_type === "text/html" && file.bytes <= SHARE_DEMO_WARM_BYTES);
  if (!demos.length) return;
  fetch("/frame").catch(() => {});
  for (const [route] of demos) relay_file_url(route).catch(() => {});
}

async function initialize_share() {
  render_identities();
  bind_delegated_actions();
  watch_room_files();
  warm_share_demos();
  document.addEventListener("click", preview_clicked_attachment);
  Object.assign(state.admin, { loaded: true, local: false, devices: false, logged_in: false, registered: true });
  try {
    const directory = await request_json("/api/rooms");
    state.rooms = directory.rooms;
    set_folder_directory(directory);
    await select_room(SHARE.room_id);
  } catch (error) { notify("error", error.message); }
  set_connection(true);
  state.rooms_loading = false;
  publish_view();
}

/** Every message a share page carries, in order, gathered from its recorded history batches. */
function share_messages() {
  if (!share_messages.all) {
    share_messages.all = Object.entries(SHARE.responses).filter(([path]) => /\/messages\?/.test(path))
      .flatMap(([, body]) => body.messages || []).sort((a, b) => a.id - b.id);
  }
  return share_messages.all;
}

/** Answer a shared room page's reads from what it carries; it has nothing to write to. */
function share_answer(path, payload, localize) {
  if (payload !== undefined) return Promise.reject(Object.assign(new Error(t('这是只读的分享页面，不能修改房间')), { preflight: true, status: 403 }));
  let body = SHARE.responses[path];
  const base = `/api/rooms/${SHARE.room_id}`;
  // The timeline's later reads ask only for what changed since; a share page has the whole timeline as it was.
  if (body === undefined && path.startsWith(`${base}/timeline?`)) body = SHARE.responses[`${base}/timeline`];
  // A later history read, or a search, is answered from the messages already carried.
  if (body === undefined && path.startsWith(`${base}/messages?`)) {
    const params = new URLSearchParams(path.split("?")[1]);
    const after = Number(params.get("after") || 0), query = (params.get("q") || "").toLowerCase();
    const messages = share_messages().filter(message => message.id > after && (!query || `${message.text}\n${message.summary || ""}`.toLowerCase().includes(query)));
    body = { messages, total: messages.length, page: 1, pages: 1, remaining: 0, has_more: false, next_after: messages.at(-1)?.id || after };
  }
  const single = path.match(/\/messages\/(\d+)$/);
  if (body === undefined && single && path.startsWith(`${base}/`)) body = share_messages().find(message => message.id === Number(single[1]));
  if (body === undefined) return Promise.reject(Object.assign(new Error(t('分享页面不包含这部分内容')), { preflight: true, status: 404 }));
  return Promise.resolve(localize(structuredClone(body)));
}


/**
 * Read everything a share page shows for one room, as the site answers now, keyed by the routes the page will ask for.
 * Only these reads go into the page: anything else read meanwhile (another room in the background) stays out.
 */
async function record_share_reads(room_id) {
  const kept = new Map();
  const keep = async (path) => {
    const answer = await request_json(path, undefined, undefined, undefined, kept);
    if (!kept.has(path)) throw new Error(t('分享页面不包含这部分内容'));
    return answer;
  };
  const runs = await share_collect_reads(room_id, history_batch_path, keep);
  return { responses: Object.fromEntries(kept), runs };
}

/** A file's bytes as a data URL, so the share page needs nothing but itself. */
function data_url(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** This page's own HTML with its scripts, styles and member icons carried inside, and the room set before the scripts. */
async function share_page_html(share) {
  const read = async (path) => {
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) throw new Error(t('读取网页文件 {path} 失败', { path }));
    return response.text();
  };
  const page = await read("/");
  const icon_paths = new Set();
  const sources = {};
  for (const name of ["i18n.js", "markdown.js", "backup.js", "app.js", "modern.js", "modern.css", "markdown.css", "katex/katex.min.css"]) {
    sources[name] = await read(`/${name}`);
    for (const match of sources[name].matchAll(/\/icons\/[\w.-]+\.svg/g)) icon_paths.add(match[0]);
  }
  for (const path of icon_paths) {
    const response = await fetch(path).catch(() => null);
    if (!response?.ok) continue;
    const icon = await data_url(new Blob([await response.arrayBuffer()], { type: "image/svg+xml" }));
    for (const name of Object.keys(sources)) sources[name] = sources[name].replaceAll(path, icon);
  }
  // Scripts and styles go in as data URLs, so nothing in them can end the tag that carries them.
  const script = async (name, module = false) => `<script${module ? ' type="module" id="modern-script"' : ""} src="${await data_url(new Blob([sources[name]], { type: "text/javascript" }))}"></script>`;
  const style = async (name) => `<link rel="stylesheet" href="${await data_url(new Blob([sources[name]], { type: "text/css" }))}">`;
  // JSON as script text: "<" cannot close the tag, and the two line separators JSON allows are escaped too.
  const room_json = JSON.stringify(share).replace(SHARE_SCRIPT_UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const head = [
    `<meta name="robots" content="noindex, noarchive">`, `<meta name="referrer" content="no-referrer">`,
    // Pictures from other sites stay links: loading them would tell those sites who reads the page and when.
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src data: blob:; base-uri 'none'; form-action 'none'">`,
    `<meta property="og:title" content="${escape_html(share.title)} · AI CoDiscuss">`,
    `<meta property="og:description" content="${escape_html(share.description)}">`,
    await style("modern.css"), await style("markdown.css"), await style("katex/katex.min.css"),
    `<script>window.CODISCUSS_SHARE = ${room_json};</script>`,
    await script("i18n.js"), await script("markdown.js"), await script("backup.js"), await script("app.js"), await script("modern.js", true),
  ].join("\n  ");
  // Replacements are functions: as plain strings, "$&", "$`" and "$'" in the room's own text would be read as patterns.
  return page.replace(/<link[^>]*href="\/(?:modern\.css|modern\.js|markdown\.css|katex\/katex\.min\.css)[^"]*"[^>]*>\s*/g, () => "")
    .replace(/<script src="\/(?:i18n|markdown|backup|app)\.js[^"]*"><\/script>\s*/g, () => "")
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escape_html(share.title)} · AI CoDiscuss</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${escape_html(share.description)}">`)
    .replace("</head>", () => `  ${head}\n</head>`);
}


/**
 * What looks sensitive inside the attachments whose text can be read; images and other files are left to the owner. A file
 * that cannot be read is listed as unchecked rather than stopping the share.
 */
function share_file_spots(files) { return share_scan_files(files, share_file_bytes); }


/** Put one kind of attachment in the page being prepared, or leave it out: every file of it at once. */
function share_toggle_kind({ kind, include }) {
  const draft = share_draft;
  if (!draft || draft.phase !== "ready") return;
  draft.left_files = new Set(draft.left_files || []);
  for (const file of draft.files) if (share_file_kind(file.file_name) === kind) include ? draft.left_files.delete(file.route) : draft.left_files.add(file.route);
  save_share_selection(draft);
  publish_view();
}

/** Put one attachment in the page being prepared, or leave it out. */
function share_toggle_file({ route, include }) {
  const draft = share_draft;
  if (!draft || draft.phase !== "ready") return;
  draft.left_files = new Set(draft.left_files || []);
  if (include) draft.left_files.delete(route); else draft.left_files.add(route);
  save_share_selection(draft);
  publish_view();
}


/**
 * The project files the shared answers delivered, which the room shows as cards under each answer but a share page
 * cannot read from the computer: they go into the page as attachments of their answer when attachments are included
 * (user 2026-11-23). Adds them to `responses`' messages and returns their project location by route. Texts were already
 * cleaned, so paths are relative to the project; one that cannot be read is left out.
 */
async function share_delivered_files(responses, room_id, folders) {
  return share_find_delivered(responses, room_id, folders, async items => {
  try {
    const batch = await manage_room_files(room_id, { op: "stat-batch", items });
    if (batch.items?.length !== items.length) throw new Error("stat-batch");
    return batch.items;
  } catch {
    return share_parallel(items, SHARE_READ_CONCURRENCY, ({ root, path }) => read_room_files(room_id, path, 0, "", root).catch(() => null));
  }
  });
}

/** A carried file's bytes: an attachment from the room, a delivered file from the room's project on the computer. */
async function share_file_bytes(file) {
  if (!file.project) return read_room_file(file.route);
  const media = await read_room_media(file.room_id, file.project.path, file.project.root, () => {}, true);
  try { return new Uint8Array(await (await fetch(media.url)).arrayBuffer()); } finally { if (media.blob) URL.revokeObjectURL(media.url); }
}

/**
 * A file a share page carries, as a Blob: inlined in the page (a downloaded page, or a link published before 0.5.11), or
 * kept on the share site beside the page. One it does not carry was left out when the page was made.
 */
async function share_file_blob(path) {
  const match = /^data:([^;,]*);base64,(.*)$/s.exec(SHARE.attachments?.[path] || "");
  if (match) return new Blob([base64_to_bytes(match[2])], { type: match[1] });
  if (!SHARE.files?.[path]) throw Object.assign(new Error(t('分享页面不包含这个附件')), { status: 404 });
  const response = await fetch(`${location.pathname.replace(/\/$/, "")}/files/${path.split("/").at(-2)}`, { cache: "no-store" });
  if (!response.ok) throw Object.assign(new Error(t('附件读取失败（{status}）', { status: response.status })), { status: response.status });
  return new Blob([await response.arrayBuffer()], { type: SHARE.files[path].content_type });
}

/**
 * What a confirmed share page carries: the room's answers, and the attachments' bytes when the owner chose to include them;
 * `site` for the share site, which takes only some kinds of file.
 */
async function share_contents(draft, site = false) {
  const share = { room_id: draft.room_id, title: draft.title, description: draft.description, exported_at: draft.exported_at,
    responses: share_responses(draft, site) };
  const files = share_carried_files(draft, site);
  if (!files.length) return share;
  // The share site takes the files after the page (share_upload_files); the page lists them.
  if (site) {
    share.files = Object.fromEntries(files.map(file => [file.route, { content_type: file.site_type, bytes: file.size }]));
    return share;
  }
  share.attachments = {};
  for (const file of files) share.attachments[file.route] = await data_url(new Blob([await share_file_bytes(file)], { type: site ? file.site_type : file.content_type }));
  return share;
}

/** Include or leave out the attachments of the page being prepared; the first time they go in, their text is checked. */
async function share_include_files(include) {
  const draft = share_draft;
  if (!draft || draft.phase !== "ready") return;
  draft.include_files = Boolean(include);
  if (draft.include_files && !draft.file_spots) {
    // Read only now: a page shared without its attachments need not wait for them, nor fail on one.
    draft.phase = "checking";
    publish_view();
    draft.file_spots = await share_file_spots(draft.files);
    if (draft.phase === "checking") draft.phase = "ready";
  }
  save_share_selection(draft);
  publish_view();
}


// The share dialog's page: its stage ("preparing", "ready", "downloading", "publishing", "published"), what was found in
// it once read, and the published link once there is one.
const share_tasks = new Map();
let share_draft = null;
const managed_share_jobs = new Map();
const share_job_changes = new Map();
const dismissed_share_jobs = new Set();

/** Show the latest requested state of each job while its writes finish in order. */
function shown_share_jobs() {
  const jobs = new Map(managed_share_jobs);
  for (const [id, change] of share_job_changes) {
    if (change.job) jobs.set(id, change.job);
    else jobs.delete(id);
  }
  return [...jobs.values()];
}
let share_job_timer, share_job_read, selection_write = Promise.resolve();
function can_manage_shares() {
  return !SHARE && Boolean(state.launch.available || state.remote_rooms || relay_machine || state.admin?.local);
}
function share_job_request(op, job, fields = {}) {
  const room_id = job?.room_id;
  return local_launch_request("share-job", { op, room_id, locale: window.codiscuss_i18n?.locale, id: job?.id, token: room_id && localStorage.getItem("discuss-access:" + room_id), ...fields });
}
function schedule_share_jobs() {
  clearTimeout(share_job_timer);
  if (!document.hidden && shown_share_jobs().some(job => ["preparing","publishing"].includes(job.phase)))
    share_job_timer = setTimeout(share_job_refresh, 1500);
}
function remember_share_job(job, announce) {
  const prior = managed_share_jobs.get(job.id);
  if (prior && prior.updated_at > job.updated_at) return;
  managed_share_jobs.set(job.id, job);
  if (job.result && job.phase === "published" && prior && prior.phase !== "published") show_share_link(job.room_id, job.result);
  const draft = share_tasks.get(job.room_id);
  if (draft?.managed_id === job.id) {
    if (["failed", "cancelled"].includes(job.phase)) share_tasks.delete(job.room_id);
    else { draft.phase = job.phase; draft.upload = job.progress; draft.link = job.result; }
  }
  if (announce && prior?.phase !== job.phase) {
    const open = { label: job.phase === "published" ? t("查看分享卡") : t("打开分享"), onClick: () => share_job_action({ op: "open", job }) };
    const name = job.room_title;
    if (job.phase === "published") notify("info", t("「{name}」的分享链接已发布", { name }), { id: "share:" + job.id, duration: 20000, actions: [open, { label: t("复制链接"), onClick: () => copy_text(job.result.url) }] });
    if (job.phase === "ready") notify("info", t("「{name}」已整理好", { name }), { id: "share:" + job.id, duration: 20000, actions: [open] });
    if (job.phase === "failed") notify("error", t("分享失败：{reason}", { reason: job.error }), { id: "share:" + job.id, duration: 20000, actions: [{ label: t("重试"), onClick: () => share_job_action({ op: "retry", job }) }] });
  }
}
async function share_job_refresh() {
  if (!can_manage_shares() || share_job_read) return;
  const before = new Map(managed_share_jobs);
  const dismissed = new Set(dismissed_share_jobs);
  share_job_read = share_job_request("list");
  try {
    const { enabled, jobs } = await share_job_read;
    if (!enabled) return;
    for (const job of jobs) {
      if (!share_job_changes.has(job.id) && !dismissed_share_jobs.has(job.id) && before.get(job.id) === managed_share_jobs.get(job.id)) {
        remember_share_job(job, before.has(job.id));
      }
    }
    const listed = new Set(jobs.map(job => job.id));
    for (const id of dismissed) if (!listed.has(id)) dismissed_share_jobs.delete(id);
    for (const [id, job] of before) if (!share_job_changes.has(id) && managed_share_jobs.get(id) === job && !listed.has(id)) managed_share_jobs.delete(id);
    publish_view();
  } catch { /* A disconnected device resumes on focus or during the next active poll. */ }
  finally { share_job_read = null; schedule_share_jobs(); }
}
function share_job_draft(job) {
  if (!job.summary) return null;
  return { ...job.summary, title: job.summary.title || job.room_title, room_id: job.room_id, managed_id: job.id,
    phase: job.phase === "publishing" ? "publishing" : "ready",
    upload: job.phase === "publishing" || (job.phase === "failed" && job.progress?.revision) ? job.progress : null,
    link: job.result, days: job.selection?.days,
    include_files: job.selection?.include_files, left_files: new Set(job.selection?.left_files) };
}

async function open_share_job(job) {
  if (job.phase === "published") return open_share_card(job.room_id, job.result);
  const cached = share_tasks.get(job.room_id);
  const warm = cached?.managed_id === job.id && cached.phase !== "preparing" ? cached : share_job_draft(job);
  const shown = warm || { room_id: job.room_id, managed_id: job.id, title: job.room_title, phase: "preparing" };
  const selection = warm && JSON.stringify(managed_selection(shown));
  share_draft = shown;
  publish_view();
  try {
    await Promise.all([selection_write, share_job_changes.get(job.id)?.write]);
    if (share_draft !== shown) return;
    const { job: fresh } = await share_job_request("get", job);
    if (share_draft !== shown || (warm && (shown.phase === "checking" || selection !== JSON.stringify(managed_selection(shown))))) return;
    remember_share_job(fresh, false);
    const latest = managed_share_jobs.get(job.id);
    if (latest.phase === "published") return open_share_card(latest.room_id, latest.result);
    const ready = share_job_draft(latest);
    if (ready) {
      share_tasks.set(latest.room_id, ready);
      share_draft = ready;
    } else if (!warm) share_draft = null;
  } catch (error) {
    if (share_draft === shown && !warm) { share_draft = null; notify("error", error.message); }
  } finally { publish_view(); }
}

async function share_job_action({ op, job }) {
  if (op === "copy") return copy_text(job.result.url);
  if (op === "open") return open_share_job(job);
  const previous = share_job_changes.get(job.id);
  const retry_phase = !job.adjustable ? "preparing" : job.progress?.step === "preparing" ? "ready" : "publishing";
  const preview = op === "retry" ? { ...job, phase: retry_phase, error: "", progress: { step: retry_phase, done: 0, total: 0 } }
    : op === "cancel" ? { ...job, phase: "cancelled" } : null;
  const change = { job: preview };
  const cached = share_tasks.get(job.room_id);
  const opened = share_draft;
  if (op !== "retry") {
    if (cached?.managed_id === job.id) share_tasks.delete(job.room_id);
    if (opened?.managed_id === job.id) share_draft = null;
  }
  share_job_changes.set(job.id, change);
  change.write = (async () => {
    if (previous) await previous.write.catch(() => {});
    const reply = await share_job_request(op, job);
    if (reply.job) remember_share_job(reply.job, true);
    else { managed_share_jobs.delete(job.id); dismissed_share_jobs.add(job.id); }
    if (op !== "retry") {
      // An earlier queued change may have restored its draft after this click.
      const restored = share_tasks.get(job.room_id);
      if (restored?.managed_id === job.id) {
        share_tasks.delete(job.room_id);
        if (share_draft === restored) share_draft = null;
      }
    }
  })();
  publish_view();
  try { await change.write; }
  catch (error) {
    if (cached?.managed_id === job.id && !share_tasks.has(job.room_id)) share_tasks.set(job.room_id, cached);
    if (opened && opened === cached && !share_draft) share_draft = opened;
    notify("error", error.message);
  } finally {
    if (share_job_changes.get(job.id) === change) share_job_changes.delete(job.id);
    schedule_share_jobs();
    publish_view();
  }
}
function managed_selection(draft) {
  return { include_files: Boolean(draft.include_files), left_files: [...draft.left_files || []], days: draft.days || SHARE_DEFAULT_DAYS };
}
function save_share_selection(draft) {
  if (!draft?.managed_id) return;
  const selection = managed_selection(draft);
  selection_write = selection_write.then(() => share_job_request("select", { room_id: draft.room_id, id: draft.managed_id }, { selection }))
    .catch(error => notify("error", error.message));
}
function share_select_days(days) {
  if (share_draft && SHARE_DAYS.includes(days)) { share_draft.days = days; save_share_selection(share_draft); }
}


function share_open(room_id) {
  share_draft = share_tasks.get(room_id) || null;
  if (share_draft?.phase === "published") return open_share_card(room_id, share_draft.link);
  publish_view();
}

const share_card_writes = new Map();
const SHARE_CARD_TEXT_SAVE_MS = 400;

/** Wake the preceding edit so only the latest value of a field is sent after typing stops. */
function share_card_text_delay(draft, field) {
  const delays = draft.card_delays ||= new Map();
  delays.get(field)?.();
  return new Promise(resolve => {
    const flush = () => { clearTimeout(timer); delays.delete(field); resolve(); };
    const timer = setTimeout(flush, SHARE_CARD_TEXT_SAVE_MS);
    delays.set(field, flush);
  });
}

/** Both the directory and a publication notification open the same saved card. */
async function open_share_card(room_id, fallback) {
  const title = state.rooms.find(room => room.id === room_id)?.title || fallback?.card?.title || "";
  const warm = fallback?.url && fallback.card;
  const fields = ["question", "outcome", "cover", "copy"];
  const shown = { room_id, title, phase: warm ? "published" : "preparing", link: warm ? { ...fallback } : null };
  share_draft = shown;
  publish_view();
  try {
    await Promise.allSettled(fields.map(field => share_card_writes.get(room_id + "/" + field)));
    if (share_draft !== shown) return;
    const versions = { ...shown.card_versions };
    const pending = new Set(fields.filter(field => share_card_writes.has(room_id + "/" + field)));
    const saved = await request_json(`/api/rooms/${encodeURIComponent(room_id)}/share-card`);
    if (share_draft !== shown) return;
    const job = shown_share_jobs().find(item => item.result?.url === saved.url);
    const previous = fallback?.url === saved.url ? fallback : job?.result;
    const card = { title, members: [], stats: "", question: "", outcome: "", copy: "", ...previous?.card, ...saved.card };
    const same_link = Boolean(shown.link && shown.link.share_id === saved.share_id);
    if (same_link) for (const field of fields) {
      if (pending.has(field) || versions[field] !== shown.card_versions?.[field]) card[field] = shown.link.card[field];
      else if (shown.saved_card) shown.saved_card[field] = card[field];
    }
    const link = { ...previous, url: saved.url, expires_at: saved.expires_at, share_id: saved.share_id, card };
    const details = { room_id, title: card.title, phase: "published", link, cover_images: saved.images,
      sites: saved.sites || [], card_defaults: saved.defaults || null };
    share_draft = same_link ? Object.assign(shown, details) : details;
  } catch (error) {
    if (share_draft === shown && !warm) { share_draft = null; notify("error", error.message); }
  } finally { publish_view(); }
}

/** Preview immediately, then save each field in order. Delayed edits stay bound to the original link. */
async function edit_share_card({ field, value, room_id, share_id }) {
  const draft = share_draft;
  if (draft?.room_id !== room_id || draft.link?.share_id !== share_id) return;
  const card = draft.link.card;
  const key = room_id + "/" + field;
  const prior = share_card_writes.get(key);
  draft.saved_card ||= { ...card };
  const shown = value === null ? (field === "copy" ? "" : (draft.card_defaults?.[field] ?? "")) : value;
  draft.link = { ...draft.link, card: { ...card, [field]: shown } };
  const versions = draft.card_versions ||= {};
  const version = versions[field] = (versions[field] || 0) + 1;
  publish_view();
  const delay = (field === "cover" || value === null) ? undefined : share_card_text_delay(draft, field);
  const write = Promise.allSettled([prior, delay]).then(async () => {
    if (versions[field] !== version) return;
    await request_json(`/api/rooms/${encodeURIComponent(room_id)}/share-card`, { share_id, edits: { [field]: value } });
    draft.saved_card[field] = shown;
  });
  share_card_writes.set(key, write);
  try { await write; }
  catch (error) {
    if (versions[field] === version) draft.link = { ...draft.link, card: { ...draft.link.card, [field]: draft.saved_card[field] } };
    throw error;
  } finally {
    if (share_card_writes.get(key) === write) share_card_writes.delete(key);
    if (share_draft === draft && versions[field] === version) publish_view();
  }
}

function share_actions(draft, actions) {
  return { duration: 20000, actions: actions.map(([label, run]) => ({ label, onClick: () => {
    if (share_tasks.get(draft.room_id) === draft) return run();
    return share_prepare(draft.room_id);
  } })) };
}

async function browser_share_data(room_id, models) {
  const exported_at = new Date().toISOString();
  const [recorded, configuration] = await Promise.all([record_share_reads(room_id), models || ((state.launch.available || state.remote_rooms)
    ? local_launch_request("room-models", { room_id, quick: true, token: localStorage.getItem(`discuss-access:${room_id}`) }).catch(() => null) : null)]);
  const folders = [configuration?.project_directory, ...(configuration?.extra_directories || []).map(extra_directory_path)];
  const responses = share_payload(recorded.responses, room_id, folders);
  // The same page with its messages' attachments listed, used when the owner chooses to include them.
  const responses_with_files = share_payload(recorded.responses, room_id, folders, { attachments: true });
  const delivered = await share_delivered_files(responses_with_files, room_id, folders);
  const files = share_files(responses_with_files, room_id).map(file => ({ ...file, project: delivered.get(file.route) }));
  const room = responses[`/api/rooms/${room_id}`];
  const members = (room.members || []).filter(member => member.status !== "removed").map(member => member.label || display_name(member.name));
  const description = t('{members} 在同一个房间协作 · {messages} 条消息 · {runs} 次执行', { members: members.join("、"), messages: room.message_count, runs: recorded.runs });
  return { title: room.title, description, responses, responses_with_files, files, file_spots: null, include_files: false,
    materials: share_card_materials_info(responses),
    exported_at, runs: recorded.runs, spots: share_sensitive_spots(responses), phase: "ready" };
}

/** Read and clean one room for a share page, then let the owner see what looks sensitive before the file is made. */
async function share_prepare(room_id = state.room?.id) {
  if (!room_id) return;
  const previous = share_tasks.get(room_id);
  const active = shown_share_jobs().find(job => job.room_id === room_id && ["preparing","publishing","ready"].includes(job.phase));
  if (active) {
    if (active.phase === "ready") return share_job_action({ op: "open", job: active });
    notify("info", t("可在左侧“已分享”查看进度")); return;
  }
  if (previous && !previous.managed_id && previous.phase !== "published") return share_open(room_id);
  const draft = { room_id, title: state.rooms.find(room => room.id === room_id)?.title || "", phase: "preparing" };
  share_tasks.set(room_id, draft);
  const models = state.launch.room_models?.room_id === room_id ? state.launch.room_models : null;
  const open = () => share_open(room_id);
  notify("info", t('正在后台整理「{name}」', { name: draft.title }));
  publish_view();
  try {
    if (can_manage_shares()) {
      let reply;
      try { reply = await share_job_request("prepare", draft, { room_title: draft.title }); }
      catch (error) { if (error.status !== 404) throw error; }
      if (reply?.enabled) {
        share_tasks.delete(room_id);
        remember_share_job(reply.job, true); schedule_share_jobs();
        return;
      }
    }
    Object.assign(draft, await browser_share_data(room_id, models));
    notify("info", t('「{name}」已整理好', { name: draft.title }), share_actions(draft, [[t('打开分享'), open]]));
  } catch (error) {
    share_tasks.delete(room_id);
    if (share_draft === draft) share_draft = null;
    notify("error", t('生成分享网页失败：{value1}', { value1: error.message }), { duration: 20000,
      actions: [{ label: t('重试'), onClick: () => share_prepare(room_id) }] });
  } finally { publish_view(); }
}


/** Dismiss the dialog. Release a reviewed draft while keeping background tasks and published cards available. */
function share_cancel() {
  for (const flush of share_draft?.card_delays?.values() || []) flush();
  if (share_draft?.phase === "ready" && !share_draft.managed_id) share_tasks.delete(share_draft.room_id);
  share_draft = null;
  publish_view();
}

/** Make the confirmed share page: one read-only file anyone can open, without this computer's details. */
async function share_room() {
  const draft = share_draft;
  if (!draft || draft.phase !== "ready") return;
  const file_bytes = share_carried_files(draft, false).reduce((total, file) => total + file.size, 0);
  if (file_bytes > SHARE_FILE_MAX_BYTES) {
    notify("error", t('附件共 {size}，超过网页文件能带的 100 MB；请取消勾选部分附件，或改用“发布链接”。', { size: attachment_size(file_bytes) }));
    return;
  }
  draft.phase = "downloading";
  share_draft = null;
  notify("info", t('正在后台生成「{name}」的网页文件', { name: draft.title }));
  publish_view();
  try {
    let download = draft;
    if (draft.managed_id) {
      download = { room_id: draft.room_id, ...await browser_share_data(draft.room_id), ...managed_selection(draft), left_files: draft.left_files };
      const fingerprint = globalThis.crypto?.subtle && await share_fingerprint(download.responses, download.responses_with_files);
      if (fingerprint !== draft.fingerprint) {
        if (download.include_files) download.file_spots = await share_file_spots(download.files);
        share_tasks.set(draft.room_id, download); share_draft = download;
        notify("info", t("房间内容已更新，请核对后下载网页文件。")); return;
      }
    }
    const page = await share_page_html(await share_contents(download));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([page], { type: "text/html" }));
    link.download = `${draft.title.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60) || draft.room_id}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    share_tasks.delete(draft.room_id);
    if (share_draft === draft) share_draft = null;
    notify("info", t('已生成分享网页，请查看浏览器下载；发出前请打开核对一遍内容。'));
  } catch (error) {
    draft.phase = "ready";
    notify("error", t('生成分享网页失败：{value1}', { value1: error.message }), share_actions(draft, [[t('重试 / 查看'), () => share_open(draft.room_id)]]));
  } finally {
    publish_view();
  }
}

const share_changes = new Map();
const saved_share_links = new Map();

/** Project the latest intent, then the saved result, onto the public directory link. */
function share_link(room_id, { renewable = false } = {}) {
  const entry = share_changes.get(room_id) || saved_share_links.get(room_id);
  const link = entry ? entry.link : state.rooms.find(room => room.id === room_id)?.share_link;
  // The share site keeps an expired link until the operator purges it, and only renewing it still works then.
  return link && (renewable || Date.parse(link.expires_at) > Date.now()) ? link : null;
}

/** The share links of the rooms in the directory, by room, including expired ones still renewable (marked `expired`). */
function share_links() {
  return Object.fromEntries(state.rooms.map(room => [room.id, share_link(room.id, { renewable: true })]).filter(([, link]) => link)
    .map(([id, link]) => [id, Date.parse(link.expires_at) > Date.now() ? link : { ...link, expired: true }]));
}

/** Show a room's link as changed at once, before the next directory read carries it. */
function show_share_link(room_id, link) {
  const visible = link ? { url: link.url, expires_at: link.expires_at } : null;
  saved_share_links.set(room_id, { link: visible });
  state.rooms = state.rooms.map(room => room.id === room_id ? { ...room, share_link: visible } : room);
}

/** Retire a saved projection only after a fresh directory read confirms the same link and expiry. */
function confirm_share_directory(rooms, versions) {
  for (const room of rooms) {
    const entry = versions.get(room.id);
    if (!entry || saved_share_links.get(room.id) !== entry) continue;
    const link = room.share_link;
    if (link?.url === entry.link?.url && (!link || Date.parse(link.expires_at) === Date.parse(entry.link.expires_at))) {
      saved_share_links.delete(room.id);
    }
  }
}

/**
 * A room's share link with its manage token, kept with the room on the computer so any of the owner's devices can renew
 * or revoke it. A link an earlier version kept only in this browser moves there the first time it is asked for.
 */
async function share_link_record(room_id) {
  const { link } = await request_json(`/api/rooms/${encodeURIComponent(room_id)}/share-link`);
  if (link) return link;
  let local = null;
  try { local = JSON.parse(localStorage.getItem(`${SHARE_LINK_PREFIX}${room_id}`) || "null"); } catch { /* Nothing kept here. */ }
  if (!local?.id || !local.manage_token || Date.parse(local.expires_at) <= Date.now()) return null;
  const saved = await save_share_link(room_id, { share_id: local.id, url: local.url, manage_token: local.manage_token, expires_at: local.expires_at });
  try { localStorage.removeItem(`${SHARE_LINK_PREFIX}${room_id}`); } catch { /* It now lives with the room. */ }
  return saved;
}

/** Move every live link an earlier version kept in this browser to its room, so the "shared" list shows them all. */
async function migrate_local_share_links() {
  let keys = [];
  try { keys = Object.keys(localStorage).filter(key => key.startsWith(SHARE_LINK_PREFIX)); } catch { return; }
  for (const key of keys) {
    const room_id = key.slice(SHARE_LINK_PREFIX.length);
    if (!state.rooms.some(room => room.id === room_id)) continue;
    await share_link_record(room_id).catch(() => {});
  }
  if (keys.length) publish_view();
}

/** Keep (or with null, forget) a room's share link with the room, and show it in the directory at once. */
async function save_share_link(room_id, link) {
  const result = await request_json(`/api/rooms/${encodeURIComponent(room_id)}/share-link`, { link });
  show_share_link(room_id, result.link);
  return result.link;
}

/** Send one request to the share site; its error text, or the status, explains a refusal. */
async function share_site_request(method, path, body, token) {
  const headers = { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const response = await fetch(`${SHARE_SITE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", referrerPolicy: "no-referrer" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || t('分享站拒绝了这次请求（{status}）', { status: response.status })), { status: response.status });
  return result;
}

/** Upload on the connected computer or in the browser, and publish completed file counts. */
async function share_upload_files(draft, link, revision) {
  const files = share_carried_files(draft, true);
  draft.upload = { done: 0, total: files.length };
  publish_view();
  await share_parallel(files, SHARE_UPLOAD_CONCURRENCY, async file => {
    const bytes = await share_file_bytes(file);
    if (bytes.byteLength !== file.size) throw new Error(t('附件 {name} 在发布期间有变化，请重新打开“分享为网页…”再发布', { name: file.site_name }));
    const response = await fetch(`${SHARE_SITE}/api/shares/${encodeURIComponent(link.share_id)}/files/${file.route.split("/").at(-2)}?revision=${encodeURIComponent(revision)}`, {
      method: "PUT", body: bytes, cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": file.site_type, Authorization: `Bearer ${link.manage_token}` } });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(t('附件 {name} 上传失败：{value1}', { name: file.site_name, value1: result.error || response.status }));
    }
    draft.upload.done++;
    publish_view();
  });
}

/** Publish the confirmed share page on the share site, or replace the one this room already has there; the link is copied. */
async function share_publish(ttl_days = SHARE_DEFAULT_DAYS) {
  const draft = share_draft;
  if (!draft || (draft.phase && draft.phase !== "ready")) return;
  const days = SHARE_DAYS.includes(Number(ttl_days)) ? Number(ttl_days) : SHARE_DEFAULT_DAYS;
  if (draft.managed_id) {
    try {
      await selection_write;
      const { job } = await share_job_request("publish", { id: draft.managed_id, room_id: draft.room_id }, { selection: { ...managed_selection(draft), days } });
      remember_share_job(job, true); schedule_share_jobs();
      if (share_draft === draft) share_draft = null;
      notify("info", t('正在后台发布「{name}」', { name: draft.title }), { id: 'share:' + job.id, actions: [] });
    } catch (error) { notify("error", error.message); }
    publish_view(); return;
  }
  draft.phase = "publishing";
  try {
    const carried = share_carried_files(draft, true);
    const oversized = carried.find(file => file.size > SHARE_SITE_FILE_MAX_BYTES);
    if (oversized) {
      draft.phase = "ready";
      notify("error", t('附件 {name} 有 {size}，超过分享链接单个附件 100 MB 的上限；请取消勾选它。', { name: oversized.site_name, size: attachment_size(oversized.size) }));
      return;
    }
    const file_bytes = carried.reduce((total, file) => total + file.size, 0);
    if (file_bytes > SHARE_SITE_FILES_MAX_BYTES) {
      draft.phase = "ready";
      notify("error", t('附件合计 {size}，超过分享链接 300 MB 的上限；请取消勾选部分附件。', { size: attachment_size(file_bytes) }));
      return;
    }
    const body = { format: SHARE_FORMAT, ...await share_contents(draft, true), ttl_days: days };
    const bytes = new Blob([JSON.stringify(body)]).size;
    if (bytes > SHARE_MAX_BYTES) {
      draft.phase = "ready";
      notify("error", t('这个房间的文字整理后有 {size}，超过分享链接 5 MB 的上限；请改用“下载网页文件”。', { size: attachment_size(bytes) }));
      return;
    }
    draft.upload = null;
    draft.publication = null;
    if (share_draft === draft) share_draft = null;
    publish_view();
    notify("info", t('正在后台发布「{name}」', { name: draft.title }));
    const existing = await share_link_record(draft.room_id);
    let link, revision;
    try {
      const result = existing
        ? await share_site_request("PUT", `/api/shares/${encodeURIComponent(existing.share_id)}`, body, existing.manage_token)
        : await share_site_request("POST", "/api/shares", body);
      link = { share_id: result.id || existing.share_id, url: result.url || existing.url, manage_token: result.manage_token || existing.manage_token, expires_at: result.expires_at };
      revision = result.revision;
    } catch (error) {
      // The old link is gone from the site (expired, taken down or revoked elsewhere): publish anew.
      if (!existing || ![404, 410].includes(error.status)) throw error;
      const result = await share_site_request("POST", "/api/shares", body);
      link = { share_id: result.id, url: result.url, manage_token: result.manage_token, expires_at: result.expires_at };
      revision = result.revision;
    }
    // The link is out; keeping it with the room is what lets the owner renew or revoke it later, so a failure here is said.
    const card = { ...share_card(draft, link), expires: t("{time} 前有效", { time: format_display_datetime(link.expires_at) }) };
    const publication = card.publication = draft.publication = { revision, total: carried.length, ...(carried.length ? {} : { done: 0 }) };
    await save_share_link(draft.room_id, { ...link, card }).catch(error => notify("warning", t('链接已发布，但没能保存到房间，之后无法在这里续期或撤销：{value1}', { value1: error.message })));
    // The page is up; its attachments follow. A failed one leaves the link without it, and publishing again sends all anew.
    if (body.files) {
      try { await share_upload_files(draft, link, revision); }
      catch (error) {
        throw new Error(t('链接已发布，但附件没有传完，读者会看到“附件读取失败”；可再点“更新链接”重传。{value1}', { value1: error.message }));
      } finally {
        publication.done = draft.upload?.done;
        const route = `/api/rooms/${encodeURIComponent(draft.room_id)}/share-card`;
        if (revision && Number.isInteger(publication.done)) {
          await request_json(route, { share_id: link.share_id, publication: { revision, done: publication.done } }).catch(() => {});
        }
      }
    }
    const copied = await navigator.clipboard?.writeText(link.url).then(() => true, () => false);
    // The dialog turns into the published link itself, to copy or open; the room's own data is no longer needed.
    Object.assign(draft, { phase: "published", link: { url: link.url, share_id: link.share_id, expires_at: link.expires_at, copied: Boolean(copied), updated: Boolean(existing), card }, responses: null, responses_with_files: null });
    notify("info", t('「{name}」的分享链接已发布', { name: draft.title }), share_actions(draft, [
      [t('查看分享卡'), () => share_open(draft.room_id)], [t('复制链接'), () => copy_text(link.url)] ]));
  } catch (error) {
    draft.phase = "ready";
    notify("error", t('发布分享链接失败：{value1}', { value1: error.message }), share_actions(draft, [[t('重试 / 查看'), () => share_open(draft.room_id)]]));
  } finally {
    publish_view();
  }
}

/** Display the latest intent immediately; send writes for each room in click order. */
async function queue_share_change(room_id, link, write) {
  const previous = share_changes.get(room_id);
  const entry = { link };
  share_changes.set(room_id, entry);
  entry.write = previous ? previous.write.then(write, write) : Promise.resolve().then(write);
  publish_view();
  try { await entry.write; }
  finally {
    if (share_changes.get(room_id) === entry) share_changes.delete(room_id);
    publish_view();
  }
}

async function share_renew({ room_id, days = SHARE_DEFAULT_DAYS }) {
  const ttl_days = SHARE_DAYS.includes(Number(days)) ? Number(days) : SHARE_DEFAULT_DAYS;
  const current = share_link(room_id, { renewable: true });
  const preview = current && { ...current, expires_at: new Date(Date.now() + ttl_days * DAY_MS).toISOString() };
  const write = async () => {
    const link = await share_link_record(room_id);
    if (!link) throw new Error(t('这个房间没有可续期的分享链接'));
    let result;
    try { result = await share_site_request("POST", `/api/shares/${encodeURIComponent(link.share_id)}/renew`, { ttl_days }, link.manage_token); }
    catch (error) {
      if ([404, 410].includes(error.status)) await save_share_link(room_id, null).catch(() => {});
      throw error;
    }
    await save_share_link(room_id, { ...link, expires_at: result.expires_at });
    notify("info", t('已续期，{time} 前有效。', { time: format_display_datetime(result.expires_at) }));
  };
  try { await queue_share_change(room_id, preview, write); }
  catch (error) {
    notify("error", t('续期失败：{value1}', { value1: error.message }));
  }
}

/** Take a room's published link down now; the share site deletes its copy. */
async function share_revoke(room_id) {
  try {
    await queue_share_change(room_id, null, () => take_down_share(room_id));
    notify("info", t('分享链接已撤销，打开它的人会看到“分享不存在”。'));
  } catch (error) {
    notify("error", t('撤销分享链接失败：{value1}', { value1: error.message }));
  }
}

/** Copy a room's published link again. */
async function share_copy(room_id) {
  const link = share_link(room_id);
  if (link) await copy_text(link.url);
}

/** Download one complete room snapshot independently of visible filters or later navigation. */
async function backup_room(room_id = state.room?.id) {
  if (!room_id || state.backup_pending) return;
  state.backup_pending = true;
  element("backup-room").disabled = true;
  element("backup-room").textContent = t('正在备份…');
  publish_view();
  try {
    const snapshot = await request_json(`/api/rooms/${encodeURIComponent(room_id)}/backup`);
    snapshot.source_url = `${room_site()}/r/${encodeURIComponent(room_id)}`;
    await attach_local_members(snapshot, room_id);
    await window.discuss_backup.download_room_backup(snapshot, read_room_file);
    const task_messages = new Set((snapshot.tables.task_message_sources || []).map(row => row.message_id));
    const message_count = snapshot.tables.messages.filter(message => !task_messages.has(message.id)).length;
    show_toast(t('已生成备份（{value1} 条消息），请查看浏览器下载。', { value1: message_count }));
  } finally {
    state.backup_pending = false;
    element("backup-room").disabled = !state.room;
    element("backup-room").textContent = t('备份当前讨论');
    publish_view();
  }
}

/** Download several rooms, such as a folder or the whole directory, as one importable archive. */
async function backup_rooms({ ids, name }) {
  if (!ids.length || state.backup_pending) return;
  state.backup_pending = true;
  publish_view();
  try {
    const snapshots = [];
    for (const id of ids) {
      const snapshot = await request_json(`/api/rooms/${encodeURIComponent(id)}/backup`);
      // A batch export leaves drafts out: a room's may reach the per-room limit, and every room is held in memory at once.
      await attach_local_members(snapshot, id, { drafts: false });
      snapshots.push({ ...snapshot, source_url: `${room_site()}/r/${encodeURIComponent(id)}` });
    }
    await window.discuss_backup.download_rooms_backup(snapshots, name, read_room_file);
    notify("info", t('已生成 {value1} 个频道的备份，请查看浏览器下载。', { value1: snapshots.length }));
  } catch (error) {
    notify("error", t('导出失败，未生成备份：{value1}', { value1: error.message }));
    error.notified = true;
    throw error;
  } finally {
    state.backup_pending = false;
    publish_view();
  }
}

/** Add this machine's member software and sessions to an owned room's backup, so importing it here resumes the same sessions. */
async function attach_local_members(snapshot, room_id, { drafts = true } = {}) {
  const token = localStorage.getItem(`discuss-access:${room_id}`);
  if (!token || !state.launch.available) return;
  try {
    // Drafts can be large; a read that fails (a relayed device's answer limit, say) leaves them out, saying why.
    let result;
    try { result = await local_launch_request("room-profiles", { room_id, token, drafts }); }
    catch (error) {
      result = await local_launch_request("room-profiles", { room_id, token });
      result.drafts = { files: [], omitted: [t('草稿未能读取：{value1}', { value1: error.message })] };
    }
    if (result.local_members) snapshot.local_members = result.local_members;
    if (result.drafts) snapshot.local_drafts = result.drafts;
  } catch (error) { throw new Error(t('读取本机成员会话失败，未生成备份：{value1}', { value1: error.message })); }
}

/** The website copy of a backup: keep local data private and apply each adapter's restore policy. */
function import_body(snapshot) {
  const { local_members, local_drafts, ...body } = snapshot;
  if (!local_members) return body;
  const manual = new Set(Object.entries(local_members.participants || {}).filter(([, profile]) => window.discuss_backup.adapter_profile(profile.adapter)?.restore_manual).map(([name]) => name));
  const room_members = (body.tables?.room_members || []).map(row => manual.has(row.name) && row.status !== "removed"
    ? { ...row, access: "manual", adapter: "", session_mode: "new" } : row);
  return { ...body, tables: { ...body.tables, room_members } };
}

/** Register an imported room's exported members on this machine; returns one short line per member and any room-wide problem. */
async function restore_local_members(room, token, local_members) {
  if (!state.launch.available) return { members: [], problem: t('未连接本机服务，成员会话未恢复') };
  try {
    const result = await local_launch_request("room-restore", { room_id: room.id, token, local_members });
    return { members: result.members.map(member => ({ name: member.name, failed: member.status === "failed",
      text: member.status === "failed" ? t('未恢复：{value1}', { value1: member.error }) : member.status === "resumed" ? t('请回后接续原会话') : t('已改为手动接入，请回后在原窗口重新注册'),
      resume: member.resume || null })) };
  } catch (error) { return { members: [], problem: t('成员会话未恢复：{value1}', { value1: error.message }) }; }
}

/** Upload one imported room's original files to the new attachment IDs; returns how many were missing. */
async function upload_imported_files(room_id, token, mapping, files) {
  let missing = 0;
  for (const [old_id, new_id] of Object.entries(mapping)) {
    const data = files.get(old_id);
    try {
      if (!data) throw new Error(t('备份中没有该文件'));
      await post_room_file(`/api/rooms/${encodeURIComponent(room_id)}/attachments/${encodeURIComponent(new_id)}/import`, data, token);
    } catch { missing++; }
  }
  return missing;
}

/** Import every room in the chosen backup files into one folder (unfiled when null); each imported room is owned by this browser, existing rooms are skipped. */
async function import_rooms({ files, folder_id = null }) {
  if (!files?.length || state.backup_pending) return;
  state.backup_pending = true;
  const progress = state.import_progress = { done: false, rooms: [], errors: [] };
  publish_view();
  try {
    for (const file of files) {
      let rooms;
      try { rooms = await window.discuss_backup.read_room_archives(file); }
      catch (error) { progress.errors.push(error.message.includes(file.name) ? error.message : `${file.name}：${error.message}`); publish_view(); continue; }
      for (const { snapshot, files: originals } of rooms) {
        const item = { title: snapshot.tables?.rooms?.[0]?.title || file.name, status: "importing", members: [], problems: [] };
        progress.rooms.push(item);
        publish_view();
        const token = crypto.randomUUID() + crypto.randomUUID();
        try {
          const result = await request_json("/api/rooms/import", import_body(snapshot), token);
          item.title = result.title;
          if (result.skipped) { item.status = "skipped"; continue; }
          save_room_credentials({ id: result.id }, token);
          const missing = await upload_imported_files(result.id, token, result.attachments, originals);
          if (missing) item.problems.push(t('{value1} 个附件原文件缺失，消息中的这些附件无法打开', { value1: missing }));
          if (folder_id) await request_json(`/api/rooms/${result.id}/folder`, { actor: "用户", folder_id })
            .catch(error => item.problems.push(t('未放入文件夹：{value1}', { value1: error.message })));
          if (snapshot.local_members) {
            const { members, problem } = await restore_local_members(result, token, snapshot.local_members);
            item.members = members;
            if (problem) item.problems.push(problem);
          }
          item.status = "imported";
        } catch (error) { Object.assign(item, { status: "failed", error: error.message }); }
        finally { publish_view(); }
      }
    }
    await refresh_room();
  } finally {
    progress.done = true;
    state.backup_pending = false;
    publish_view();
  }
}

/** Execute a named view command, retaining existing retry and provenance rules. */
async function execute_view_action(name, value) {
  if (!["refresh", "create"].includes(name)) state.navigation_version++;
  const event = { preventDefault() {} };
  const actions = { open_share_card, edit_share_card, refresh: refresh_room, room: select_room, tab: select_tab,
    archives: toggle_archives, backup: backup_room, backup_rooms, share_job_refresh, share_job_action, share_select_days, share_open, share_prepare, share_room, share_cancel, share_publish, share_include_files, share_toggle_kind, share_toggle_file, share_revoke, share_renew, share_copy, import_rooms, manage_channel, retry_destruction, destroy_all_rooms, move_channel, create_folder, move_folder, rename_folder, delete_folder, sort_directory,
    send: recipient => send_from_composer(event, recipient), discard_sending, retry_sending, choose_attachments, remove_attachment, preview_attachment,
    create: ({ folder_id, accepted, rejected, auto_archive }) => submit_room(event, folder_id, { accepted, rejected, auto_archive }), quick_create: quick_create_room, welcome: open_welcome,
    save_context: () => save_context(event), save_topic: () => save_topic(event),
    filter: filter_view, reply: set_view_reply, cancel_reply, skip_turn,
    copy_cli: () => copy_context(), copy_background,
    download_member_access, copy_member_access_text, copy_member_join, copy_member_launch: name => copy_member_join(name, true), pause_discussion, restart_discussion, start_room_discussion, end_room_discussion, start_room_goal, update_room_goal, goal_control,
    save_launch_defaults, resume_launch, discard_launch, retry_launch_connection, check_launch_connection: load_launch_settings,
    load_room_configuration, save_room_configuration, interrupt_member, detach_execution, retry_delivery, retract_message, retract_latest, stop_room, stop_host_checkin, rewind_and_send, fork_room, change_member, reorder_speakers, invite_member, copy_room_member,
    change_members_presence, enable_room_workflow, move_workflow_members, sync_room_workflow, set_room_host_workflows,
    adopt_recommendation, rate_decision,
    queue_send: send_queued, queue_delete: delete_queued, question_answer: question_request,
    queue_reorder: ids => queue_request({ action: "reorder", ids }), queue_resume: () => queue_request({ action: "resume" }),
    queue_edit: edit_queued,
    copy_reading: () => copy_text(`${room_site()}/r/${state.room.id}`), copy: copy_text };
  try {
    await actions[name](value);
    return true;
  } catch (error) {
    if (!error.notified) notify("error", error.message);
    return false;
  } finally { publish_view(); }
}

/** Change channel colors while retaining the shared room, filters, and form drafts. */
function change_view_theme(theme) {
  apply_theme(theme);
  try { localStorage.setItem(THEME_STORAGE_KEY, document.documentElement.dataset.theme); } catch { /* Keep the session preference. */ }
}

window.discuss_view = { snapshot: view_snapshot, write_field: write_view_field, write_create_preferences, notify, load_decision_input, load_decision_page, rate_dispatch, load_dispatch_case, feedback_software, send_feedback, upload_feedback_file, upload_progress,
  apply_room_template, capture_create_template_draft, capture_room_template_draft, save_room_template, rename_room_template, delete_room_template, set_default_room_template,
  write_launch: write_launch_field, default_launch_entry, launch_ready, platform_configured, description_template, save_description_template, description_draft, write_description_draft, clear_card_drafts, preset_origin, preset_origin_info, preset_skilled, describe_member, set_chain_rounds, continue_chain, expert_presets, project_presets, reorder_expert_presets, load_project_presets, clear_project_presets, apply_expert_preset, unique_instance, member_label, default_name, label_draft, write_label_draft, preset_identity, save_expert_preset, delete_expert_preset, workflow_key, preset_key, write_room_connection, write_room_adapter, launch_clients: LAUNCH_CLIENTS,
  save_quota_pins, save_quota_plan, refresh_account_quotas, launch_model_state, sort_model_items, load_launch_models, write_launch_model, save_launch_api_key, create_launch_project, remove_launch_projects, display_path, write_scheduler, save_scheduler_api_key, save_search_api_key, check_scheduler, write_named_followup, write_create_discussion, write_create_goal, write_create_chain_rounds, write_create_relay_rounds, check_launch_api, launch_summary, launch_can_set_access, full_only_hint, pick_launch_directory, browse_local_directory, list_remote_directories, save_launch_projects, restore_launch_profile, reset_create_form, empty_discussion_message,
  start_drag: start_directory_drag, reconnect: reconnect_live_updates, stop_label, local_request: local_launch_request, open_steward, show_steward_room, request_steward, ensure_steward_configured,
  attachment_markup, link_attachment_placeholders, attachment_download_link, attachment_size, attachment_file_icon, add_attachments, drop_attachments, paste_attachments, visible_attachment_drafts, set_text_preview: (open) => { state.text_preview = open; }, set_image_viewer: (open) => { state.image_viewer = open; }, attachment_cloud_block,
  upload_composer_media_inputs, release_composer_media_inputs, snapshot_media_references, preview_media_reference, write_create_media,
  save_attachment_to_cloud: (file) => copy_attachment_to_cloud(file.room_id, file.id, file.file_name), attachment_url, attachment_relay_fallback, can_cloud_load_attachment, attachment_thumbnail_url, attachment_range_reader, read_zip_directory,
  attachment_first_hint,
  attachment_preview_download_url, download_attachment_via_cloud, open_attachment_local,
  can_cloud_open_attachment, open_attachment_url, attachment_url_is_external,
  write_expert: write_view_expert, add_instance: add_view_instance, add_preset: add_preset_instance, platform_of, execute: execute_view_action, theme: change_view_theme,
  reload_workflows, save_card_preset, import_expert, workflow_preset, write_create_workflow, write_create_host_workflows, write_create_api_max_requests, write_create_auto_destroy, write_create_image_generation, set_room_api_max_requests, set_room_image_generation, set_room_scheduler, set_room_extra_directories, set_room_project_directory,
  write_create_host_strategy, set_room_host_strategy, save_host_strategy_preset, delete_host_strategy_preset,
  admin: { register: register_admin, login: login_admin, logout: logout_admin,
    update_profile: update_admin_profile, avatar_from_file: admin_avatar_from_file, validate: validate_admin_form,
    sessions: admin_sessions, revoke: revoke_admin_sessions, change_password: change_admin_password },
  device: { recent_timings: () => recent_relay_times.slice(), request: device_request, pair: pair_this_device, take_scanned: take_scanned_pairing, invite: invite_device, renew: renew_this_device, forget: forget_pairing,
    label: device_label, prompt_confirm: () => state.device.prompt?.run(), prompt_cancel: () => state.device.prompt?.cancel() },
  request: request_json, room_patch, rewind_plan, load_earlier_messages, load_messages_until, can_retract_message, identities: IDENTITIES, platform_identity: name => PLATFORM_IDENTITIES[name], display_name, mention_handles, mentioned_members, render_room_markdown, sources: SOURCE_LABELS,
  set_member_access, set_member_model, set_member_prompt, manage_experience, start_experience_intent, refine_with_moss, chat_with_moss, read_system_prompts, read_prompt_preview, read_experience_dispatches, save_system_prompts, set_member_adapter, reload_room_models, experience_notification_link, save_intervention_reason, service_tier_label, participant_speed_tier, speed_tier_badge, load_storage, clean_storage, read_attachment_usage, clear_attachments, read_member_skills, read_room_files, manage_room_files, save_project_to_cloud, project_cloud_status, upload_project_via_cloud, upload_to_cloud_space, save_cloud_thumbnail, cloud_thumbnail_url, download_project_via_cloud, download_project_entry, preview_cloud_file, opened_on_this_computer, can_open_local, is_local_open_blocked, open_project_local, upload_project_file, upload_project_file_local, download_project_file, download_project_folder, room_title, read_room_page, local_page_info, local_page_url, open_project_preview, uses_direct_project_preview, read_room_media, read_room_thumbnail, project_media_route, project_media_url, read_execution_details, interject_execution, read_member_chat, send_member_chat, stop_member_chat, decide_chat_approval, pause_execution, limits_label, stop_reason_label, participant_model, participant_files, participant_session_hint, participant_access,
  turn_label, turn_guidance, round_groups, limit_rounds, progress_speaker, brief_meta, max_message_length: MAX_MESSAGE_LENGTH, provenance: message_provenance, format_time,
  download_private_attachment, discard_draft_upload, copy_text,
  rooms_read_seq: () => state.rooms_read_seq || 0 };

window.codiscuss_i18n?.on_timezone_change?.(() => {
  const time = document.querySelector("#detail-body [data-display-time]");
  if (time) time.textContent = format_display_datetime(time.dateTime);
});
restore_theme();
restore_directory_sort();
document.addEventListener("DOMContentLoaded", initialize);
