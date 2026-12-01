import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { FORUM_BROWSING_FILES, validate_skill_tree } from '../scripts/sync_optional_skills.mjs';

// Setup installs Pi from npm unless one is given; tests never download it.
process.env.CODISCUSS_PI_CLI ??= 'pi-not-needed-in-this-test';
process.env.CODISCUSS_LANG = 'zh-CN';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const NPM = process.env.npm_execpath || join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');

/** Start the installed package, including Python backend and built assets, outside the checkout. */
async function verify_installed_website(package_path, execute, env) {
  const cli = join(package_path, 'runner/codiscuss.mjs');
  const { version } = JSON.parse(readFileSync(join(package_path, 'package.json'), 'utf8'));
  const settings = JSON.parse(readFileSync(join(env.DISCUSS_SERVICE_HOME, 'local-settings.json'), 'utf8'));
  const port = spawnSync(settings.python, ['-c',
    'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'], { encoding: 'utf8' });
  assert.equal(port.status, 0, port.stderr);
  try {
    const setup = execute(cli, ['setup', '--yes', '--clients', 'none', '--no-open', '--port', port.stdout.trim()]);
    assert.equal(setup.status, 0, setup.stderr);
    const result = JSON.parse(setup.stdout);
    assert.equal(result.local.running, true);
    assert.equal(result.status, 'ready');
    assert.equal(result.configured, true);
    assert.equal(result.command.status, 'ready');
    assert.equal(result.ai_verified, false);
    const website = spawnSync(settings.python, ['-c',
      'import json,sys,urllib.request; base,version=sys.argv[1:]; assert json.load(urllib.request.urlopen(base+"/api/health"))=={"ok": True, "version": version}; assert urllib.request.urlopen(base).status==200; assert len(urllib.request.urlopen(base+"/modern.js").read())>100',
      result.local.url, version], { encoding: 'utf8' });
    assert.equal(website.status, 0, website.stderr);
    const linked = installed_command(execute, cli, ['local', 'connect', 'https://discussion.example', '--no-open']);
    const connection = JSON.parse(new URLSearchParams(new URL(linked.url).hash.slice(1)).get('codiscuss-connect'));
    const connected_settings = await fetch(`${connection.endpoint}/api/local/settings`, { headers: {
      Origin: connection.site, 'X-CoDiscuss-Local': '1', 'X-CoDiscuss-Connection': connection.token,
    } });
    assert.equal(connected_settings.status, 200);
    assert.equal(connected_settings.headers.get('Access-Control-Allow-Origin'), connection.site);
    assert.equal((await connected_settings.json()).version, version);
    installed_command(execute, cli, ['local', 'disconnect', connection.site]);
    await verify_installed_launches(package_path, execute, env, result.local.url);
  } finally {
    const stopped = execute(cli, ['local', 'stop']);
    assert.equal(stopped.status, 0, stopped.stderr);
  }
}

/** Execute the installed CLI and retain its structured receipt for integration assertions. */
function installed_command(execute, cli, args) {
  const result = execute(cli, args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

/**
 * A Node script named app-server replaces Codex, run by the Codex bridge as `codex app-server`: it answers the
 * permission check and one bridged turn, in which it runs the package's codiscuss entry as an approved task command
 * would. Only test acknowledgements are sent.
 */
function write_cli_stub(home) {
  writeFileSync(join(home, 'app-server'), `const fs = require('node:fs');
    const readline = require('node:readline');
    const { spawnSync } = require('node:child_process');
    const { setTimeout: delay } = require('node:timers/promises');
    const { join } = require('node:path');
    const configured = process.argv.find(value => value.startsWith('default_permissions='));
    const name = JSON.parse(configured.slice(configured.indexOf('=') + 1));
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
    const access_path = () => process.env.DISCUSS_ACCESS_FILE;
    let session = '';
    /** Read the task the prompt names, wait for the binding, then view and fail the execution through codiscuss. */
    async function turn(prompt) {
      const task_path = prompt.match(/先读任务文件 (.*?)，按其中/)[1];
      const task = JSON.parse(fs.readFileSync(task_path, 'utf8'));
      for (let attempt = 0; attempt < 250; attempt++) {
        if (JSON.parse(fs.readFileSync((task.access_file || access_path()), 'utf8')).session_id === session) break;
        await delay(20);
      }
      const codiscuss = join(task.skills[0], '..', '..', '..', '..', 'runner', 'codiscuss.mjs');
      for (const [action, ...args] of [['view'], ['fail', '--reason', 'package-integration-complete']]) {
        const result = spawnSync(process.execPath, [codiscuss, '--site', task.site, 'execution', action,
          task.room, String(task.execution_id), '--access-file', (task.access_file || access_path()), ...args], { encoding: 'utf8', windowsHide: true });
        if (result.status !== 0) throw new Error(result.stderr);
      }
      send({ method: 'turn/completed', params: { threadId: session, turn: { id: 'turn-1', status: 'completed' } } });
    }
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (!request.id) return;
      if (request.method === 'initialize') return send({ id: request.id, result: { userAgent: 'Codex Desktop/0.163.0 (test)' } });
      if (request.method === 'config/read') return send({ id: request.id, result: { config: { default_permissions: name, permissions: { [name]: {} } } } });
      if (request.method === 'thread/start' || request.method === 'thread/resume') {
        session = 'package-test-' + JSON.parse(fs.readFileSync(access_path(), 'utf8')).room;
        return send({ id: request.id, result: { thread: { id: session } } });
      }
      if (request.method === 'turn/start') {
        send({ id: request.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/started', params: { threadId: session, turn: { id: 'turn-1' } } });
        turn(request.params.input[0].text).catch(error => { process.stderr.write(error.message); process.exit(1); });
      }
    });`);
}

/** Verify both entries against the installed website, package skills and package-external state. */
async function verify_installed_launches(package_path, execute, env, site) {
  const cli = join(package_path, 'runner/codiscuss.mjs');
  const home = env.DISCUSS_SERVICE_HOME;
  installed_command(execute, cli, ['setup', '--yes', '--clients', 'codex', '--codex', process.execPath,
    '--skills-home', dirname(home), '--no-start']);
  assert(existsSync(join(dirname(home), '.agents/skills/discuss-host/references/launch.md')));
  assert(!existsSync(join(dirname(home), '.agents/skills/forum-browsing')));
  installed_command(execute, cli, ['setup', '--yes', '--optional-skills', '--clients', 'codex', '--codex', process.execPath,
    '--skills-home', dirname(home), '--no-start']);
  assert(existsSync(join(dirname(home), '.agents/skills/forum-browsing/scripts/check.py')));
  write_cli_stub(home);
  const input = { site, entry: 'conversation', current_session_id: 'current-package-session', cwd: home,
    room: { title: '安装后的入口验收', host: 'Codex', experts: { Codex: 'cli' },
      limits: { max_rounds: 1, max_minutes: 5 }, submission_id: randomUUID() } };
  const draft = join(home, 'conversation.json');
  writeFileSync(draft, JSON.stringify(input));
  const conversation = installed_command(execute, cli, ['launch', 'start', '--file', draft]);
  const task = JSON.parse(readFileSync(conversation.current_task.task_file, 'utf8'));
  assert.equal(task.cli, process.platform === 'win32' ? 'codiscuss.cmd' : 'codiscuss');
  assert(task.skills.every(path => path.startsWith(package_path) && existsSync(path)));
  assert(conversation.config_path.startsWith(home));
  const claimed = installed_command(execute, cli, ['--site', site, 'execution', 'view', task.room, String(task.execution_id), '--access-file', task.access_file]);
  assert.equal(claimed.data.status, 'dispatched');
  assert.equal(claimed.data.requests[0].purpose, 'discuss_host');
  installed_command(execute, cli, ['--site', site, 'execution', 'fail', task.room, String(task.execution_id), '--access-file', task.access_file, '--reason', 'conversation-integration-complete']);
  const web_token = randomUUID();
  // The stand-in runs ./app-server, which the Codex bridge starts, from the preserved project directory.
  const response = await fetch(`${site}/api/local/launch`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CoDiscuss-Local': '1', Origin: site },
    body: JSON.stringify({ cwd: home, project_access: 'write', token: web_token, room: { ...input.room, submission_id: randomUUID() } }) });
  const web = await response.json();
  assert.equal(response.status, 200, JSON.stringify(web));
  let room;
  for (let attempt = 0; attempt < 40; attempt++) {
    room = await fetch(`${site}/api/rooms/${web.room.id}`).then(result => result.json());
    if (room.free.executions.some(execution => execution.status === 'failed')) break;
    await delay(250);
  }
  assert.equal(room.session.status, 'active', 'a failed execution must not pause the discussion');
  assert(room.free.executions.some(execution => execution.status === 'failed'), 'the stub must report its delivered task failed');
  const config = JSON.parse(readFileSync(web.config_path, 'utf8'));
  assert.equal(config.token, web_token);
  const key = createHash('sha256').update(web.room.host).digest('hex').slice(0, 16);
  const directory = join(config.directory, 'members', key);
  const tasks = readdirSync(directory).filter(name => name.endsWith('.task.json'));
  assert.equal(tasks.length, 1);
  const delivered = JSON.parse(readFileSync(join(directory, tasks[0]), 'utf8'));
  assert.equal(delivered.cli, process.platform === 'win32' ? 'codiscuss.cmd' : 'codiscuss');
  const receipt = installed_command(execute, cli, ['--site', site, 'execution', 'view', delivered.room, String(delivered.execution_id), '--access-file', web.config_path]);
  assert.equal(receipt.data.result, 'package-integration-complete');
  assert.equal(JSON.parse(readFileSync(join(directory, `free-${delivered.execution_id}.access.json`), 'utf8')).session_id, `package-test-${web.room.id}`);
  assert.equal(JSON.parse(readFileSync(join(home, 'rooms.json'), 'utf8')).configs.length, 2);
}

test('npm tarball installs outside the checkout and launches both entries with package-external state', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'codiscuss-package-'));
  const prefix = join(temporary, 'prefix with space');
  const env = { ...process.env, DISCUSS_SERVICE_HOME: join(temporary, 'service'), PYTHONDONTWRITEBYTECODE: '1' };
  const execute = (entry, args) => spawnSync(process.execPath, [entry, ...args], { cwd: temporary, env, encoding: 'utf8', timeout: 90000 });
  try {
    const packed = execute(NPM, ['pack', ROOT, '--ignore-scripts', '--json', '--pack-destination', temporary]);
    assert.equal(packed.status, 0, packed.stderr);
    const tarball = JSON.parse(packed.stdout)[0];
    const files = tarball.files.map(item => item.path);
    for (const required of ['server.py', 'backend/server.py', 'backend/runtime.py', 'backend/schema.sql', 'backend/migrations/drop_legacy_discussion.sql', 'web/modern.js',
      'package.json', 'deploy/Dockerfile', 'deploy/Dockerfile.dockerignore', 'backend/attachment_policy.json', 'LICENSE', 'docs/THIRD_PARTY_NOTICES.md',
      'runner/discuss.py', 'runner/discussion_setup.mjs', 'runner/i18n.mjs', 'runner/i18n_en.mjs', '.agents/skills/discuss-host/references/manual.md',
      '.agents/skills/discuss-host/references/launch.md', '.agents/steward-skills/codiscuss-draft-cleanup/scan.py']) assert(files.includes(required), required);
    assert.deepEqual(
      files.filter(path => path.startsWith('skills/')).sort(),
      FORUM_BROWSING_FILES.map(path => `skills/forum-browsing/${path}`),
    );
    validate_skill_tree(join(ROOT, 'skills/forum-browsing'));
    assert(!files.some(path => /^\.agents\/steward-skills\/(discuss-report|moss-core)\//.test(path)));
    for (const name of ['local-tts-setup', 'local-stt-setup', 'notify-setup', 'share-card', 'codiscuss-draft-cleanup', 'dispatch-analysis', 'cloudflare-deploy', 'rooms-overview', 'codiscuss-help']) {
      assert(files.includes(`.agents/steward-skills/${name}/SKILL.md`), name);
      assert(!files.some(path => path.startsWith(`.agents/skills/${name}/`)), name);
    }
    assert(!files.filter(path => !/^frontend\/locales\/en\/[^/]+\.json$/.test(path)).some(path => /(^|\/)(data|node_modules|__pycache__|\.wrangler|\.dev|tests|frontend)(\/|$)|\.sqlite3$|\.pyc$/.test(path)));
    const installed = execute(NPM, ['exec', '--offline', '--cache', join(temporary, 'npm-cache'), '--yes',
      '--package', join(temporary, tarball.filename), '--', 'codiscuss', 'install', '--prefix', prefix,
      '--yes', '--clients', 'none', '--no-start', '--skills-home', temporary]);
    assert.equal(installed.status, 2, installed.stderr);
    const receipt = JSON.parse(installed.stdout);
    assert.equal(receipt.status, 'needs_attention');
    assert.equal(receipt.configured, false);
    assert(['missing', 'shadowed'].includes(receipt.command.status));
    const command_directory = process.platform === 'win32' ? prefix : join(prefix, 'bin');
    env.PATH = `${command_directory}${delimiter}${process.env.PATH || ''}`;
    const global_root = process.platform === 'win32' ? join(prefix, 'node_modules') : join(prefix, 'lib/node_modules');
    const package_path = join(global_root, 'ai_co_discuss');
    const panel_import = execute('--input-type=module', ['-e', 'await import(process.argv[1])',
      new URL('runner/admin_panel.mjs', pathToFileURL(package_path + '/')).href]);
    assert.equal(panel_import.status, 0, panel_import.stderr);
    const manifest = JSON.parse(readFileSync(join(package_path, 'package.json'), 'utf8'));
    assert(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0);
    assert(!existsSync(join(package_path, 'node_modules/vue')));
    const help = execute(join(package_path, 'runner/codiscuss.mjs'), ['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /install \/ setup/);
    const schema = execute(join(package_path, 'runner/codiscuss.mjs'), ['schema', 'message', 'post']);
    assert.equal(schema.status, 0, schema.stderr);
    const bin = process.platform === 'win32' ? join(prefix, 'codiscuss.cmd') : join(prefix, 'bin/codiscuss');
    const shell = process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'codiscuss.cmd --help'],
        { cwd: temporary, env: { ...env, CODISCUSS_TEST_BIN: bin }, encoding: 'utf8' })
      : spawnSync(bin, ['--help'], { cwd: temporary, env, encoding: 'utf8' });
    assert.equal(shell.status, 0, shell.stderr);
    assert.match(shell.stdout, /AI CoDiscuss CLI/);
    await verify_installed_website(package_path, execute, env);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
