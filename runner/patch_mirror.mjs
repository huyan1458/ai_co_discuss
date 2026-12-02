/** External invitation mirror, immutable snapshots, and byte-exact proposals. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { byte_hash, patch_excluded, patch_path, raw_text, REPO_PULL_CHUNK, REPO_PULL_LIMIT } from './repo_read.mjs';
import { t } from './i18n.mjs';

const MAX_FILES = 50;
const MAX_BYTES = 8 * REPO_PULL_LIMIT;
const MAX_PROPOSAL_FILES = 20;
const MAX_PATCH_BYTES = 65536;
const MAX_TOTAL_PATCH_BYTES = 131072;
const DIFF_CONTEXT = 3;
const DIFF_SEARCH_BUDGET = 1_000_000;
const ROOT_ID = /^[0-9a-f]{16}$/;
const HASH = /^[0-9a-f]{64}$/;
const NO_NEWLINE = '\\ No newline at end of file';
const HIGH_SENSITIVITY = /^(?:\.(?:agents|claude|github|codex)\/|scripts\/|(?:\.gitmodules|package\.json)$)|(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i;

function error(message, params) { throw new Error(t(message, params)); }
function info(path) {
  try { return lstatSync(path); }
  catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
}

/** Normalize the trusted invitation path, then check all entries below it without following aliases. */
function draft_root(draft, create = false) {
  const root = resolve(draft);
  if (create) mkdirSync(root, { recursive: true });
  try { return realpathSync.native(root); }
  catch (cause) {
    if (cause.code === 'ENOENT' && !info(root)) return root;
    throw cause;
  }
}

function checked(draft, path, create = false, directory = false) {
  const target = resolve(path);
  const anchor = info(draft);
  if (!anchor) return null;
  if (!anchor.isDirectory() || anchor.isSymbolicLink())
    error('镜像路径不是普通文件或目录：{path}', { path: draft });
  if (target === draft) return directory ? draft : null;
  const relative_path = relative(draft, target);
  if (isAbsolute(relative_path) || relative_path === '..' || relative_path.startsWith('..' + sep))
    error('补丁文件须位于本邀请的草稿目录内');
  let current = draft;
  const parts = relative_path.split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const folder = index < parts.length - 1 || directory;
    const entry = info(current);
    if (!entry) {
      if (folder && create) { mkdirSync(current); continue; }
      return null;
    }
    if (entry.isSymbolicLink() || !(folder ? entry.isDirectory() : entry.isFile() && entry.nlink === 1) ||
        realpathSync.native(current) !== current) error('镜像路径不是普通文件或目录：{path}', { path: current });
  }
  return target;
}

function load(draft, path) {
  if (!checked(draft, path)) return null;
  if (lstatSync(path).size > REPO_PULL_LIMIT) error('镜像文件超过 1 MiB：{path}', { path });
  const bytes = readFileSync(path);
  if (bytes.length > REPO_PULL_LIMIT) error('镜像文件超过 1 MiB：{path}', { path });
  return bytes;
}

function save(draft, path, bytes) {
  checked(draft, dirname(path), true, true);
  checked(draft, path);
  const temp = join(dirname(path), `.codiscuss-${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
  try { renameSync(temp, path); }
  finally { if (info(temp)) unlinkSync(temp); }
}

function validate_path(path) {
  if (!patch_path(path) || patch_excluded(path)) error('提案不允许使用路径：{path}', { path });
  return path;
}

function root_number(root) {
  if (!Number.isSafeInteger(root) || root < 0 || root >= 20) error('请用 --root 指定开放目录序号');
  return root;
}

function repository(draft, root) {
  root_number(root);
  return { draft, work: join(draft, 'mirror', String(root)), base: join(draft, '.base', String(root)),
    index: join(draft, '.base', `${root}.json`) };
}

function manifest(repo) {
  const stored = load(repo.draft, repo.index);
  return stored ? JSON.parse(stored.toString('utf8')) : { files: {}, root_id: null };
}

/** Bind a root number to its stable remote identity before any draft is proposed. */
export function mirror_pin(draft, root, root_id) {
  if (!ROOT_ID.test(root_id)) return;
  draft = draft_root(draft, true);
  const repo = repository(draft, root), index = manifest(repo);
  if (!index.root_id) save(draft, repo.index, Buffer.from(JSON.stringify({ ...index, root_id })));
}

function text_bytes(bytes, path) {
  const decoded = raw_text(bytes);
  if (!decoded.ok) error('提案文件不是 UTF-8 纯文本：{path}', { path });
  return decoded.text;
}

function case_key(path) { return path.toUpperCase().toLowerCase(); }
function check_names(paths) {
  const folded = paths.map(case_key);
  const seen = new Set(folded);
  if (seen.size !== paths.length) error('提案包含大小写折叠后的重名路径');
  if (folded.some(path => path.split('/').slice(0, -1).some((_, index) => seen.has(path.split('/').slice(0, index + 1).join('/')))))
    error('提案路径不能同时是文件和目录');
}

function quota(manifests) {
  const files = manifests.flatMap(item => Object.values(item.files));
  if (files.length > MAX_FILES || files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES)
    error('镜像额度为每个邀请最多 50 个文件、8 MiB');
}

async function remote_bytes(call, root, path) {
  let offset = 0, head, chunks = [];
  do {
    const part = await call('pull', { root, path, offset, ...(head ? { read_id: head.read_id, sha256: head.sha256 } : {}) });
    head ??= part;
    const chunk = Buffer.from(part.data_base64 ?? '', 'base64');
    const size = head.total_bytes, next = offset + chunk.length;
    if (!ROOT_ID.test(head.root_id) || !HASH.test(head.sha256) || !Number.isSafeInteger(head.read_id) || head.read_id < 1 ||
        !Number.isSafeInteger(size) || size < 0 || size > REPO_PULL_LIMIT || part.path !== path || part.root !== root ||
        part.read_id !== head.read_id || part.sha256 !== head.sha256 || part.root_id !== head.root_id || part.total_bytes !== size ||
        part.offset !== offset || chunk.length !== Math.min(REPO_PULL_CHUNK, size - offset) ||
        part.next_offset !== (next < size ? next : null)) error('拉取的文件分块不一致：{path}', { path });
    chunks.push(chunk);
    offset = part.next_offset;
  } while (offset !== null);
  const bytes = Buffer.concat(chunks);
  if (byte_hash(bytes) !== head.sha256) error('拉取的文件哈希不一致：{path}', { path });
  text_bytes(bytes, path);
  return { bytes, hash: head.sha256, root_id: head.root_id };
}

function roots(draft) {
  const directory = join(draft, '.base');
  if (!checked(draft, directory, false, true)) return [];
  return readdirSync(directory).filter(name => /^(0|[1-9]\d*)\.json$/.test(name)).map(name => Number(name.slice(0, -5)));
}

function base_bytes(repo, path, entry) {
  if (!entry) return null;
  const bytes = load(repo.draft, join(repo.base, path));
  if (bytes === null || byte_hash(bytes) !== entry.hash)
    error('镜像基线缺失或已改变：{path}', { path });
  return bytes;
}

function update_pull(draft, root, path, source) {
  const repo = repository(draft, root), current = manifest(repo);
  if (current.root_id && current.root_id !== source.root_id) error('对方开放目录已经改变，请重新建立镜像');
  check_names([...new Set([...Object.keys(current.files), path])]);
  const entry = Object.hasOwn(current.files, path) ? current.files[path] : null;
  const old = base_bytes(repo, path, entry), working = load(draft, join(repo.work, path));
  const clean = entry ? working?.equals(old) : working === null;
  const accepted = working?.equals(source.bytes) === true;
  const files = { ...current.files, [path]: { hash: source.hash, size: source.bytes.length } };
  // Refresh never clobbers drafts or silently rebases them onto different upstream bytes.
  if (entry && !clean && !accepted && entry.hash !== source.hash) error('远端文件和镜像草稿都已修改：{path}', { path });
  const next = { root_id: source.root_id, files };
  quota([next, ...roots(draft).filter(value => value !== root).map(value => manifest(repository(draft, value)))]);
  check_work_quota(draft, root, path, Math.max(source.bytes.length, clean ? 0 : working?.length || 0));
  save(draft, join(repo.base, path), source.bytes);
  if (clean) save(draft, join(repo.work, path), source.bytes);
  save(draft, repo.index, Buffer.from(JSON.stringify(next)));
  return { path, state: clean || accepted ? 'unchanged' : working === null ? 'delete' : 'modify' };
}

/** Pull selected files into an invitation's mirror and record their unmodified bases. */
export async function mirror_pull(draft, options, call) {
  const { root, paths, refresh } = options;
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_FILES) error('请指定 1 至 50 个要拉取的文件');
  paths.forEach(validate_path);
  check_names(paths);
  draft = draft_root(draft, true);
  const repo = repository(draft, root), files = [];
  for (const path of paths) {
    const current = manifest(repo);
    if (!refresh && Object.hasOwn(current.files, path)) {
      files.push({ path, state: 'already_pulled' });
    } else files.push(update_pull(draft, root, path, await remote_bytes(call, root, path)));
  }
  return { ok: true, root, directory: repo.work, files };
}

/** Remove the working file without losing its immutable base (or discard a new draft). */
export function mirror_rm(draft, { root, path }) {
  draft = draft_root(draft);
  const repo = repository(draft, root);
  const target = checked(draft, join(repo.work, validate_path(path)));
  if (!target) error('镜像中没有此文件：{path}', { path });
  unlinkSync(target);
  return { ok: true, root, path };
}

function scan(draft, work) {
  if (!checked(draft, work, false, true)) return [];
  const paths = [];
  const pending = [[work, '']];
  while (pending.length) {
    const [parent, relative] = pending.pop();
    for (const name of readdirSync(parent)) {
      const path = relative + name, child = join(parent, name);
      validate_path(path);
      if (info(child)?.isDirectory()) {
        checked(draft, child, false, true);
        pending.push([child, path + '/']);
      } else {
        checked(draft, child);
        paths.push(path);
        if (paths.length > MAX_FILES) error('镜像额度为每个邀请最多 50 个文件、8 MiB');
      }
    }
  }
  return paths;
}

function mirror_entries(draft, root) {
  const repo = repository(draft, root), index = manifest(repo);
  const paths = [...new Set([...Object.keys(index.files), ...scan(draft, repo.work)])].sort();
  check_names(paths);
  const files = paths.map(path => {
    validate_path(path);
    const base = base_bytes(repo, path, Object.hasOwn(index.files, path) ? index.files[path] : null);
    const after = load(draft, join(repo.work, path));
    return { path, base, after, op: base === null ? 'create' : after === null ? 'delete' : base.equals(after) ? 'unchanged' : 'modify' };
  });
  return { root, root_id: index.root_id, files };
}

function mirror_roots(draft) {
  const directory = join(draft, 'mirror');
  const working = checked(draft, directory, false, true) ? readdirSync(directory).filter(name => /^(0|[1-9]\d*)$/.test(name)).map(Number) : [];
  return [...new Set([...roots(draft), ...working])].sort((left, right) => left - right);
}

function check_work_quota(draft, root, path, length) {
  const other = mirror_roots(draft).flatMap(value => mirror_entries(draft, value).files
    .filter(file => value !== root || file.path !== path).map(file => Math.max(file.base?.length || 0, file.after?.length || 0)));
  if (other.length >= MAX_FILES || other.reduce((sum, size) => sum + size, length) > MAX_BYTES)
    error('镜像额度为每个邀请最多 50 个文件、8 MiB');
}

/** Read or replace UTF-8 in one working mirror file, never its immutable base. */
export function mirror_file(draft, address, replace) {
  const parts = /^(0|[1-9]\d*)\/(.+)$/u.exec(address);
  if (!parts) error('镜像工具路径须使用 目录序号/相对路径');
  const root = Number(parts[1]), path = validate_path(parts[2]);
  draft = draft_root(draft, !!replace);
  const repo = repository(draft, root), target = join(repo.work, path), current = load(draft, target);
  const text = current === null ? null : text_bytes(current, path);
  if (!replace) {
    if (text === null) error('镜像中没有此文件：{path}', { path });
    return text;
  }
  const next = replace(text);
  if (typeof next !== 'string' || /\p{Cs}/u.test(next)) error('提案文件不是 UTF-8 纯文本：{path}', { path });
  const bytes = Buffer.from(next);
  if (bytes.length > REPO_PULL_LIMIT) error('镜像文件超过 1 MiB：{path}', { path });
  text_bytes(bytes, path);
  const index = manifest(repo);
  check_names([...new Set([...Object.keys(index.files), ...scan(draft, repo.work), path])]);
  check_work_quota(draft, root, path, Math.max(bytes.length, Object.hasOwn(index.files, path) ? index.files[path].size : 0));
  save(draft, target, bytes);
  return { ok: true, path: address, bytes: bytes.length };
}

/** List mirror changes, including manually saved drafts and pending deletions. */
export function mirror_status(draft, options = {}) {
  return mirror_status_at(draft_root(draft), options);
}

function mirror_status_at(draft, { root } = {}) {
  const entries = (root === undefined ? mirror_roots(draft) : [root]).map(value => mirror_entries(draft, value));
  const files = entries.flatMap(item => item.files);
  if (files.length > MAX_FILES || files.reduce((sum, file) => sum + Math.max(file.base?.length || 0, file.after?.length || 0), 0) > MAX_BYTES)
    error('镜像额度为每个邀请最多 50 个文件、8 MiB');
  return { ok: true, roots: entries.map(item => ({ ...item, files: item.files.map(({ path, op }) => ({ path, op })) })) };
}

function lines(text) { return text.match(/[^\n]*\n|[^\n]+$/g) || []; }
function record(prefix, line) { return prefix + line + (line.endsWith('\n') ? '' : `\n${NO_NEWLINE}\n`); }
function headers(path, op) { return `--- ${op === 'create' ? '/dev/null' : 'a/' + path}\n+++ ${op === 'delete' ? '/dev/null' : 'b/' + path}\n`; }
function range(start, count) { return `${count ? start + 1 : start},${count}`; }
function git_headers(path, op) {
  const mode = op === 'create' ? 'new file mode 100644\n' : op === 'delete' ? 'deleted file mode 100644\n' : '';
  return `diff --git a/${path} b/${path}\n${mode}` + headers(path, op);
}

/** Trace the shortest line edit path (Myers LCS), with bounded search on unrelated inputs. */
function diff_trace(before, after) {
  let budget = DIFF_SEARCH_BUDGET;
  const trace = [new Map([[1, 0]])];
  for (let depth = 0; depth <= before.length + after.length; depth++) {
    const prior = trace.at(-1), tips = new Map();
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      if (--budget < 0) return null;
      const previous = prior_diagonal(prior, depth, diagonal);
      let old = prior.get(previous) + Number(previous < diagonal);
      let next = old - diagonal;
      while (old < before.length && next < after.length && before[old] === after[next]) {
        if (--budget < 0) return null;
        old++;
        next++;
      }
      if (old >= before.length && next >= after.length) return trace;
      tips.set(diagonal, old);
    }
    trace.push(tips);
  }
  return null;
}

function prior_diagonal(prior, depth, diagonal) {
  return diagonal === -depth || (diagonal !== depth && prior.get(diagonal - 1) < prior.get(diagonal + 1))
    ? diagonal + 1 : diagonal - 1;
}

function diff_edits(before, after) {
  if (!before.length || !after.length) return before.length || after.length ? [[0, 0, before.length, after.length]] : [];
  const trace = diff_trace(before, after);
  if (!trace) return [[0, 0, before.length, after.length]];
  const edits = [];
  let old = before.length, next = after.length;
  for (let depth = trace.length - 1; depth > 0; depth--) {
    const diagonal = old - next;
    const previous = prior_diagonal(trace[depth], depth, diagonal);
    const start_old = trace[depth].get(previous), start_next = start_old - previous;
    edits.push([start_old, start_next, start_old + Number(previous < diagonal), start_next + Number(previous > diagonal)]);
    old = start_old;
    next = start_next;
  }
  return edits.reverse();
}

/** Group edits separated by up to two context windows, keeping coordinates for both file versions. */
function diff_hunks(before, after) {
  let common_head = 0, common_tail = 0;
  while (common_head < Math.min(before.length, after.length) && before[common_head] === after[common_head]) common_head++;
  while (common_tail < Math.min(before.length, after.length) - common_head
    && before.at(-1 - common_tail) === after.at(-1 - common_tail)) common_tail++;
  const edits = diff_edits(before.slice(common_head, before.length - common_tail), after.slice(common_head, after.length - common_tail));
  const hunks = [];
  let added = 0, removed = 0;
  for (const edit of edits) {
    const [old, next, old_end, next_end] = edit.map(index => index + common_head);
    const prior = hunks.at(-1);
    if (!prior || old - prior.old_end > 2 * DIFF_CONTEXT) hunks.push({ old, next, old_end, next_end, edits: [] });
    const hunk = hunks.at(-1);
    hunk.edits.push([old, next, old_end, next_end]);
    hunk.old_end = old_end;
    hunk.next_end = next_end;
    added += next_end - next;
    removed += old_end - old;
  }
  return { hunks, added, removed };
}

function render_hunk(hunk, before, after) {
  const lead = Math.min(DIFF_CONTEXT, hunk.old);
  const tail = Math.min(DIFF_CONTEXT, before.length - hunk.old_end);
  const start = hunk.old - lead, end = hunk.old_end + tail;
  const body = [];
  let cursor = start;
  for (const [old, next, old_end, next_end] of hunk.edits) {
    body.push(...before.slice(cursor, old).map(line => record(' ', line)));
    // Edits on the search-budget fallback can exceed JavaScript's call-argument limit.
    for (let index = old; index < old_end; index++) body.push(record('-', before[index]));
    for (let index = next; index < next_end; index++) body.push(record('+', after[index]));
    cursor = old_end;
  }
  body.push(...before.slice(cursor, end).map(line => record(' ', line)));
  return `@@ -${range(start, end - start)} +${range(hunk.next - lead, hunk.next_end - hunk.next + lead + tail)} @@\n${body.join('')}`;
}

function diff(file) {
  const { path, op, base, after } = file;
  const before = base === null ? [] : lines(text_bytes(base, path));
  const next = after === null ? [] : lines(text_bytes(after, path));
  const { hunks, added, removed } = diff_hunks(before, next);
  return { patch: git_headers(path, op) + hunks.map(hunk => render_hunk(hunk, before, next)).join(''), added, removed };
}

function packaged(file, generated = diff(file)) {
  return { path: file.path, op: file.op, base_sha256: file.base === null ? null : byte_hash(file.base),
    after_sha256: file.after === null ? null : byte_hash(file.after), ...generated };
}

function patch_size(files) {
  const sizes = files.map(file => Buffer.byteLength(file.patch));
  if (sizes.some(size => size > MAX_PATCH_BYTES) || sizes.reduce((sum, size) => sum + size, 0) > MAX_TOTAL_PATCH_BYTES)
    error('提案补丁超过单文件 64 KiB 或合计 128 KiB');
}

/** Admit a submission file only within the specific invitation's draft tree. */
export function draft_file(draft, file) {
  return checked_draft_file(resolve(draft), draft_root(draft), file);
}

function checked_draft_file(original, draft, file) {
  const path = relative(original, resolve(file));
  const target = path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
    ? join(draft, path) : resolve(file);
  if (target === draft) error('补丁文件须位于本邀请的草稿目录内');
  const verified = checked(draft, target);
  if (!verified) error('找不到补丁文件');
  return verified;
}

function patch_blocks(bytes) {
  if (!bytes.length || bytes.length > MAX_TOTAL_PATCH_BYTES) error('提案补丁须为 1 至 128 KiB');
  const records = lines(text_bytes(bytes, 'patch'));
  if (records.some(line => !line.endsWith('\n'))) error('补丁记录必须以 LF 结尾');
  const blocks = [];
  let block = [];
  for (const line of records) {
    if (line.startsWith('diff --git ') && block.length) { blocks.push(block); block = []; }
    block.push(line.slice(0, -1));
  }
  if (block.length) blocks.push(block);
  return blocks;
}

function unquote_path(path) {
  if (!path.startsWith('"')) return path;
  // Git C-quoted names can include octal UTF-8 bytes. Nothing else may follow the closing quote.
  if (!/^"(?:[^"\\]|\\(?:[0-7]{3}|["\\]))*"$/.test(path)) error('不支持的 Git 补丁路径');
  const body = path.slice(1, -1), parts = [];
  for (let index = 0; index < body.length;) {
    const escaped = /^\\([0-7]{3}|["\\])/.exec(body.slice(index));
    if (escaped) { parts.push(Buffer.from([escaped[1].length === 3 ? parseInt(escaped[1], 8) : escaped[1].charCodeAt(0)])); index += escaped[0].length; }
    else { const item = String.fromCodePoint(body.codePointAt(index)); parts.push(Buffer.from(item)); index += item.length; }
  }
  return text_bytes(Buffer.concat(parts), 'patch');
}

function patch_header(block) {
  const head = block[0]?.startsWith('diff --git ') ? block.shift() : null;
  const mode = /^(?:new file mode|deleted file mode) /.test(block[0]) ? block.shift() : null;
  const index = block[0]?.startsWith('index ') ? block.shift() : null;
  if (index && !/^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64}(?: 100644)?$/.test(index)) error('不允许二进制或文件模式变更');
  const matching = git_names(head);
  if (!block.length && matching && ['new file mode 100644', 'deleted file mode 100644'].includes(mode)) {
    return { path: validate_path(matching), op: mode.startsWith('new ') ? 'create' : 'delete' };
  }
  const first = block.shift(), second = block.shift();
  if (!first?.startsWith('--- ') || !second?.startsWith('+++ ')) error('须提供标准文本 unified diff，不支持重命名或复制');
  const old = unquote_path(first.slice(4).replace(/\t$/, '')), next = unquote_path(second.slice(4).replace(/\t$/, ''));
  if (!(old === '/dev/null' || old.startsWith('a/')) || !(next === '/dev/null' || next.startsWith('b/')) ||
      (old === '/dev/null' && next === '/dev/null')) error('补丁文件头不合法');
  const op = old === '/dev/null' ? 'create' : next === '/dev/null' ? 'delete' : 'modify';
  const path = validate_path((op === 'create' ? next : old).slice(2));
  if (op === 'modify' && next.slice(2) !== path) error('提案不支持重命名或复制');
  if (mode && mode !== (op === 'create' ? 'new file mode 100644' : op === 'delete' ? 'deleted file mode 100644' : '')) error('不允许文件模式变更');
  if (head && matching !== path) error('Git 补丁头与文件路径不一致');
  return { op, path };
}

function git_names(head) {
  if (!head) return null;
  const names = head.slice('diff --git '.length);
  if (names.length > 17000) return null; // Two 512-code-point paths in Git's bytewise octal quoting.
  for (const { index } of names.matchAll(/ /g)) {
    const before = decode_git_name(names.slice(0, index)), after = decode_git_name(names.slice(index + 1));
    if (before?.startsWith('a/') && after === 'b/' + before.slice(2)) return before.slice(2);
  }
  return null;
}

function decode_git_name(value) {
  try { return unquote_path(value); } catch { return null; }
}

function read_hunk(records, start, before, output, cursor, path) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(records[start]);
  if (!match) error('补丁块头不合法：{path}', { path });
  const counts = [Number(match[2] ?? 1), Number(match[4] ?? 1)];
  const old = Number(match[1]) - (counts[0] ? 1 : 0), next = Number(match[3]) - (counts[1] ? 1 : 0);
  if (old < cursor || old > before.length || next !== output.length + old - cursor) error('补丁行号不匹配：{path}', { path });
  for (let index = cursor; index < old; index++) output.push(before[index]);
  let index = start + 1, position = old, added = 0, removed = 0;
  while (index < records.length && !records[index].startsWith('@@ ')) {
    const row = records[index++], prefix = row[0];
    if (![' ', '+', '-'].includes(prefix)) error('补丁行不合法：{path}', { path });
    let value = row.slice(1) + '\n';
    if (records[index] === NO_NEWLINE) { value = value.slice(0, -1); index++; }
    if (prefix !== '+') {
      if (before[position++] !== value) error('补丁与镜像基线不符：{path}', { path });
      counts[0]--;
    }
    if (prefix !== '-') { output.push(value); counts[1]--; }
    if (prefix === '+') added++;
    if (prefix === '-') removed++;
  }
  if (counts.some(count => count !== 0)) error('补丁行数不匹配：{path}', { path });
  return { index, position, added, removed };
}

function apply_patch_data(block, before, path) {
  const output = [];
  let start = 0, cursor = 0, added = 0, removed = 0;
  while (start < block.length) {
    const hunk = read_hunk(block, start, before, output, cursor, path);
    start = hunk.index;
    cursor = hunk.position;
    added += hunk.added;
    removed += hunk.removed;
  }
  if (output.some((line, index) => !line.endsWith('\n') && (index !== output.length - 1 || cursor !== before.length)))
    error('无换行标记必须位于文件最后一行：{path}', { path });
  return { after: Buffer.from(output.join('') + before.slice(cursor).join('')), added, removed };
}

function patch_file_entries(original, repo, file) {
  const index = manifest(repo), path = checked_draft_file(original, repo.draft, file);
  if (lstatSync(path).size > MAX_TOTAL_PATCH_BYTES) error('提案补丁须为 1 至 128 KiB');
  return patch_blocks(readFileSync(path)).map(block => {
    if (Buffer.byteLength(block.join('\n') + '\n') > MAX_PATCH_BYTES) error('提案补丁超过单文件 64 KiB 或合计 128 KiB');
    const { path, op } = patch_header(block);
    const base = base_bytes(repo, path, Object.hasOwn(index.files, path) ? index.files[path] : null);
    if ((op === 'create') !== (base === null)) error('补丁与已登记镜像基线不匹配：{path}', { path });
    const before = base === null ? [] : lines(text_bytes(base, path));
    const { after, added, removed } = apply_patch_data(block, before, path);
    if (after.length > REPO_PULL_LIMIT || (op === 'delete' && after.length) || (op === 'modify' && after.equals(base)) ||
        (op === 'create' && removed) || (op === 'delete' && added))
      error('补丁未生成预期文件：{path}', { path });
    const patch = git_headers(path, op) + (block.length ? block.join('\n') + '\n' : '');
    return { path, op, base, after: op === 'delete' ? null : after, generated: { patch, added, removed } };
  });
}

async function checked_proposal(call, root, root_id, files) {
  if (!files.length || files.length > MAX_PROPOSAL_FILES) error('提案须包含 1 至 20 个修改文件');
  check_names(files.map(file => file.path));
  patch_size(files);
  const expected = files.map(({ path, base_sha256 }) => ({ path, base_sha256 }));
  const state = await call('stat', { root, files: expected });
  if (!ROOT_ID.test(state.root_id) || (root_id && root_id !== state.root_id) || state.root !== root) error('对方开放目录已经改变，请重新建立镜像');
  if (!Array.isArray(state.results) || state.results.length !== files.length) error('远端没有返回完整的文件检查结果');
  const conflicts = files.filter((file, index) => state.results[index]?.path !== file.path ||
    state.results[index]?.status !== (file.op === 'create' ? 'missing' : 'unchanged'));
  if (conflicts.length) error('远端文件已改变或未先拉取：{paths}。前版已应用时，请先运行 repo pull --refresh 再续改。', { paths: conflicts.map(file => file.path).join(', ') });
  const patch_sha256 = byte_hash(JSON.stringify(files.map(file => [file.path, file.op, file.base_sha256, file.after_sha256, file.patch])));
  return { version: 1, root, root_id: state.root_id, patch_sha256, files };
}

/** Build one proposal from mirror edits or a Git diff, pinning it to the current remote root and base hashes. */
export async function mirror_proposal(draft, { root, patch_file }, call) {
  const original = resolve(draft);
  draft = draft_root(draft);
  const status = mirror_status_at(draft);
  if (root === undefined) {
    const candidates = patch_file ? status.roots : status.roots.filter(item => item.files.some(file => file.op !== 'unchanged'));
    if (candidates.length !== 1) error('请用 --root 指定一个提案目录');
    root = candidates[0].root;
  }
  const repo = repository(draft, root), index = manifest(repo);
  if (!index.root_id) error('请先用 repo ls 或 repo pull 确认提案目录');
  const changes = patch_file ? patch_file_entries(original, repo, patch_file) : mirror_entries(draft, root).files.filter(file => file.op !== 'unchanged');
  const files = changes.map(file => ({ ...packaged(file, file.generated), high_sensitivity: mirror_high_sensitivity(file.path) }));
  return checked_proposal(call, root, index.root_id, files);
}

/** Mark paths requiring explicit owner confirmation in local previews. */
export const mirror_high_sensitivity = path => HIGH_SENSITIVITY.test(path);
