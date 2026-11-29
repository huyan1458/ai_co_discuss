import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { install_skills, install_workflows, retire_steward_skills, SKILLS } from '../runner/discussion_skills.mjs';
import { validate_preset } from '../runner/discussion_launch.mjs';
import { get_workflow, preview_workflow } from '../runner/workflows.mjs';
import { agy_rule } from '../runner/adapters/antigravity_cli.mjs';
import { detect_clients, detect_python, remove_legacy_agy_rules } from '../runner/discussion_setup.mjs';
import { current_pi, install_pi, PI_VERSION, pi_outdated } from '../runner/pi_runtime.mjs';
import { resolve_locale, t } from '../runner/i18n.mjs';

// Setup installs Pi from npm unless one is given; tests never download it.
process.env.CODISCUSS_PI_CLI ??= 'pi-not-needed-in-this-test';
process.env.CODISCUSS_LANG = 'zh-CN';

const CLI = fileURLToPath(new URL('../runner/codiscuss.mjs', import.meta.url));

test('human-facing CLI help honors the language override without changing command arguments', () => {
  assert.equal(resolve_locale({}, 'zh-TW'), 'zh-CN');
  assert.equal(resolve_locale({}, 'fr-FR'), 'en');
  assert.equal(resolve_locale({ CODISCUSS_LANG: 'en' }, 'zh-CN'), 'en');
  assert.equal(resolve_locale({ CODISCUSS_LANG: 'zh-CN' }, 'en-US'), 'zh-CN');
  assert.equal(resolve_locale({ CODISCUSS_LANG: 'invalid' }, 'en-US'), 'en');
  assert.equal(t('缺少的词条 {name}', { name: 'demo' }), '缺少的词条 demo');
  const language_home = mkdtempSync(join(tmpdir(), 'cli-language-'));
  let invalid;
  try {
    invalid = spawnSync(process.execPath, [CLI, 'setup', '--yes', '--clients', 'none', '--no-start', '--port', '0'], {
      env: { ...process.env, CODISCUSS_LANG: 'en', DISCUSS_SERVICE_HOME: language_home }, encoding: 'utf8', timeout: 10000,
    });
  } finally { rmSync(language_home, { recursive: true, force: true }); }
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Port must be an integer from 1 to 65535/);
  for (const command of [[], ['service'], ['local'], ['setup'], ['panel'], ['admin'], ['token']]) {
    for (const language of ['zh-CN', 'en']) {
      const result = spawnSync(process.execPath, [CLI, ...command, '--help'], {
        env: { ...process.env, CODISCUSS_LANG: language }, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, language === 'en' ? /Usage: codiscuss/ : /用法：codiscuss/);
      assert.match(result.stdout, command.length ? new RegExp(`codiscuss ${command[0]}`) : /install \/ setup/);
    }
  }
});

/** Provide --version fixtures without invoking installed AI clients. */
function fixture_cli(directory, name) {
  const path = join(directory, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
  if (process.platform === 'win32') {
    try { linkSync(process.execPath, path); } catch { copyFileSync(process.execPath, path); }
  } else writeFileSync(path, '#!/bin/sh\nprintf "fixture 1.0\\n"\n', { mode: 0o755 });
  return path;
}

test('agy rule matches only codiscuss website subcommands without separators', () => {
  const pattern = new RegExp(agy_rule().slice('command(regex:'.length, -1));
  assert.ok(pattern.test('codiscuss execution enter room 1 --access-file C:/data/event-1.access.json'));
  assert.ok(pattern.test('codiscuss message post room --as Antigravity --file "D:/drafts/answer one.md"'));
  assert.ok(pattern.test('codiscuss --site http://127.0.0.1:8797 execution enter room 1 --access-file C:/x.json'));
  assert.ok(pattern.test('codiscuss.cmd room view room --site http://127.0.0.1:8797'));
  for (const command of ['codiscuss --site http://x service stop', 'codiscuss --site a b room view',
    'codiscuss service stop', 'codiscuss launch start --file x', 'codiscuss run pause room',
    'codiscuss api /rooms', 'codiscuss setup --yes', 'codiscuss roomx view', 'python discuss.py room view', 'x codiscuss room view']) {
    assert.equal(pattern.test(command), false, command);
  }
  for (const tail of ['; Remove-Item x', ' | Out-File x', ' $(evil)', ' `evil', ' && evil', ' > x', ' (Set-Content x changed)']) {
    assert.equal(pattern.test('codiscuss room view room' + tail), false, tail);
  }
});

test('setup removes only the global agy rules earlier versions recorded, keeping user settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-agy-'));
  try {
    const home = join(directory, 'service');
    const path = join(directory, '.gemini', 'antigravity-cli', 'settings.json');
    assert.equal(remove_legacy_agy_rules(home, directory), null);
    mkdirSync(join(directory, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(home, { recursive: true });
    const legacy = [agy_rule(), `write_file(${join(home, 'drafts').replaceAll('\\', '/')})`];
    writeFileSync(join(home, 'agy-permission.json'), JSON.stringify({ rules: legacy }));
    writeFileSync(path, JSON.stringify({ trustedWorkspaces: 'C:/Users/A',
      permissions: { allow: ['command(git)', ...legacy], deny: ['command(sudo)'] } }));
    assert.equal(remove_legacy_agy_rules(home, directory).status, 'removed');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(settings.trustedWorkspaces, 'C:/Users/A');
    assert.deepEqual(settings.permissions, { allow: ['command(git)'], deny: ['command(sudo)'] });
    assert.ok(existsSync(join(home, 'agy-settings.backup.json')));
    assert.equal(existsSync(join(home, 'agy-permission.json')), false);
    assert.equal(remove_legacy_agy_rules(home, directory), null);
    writeFileSync(join(home, 'agy-permission.json'), JSON.stringify({ rules: legacy }));
    writeFileSync(path, '{ broken');
    assert.equal(remove_legacy_agy_rules(home, directory).status, 'invalid');
    assert.equal(readFileSync(path, 'utf8'), '{ broken');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI detection is limited to Claude, Codex, agy and Cursor command aliases', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-cli fixtures-'));
  try {
    for (const command of ['claude', 'codex', 'agy', 'agent']) fixture_cli(directory, command);
    const clients = detect_clients({}, directory);
    assert.deepEqual(clients.map(item => item.key), ['codex', 'claude', 'antigravity', 'cursor']);
    assert(clients.every(item => item.executable.startsWith(directory)));
    assert.equal(clients.find(item => item.key === 'cursor').adapter, undefined);
    const agent = clients.find(item => item.key === 'cursor').executable;
    rmSync(agent);
    const alias = fixture_cli(directory, 'cursor-agent');
    assert.equal(detect_clients({}, directory).find(item => item.key === 'cursor').executable, alias);
    rmSync(alias);
    assert.equal(detect_clients({}, directory).find(item => item.key === 'cursor').executable, '');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('complete skills install idempotently, preserve user edits and keep hashes outside the skill directory', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-skills-'));
  try {
    const skills = join(directory, 'skills'), record = join(directory, 'service', 'skills-manifest.json');
    assert(install_skills(skills, record).every(item => item.status === 'installed'));
    assert(existsSync(join(skills, 'discuss-host/references/manual.md')));
    assert.deepEqual(SKILLS, ['discuss-host', 'discuss-participant', 'discuss-goal', 'discuss-session', 'workflow-creator']);
    assert.deepEqual(readdirSync(skills).sort(), [...SKILLS].sort());
    assert.equal(existsSync(join(skills, '.codiscuss-skills.json')), false);
    assert(install_skills(skills, record).every(item => item.status === 'unchanged'));
    const manifest = JSON.parse(readFileSync(record, 'utf8'));
    writeFileSync(join(skills, 'discuss-host/extra.txt'), 'local addition');
    assert.equal(install_skills(skills, record)[0].status, 'conflict');
    rmSync(join(skills, 'discuss-host/extra.txt'));
    assert.equal(install_skills(skills, record)[0].status, 'unchanged');
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), manifest);
    writeFileSync(join(skills, '.codiscuss-skills.json'), JSON.stringify(manifest[skills]));
    rmSync(record);
    assert(install_skills(skills, record).every(item => item.status === 'unchanged'));
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), manifest);
    assert.equal(existsSync(join(skills, '.codiscuss-skills.json')), false);
    const path = join(skills, 'discuss-host/SKILL.md');
    writeFileSync(path, 'custom skill');
    assert.equal(install_skills(skills, record)[0].status, 'conflict');
    assert.equal(readFileSync(path, 'utf8'), 'custom skill');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('retiring steward skills removes only recorded copies and backs up edited files', t => {
  const home = mkdtempSync(join(tmpdir(), 'retire-steward-skills-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const skills = join(home, 'skills'), record = join(home, 'service', 'skills-manifest.json');
  const original = 'initial skill';
  const hash = createHash('sha256').update('SKILL.md\0file\0').update(original).digest('hex');
  for (const [name, body] of [['share-card', original], ['notify-setup', 'updated by owner'], ['discuss-report', original]]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, 'SKILL.md'), body);
  }
  writeFileSync(join(skills, '.codiscuss-skills.json'), JSON.stringify({ 'share-card': hash, 'notify-setup': hash }));
  const retired = retire_steward_skills(skills, record);
  assert.deepEqual(retired.map(item => [item.name, item.status]), [['share-card', 'removed'], ['notify-setup', 'backed_up']]);
  assert.equal(readFileSync(join(retired[1].backup, 'SKILL.md'), 'utf8'), 'updated by owner');
  assert.deepEqual(readdirSync(skills), ['discuss-report']);
  assert.deepEqual(retire_steward_skills(skills, record), []);
});

test('shipped workflows install only when asked, replacing a different copy after backing it up', () => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-workflows-'));
  try {
    // What ships passes the same check as any import, so the library can read it.
    const shipped_ids = ['decision-council', 'story-serial', 'task-dispatch', 'tri-model-dev', 'trpg-classic'];
    for (const id of shipped_ids) {
      const shipped = fileURLToPath(new URL(`../workflows/${id}`, import.meta.url));
      assert.equal(preview_workflow({ folder: shipped }, validate_preset, () => true).id, id);
    }
    assert.deepEqual(install_workflows(home).map(item => [item.name, item.status]), shipped_ids.map(id => [id, 'installed']));
    assert.equal(get_workflow(home, 'story-serial').commands[0].id, 'state-check');
    assert(install_workflows(home).every(item => item.status === 'unchanged'));
    // An edited copy is replaced by the shipped one, and the edit survives in the backup.
    const edited = join(home, 'workflows', 'story-serial', 'agents', 'critic.md');
    writeFileSync(edited, 'my own critic');
    const [result] = install_workflows(home, ['story-serial']);
    assert.equal(result.status, 'updated');
    assert.notEqual(readFileSync(edited, 'utf8'), 'my own critic');
    assert.equal(readFileSync(join(result.backup, 'agents', 'critic.md'), 'utf8'), 'my own critic');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('setup configures native CLI, preserves existing profile and uses configured Python', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-setup-'));
  const env = { ...process.env, DISCUSS_SERVICE_HOME: join(directory, 'service'), PYTHONDONTWRITEBYTECODE: '1' };
  fixture_cli(directory, 'codex');
  fixture_cli(directory, 'codiscuss');
  env.PATH = `${directory}${delimiter}${process.env.PATH || ''}`;
  const options = ['--yes', '--clients', 'codex', '--no-start', '--skills-home', directory, '--python', detect_python()];
  const execute = args => spawnSync(process.execPath, [CLI, ...args], { env, cwd: directory, encoding: 'utf8', timeout: 60000 });
  try {
    const first = execute(['setup', ...options, '--codex', process.execPath]);
    assert.equal(first.status, 2, first.stderr);
    assert.equal(JSON.parse(first.stdout).profiles[0].status, 'configured');
    const settings_path = join(env.DISCUSS_SERVICE_HOME, 'launch-settings.json');
    const settings = JSON.parse(readFileSync(settings_path, 'utf8'));
    assert.equal(settings.participants.Codex.executable, process.execPath);
    settings.participants.Codex = { adapter: 'codex', source_thread_id: 'keep-real-binding', cwd: directory };
    writeFileSync(settings_path, JSON.stringify(settings));
    const second = execute(['setup', ...options]);
    assert.equal(second.status, 2, second.stderr);
    const receipt = JSON.parse(second.stdout);
    assert.equal(receipt.status, 'needs_attention');
    assert.equal(receipt.configured, false);
    assert.equal(receipt.profiles[0].status, 'pending');
    assert.equal(receipt.profiles[0].effective.adapter, 'codex');
    assert(receipt.issues.some(issue => issue.includes('--codex')));
    assert.deepEqual(JSON.parse(readFileSync(settings_path, 'utf8')), settings);
    const updated = execute(['setup', ...options, '--codex', process.execPath]);
    assert.equal(updated.status, 2, updated.stderr);
    assert.equal(JSON.parse(updated.stdout).profiles[0].status, 'configured');
    const effective = JSON.parse(readFileSync(settings_path, 'utf8')).participants.Codex;
    assert.equal(effective.adapter, 'codex_cli');
    assert.equal(effective.executable, process.execPath);
    assert.equal(effective.cwd, directory);
    assert(!existsSync(join(env.DISCUSS_SERVICE_HOME, 'runner.lock')));
    assert(!existsSync(join(directory, '.agents/skills/discuss-report')));
    // Shipped workflows go in only on a run that asks for them.
    assert(!existsSync(join(env.DISCUSS_SERVICE_HOME, 'workflows', 'story-serial')));
    const asked = execute(['setup', ...options, '--workflows']);
    assert.deepEqual(JSON.parse(asked.stdout).workflows.map(item => [item.name, item.status]),
      ['decision-council', 'story-serial', 'task-dispatch', 'tri-model-dev', 'trpg-classic'].map(id => [id, 'installed']));
    // Installing or skipping hosting components never changes the hosting service switch.
    if (process.platform === 'win32') {
      const path = join(env.DISCUSS_SERVICE_HOME, 'local-settings.json');
      const settings = () => JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(settings().hosting, undefined);
      const installed = execute(['setup', ...options, '--hosting']);
      assert.ok(JSON.parse(installed.stdout).hosting_setup.length);
      assert.equal(settings().hosting, undefined);
      writeFileSync(path, JSON.stringify({ ...settings(), hosting: true }));
      execute(['setup', ...options, '--no-hosting']);
      assert.equal(settings().hosting, true);
    }
    const schema = execute(['schema', 'message', 'post']);
    assert.equal(schema.status, 0, schema.stderr);
    const missing = execute(['setup', ...options, '--python', join(directory, 'missing-python')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Python 3\.10/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Claude, Codex and agy detection uses only executable CLI entries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-three-cli-'));
  try {
    for (const command of ['claude', 'codex', 'agy']) fixture_cli(directory, command);
    const selected = detect_clients({}, directory).filter(client => client.adapter);
    assert.deepEqual(selected.map(client => client.key), ['codex', 'claude', 'antigravity']);
    assert(selected.every(client => client.executable.startsWith(directory)));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('install validates Python and explicit client paths before writing the package or settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-preflight-'));
  const prefix = join(directory, 'prefix');
  const home = join(directory, 'service');
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home };
  const execute = args => spawnSync(process.execPath, [CLI, 'install', '--prefix', prefix, '--yes', '--no-start', ...args],
    { env, encoding: 'utf8', timeout: 40000 });
  try {
    const missing_python = execute(['--clients', 'none', '--python', join(directory, 'missing-python')]);
    assert.equal(missing_python.status, 1);
    assert.match(missing_python.stderr, /Python 3\.10/);
    const missing_client = execute(['--python', detect_python(), '--clients', 'claude', '--claude', join(directory, 'missing-cli')]);
    assert.equal(missing_client.status, 1);
    assert.match(missing_client.stderr, /Claude 路径无法运行/);
    assert(!existsSync(prefix));
    assert(!existsSync(home));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('skill conflicts report pending configuration and preserve the edited copy', () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'codiscuss-conflict-')));
  const home = join(directory, 'service');
  fixture_cli(directory, 'codiscuss');
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, PATH: `${directory}${delimiter}${process.env.PATH || ''}` };
  const args = [CLI, 'setup', '--yes', '--clients', 'claude', '--claude', process.execPath,
    '--skills-home', directory, '--python', detect_python(), '--no-start'];
  const execute = () => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 40000 });
  try {
    const first = execute();
    assert.equal(first.status, 2, first.stderr);
    const path = join(directory, '.claude/skills/discuss-host/SKILL.md');
    writeFileSync(path, 'my local skill');
    const second = execute();
    assert.equal(second.status, 2, second.stderr);
    const result = JSON.parse(second.stdout);
    assert.equal(result.configured, false);
    assert.equal(result.ai_verified, false);
    assert.equal(result.status, 'needs_attention');
    assert(result.issues.some(issue => issue.includes(join(directory, '.claude/skills/discuss-host')) && issue.includes('技能冲突')));
    assert.equal(result.skills[0].results.filter(skill => skill.status === 'unchanged').length, result.skills[0].results.length - 1);
    assert.equal(readFileSync(path, 'utf8'), 'my local skill');
    assert.match(second.stderr, /配置待处理/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

for (const [answer, status] of [['', 'retained'], ['更新', 'configured']]) {
  test(`interactive setup explicitly chooses ${status} for a mismatched profile`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'codiscuss-profile-choice-'));
    const executable = fixture_cli(directory, 'codex');
    fixture_cli(directory, 'codiscuss');
    const env = { ...process.env, DISCUSS_SERVICE_HOME: directory, PATH: `${directory}${delimiter}${process.env.PATH || ''}` };
    const original = { adapter: 'codex', source_thread_id: 'keep-binding', cwd: directory };
    const settings = join(directory, 'launch-settings.json');
    writeFileSync(settings, JSON.stringify({ participants: { Codex: original } }));
    try {
      const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})',
        CLI, 'setup', '--clients', 'codex', '--python', detect_python(), '--skills-home', directory, '--no-start'],
      { env, input: `${answer}\n`, encoding: 'utf8', timeout: 40000 });
      assert.equal(result.status, 2, result.stderr);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.profiles[0].status, status);
      assert(!receipt.issues.some(issue => issue.includes('不同的配置')));
      const saved = JSON.parse(readFileSync(settings, 'utf8')).participants.Codex;
      if (status === 'retained') assert.deepEqual(saved, original);
      else {
        assert.equal(saved.adapter, 'codex_cli');
        assert.equal(saved.executable, executable);
        assert.equal(saved.cwd, directory);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

test('setup installs once into a skill folder shared through a linked directory or agy skills.json', () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'codiscuss-shared-skills-')));
  const home = join(directory, 'service');
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, PYTHONDONTWRITEBYTECODE: '1' };
  try {
    const shared = join(directory, '.agents', 'skills');
    mkdirSync(shared, { recursive: true });
    mkdirSync(join(directory, '.claude'), { recursive: true });
    symlinkSync(shared, join(directory, '.claude', 'skills'), 'junction');
    mkdirSync(join(directory, '.gemini', 'config'), { recursive: true });
    writeFileSync(join(directory, '.gemini', 'config', 'skills.json'), JSON.stringify({ entries: [{ path: shared.replaceAll('\\', '/') }] }));
    install_skills(join(directory, '.gemini', 'antigravity-cli', 'skills'), join(home, 'skills-manifest.json'));
    const options = ['--clients', 'codex,claude,antigravity', '--codex', fixture_cli(directory, 'codex'),
      '--claude', fixture_cli(directory, 'claude'), '--antigravity', fixture_cli(directory, 'agy'),
      '--skills-home', directory, '--python', detect_python(), '--no-start', '--json'];
    const setup = spawnSync(process.execPath, [CLI, 'setup', ...options], { env, encoding: 'utf8' });
    assert([0, 2].includes(setup.status), setup.stderr);
    const result = JSON.parse(setup.stdout);
    assert(result.skills.every(group => group.results.every(skill => skill.path.startsWith(realpathSync.native(shared)))));
    assert.equal(existsSync(join(directory, '.gemini', 'config', 'skills')), false);
    assert.equal(existsSync(join(directory, '.gemini', 'antigravity-cli', 'skills')), false);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'skills-manifest.json'), 'utf8'))), [realpathSync.native(shared)]);
    const legacy = join(directory, '.gemini', 'antigravity-cli', 'skills');
    writeFileSync(join(directory, '.gemini', 'config', 'skills.json'), JSON.stringify({ entries: [
      { path: shared.replaceAll('\\', '/'), exclude: ['discuss-.*'] }, { path: legacy.replaceAll('\\', '/') }] }));
    const again = spawnSync(process.execPath, [CLI, 'setup', ...options.with(1, 'antigravity')], { env, encoding: 'utf8' });
    assert([0, 2].includes(again.status), again.stderr);
    assert(JSON.parse(again.stdout).skills[0].results.every(skill => skill.path.startsWith(realpathSync.native(legacy))));
    assert(existsSync(join(legacy, 'discuss-host', 'SKILL.md')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Cursor setup installs complete skills without writing an unsupported launch profile', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codiscuss-cursor-'));
  const home = join(directory, 'service');
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, PYTHONDONTWRITEBYTECODE: '1' };
  try {
    const cursor = fixture_cli(directory, 'agent');
    const setup = spawnSync(process.execPath, [CLI, 'setup', '--clients', 'cursor', '--cursor', cursor,
      '--skills-home', directory, '--python', detect_python(), '--no-start'], { env, encoding: 'utf8' });
    assert([0, 2].includes(setup.status), setup.stderr);
    assert.match(setup.stderr, /尚不支持全自动接入/);
    assert(!existsSync(join(directory, '.cursor/skills/discuss-report')));
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'launch-settings.json'), 'utf8')).participants, {});
    assert(!existsSync(join(home, 'runner.lock')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});


test('codiscuss installs the Pi release package.json pins, switching only to one that passes its check', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-pi-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let healthy = true;
  const installs = [];
  // A fake npm that lays out the CLI script of the requested release under the given prefix.
  const npm = async args => {
    installs.push(args.at(-1));
    const cli = join(args[args.indexOf('--prefix') + 1], 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    mkdirSync(join(cli, '..'), { recursive: true });
    writeFileSync(cli, '');
    return '';
  };
  const check = async () => { if (!healthy) throw new Error('没有应答'); };
  const env = {};
  assert.match(PI_VERSION, /^\d+\.\d+\.\d+$/, 'the tested release is pinned in package.json');
  assert.equal(pi_outdated(home), true);
  const first = await install_pi(home, { npm, check });
  assert.deepEqual([first.version, first.updated, current_pi(home, env), pi_outdated(home)], [PI_VERSION, true, first.cli, false]);
  assert.deepEqual(installs, [`@earendil-works/pi-coding-agent@${PI_VERSION}`]);
  assert.equal((await install_pi(home, { npm, check })).updated, false, 'the pinned release already in use is not installed again');
  // A codiscuss upgrade pinning a release that fails its check keeps the one in use, and removes the failed one.
  healthy = false;
  await assert.rejects(install_pi(home, { version: '9.0.0', npm, check }), /没有应答/);
  assert.equal(current_pi(home, env), first.cli);
  assert.equal(existsSync(join(home, 'pi', 'runtime', '9.0.0')), false);
  // One that passes becomes current; the previous release is kept for one more change, older ones go.
  healthy = true;
  await install_pi(home, { version: '9.0.0', npm, check });
  await install_pi(home, { version: '9.1.0', npm, check });
  assert.deepEqual([PI_VERSION, '9.0.0', '9.1.0'].map(version => existsSync(join(home, 'pi', 'runtime', version))), [false, true, true]);
  assert.match(current_pi(home, env), /9\.1\.0/);
  assert.equal(current_pi(home, { CODISCUSS_PI_CLI: '/given/cli.js' }), '/given/cli.js');
});
