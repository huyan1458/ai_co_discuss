#!/usr/bin/env node
/**
 * The AI environment of the Windows user this runs as: one skills folder shared by Claude Code, Codex and Antigravity,
 * laid out the way the computer owner's own is, and the prompt CoDiscuss sends to every member of this account.
 *
 *   skills   ~/.agents/skills (Codex reads it as is); ~/.claude/skills is a junction to it; Antigravity lists it in
 *            ~/.gemini/config/skills.json.
 *   prompt   the account's prompt for all members, `system_prompts.program` in launch-settings.json of its service home
 *            (request.home), sent only to members CoDiscuss wakes (user 2026-11-25). Earlier versions wrote it into
 *            ~/.codex/AGENTS.md with ~/.claude/CLAUDE.md and ~/.gemini/config/AGENTS.md as hard links; init and prompt
 *            move such a text to the account's prompt, keep a copy in the service home and remove those files.
 *
 * The management panel runs this as a hosted account's own Windows user, from the shared copy of this program, because
 * that user's files are its own and the owner cannot reach them. Usage: node account_env.mjs <action> <job folder>, the job
 * folder holding request.json; prints one JSON line.
 *   init     lay out the folders, set the prompt if there is none (request.prompt), install the discussion skills
 *            (an edited copy is kept) and the shipped workflows the instance lacks (request.home, its service home).
 *   status   the skills installed, the prompt, and whether the layout is complete.
 *   skills   install the skill folders in <job>/skills/ (replacing a copy of the same name) and remove request.remove.
 *   prompt   save request.prompt as the account's prompt for all members.
 *   direct   create (request.site, the owner's domain) or remove (request.remove) the direct identity of the service
 *            home request.home, with which external members reach this account on that domain; sealed for this user.
 *   site     bind the service home request.home to the online site request.site with the one-time child token
 *            request.setup_key, or remove that binding (request.unbind); the binding file is sealed for this user.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { SKILLS, install_skills, install_workflows, optional_tree_hash, remove_legacy_skills, shipped_workflows } from './discussion_skills.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';
import { workflow_directory } from './workflows.mjs';

const HOME = homedir();
const SKILLS_DIR = join(HOME, '.agents', 'skills');
const CLAUDE_SKILLS = join(HOME, '.claude', 'skills');
const AGY_SKILL_CONFIG = join(HOME, '.gemini', 'config', 'skills.json');
// A folder an earlier version of the panel filled with its own copies; they move into the shared folder.
const OLD_AGY_SKILLS = join(HOME, '.gemini', 'config', 'skills');
const PROMPT = join(HOME, '.codex', 'AGENTS.md');
const PROMPT_LINKS = [join(HOME, '.claude', 'CLAUDE.md'), join(HOME, '.gemini', 'config', 'AGENTS.md')];
// Where a moved prompt's text is kept, in the service home, one copy per distinct file.
const PROMPT_BACKUPS = { [PROMPT]: 'account-prompt-backup.md', [PROMPT_LINKS[0]]: 'account-prompt-backup-claude.md',
  [PROMPT_LINKS[1]]: 'account-prompt-backup-gemini.md' };
const RECORD = 'skills-manifest.json';
// Starts with a letter, digit or underscore: "." and ".." would name the folder above when joined and removed.
const SKILL_NAME = /^(?!.*\.$)\w[\w.-]{0,63}$/;
const core_skill = name => SKILLS.includes(name.toLowerCase());
const skill_key = name => process.platform === 'win32' ? name.toLowerCase() : name;

// ---- Layout ----

function is_link(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** Make ~/.claude/skills a junction to the shared folder, first moving in anything a real folder there held. */
function link_claude_skills() {
  if (is_link(CLAUDE_SKILLS) && resolve(readlinkSync(CLAUDE_SKILLS)).toLowerCase() === resolve(SKILLS_DIR).toLowerCase()) return;
  if (existsSync(CLAUDE_SKILLS) && !is_link(CLAUDE_SKILLS)) {
    for (const name of readdirSync(CLAUDE_SKILLS)) {
      const target = join(SKILLS_DIR, name);
      if (!existsSync(target)) renameSync(join(CLAUDE_SKILLS, name), target);
    }
    rmSync(CLAUDE_SKILLS, { recursive: true, force: true });
  } else if (is_link(CLAUDE_SKILLS)) unlinkSync(CLAUDE_SKILLS);
  mkdirSync(dirname(CLAUDE_SKILLS), { recursive: true });
  // A junction needs no administrator rights, unlike a symbolic link.
  symlinkSync(SKILLS_DIR, CLAUDE_SKILLS, 'junction');
}

/** List the shared folder in Antigravity's skills.json, keeping any other entries. */
function list_for_agy() {
  let config = {};
  try { config = JSON.parse(readFileSync(AGY_SKILL_CONFIG, 'utf8')); } catch { config = {}; }
  const entries = Array.isArray(config.entries) ? config.entries : [];
  const path = SKILLS_DIR.replaceAll('\\', '/');
  if (entries.some(entry => String(entry?.path || '').replaceAll('\\', '/').toLowerCase() === path.toLowerCase())) return;
  mkdirSync(dirname(AGY_SKILL_CONFIG), { recursive: true });
  writeFileSync(AGY_SKILL_CONFIG, `${JSON.stringify({ ...config, entries: [...entries, { path }] }, null, 2)}\n`);
}

/** The administrator's prompt for every member of the account, from its service home; null while never set. */
function managed_prompt(home) {
  if (!home) return null;
  const path = join(home, 'launch-settings.json');
  const prompts = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).system_prompts || {} : {};
  return Object.hasOwn(prompts, 'managed') ? prompts.managed : null;
}

async function save_managed(home, text) {
  const { save_managed_prompt } = await import('./discussion_launch.mjs');
  save_managed_prompt(home, text);
}

/**
 * Move a prompt an earlier version wrote into the software's own files to the administrator's prompt (unless one was
 * set), keep a copy of every distinct file beside it and remove the files, which plain AI windows would also read. The
 * three were hard links to one file, but a program saving by replacement breaks the link, so each is read on its own.
 */
async function migrate_prompt(home) {
  const files = [PROMPT, ...PROMPT_LINKS].filter(path => existsSync(path));
  if (!files.length) return;
  const seen = new Set();
  let first = '';
  for (const path of files) {
    const id = lstatSync(path).ino;
    if (seen.has(id)) continue;
    seen.add(id);
    const text = readFileSync(path, 'utf8').trim();
    if (!text) continue;
    writeFileSync(join(home, PROMPT_BACKUPS[path]), `${text}\n`);
    first ||= text;
  }
  if (first && managed_prompt(home) === null) await save_managed(home, first);
  for (const path of files) rmSync(path, { force: true });
}

function layout_status() {
  let agy = false;
  try { agy = JSON.parse(readFileSync(AGY_SKILL_CONFIG, 'utf8')).entries.some(entry => String(entry.path).replaceAll('\\', '/').toLowerCase() === SKILLS_DIR.replaceAll('\\', '/').toLowerCase()); } catch { agy = false; }
  return { skills_folder: existsSync(SKILLS_DIR), claude_linked: is_link(CLAUDE_SKILLS), agy_listed: agy };
}

// ---- Actions ----

async function init(request) {
  mkdirSync(SKILLS_DIR, { recursive: true });
  const record = join(request.home, RECORD);
  // Copies an earlier version put in Antigravity's own folder go, unless someone edited them; the shared folder has them.
  remove_legacy_skills(OLD_AGY_SKILLS, record);
  link_claude_skills();
  list_for_agy();
  await migrate_prompt(request.home);
  // The default only where none was ever set: a prompt the administrator cleared stays cleared.
  if (request.prompt && managed_prompt(request.home) === null) await save_managed(request.home, request.prompt);
  const results = install_skills(SKILLS_DIR, record);
  const missing = shipped_workflows().map(item => item.name).filter(name => !existsSync(workflow_directory(request.home, name)));
  const workflows = (missing.length ? install_workflows(request.home, missing) : []).map(({ name, status }) => ({ name, status }));
  return { skills: results.map(({ name, status }) => ({ name, status })), workflows, layout: layout_status() };
}

/** A skill's one-line description, from the front matter of its SKILL.md. */
function describe(folder) {
  try {
    const text = readFileSync(join(folder, 'SKILL.md'), 'utf8');
    return text.match(/^description:\s*(.+)$/m)?.[1].replace(/^["']|["']$/g, '').trim().slice(0, 200) || '';
  } catch { return ''; }
}

function skill_manifest(home) {
  const path = home && join(home, RECORD);
  return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

function installed_skill(name, manifest, { official_hashes = {}, library_hashes = {} }) {
  const path = join(SKILLS_DIR, name), discussion = core_skill(name), key = skill_key(name);
  const expected = Object.hasOwn(official_hashes, key) && official_hashes[key];
  const recorded_library = manifest.library?.[SKILLS_DIR]?.includes(key);
  const recorded_official = Object.hasOwn(manifest[SKILLS_DIR] || {}, key);
  const recorded = recorded_official && /^[a-f0-9]{64}$/.test(manifest[SKILLS_DIR][key]) ? manifest[SKILLS_DIR][key] : '';
  let hash;
  if (expected || Object.hasOwn(library_hashes, key)) {
    try { hash = optional_tree_hash(path); } catch { /* an unreadable copy cannot match */ }
  }
  const official = !discussion && !recorded_library && Boolean(expected && (recorded_official || hash === expected));
  const library = !discussion && !official && Boolean(recorded_library || (hash && hash === library_hashes[key]));
  // Edited since installed, and whether the installed version (not the edit) is behind the shipped one.
  const modified = official && Boolean(recorded) && hash !== recorded && hash !== expected;
  const outdated = official && (modified ? recorded : hash) !== expected;
  return { name, discussion, official, library, outdated, modified, description: describe(path) };
}

function status(request) {
  const manifest = skill_manifest(request.home);
  // Hidden folders (Codex keeps its own under .system) are not skills of this account.
  const skills = existsSync(SKILLS_DIR) ? readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'))
    .map(entry => installed_skill(entry.name, manifest, request)) : [];
  return { skills, prompt: request.owner ? '' : managed_prompt(request.home) || '', layout: layout_status() };
}

function backup_skill(home, name, path) {
  const root = join(home, 'backups', 'skills');
  mkdirSync(root, { recursive: true });
  const folder = mkdtempSync(join(root, `${name}-${Date.now()}-`));
  try { cpSync(path, folder, { recursive: true }); }
  catch (error) { clean_stage(folder); throw error; }
  return folder;
}

function clean_stage(folder) {
  try { rmSync(folder, { recursive: true, force: true }); } catch { /* a locked staging folder can be cleaned later */ }
}

function skill_error(template, params) {
  return Object.assign(new Error(t(template, params)), { error_text: { template, params } });
}

function skill_present(path, name) {
  try {
    if (!lstatSync(path).isDirectory()) throw skill_error('技能 {value1} 的路径不是普通目录', { value1: name });
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function next_skill_record(manifest, name, source, hash) {
  const key = skill_key(name);
  const hashes = new Map(Object.entries(manifest[SKILLS_DIR] || {}));
  const library = new Set(manifest.library?.[SKILLS_DIR]);
  hashes.delete(key);
  library.delete(key);
  if (source === 'official') hashes.set(key, hash);
  if (source === 'library') library.add(key);
  return { ...manifest, [SKILLS_DIR]: Object.fromEntries(hashes), library: { ...manifest.library, [SKILLS_DIR]: [...library] } };
}

/** Stage and verify before swapping directories. Commit the manifest only after the swap. */
function swap_skill(path, incoming, previous, commit) {
  const stage = mkdtempSync(join(SKILLS_DIR, '.codiscuss-skill-'));
  const next = join(stage, 'next'), old = join(stage, 'previous');
  let moved_old = false, moved_new = false;
  try {
    if (incoming) {
      cpSync(incoming.path, next, { recursive: true });
      if (optional_tree_hash(next) !== incoming.hash) throw skill_error('技能暂存内容不一致');
    }
    if (previous) {
      previous.backup?.();
      renameSync(path, old);
      moved_old = true;
    }
    if (incoming) { renameSync(next, path); moved_new = true; }
    commit();
  } catch (error) {
    // If even rollback fails, keep the old directory intact for recovery.
    let restored = false;
    try {
      if (moved_new) renameSync(path, next);
      if (moved_old) renameSync(old, path);
      restored = true;
    } finally { if (restored) clean_stage(stage); }
    throw error;
  }
  clean_stage(stage);
}

function install_account_skill(name, source, request, manifest, backups) {
  const path = join(SKILLS_DIR, name);
  const hash = optional_tree_hash(source), present = skill_present(path, name);
  const origin = request.sources?.[skill_key(name)] === 'official' ? 'official' : 'library';
  const next = next_skill_record(manifest, name, origin, hash);
  const commit = () => atomic_json(join(request.home, RECORD), next);
  if (present && optional_tree_hash(path) === hash) commit();
  else swap_skill(path, { path: source, hash }, present ? { backup: () => backups.push({ name, path: backup_skill(request.home, name, path) }) } : null, commit);
  return next;
}

function remove_account_skill(name, request, manifest, backups) {
  const path = join(SKILLS_DIR, name);
  const source = installed_skill(name, manifest, request);
  const expected = request.library_hashes?.[skill_key(name)];
  const changed = source.outdated || source.modified || (source.library && (!expected || optional_tree_hash(path) !== expected));
  const previous = changed ? { backup: () => backups.push({ name, path: backup_skill(request.home, name, path) }) } : {};
  const next = next_skill_record(manifest, name);
  swap_skill(path, null, previous, () => atomic_json(join(request.home, RECORD), next));
  return next;
}

function skills(job, request) {
  const incoming = join(job, 'skills'), installed = [], removed = [], backups = [];
  const names = existsSync(incoming) ? readdirSync(incoming) : [];
  const removals = Array.isArray(request.remove) ? request.remove : [];
  for (const name of [...names, ...removals]) {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw skill_error('技能名无效');
    if (core_skill(name)) throw skill_error('不能更改共议内置技能 {value1}', { value1: name });
  }
  let manifest = skill_manifest(request.home);
  for (const name of removals) {
    if (!skill_present(join(SKILLS_DIR, name), name)) continue;
    const source = installed_skill(name, manifest, request);
    if (request.owner && !source.official && !source.library) throw skill_error('不能移除管理员手动安装的技能 {value1}', { value1: name });
  }
  mkdirSync(SKILLS_DIR, { recursive: true });
  for (const name of names) {
    manifest = install_account_skill(name, join(incoming, name), request, manifest, backups);
    installed.push(name);
  }
  for (const name of removals) {
    if (!skill_present(join(SKILLS_DIR, name), name)) continue;
    manifest = remove_account_skill(name, request, manifest, backups);
    removed.push(name);
  }
  return { installed, removed, backups };
}

async function prompt(request) {
  await migrate_prompt(request.home);
  await save_managed(request.home, request.prompt);
  return { ok: true, layout: layout_status() };
}

/** Bind or unbind this user's service home on the online site; the panel gave a one-time child token. */
async function site(request) {
  const { bind_machine, save_site_connection } = await import('./discussion_local.mjs');
  if (request.unbind) { save_site_connection(request.home, request.site); return { ok: true }; }
  return { machine: await bind_machine(request.home, request.site, request.setup_key) };
}

/** Create or remove this user's direct identity; the panel records which computer id is which account. */
async function direct(request) {
  const { create_direct_link, remove_direct_link, set_aside_machine_links } = await import('./remote_launch.mjs');
  const run = () => {
    if (request.remove) { remove_direct_link(request.home); return { ok: true }; }
    return { machine: create_direct_link(request.home, request.site).id };
  };
  try { return run(); }
  catch (error) {
    // Sealed by the owner before this account had its own user: keep it aside and make the identity as this user.
    if (error.code !== 'links_unreadable') throw error;
    set_aside_machine_links(request.home);
    return run();
  }
}

/** Hand this user's identity file to the owner before this user goes: its contents, or null when it has none it can open. */
async function links_export(request) {
  const { readable_machine_links } = await import('./remote_launch.mjs');
  return { links: readable_machine_links(request.home) };
}

/** Take over the identity file the owner wrote before this user existed, sealed again for this user. */
async function links_adopt(request) {
  const { save_machine_links } = await import('./remote_launch.mjs');
  save_machine_links(request.home, request.links);
  return { ok: true };
}

async function attachment_cache({ home, clear }) {
  const { manage_attachment_cache } = await import('./attachment_cache.mjs');
  const { local_settings } = await import('./discussion_setup.mjs');
  return manage_attachment_cache(home, clear === true, local_settings(home).python);
}

async function main() {
  const [action, job] = process.argv.slice(2);
  const path = join(job, 'request.json');
  const request = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  // The job folder is the owner's; the request goes when the owner removes it.
  try { rmSync(path, { force: true }); } catch { /* removed with the job folder */ }
  const run = { init, status, skills: () => skills(job, request), 'managed-skills': () => skills(job, request), prompt, site, direct,
    'links-export': links_export, 'links-adopt': links_adopt,
    'attachment-cache': attachment_cache }[action];
  if (!run) throw new Error(`未知操作：${action}`);
  process.stdout.write(`${JSON.stringify(await run(request))}\n`);
}

main().catch(error => { process.stdout.write(`${JSON.stringify({ error: error.message, error_text: error.error_text })}\n`); process.exitCode = 1; });
