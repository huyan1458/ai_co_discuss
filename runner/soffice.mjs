import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';

const windows = process.platform === 'win32';
const executable = windows ? 'soffice.exe' : 'soffice';
const system_dirs = {
  win32: ['C:/Program Files/LibreOffice/program', 'C:/Program Files (x86)/LibreOffice/program'],
  darwin: ['/Applications/LibreOffice.app/Contents/MacOS'],
  linux: ['/usr/bin', '/usr/lib/libreoffice/program', '/usr/local/bin'],
};

function locate(dirs, system_only = false) {
  const files = dirs.filter(dir => isAbsolute(dir)).map(dir => join(dir, executable));
  for (const file of files) {
    try {
      accessSync(file, windows ? constants.F_OK : constants.X_OK);
      if (!statSync(file).isFile()) continue;
      if (system_only) {
        const resolved = realpathSync.native(file);
        if (!files.some(candidate => relative(candidate, resolved) === '')) continue;
      }
      return file;
    } catch { /* Continue with the next candidate. */ }
  }
  return '';
}

/** Look only in machine installation directories, independently of the caller's environment. */
export function find_system_soffice() {
  return locate(system_dirs[process.platform] || [], true);
}

function path_keys(env) {
  // Windows child_process uses the first case-insensitive match in lexicographic order.
  return windows ? Object.keys(env).filter(key => key.toUpperCase() === 'PATH').sort() : ['PATH'];
}

function from_path(value) {
  return locate(value.split(delimiter).map(dir => dir.replace(/^"(.*)"$/, '$1')));
}

/** Report the executable already on PATH, or a standard machine installation. */
export function find_soffice(env = process.env) {
  return from_path(path_keys(env).map(key => env[key]).join(delimiter)) || find_system_soffice();
}

/** Preserve the child's search order. Only a standard installation can add a directory. */
export function soffice_env(env, system_lookup = find_system_soffice) {
  const keys = path_keys(env);
  const key = keys[0] || 'Path';
  const path = keys.map(name => env[name]).filter(Boolean).join(delimiter);
  const installed = from_path(path) ? '' : system_lookup();
  if (!installed && keys.length <= 1) return env;
  const next = { ...env };
  for (const duplicate of keys.slice(1)) delete next[duplicate];
  next[key] = installed ? [path, dirname(installed)].filter(Boolean).join(delimiter) : path;
  return next;
}

/** Return the same detection and manual installation hint for the panel and CLI. */
export function soffice_status() {
  const path = find_soffice();
  const commands = { win32: 'winget install --id TheDocumentFoundation.LibreOffice -e --scope machine',
    darwin: 'brew install --cask libreoffice', linux: 'sudo apt install libreoffice fonts-noto-cjk' };
  return { installed: Boolean(path), path, install_command: path ? '' : commands[process.platform] || '' };
}
