#!/usr/bin/env node
/**
 * CodeBuddy Code PreToolUse hook for the read and write tiers' edit tools (Write, Edit, MultiEdit, NotebookEdit). Its
 * own path rules (`Write(D:/project/**)`) compare the path as written, so a directory junction or symbolic link inside
 * an allowed directory let a write land outside it (2.188.1, Windows, 2026-12-03). This hook resolves the real path
 * of the target (of its nearest existing parent for a new file) and refuses it unless it lies inside one of the real
 * writable directories and outside any protected workspace directory.
 *
 * Input: the hook event as JSON on standard input (`tool_input.file_path` or `notebook_path`); the writable
 * directories in `CODISCUSS_WRITABLE` and protected directories in `CODISCUSS_PROTECTED_WORKSPACE_PATHS`, both JSON
 * lists. Output: exit 0 lets CodeBuddy's own rules decide, exit 2 refuses with the reason on standard error.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { t } from '../i18n.mjs';

/** The real path of a file that may not exist yet: its nearest existing ancestor resolved, the rest appended. */
export function real_target(path) {
  const rest = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    rest.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync.native(current), ...rest);
}

/** Whether a real path lies inside a directory (compared by real path). */
export function inside(path, directory) {
  let root;
  try { root = realpathSync.native(directory); } catch { return false; }
  const rest = relative(root, path);
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
}

/** Decide one event: '' to let it through, otherwise the refusal. */
export function refusal(event, writable, protected_paths = []) {
  const path = event?.tool_input?.file_path || event?.tool_input?.notebook_path;
  if (!path) return '';
  const target = real_target(String(path));
  if (protected_paths.some(directory => inside(target, directory))) {
    return t('本次运行禁止写入受保护的软件配置路径 {path}。', { path: target });
  }
  return writable.some(directory => inside(target, directory)) ? ''
    : `本次运行只允许写入可写目录；${path} 的实际位置 ${target} 不在其中（经目录联接或链接指向外部）。`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let reason;
  try {
    reason = refusal(JSON.parse(readFileSync(0, 'utf8')), JSON.parse(process.env.CODISCUSS_WRITABLE || '[]'),
      JSON.parse(process.env.CODISCUSS_PROTECTED_WORKSPACE_PATHS || '[]'));
  } catch { reason = '无法读取本次写入的目标路径，已拒绝。'; }
  if (reason) { process.stderr.write(reason); process.exit(2); }
}
