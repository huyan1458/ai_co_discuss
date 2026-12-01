import MarkdownIt from "markdown-it";
import { katex } from "@mdit/plugin-katex";
import markdown_it_cjk_friendly from "markdown-it-cjk-friendly";
import { FILE_MENTION_PATTERN } from "./file-mention.mjs";

// CJK-friendly emphasis lets `**结论。**后文` close after Chinese punctuation.
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true })
  .use(markdown_it_cjk_friendly)
  .use(katex, { delimiters: "all", throwOnError: false, trust: false, logger: () => "ignore" });

// Parse file links so we can render their labels without exposing the destination as a browser link.
const FILE_LINK = /^file:/i;
const FILE_IMAGE = /^file:[^?#]*\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)([?#].*)?$/i;
const valid_link = markdown.validateLink.bind(markdown);
markdown.validateLink = (url) => valid_link(url) || FILE_LINK.test(url);

/** Decode an absolute file URL without its query or fragment. */
function file_link_path(href) {
  if (!/^file:\/\//i.test(href)) return "";
  try {
    const { hostname, pathname } = new URL(href);
    const path = decodeURIComponent(pathname).replace(/\\/g, "/");
    if (!path.startsWith("/") || /[\u0000-\u001f]/.test(path) || path.split("/").some(part => part === "." || part === "..")) return "";
    return hostname ? `//${hostname}${path}` : path.replace(/^\/(?=[a-z]:\/)/i, "");
  } catch { return ""; }
}

/** Keep the basename in the original text/code tokens so emphasis and code formatting survive. */
function redact_file_label(tokens) {
  const leaves = tokens.filter(token => token.nesting === 0);
  if (!leaves.every(token => token.type === "text" || token.type === "code_inline")) return;
  const label = leaves.map(token => token.content).join("");
  const trimmed = label.trim();
  if (leaves.length === 1 && leaves[0].type === "code_inline" && FILE_LINK.test(trimmed)) {
    leaves[0].content = file_link_path(trimmed).split("/").filter(Boolean).at(-1) || "";
    return;
  }
  // A space after the POSIX root may be part of a directory name, not just prose like "/ notes".
  const posix_path = trimmed.startsWith("/") && (/\S/.test(trimmed[1] || "") || trimmed.includes("/", 1));
  if (!posix_path && !/^(?:[a-z]:[\\/]|\\(?=\S))/i.test(trimmed)) return;
  const path = trimmed.replace(/[\\/]+$/, "");
  const start = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  let offset = 0;
  const padding = label.indexOf(trimmed);
  const from = padding + start;
  const to = padding + path.length;
  for (const token of leaves) {
    const content = token.content;
    token.content = content.slice(Math.max(0, from - offset), Math.max(0, to - offset));
    offset += content.length;
  }
}

markdown.core.ruler.push("private_file_labels", (state) => {
  if (state.env?.local_file_links) return;
  for (const { children } of state.tokens) {
    if (!children) continue;
    let start = -1;
    children.forEach((token, index) => {
      if (token.type === "link_open" && FILE_LINK.test(token.attrGet("href") || "")) start = index + 1;
      if (token.type === "link_close" && start >= 0) {
        redact_file_label(children.slice(start, index));
        start = -1;
      }
    });
  }
});

// Platform skills the "/" menu inserts as `$id` (keep in step with PLATFORM_SKILL_COMMANDS in ChannelDiscussion.vue).
const PLATFORM_SKILLS = ["workflow-creator"];
const SKILL_PATTERN = new RegExp(`(^|[\\s(（，,。；;：:、])(\\$(?:${PLATFORM_SKILLS.join("|")}))(?![\\w-])`, "gu");
const SKILL_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg>';

// `#123` in room text names message 123; the page opens it on a delegated click on [data-message-ref].
// The lookbehind keeps escaped entities (`&#39;`) and words like `abc#1` plain, and leaves the number of an attachment
// placeholder (`[图片 #1]` / `[文件 #1]`) to the page, which links the whole placeholder to its file.
const MESSAGE_REF_PATTERN = /(?<![\w&#])(?<!\[(?:图片|文件) )#(\d{1,9})(?![\w-])/gu;

/** Whether a text token sits inside a Markdown link, where a nested button would break the link. */
function enclosing_link(tokens, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (tokens[cursor].type === "link_close") return null;
    if (tokens[cursor].type === "link_open") return tokens[cursor];
  }
  return null;
}

// Work on text tokens so mentions, skill and message references never alter code, URLs, or generated math.
markdown.renderer.rules.text = (tokens, index, options, environment) => {
  const content = tokens[index].content;
  const file_label = FILE_LINK.test(content);
  const link = file_label || (environment?.message_refs && content.includes("#")) ? enclosing_link(tokens, index) : null;
  const href = link?.attrGet("href") || "";
  const label = file_label && FILE_LINK.test(href)
    ? file_link_path(href).split("/").filter(Boolean).at(-1) || ""
    : content;
  let html = markdown.utils.escapeHtml(label).replace(SKILL_PATTERN, `$1<span class="skill-ref">${SKILL_ICON}$2</span>`);
  if (environment?.message_refs && !link) html = html.replace(MESSAGE_REF_PATTERN, '<button type="button" class="message-ref" data-message-ref="$1">#$1</button>');
  if (!environment?.mention) return html;
  return html.replace(FILE_MENTION_PATTERN, '$1<span class="mention">$2</span>').replace(environment.mention, '$1<span class="mention">$2</span>');
};
const local_link_path = (href, environment) => environment?.local_file_links && FILE_LINK.test(href) ? file_link_path(href) : "";
const inert_link = (href) => FILE_LINK.test(href) || /^data:/i.test(href);
markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  const href = tokens[index].attrGet("href") || "";
  if (inert_link(href)) {
    const path = local_link_path(href, environment);
    return path ? `<button type="button" class="markdown-file-link" data-project-file="${markdown.utils.escapeHtml(path)}" data-local-file-link>` : "";
  }
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.link_close = (tokens, index, options, environment, renderer) => {
  const href = enclosing_link(tokens, index)?.attrGet("href") || "";
  return inert_link(href) ? (local_link_path(href, environment) ? "</button>" : "") : renderer.renderToken(tokens, index, options);
};
const render_image = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
  const token = tokens[index], src = token.attrGet("src") || "";
  if (FILE_LINK.test(src) && (!environment?.local_file_images || !FILE_IMAGE.test(src))) {
    return markdown.utils.escapeHtml(renderer.renderInlineAsText(token.children, options, environment));
  }
  return render_image(tokens, index, options, environment, renderer);
};
// On request, block elements carry the 1-based source lines they come from, so a selection can be quoted by line.
// A file's leading YAML front matter (`---` … `---` on the first lines) is metadata, not text: shown as a small muted
// block, as Typora and other editors do, instead of a rule and a large setext heading. Only at the very top of a file.
markdown.block.ruler.before("hr", "front_matter", (state, start, end, silent) => {
  if (start !== 0 || state.blkIndent !== 0 || state.src.slice(state.bMarks[0], state.eMarks[0]).trim() !== "---") return false;
  let line = 1;
  while (line < end && state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]).trim() !== "---") line++;
  if (line >= end || line === 1) return false;
  if (silent) return true;
  const token = state.push("front_matter", "div", 0);
  token.block = true;
  token.map = [0, line + 1];
  token.content = state.getLines(1, line, 0, false).replace(/\n$/, "");
  state.line = line + 1;
  return true;
});
markdown.renderer.rules.front_matter = (tokens, index) => {
  const token = tokens[index];
  const lines = token.attrGet("data-source-lines");
  return `<pre class="markdown-front-matter"${lines ? ` data-source-lines="${lines}"` : ""}>${markdown.utils.escapeHtml(token.content)}</pre>\n`;
};
markdown.core.ruler.push("source_lines", (state) => {
  if (!state.env?.source_lines) return;
  for (const token of state.tokens) {
    if (token.map && token.block && token.nesting !== -1 && token.type !== "inline") token.attrSet("data-source-lines", `${token.map[0] + 1}-${token.map[1]}`);
  }
});
markdown.renderer.rules.table_open =() => '<div class="markdown-table" role="region" aria-label="表格，可横向滚动" tabindex="0"><table>\n';
markdown.renderer.rules.table_close = () => "</table></div>\n";
// Cell content sits in a block whose floor width follows its text (markdown.css clamps it), so once a wide table
// scrolls sideways a column of sentences keeps a readable line instead of shrinking to a few characters.
const CJK_PATTERN = /[⺀-鿿가-힯＀-￯]/u;
const cell_text_width = (text) => [...text].reduce((width, character) => width + (CJK_PATTERN.test(character) ? 1 : 0.55), 0);
for (const cell of ["th", "td"]) {
  markdown.renderer.rules[`${cell}_open`] = (tokens, index, options, environment, renderer) => {
    const inline = tokens[index + 1];
    const width = inline?.type === "inline" ? cell_text_width(inline.content) : 0;
    return `${renderer.renderToken(tokens, index, options)}<div class="markdown-cell" style="--cell-text-width:${width.toFixed(1)}em">`;
  };
  markdown.renderer.rules[`${cell}_close`] = (tokens, index, options, environment, renderer) => `</div>${renderer.renderToken(tokens, index, options)}`;
}
// Code blocks carry a copy button; the page copies the adjacent <pre> text through a delegated click on [data-copy-code].
const render_fence = markdown.renderer.rules.fence;
const COPY_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
const is_visual_fence = (token) => token.type === "fence" && token.info.trim() === "visual";
const code_block = (html) => `<div class="markdown-code"><button type="button" class="markdown-copy" data-copy-code title="复制代码" aria-label="复制代码">${COPY_ICON}</button>${html}</div>\n`;
markdown.renderer.rules.fence = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const { visual_label, visual_blocks } = environment || {};
  if (!visual_label || !is_visual_fence(token)) return code_block(render_fence(tokens, index, options, environment, renderer));
  const slot = visual_blocks ? ` data-visual-slot="${visual_blocks.push(token.content) - 1}"` : "";
  return `<div class="channel-visual-slot"${slot}><span class="channel-visual-caption">${markdown.utils.escapeHtml(visual_label)}</span></div>\n`;
};

/** Keep the surrounding Markdown intact while replacing each visual with a short non-executable line. */
export function collapse_visual_fences(text, label) {
  if (!String(text || "").includes("visual")) return text;
  const fences = markdown.parse(text, {}).filter(is_visual_fence);
  if (!fences.length) return text;
  const lines = text.split(/\r\n?|\n/);
  for (const { map: [start, end] } of fences.reverse()) lines.splice(start, end - start, `\n${label}\n`);
  return lines.join("\n");
}

/**
 * Render stored Markdown as safe HTML; the source text remains unchanged.
 * `mentions` are the names @ calls members by (their display names); any other @text, such as a member ID, stays plain.
 * The boundaries match the page's own @ parsing, so only what names a member looks like a mention.
 * With `source_lines`, block elements get `data-source-lines="first-last"` (a file preview quotes selections by line).
 * With `message_refs`, `#123` outside code and links becomes a button carrying `data-message-ref="123"`.
 * With `local_file_links`, file URLs become room preview buttons. By default only the label is shown.
 * With `local_file_images`, project previews can resolve local image URLs through the computer.
 */
export function render_markdown(text, mentions = [], { source_lines = false, message_refs = false, local_file_links = false, local_file_images = false, visual_label = "", visual_blocks } = {}) {
  const handles = [...new Set(mentions.filter(Boolean))].sort((left, right) => right.length - left.length)
    .map(handle => markdown.utils.escapeHtml(handle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const mention = handles.length ? new RegExp(`(^|[\\s(（，,。；;：:、])(@(?:${handles.join("|")}))(?![\\w-])`, "gu") : null;
  return markdown.render(text, { mention, source_lines, message_refs, local_file_links, local_file_images, visual_label, visual_blocks });
}
