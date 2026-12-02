import { strFromU8, strToU8, unzip, zip } from "fflate";
export { adapter_profile } from "../runner/adapters/profiles.mjs";

const DOWNLOAD_RELEASE_MS = 60000;
const FILENAME_TITLE_LIMIT = 80;
const BACKUP_README = `AI CoDiscuss 聊天室备份

完整数据.json：指定聊天室在导出时的数据库快照，保留全部原始字段、编号和关联。
讨论记录.md：便于离线阅读的资料、消息原文与发言安排，正文以文本块原样保留。

备份不受网页分页、搜索或当前标签限制；未保存的输入草稿不属于服务器数据。
仅保存本聊天室及其所属文件夹信息，不包含其他聊天室或账号。
从运行本机服务的电脑导出时，完整数据.json 另含 local_members：本机成员的软件、模型、目录和会话 ID（不含凭据与密钥），在同一台电脑导入后用于续接原会话；导入时不会上传到网站。
附件/：本聊天室已发送附件的原文件，与完整数据中的附件编号对应。
外部网页、外链图片和外部附件仅保留原链接，不下载其内容；未发送的上传不在备份内。
这是导出时刻的快照，之后的新消息不在包内。
导入：在任一共议网站的房间目录选“导入房间”并选择本 ZIP，即建成可继续使用的副本；已有同一房间时跳过。
`;
const BATCH_README = `AI CoDiscuss 房间批量备份

每个子文件夹是一个房间的完整备份，结构与单个房间备份相同（完整数据.json、讨论记录.md、附件/）。
在任一共议网站的房间目录选“导入房间”并选择本 ZIP，可一次导入全部房间；已有同一房间时跳过。
`;

/** Wrap original text safely, including embedded Markdown fences and HTML. */
function original_block(value) {
  const text = value ?? "";
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** Convert one message and its separate provenance rows to a readable record. */
function message_markdown(message, details, summary, attachments) {
  const submitted_by = details?.submitted_by || (["cli", "api", "url", "user"].includes(message.source) ? message.author : "用户");
  const lines = [`<a id="message-${message.id}"></a>`, `### #${message.id} · ${message.author}`,
    `时间：${message.created_at}；来源：${message.source}；职责：${details?.kind || "opinion"}；代发/提交者：${submitted_by}`];
  if (message.reply_to) lines.push(`回复：[#${message.reply_to}](#message-${message.reply_to})`);
  if (summary?.text) lines.push(`简述（作者：${summary.author}）：`, original_block(summary.text));
  lines.push("原文：", original_block(message.text));
  for (const file of attachments) {
    if (file.cleared_at) { lines.push(`附件：${original_block(file.file_name)}

已清理（${file.cleared_at}），原文件不在资料包中 · ${file.size} 字节 · SHA-256: ${file.sha256}`); continue; }
    const path = attachment_archive_path(file).split("/").map(part => encodeURIComponent(part).replace(/[()]/g,
      char => `%${char.charCodeAt(0).toString(16)}`)).join("/");
    lines.push(`附件：${original_block(file.file_name)}\n\n[下载原文件](${path}) · ${file.size} 字节 · SHA-256: ${file.sha256}`);
  }
  return lines.join("\n\n");
}

/** Render the complete snapshot as text without interpreting message HTML. */
export function room_markdown(snapshot) {
  const tables = snapshot.tables;
  const room = tables.rooms[0];
  const settings = tables.topic_settings[0];
  const request = tables.room_user_requests?.[0];
  const user_request = request?.text ?? "";
  const background = settings?.background;
  const brief = tables.room_briefs[0];
  const details = new Map(tables.message_details.map((row) => [row.message_id, row]));
  const summaries = new Map(tables.message_summaries.map((row) => [row.message_id, row]));
  const task_messages = new Set((tables.task_message_sources || []).map((row) => row.message_id));
  const messages = tables.messages.filter((message) => !task_messages.has(message.id));
  const session_plans = (tables.session_requests || []).filter((request) => request.purpose === "discuss");
  const members = new Map((tables.room_members || []).map((member) => [member.id, member.name]));
  const member_requests = new Map((tables.member_requests || []).map((row) => [row.id, row]));
  const lines = ["# 讨论记录", original_block(room.title),
    `房间：${room.id}；创建：${room.created_at}；导出：${snapshot.exported_at}`,
    `来源：${snapshot.source_url || "未记录"}`, `消息：${messages.length} 条；发言安排：${session_plans.length} 项`,
    `目录状态：${tables.room_directory[0]?.archived ? "已存档" : "使用中"}；文件夹：${tables.topic_folders[0]?.name || "未分组"}`,
    "## 目标", original_block(room.goal)];
  if (settings) lines.push(`主持人：${settings.host}`, "参与配置：", original_block(settings.experts),
    "## 用户原文", original_block(user_request), "## 背景", original_block(background), "## 讨论边界", original_block(settings.boundaries),
    "## 当前焦点", original_block(settings.focus));
  if (brief) lines.push("## 主持简报", `覆盖至 #${brief.until}；更新：${brief.updated_at}`, original_block(brief.text));
  if (tables.discussion_limits?.[0]) lines.push("## 讨论上限", original_block(JSON.stringify(tables.discussion_limits[0], null, 2)));
  lines.push("## 共识与分歧", `覆盖至 #${room.state_until}`, original_block(room.state_text),
    "## 全部消息");
  for (const message of messages) lines.push(message_markdown(message, details.get(message.id), summaries.get(message.id),
    (tables.attachments || []).filter(file => file.message_id === message.id)));
  if (!messages.length) lines.push("暂无消息。");
  // Private chats are deleted with the room, so the copy taken before destroying it carries them too.
  const chats = tables.private_chats || [];
  if (chats.length) lines.push("## 私聊");
  for (const chat of chats) lines.push(`### 私聊 #${chat.id} · ${members.get(chat.member_id) || `成员 #${chat.member_id}`}`,
    `状态：${chat.status}；时间：${new Date(chat.created_at * 1000).toISOString()}`, "你：", original_block(chat.text), "回复：", original_block(chat.reply || ""));
  lines.push("## 全部发言安排");
  for (const request of session_plans) {
    const member_request = member_requests.get(request.member_request_id);
    const answer_id = member_request?.answer_id;
    const label = members.get(request.member_id) || `成员 #${request.member_id}`;
    lines.push(`<a id="session-${request.session_id}-request-${request.id}"></a>`,
      `### 会话 ${request.session_id} · 安排 #${request.id} · ${label}`,
      `轮次：${request.round}；位置：${request.position}；状态：${request.status}；创建：${request.created_at}`,
      original_block(request.question));
    if (answer_id) lines.push(`回答：[#${answer_id}](#message-${answer_id})`);
  }
  if (!session_plans.length) lines.push("暂无发言安排。");
  return lines.join("\n\n") + "\n";
}

/** Decode a base64 file body. */
function base64_bytes(data) {
  return Uint8Array.from(atob(data), char => char.charCodeAt(0));
}

/** Escape text for an HTML page; message text is shown as written, never interpreted as markup. */
function escape_html(text) {
  return String(text ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

/** A self-contained page of the room's messages and private chats that opens with a double click. */
export function room_html(snapshot) {
  const tables = snapshot.tables, room = tables.rooms[0];
  const task_messages = new Set((tables.task_message_sources || []).map(row => row.message_id));
  const members = new Map((tables.room_members || []).map(member => [member.id, member.name]));
  const card = (who, when, text) => `<article><header><b>${escape_html(who)}</b><time>${escape_html(when)}</time></header><div>${escape_html(text)}</div></article>`;
  const messages = tables.messages.filter(message => !task_messages.has(message.id)).map(message => {
    const files = (tables.attachments || []).filter(file => file.message_id === message.id)
      .map(file => file.cleared_at ? `<span>${escape_html(file.file_name)}（已清理）</span>`
        : `<a href="${escape_html(attachment_archive_path(file))}">${escape_html(file.file_name)}</a>`).join(" ");
    return card(`#${message.id} ${message.author}`, message.created_at, message.text) + (files ? `<p class="files">${files}</p>` : "");
  });
  const chats = (tables.private_chats || []).map(chat => card(`私聊 · ${members.get(chat.member_id) || chat.member_id}`,
    new Date(chat.created_at * 1000).toISOString(), `你：${chat.text}\n\n回复：${chat.reply || ""}`));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape_html(room.title)}</title><style>body{font:15px/1.6 system-ui,sans-serif;max-width:860px;margin:2em auto;padding:0 1em;color:#1f2328}
article{border:1px solid #d0d7de;border-radius:8px;padding:.8em 1em;margin:.8em 0}header{display:flex;justify-content:space-between;gap:1em;margin-bottom:.4em}
time{color:#656d76;font-size:.85em}article div{white-space:pre-wrap;word-break:break-word}.files{margin:-.4em 0 1em 1em;font-size:.9em}</style></head>
<body><h1>${escape_html(room.title)}</h1><p>${escape_html(room.goal)}</p><p>导出：${escape_html(snapshot.exported_at)} · 消息 ${messages.length} 条</p>
<h2>消息</h2>${messages.join("\n") || "<p>暂无消息。</p>"}${chats.length ? `<h2>私聊</h2>${chats.join("\n")}` : ""}</body></html>
`;
}

/** Keep each archived filename unique and portable without trusting path separators. */
export function attachment_archive_path(file) {
  const name = file.file_name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "附件";
  return `附件/${file.id}_${name}`;
}

/** Read a managed attachment from this site. */
async function read_site_file(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("附件下载失败");
  return new Uint8Array(await response.arrayBuffer());
}

/** Fetch only the room's managed attachment bytes, not arbitrary URLs in message text, and check them against the record. */
async function fetch_attachment(file, read_file = read_site_file) {
  let bytes;
  try { bytes = await read_file(`/api/rooms/${encodeURIComponent(file.room_id)}/attachments/${encodeURIComponent(file.id)}/content?download=1`); }
  catch { throw new Error(`附件下载失败：${file.file_name}，未生成备份`); }
  if (bytes.length !== file.size) throw new Error(`附件不完整：${file.file_name}，未生成备份`);
  // Large files kept in object storage record only their size, so there is no digest to compare.
  if (file.sha256 && globalThis.crypto?.subtle) {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(value => value.toString(16).padStart(2, "0")).join("");
    if (digest !== file.sha256) throw new Error(`附件校验失败：${file.file_name}，未生成备份`);
  }
  return bytes;
}

/** Add one room's snapshot, readable record and original files under a folder prefix. */
async function add_room_files(files, full_snapshot, prefix, load_attachment) {
  const { local_drafts, ...snapshot } = full_snapshot;
  files[`${prefix}完整数据.json`] = strToU8(JSON.stringify(snapshot, null, 2) + "\n");
  files[`${prefix}讨论记录.md`] = strToU8(room_markdown(snapshot));
  files[`${prefix}讨论记录.html`] = strToU8(room_html(snapshot));
  // Files members wrote in their draft folders and never posted; they go when the room is destroyed.
  for (const draft of local_drafts?.files || []) files[`${prefix}草稿/${draft.path}`] = base64_bytes(draft.data);
  if (local_drafts?.omitted?.length) files[`${prefix}草稿/未包含的文件.txt`] = strToU8(`以下文件超过资料包上限，未包含：\n${local_drafts.omitted.join("\n")}\n`);
  // Cleared files have no bytes left; their records stay in 完整数据.json.
  for (const file of (snapshot.tables.attachments || []).filter(item => !item.cleared_at)) files[prefix + attachment_archive_path(file)] = [await load_attachment(file), { level: 0 }];
}

/** Compress archive entries, resolving only once the whole package exists. */
function compress(files) {
  return new Promise((resolve, reject) => {
    zip(files, { level: 6 }, (error, data) => error ? reject(error) : resolve(data));
  });
}

/** Make a title usable as a portable file or folder name. */
function safe_title(title) {
  return [...title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")].slice(0, FILENAME_TITLE_LIMIT).join("").replace(/[. ]+$/, "") || "讨论";
}

/** Package a versioned snapshot and all published original files without partial success. */
export async function create_room_archive(snapshot, load_attachment = fetch_attachment) {
  const files = { "备份说明.txt": strToU8(BACKUP_README) };
  await add_room_files(files, snapshot, "", load_attachment);
  return compress(files);
}

/** Package several rooms, one folder each, so the whole set imports in one step. */
export async function create_rooms_archive(snapshots, load_attachment = fetch_attachment) {
  const files = { "备份说明.txt": strToU8(BATCH_README) };
  for (const snapshot of snapshots) {
    const room = snapshot.tables.rooms[0];
    await add_room_files(files, snapshot, `${safe_title(room.title)}_${room.id}/`, load_attachment);
  }
  return compress(files);
}

/** Read every room backup in a single or batch ZIP (or a bare 完整数据.json), with original files keyed by attachment ID. */
export async function read_room_archives(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (file.name.toLowerCase().endsWith(".json")) return [{ snapshot: JSON.parse(strFromU8(bytes)), files: new Map() }];
  const entries = await new Promise((resolve, reject) => unzip(bytes, (error, data) => error ? reject(new Error(`${file.name} 不是有效的 ZIP 备份`)) : resolve(data)));
  const rooms = Object.keys(entries).filter(path => /^(?:[^/]+\/)?完整数据\.json$/.test(path)).map(path => {
    const prefix = path.slice(0, -"完整数据.json".length), snapshot = JSON.parse(strFromU8(entries[path]));
    const files = new Map((snapshot.tables?.attachments || []).map(item => [item.id, entries[prefix + attachment_archive_path(item)]]).filter(([, data]) => data));
    return { snapshot, files };
  });
  if (!rooms.length) throw new Error(`${file.name} 中没有房间备份（完整数据.json）`);
  return rooms;
}

/** Start a browser download of a finished archive. */
function save_archive(archive, name) {
  const url = URL.createObjectURL(new Blob([archive], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  try { link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_RELEASE_MS); }
}

/** Start a browser download after the whole archive has been successfully built. */
export async function download_room_backup(snapshot, read_file) {
  const archive = await create_room_archive(snapshot, file => fetch_attachment(file, read_file));
  save_archive(archive, `${safe_title(snapshot.tables.rooms[0].title)}_${snapshot.exported_at.replace(/[:.]/g, "-")}.zip`);
}

/** Download plain files (path → bytes) as one ZIP named after `name`, such as a project folder. */
export async function download_files(files, name) {
  save_archive(await compress(files), `${safe_title(name)}_${new Date().toISOString().replace(/[:.]/g, "-")}.zip`);
}

/** Download several rooms as one batch archive named after the selection. */
export async function download_rooms_backup(snapshots, name, read_file) {
  const archive = await create_rooms_archive(snapshots, file => fetch_attachment(file, read_file));
  save_archive(archive, `${safe_title(name)}_${new Date().toISOString().replace(/[:.]/g, "-")}.zip`);
}
