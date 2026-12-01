import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { import_skill, library_root, list_library } from '../runner/skill_library.mjs';
import { SKILLS, optional_tree_hash } from '../runner/discussion_skills.mjs';

const ENV_SCRIPT = fileURLToPath(new URL('../runner/account_env.mjs', import.meta.url));
const folders = [];
after(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });
const temp = prefix => { const folder = mkdtempSync(join(tmpdir(), prefix)); folders.push(folder); return folder; };
const encode = text => Buffer.from(text).toString('base64');

test('a dropped skill folder is unwrapped and named by its SKILL.md, and no path may leave the library', () => {
  const data = temp('library-');
  const skill = import_skill(data, { files: [
    { path: 'wrapper/SKILL.md', data: encode('---\nname: weekly-report\ndescription: 周报\n---\n') },
    { path: 'wrapper/scripts/run.ps1', data: encode('Write-Output 1') },
  ] });
  assert.equal(skill.name, 'weekly-report');
  assert.ok(existsSync(join(library_root(data), 'weekly-report', 'scripts', 'run.ps1')));
  assert.deepEqual(list_library(data).map(item => [item.name, item.description, item.files]), [['weekly-report', '周报', 2]]);
  assert.throws(() => import_skill(data, { files: [{ path: '../escape/SKILL.md', data: encode('x') }] }), /文件路径无效/);
  assert.throws(() => import_skill(data, { files: [{ path: 'notes.txt', data: encode('x') }] }), /SKILL\.md/);
  assert.ok(!existsSync(join(data, 'escape')));
});

test('account skill status uses the owner-provided hash and protects every core skill', () => {
  const home = temp('env-skills-home-'), service = temp('env-skills-service-');
  const skills = join(home, '.agents', 'skills');
  const name = 'official-test-not-in-the-shared-package';
  const folder = join(skills, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '# Test skill');
  const official_hashes = { [name]: optional_tree_hash(folder) };
  function run(action, request = {}) {
    const job = temp('env-skills-job-');
    writeFileSync(join(job, 'request.json'), JSON.stringify({ home: service, official_hashes, ...request }));
    const result = spawnSync(process.execPath, [ENV_SCRIPT, action, job], {
      encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home },
    });
    return { status: result.status, ...JSON.parse(result.stdout) };
  }
  mkdirSync(join(folder, '__pycache__'));
  writeFileSync(join(folder, '__pycache__', 'script.pyc'), 'cache');
  writeFileSync(join(folder, 'script.pyc'), 'more cache');
  const installed = () => run('status').skills.find(skill => skill.name === name);
  assert.equal(installed().official, true);
  assert.equal(installed().outdated, false);
  assert.equal(run('status', { official_hashes: { [name]: 'new-package-hash' } }).skills[0].official, false);
  writeFileSync(join(service, 'skills-manifest.json'), JSON.stringify({ [skills]: official_hashes }));
  assert.equal(run('status', { official_hashes: { [name]: 'new-package-hash' } }).skills[0].outdated, true);
  for (const core of SKILLS) {
    mkdirSync(join(skills, core));
    writeFileSync(join(skills, core, 'SKILL.md'), '# Core');
    assert.equal(run('skills', { remove: [name, core.toUpperCase()] }).status, 1);
    assert.ok(existsSync(join(skills, core, 'SKILL.md')));
    assert.ok(existsSync(join(folder, 'SKILL.md')), 'the whole request is rejected before removing anything');
  }
});

test('an update restores the original skill and manifest if the swap or manifest commit fails', () => {
  const home = temp('env-rollback-home-'), service = temp('env-rollback-service-');
  const skills = join(home, '.agents', 'skills'), name = 'official-test';
  const target = join(skills, name), manifest = join(service, 'skills-manifest.json');
  const previous = '# locally edited copy', next = '# shipped copy';
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'SKILL.md'), previous);
  const original = JSON.stringify({ [skills]: { [name]: 'previous-hash' } });
  writeFileSync(manifest, original);
  const loader = join(service, 'fail-rename.mjs');
  writeFileSync(loader, `import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === process.env.TEST_FAIL_RENAME && (!process.env.TEST_FAIL_FROM || basename(from) === process.env.TEST_FAIL_FROM)) {
    throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
`);
  function install(failed_path, failed_from = '') {
    const job = temp('env-rollback-job-');
    const incoming = join(job, 'skills', name);
    mkdirSync(incoming, { recursive: true });
    writeFileSync(join(incoming, 'SKILL.md'), next);
    writeFileSync(join(job, 'request.json'), JSON.stringify({ home: service, sources: { [name]: 'official' } }));
    const node_args = failed_path ? ['--import', pathToFileURL(loader).href] : [];
    return spawnSync(process.execPath, [...node_args, ENV_SCRIPT, 'skills', job], {
      encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home,
        TEST_FAIL_RENAME: failed_path, TEST_FAIL_FROM: failed_from },
    });
  }
  for (const [path, from] of [[target, 'next'], [manifest, '']]) {
    const result = install(path, from);
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /injected rename failure/);
    assert.equal(readFileSync(join(target, 'SKILL.md'), 'utf8'), previous);
    assert.equal(readFileSync(manifest, 'utf8'), original);
    assert.deepEqual(readdirSync(skills), [name]);
  }
  assert.equal(install('').status, 0);
  assert.equal(readFileSync(join(target, 'SKILL.md'), 'utf8'), next);
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8'))[skills][name], optional_tree_hash(target));
});

test('a missing target behind a skill link is not mistaken for an empty install slot', () => {
  const home = temp('env-link-home-'), service = temp('env-link-service-'), job = temp('env-link-job-');
  const name = 'linked-skill', path = join(home, '.agents', 'skills', name), incoming = join(job, 'skills', name);
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  mkdirSync(incoming, { recursive: true });
  symlinkSync(join(home, 'missing-folder'), path, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(incoming, 'SKILL.md'), '# Shipped');
  writeFileSync(join(job, 'request.json'), JSON.stringify({ home: service }));
  const result = spawnSync(process.execPath, [ENV_SCRIPT, 'skills', job], {
    encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home },
  });
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /不是普通目录|not a regular directory/);
  assert.equal(lstatSync(path).isSymbolicLink(), true);
});

test('an account\'s AI environment shares one skills folder, and its prompt goes to CoDiscuss members, not the programs\' files', { skip: process.platform !== 'win32' }, () => {
  const home = temp('env-home-'), service = temp('env-service-');
  const run = (action, request) => {
    const job = temp('env-job-');
    writeFileSync(join(job, 'request.json'), JSON.stringify(request));
    const result = spawnSync(process.execPath, [ENV_SCRIPT, action, job], { encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home } });
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  // An earlier version wrote the prompt into the programs' own files, which plain AI windows also read; a program that
  // saved one by replacement broke its hard link, so that file holds text of its own.
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.codex', 'AGENTS.md'), '# 旧的\n');
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# 另存过的\n');
  const first = run('init', { home: service, prompt: '# 默认\n' });
  assert.deepEqual(first.layout, { skills_folder: true, claude_linked: true, agy_listed: true });
  assert.ok(first.skills.some(skill => skill.name === 'discuss-participant' && skill.status === 'installed'));
  assert.ok(existsSync(join(home, '.claude', 'skills', 'discuss-participant', 'SKILL.md')), 'Claude sees the shared folder through the junction');
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.gemini', 'config', 'skills.json'), 'utf8')).entries.map(entry => entry.path), [join(home, '.agents', 'skills').replaceAll('\\', '/')]);
  // The old text became the administrator's prompt, every distinct file was kept as a copy, and the files are gone.
  assert.equal(run('status', { home: service }).prompt, '# 旧的');
  assert.equal(readFileSync(join(service, 'account-prompt-backup.md'), 'utf8'), '# 旧的\n');
  assert.equal(readFileSync(join(service, 'account-prompt-backup-claude.md'), 'utf8'), '# 另存过的\n');
  assert.ok(!existsSync(join(home, '.codex', 'AGENTS.md')) && !existsSync(join(home, '.claude', 'CLAUDE.md')));
  run('prompt', { home: service, prompt: '# 新的\n' });
  assert.equal(run('status', { home: service }).prompt, '# 新的');
  for (const path of [['.codex', 'AGENTS.md'], ['.claude', 'CLAUDE.md'], ['.gemini', 'config', 'AGENTS.md']]) assert.ok(!existsSync(join(home, ...path)));
  // The administrator's layer is apart from the account user's own: the user's settings keep theirs.
  const settings = JSON.parse(readFileSync(join(service, 'launch-settings.json'), 'utf8')).system_prompts;
  assert.equal(settings.managed, '# 新的');
  assert.equal(settings.program, undefined);
  // Repeating it keeps the prompt someone wrote and does not list the folder twice; a cleared one is not filled again.
  const again = run('init', { home: service, prompt: '# 默认\n' });
  assert.ok(Object.values(again.layout).every(Boolean));
  assert.equal(run('status', { home: service }).prompt, '# 新的');
  run('prompt', { home: service, prompt: '' });
  run('init', { home: service, prompt: '# 默认\n' });
  assert.equal(run('status', { home: service }).prompt, '', 'a prompt the administrator cleared stays cleared');
  assert.equal(JSON.parse(readFileSync(join(home, '.gemini', 'config', 'skills.json'), 'utf8')).entries.length, 1);
});
