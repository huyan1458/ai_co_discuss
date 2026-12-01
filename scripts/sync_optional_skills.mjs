/**
 * Synchronize optional shipped skills between the maintainer's local skill directory and `skills/<name>/` in this repo,
 * enforcing a strict runtime file manifest, pre-write symlink/path guards, atomic target swaps, and residue checks.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKILL_NAME = 'forum-browsing';
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const FORUM_SITES = ['bilibili', 'douyin', 'hackernews', 'jike', 'linuxdo', 'reddit', 'v2ex', 'weixin', 'x', 'xhs', 'youtube', 'zhihu'];
export const FORUM_BROWSING_FILES = [
  'SKILL.md',
  'references/cross-source.md',
  'references/health.md',
  'references/setup.md',
  ...FORUM_SITES.map(site => `references/${site}.md`),
  'scripts/browser_common.py',
  'scripts/check.py',
  'scripts/common.py',
  'scripts/video_common.py',
  ...FORUM_SITES.map(site => `scripts/${site}.py`),
].sort();

const EXCLUDED_NAMES = new Set(['__pycache__', '.pytest_cache', '.DS_Store', 'Thumbs.db']);
const EXCLUDED_PATHS = new Set(['references/maintenance.md']);
const EXCLUDED_PATTERNS = [
  /\.py[co]$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /(?:^|\/)cookies[^/]*\.(?:txt|json)$/i,
  /(?:^|\/)(?:sites|rate)\.(?:json|lock)$/i,
  /\.db(?:-journal|-wal|-shm)?$/i,
];

/** Build forbidden content rules, including the current OS username when it could appear in personal paths. */
function build_forbidden_rules() {
  const rules = [
    { label: 'Linux 个人目录路径 (/home/ubuntu)', pattern: /\/home\/ubuntu\b/i },
    { label: 'Windows 个人绝对路径 (C:\\Users\\)', pattern: /[A-Za-z]:\\Users\\/i },
    { label: 'macOS 个人绝对路径 (/Users/)', pattern: /\/Users\/[A-Za-z0-9._-]+/ },
    { label: '本机工作区路径 (WorkSpace)', pattern: /[A-Za-z]:\\WorkSpace\\/i },
    { label: '维护者服务器代号 (MOSS)', pattern: /\bMOSS\b/ },
    { label: '维护者内部服务名 (Hermes)', pattern: /\bHermes\b|\.hermes\b/i },
    { label: '个人浏览器配置记录 (Profile 2)', pattern: /\bProfile 2\b/ },
    { label: '已剥离维护记录引用 (maintenance.md)', pattern: /\bmaintenance\.md\b/ },
    { label: '个人私有技能引用 (social-reader / claude-video)', pattern: /\b(?:social-reader|claude-video)\b/ },
  ];
  let username = '';
  try { username = userInfo().username || ''; } catch { /* Ignore unavailable OS account info. */ }
  if (username && username.length >= 3 && !/^(?:root|user|runner|git|node|python)$/i.test(username)) {
    const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rules.push({ label: `本机用户名路径 (${username})`, pattern: new RegExp(`(?:[\\\\/])${escaped}(?:[\\\\/]|$)`, 'i') });
  }
  return rules;
}

/** Normalize a filesystem path for case-aware containment checks on the current OS. */
function canonical_case(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/** Resolve existing ancestor via realpathSync.native and append remaining missing segments. */
function canonical_path(target) {
  const full = resolve(target);
  const missing = [];
  let cursor = full;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync.native(cursor) : cursor;
  return missing.length ? join(base, ...missing) : base;
}

/** True when `child` is equal to or nested inside `parent`. */
function is_same_or_within(parent, child) {
  const rel = relative(canonical_case(parent), canonical_case(child));
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
}

/** Reject any symbolic link or junction along existing segments of `target_path`. */
function assert_no_symlink_chain(target_path) {
  const full = resolve(target_path);
  const { root } = parse(full);
  const rest = full.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let current = root;
  for (const segment of rest) {
    current = join(current, segment);
    if (!existsSync(current)) break;
    if (lstatSync(current).isSymbolicLink()) throw new Error(`路径包含符号链接，拒绝操作：${current}`);
  }
}

/** Recursively verify a directory tree contains no symbolic links, returning all entry paths `{ files, dirs }`. */
function scan_tree_entries(root, prefix = '') {
  const current = prefix ? join(root, prefix) : root;
  const root_stat = lstatSync(current);
  if (root_stat.isSymbolicLink()) throw new Error(`技能目录包含符号链接：${current}`);
  if (!root_stat.isDirectory()) throw new Error(`路径不是目录：${current}`);
  const files = [], dirs = [];
  for (const name of readdirSync(current).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(root, rel);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`技能目录包含符号链接：${full}`);
    if (stat.isDirectory()) {
      dirs.push(rel);
      const sub = scan_tree_entries(root, rel);
      files.push(...sub.files);
      dirs.push(...sub.dirs);
    } else if (stat.isFile()) {
      files.push(rel);
    } else {
      throw new Error(`技能目录包含非常规文件条目：${full}`);
    }
  }
  return { files, dirs };
}

/** Read `name` from a skill folder's top-level SKILL.md YAML frontmatter, or '' when absent. */
function declared_skill_name(skill_dir) {
  const skill_md = join(skill_dir, 'SKILL.md');
  if (!existsSync(skill_md)) return '';
  const text = readFileSync(skill_md, 'utf8');
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!block) return '';
  const value = block[1].match(/^name:\s*(.+?)\s*$/m)?.[1] || '';
  return value.replace(/^["']|["']$/g, '').trim();
}

/** Validate that `source_dir` and `target_dir` do not overlap and `destination_dir` is a safe skill folder to write. */
function assert_safe_sync_pair(source_dir, destination_dir, expected_name = '') {
  assert_no_symlink_chain(source_dir);
  assert_no_symlink_chain(destination_dir);
  const src_name = declared_skill_name(source_dir);
  if (!src_name) throw new Error(`源技能目录的 SKILL.md 缺少有效的 frontmatter name：${source_dir}`);
  if (expected_name && src_name !== expected_name) {
    throw new Error(`源技能目录声明的技能为「${src_name}」，不是「${expected_name}」，拒绝同步：${source_dir}`);
  }
  const required_name = expected_name || src_name;
  const real_src = canonical_path(source_dir);
  const real_dst = canonical_path(destination_dir);
  if (is_same_or_within(real_src, real_dst) || is_same_or_within(real_dst, real_src)) {
    throw new Error(`源目录与目标目录重合或互相嵌套，拒绝操作：${source_dir} <-> ${destination_dir}`);
  }
  const parsed = parse(real_dst);
  const forbidden_roots = [parsed.root, canonical_path(homedir()), canonical_path(ROOT)];
  if (forbidden_roots.some(item => canonical_case(real_dst) === canonical_case(item))) {
    throw new Error(`目标目录不能是磁盘根目录、用户主目录或仓库根目录：${destination_dir}`);
  }
  if (existsSync(destination_dir)) {
    scan_tree_entries(destination_dir);
    if (readdirSync(destination_dir).length > 0) {
      if (!existsSync(join(destination_dir, 'SKILL.md'))) {
        throw new Error(`目标目录非空且不含顶层 SKILL.md，拒绝覆盖无关目录：${destination_dir}`);
      }
      const dst_name = declared_skill_name(destination_dir);
      if (dst_name !== required_name) {
        throw new Error(`目标目录属于其他技能（${dst_name || '未声明 name'}），而非「${required_name}」，拒绝覆盖：${destination_dir}`);
      }
    }
  }
}

/** Return true when a portable relative path inside the skill folder must be excluded from the shipped package. */
export function is_excluded_skill_path(rel_path) {
  const normalized = rel_path.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.some(part => EXCLUDED_NAMES.has(part))) return true;
  if (EXCLUDED_PATHS.has(normalized)) return true;
  return EXCLUDED_PATTERNS.some(pattern => pattern.test(normalized));
}

/** Resolve expected runtime manifest for known shipped skills (`null` for generic test fixtures without an explicit manifest). */
function expected_manifest_for(skill_dir, explicit_manifest) {
  if (Array.isArray(explicit_manifest)) return [...explicit_manifest].sort();
  if (declared_skill_name(skill_dir) === SKILL_NAME || basename(resolve(skill_dir)) === SKILL_NAME) return FORUM_BROWSING_FILES;
  return null;
}

/** Validate that a synced skill tree has no excluded directories/files, matches its runtime manifest, and has zero private leaks. */
export function validate_skill_tree(target_dir, options = {}) {
  assert_no_symlink_chain(target_dir);
  if (!existsSync(join(target_dir, 'SKILL.md'))) throw new Error(`缺少顶层 SKILL.md：${target_dir}`);
  const actual_name = declared_skill_name(target_dir);
  if (options.skill_name && actual_name !== options.skill_name) {
    throw new Error(`技能目录声明的技能为「${actual_name || '未声明 name'}」，而非「${options.skill_name}」：${target_dir}`);
  }
  const { files, dirs } = scan_tree_entries(target_dir);
  const manifest = expected_manifest_for(target_dir, options.manifest);
  const manifest_set = manifest ? new Set(manifest) : null;
  const rules = build_forbidden_rules();
  const issues = [];
  for (const dir of dirs) {
    if (is_excluded_skill_path(dir)) issues.push(`${dir}/: 含应剥离的缓存或临时目录`);
  }
  if (manifest) {
    for (const expected of manifest) {
      if (!files.includes(expected)) issues.push(`${expected}: 缺少运行清单要求的文件`);
    }
  }
  for (const rel of files) {
    if (is_excluded_skill_path(rel)) {
      issues.push(`${rel}: 含应剥离的测试、缓存、维护或会话文件`);
      continue;
    }
    if (manifest_set && !manifest_set.has(rel)) {
      issues.push(`${rel}: 不在允许随包发布的运行文件清单内`);
      continue;
    }
    const bytes = readFileSync(join(target_dir, rel));
    let text = '';
    try { text = UTF8_DECODER.decode(bytes); }
    catch { issues.push(`${rel}: 非法 UTF-8 或二进制文件`); continue; }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      for (const rule of rules) {
        if (rule.pattern.test(lines[index])) issues.push(`${rel}:${index + 1}: 命中敏感或私有残留规则「${rule.label}」`);
      }
    }
  }
  if (issues.length) throw new Error(`技能包脱敏与完整性校验未通过：\n  - ${issues.join('\n  - ')}`);
}

/** Atomically swap `staging` into `target_dir`, rolling back from `backup` if final replacement fails. */
function replace_directory_atomically(staging, target_dir) {
  const parent = dirname(resolve(target_dir));
  mkdirSync(parent, { recursive: true });
  const backup = join(parent, `.backup-${basename(target_dir)}-${process.pid}-${Date.now()}`);
  const had_existing = existsSync(target_dir);
  if (had_existing) renameSync(target_dir, backup);
  try {
    renameSync(staging, target_dir);
  } catch (error) {
    if (had_existing && existsSync(backup) && !existsSync(target_dir)) {
      try { renameSync(backup, target_dir); } catch { /* Keep backup on disk for manual recovery. */ }
    }
    throw error;
  }
  if (had_existing) rmSync(backup, { recursive: true, force: true });
}

/** Copy allowed runtime files from `source_dir` into `target_dir`, validating in staging before atomic swap. */
export function sync_skill_tree(source_dir, target_dir, options = {}) {
  const src = resolve(source_dir), dst = resolve(target_dir);
  if (!existsSync(join(src, 'SKILL.md'))) throw new Error(`源技能目录无效（缺少 SKILL.md）：${src}`);
  assert_safe_sync_pair(src, dst, options.skill_name);
  const { files: all_files } = scan_tree_entries(src);
  const manifest = expected_manifest_for(src, options.manifest);
  const selected = manifest
    ? manifest.filter(rel => {
      if (!all_files.includes(rel)) throw new Error(`源技能目录缺少运行清单文件：${rel}`);
      return true;
    })
    : all_files.filter(rel => !is_excluded_skill_path(rel));
  const parent = dirname(dst);
  mkdirSync(parent, { recursive: true });
  const staging = join(parent, `.staging-${basename(dst)}-${process.pid}-${Date.now()}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    for (const rel of selected) {
      const destination = join(staging, rel);
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(src, rel), destination);
    }
    validate_skill_tree(staging, options);
    replace_directory_atomically(staging, dst);
    return { source: src, target: dst, files: selected.length };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Update only managed runtime files in `source_dir` from `target_dir`, preserving all source-only files and notes. */
export function push_skill_to_source(target_dir, source_dir, options = {}) {
  const dst = resolve(source_dir), src = resolve(target_dir);
  assert_safe_sync_pair(src, dst, options.skill_name);
  validate_skill_tree(src, options);
  const manifest = expected_manifest_for(src, options.manifest);
  const files = manifest || scan_tree_entries(src).files;
  mkdirSync(dst, { recursive: true });
  for (const rel of files) {
    const destination = join(dst, rel);
    assert_no_symlink_chain(destination);
    mkdirSync(dirname(destination), { recursive: true });
    const temp = `${destination}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, readFileSync(join(src, rel)));
    renameSync(temp, destination);
  }
  return { source: dst, target: src, files: files.length };
}

function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      target: { type: 'string' },
      check: { type: 'boolean' },
      'push-source': { type: 'boolean' },
    },
  });
  const source = resolve(values.source || process.env.FORUM_BROWSING_SOURCE || join(homedir(), '.agents', 'skills', SKILL_NAME));
  const target = resolve(values.target || join(ROOT, 'skills', SKILL_NAME));
  const cli_options = { skill_name: SKILL_NAME, manifest: FORUM_BROWSING_FILES };
  if (values.check) {
    validate_skill_tree(target, cli_options);
    process.stdout.write(`${JSON.stringify({ ok: true, mode: 'check', target: relative(ROOT, target) || target })}\n`);
    return;
  }
  const receipt = values['push-source'] ? push_skill_to_source(target, source, cli_options) : sync_skill_tree(source, target, cli_options);
  process.stdout.write(`${JSON.stringify({ ok: true, mode: values['push-source'] ? 'push-source' : 'sync', ...receipt })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main();
