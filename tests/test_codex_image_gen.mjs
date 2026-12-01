import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { execution_details } from '../runner/adapters/index.mjs';
import { codex_cli } from '../runner/adapters/codex_cli.mjs';
import { SegmentLog } from '../runner/execution_progress.mjs';
import { BUILTIN_EXPERT_PRESETS } from '../runner/expert_prompts.mjs';
import { free_task_files } from '../runner/free_runner.mjs';

function fixture(t) {
  const parent = resolve('.test-tmp');
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'codex-image-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('Codex bridge reports native images as tool activity and keeps final details without embedding image bytes', { timeout: 10000 }, async t => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'app-server'), String.raw`
    const send = event => console.log(JSON.stringify(event));
    const notify = (method, params) => send({ method, params: { threadId: 'thread', turnId: 'turn', ...params } });
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (!id) return;
      const result = method === 'thread/start' ? { thread: { id: 'thread' } }
        : method === 'turn/start' ? { turn: { id: 'turn' } } : {};
      send({ id, result });
      if (method !== 'turn/start') return;
      notify('turn/started', { turn: { id: 'turn' } });
      const image = { id: 'image', type: 'imageGeneration' };
      notify('item/started', { item: { ...image, status: 'inProgress' } });
      notify('item/completed', { item: { ...image, status: 'completed', savedPath: '/output.png',
        revisedPrompt: 'a tree', transparentBackground: false, generationId: 'img-123', result: 'inline-bytes' } });
      notify('item/completed', { item: { ...image, id: 'failed', status: 'failed', failure: { message: 'no result' } } });
      notify('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    });
  `);
  const bridge_path = fileURLToPath(new URL('../runner/adapters/codex_bridge.mjs', import.meta.url));
  const process_handle = spawn(process.execPath, [bridge_path, process.execPath], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (process_handle.exitCode === null) process_handle.kill(); });
  let output = '';
  let errors = '';
  process_handle.stdout.on('data', chunk => { output += chunk; });
  process_handle.stderr.on('data', chunk => { errors += chunk; });
  process_handle.stdin.write(JSON.stringify({ prompt: 'Draw', cwd: directory }) + '\n');
  const [code] = await once(process_handle, 'close');
  assert.equal(code, 0, errors);
  assert.doesNotMatch(output, /inline-bytes/);
  const events = output.trim().split('\n').map(line => JSON.parse(line));
  const begin = events.find(event => event.type === 'item.started' && event.item.id === 'image');
  const progress = new SegmentLog(() => 0);
  progress.start(1);
  progress.mark(1, codex_cli.events.phase(begin), codex_cli.events.tool(begin), codex_cli.events.call(begin));
  assert.deepEqual(progress.batch(1).segments.map(({ phase, tool }) => ({ phase, tool })), [{ phase: 'tool', tool: 'image_gen' }]);

  const details = execution_details('codex_cli', output);
  assert.deepEqual(details.entries.map(({ title, state }) => [title, state]), [['image_gen', 'done'], ['image_gen', 'failed']]);
  assert.deepEqual(JSON.parse(details.entries[0].body), { saved_path: '/output.png', revised_prompt: 'a tree',
    transparent_background: false, generation_id: 'img-123', failure: null });
  assert.deepEqual(JSON.parse(details.entries[1].body).failure, { message: 'no result' });
});

test('image tasks preserve API compatibility and only route to active subscription specialists with native capability', t => {
  const api_home = fixture(t);
  const directory = join(api_home, 'room');
  const keys = { base_url: 'https://provider.test/v1', api_key_ref: 'private-key-reference', model: 'image-test' };
  writeFileSync(join(api_home, 'image-settings.json'), JSON.stringify(keys));
  const preset = BUILTIN_EXPERT_PRESETS.find(item => item.name === 'Codex-image');
  assert.equal(preset.project_access, 'read');
  const room_members = [
    { name: preset.name, label: preset.label, status: 'active' },
    { name: 'Codex-image2', label: 'Away', status: 'away' },
    { name: 'Codex-image3', label: 'App', status: 'active' },
  ];
  const config = { site: 'http://localhost:1', room: 'test', directory, api_home, project: resolve('.'),
    draft_directory: join(api_home, 'drafts'), image_generation: true, host_permissions: { items: ['roster'] },
    members: { Host: { token: 'm'.repeat(32) } },
    participants: { Host: { adapter: 'codex' }, [preset.name]: { adapter: 'codex_cli' },
      'Codex-image2': { adapter: 'codex_cli' }, 'Codex-image3': { adapter: 'codex' } } };
  const make = (overrides = {}, role = 'host', protection = '') => {
    const execution = { id: 1, requests: [{ id: 1, message_id: 9, purpose: 'ask' }] };
    const task = free_task_files({ ...config, ...overrides }, { name: 'Host', role }, execution, {}, { room_members, protection });
    return JSON.parse(readFileSync(task.task_path, 'utf8'));
  };
  const legacy = make().image;
  assert.equal(legacy.mode, 'api');
  assert.equal(legacy.model, legacy.api.model);
  assert.equal(legacy.command, legacy.api.command);
  assert.equal(legacy.api.limits.max_n, 10);
  assert.doesNotMatch(JSON.stringify(legacy), /private-key-reference|provider\.test/);
  const subscription = { preset: preset.name, label: preset.label, specialist_members: [preset.label], can_invite: true };
  assert.deepEqual(make({ image_mode: 'codex' }).image, { mode: 'codex', subscription });
  assert.deepEqual(make({ image_mode: 'both' }).image, { ...legacy, mode: 'both', subscription });
  assert.equal(make({ image_mode: 'both' }, 'member').image.subscription.can_invite, false);
  assert.equal(make({ image_mode: 'both', host_permissions: { items: [] } }).image.subscription.can_invite, false);
  assert.equal(make({ image_mode: 'both' }, 'host', 'trust').image.subscription.can_invite, false);
  assert.equal(make({ image_generation: false, image_mode: 'both' }).image, undefined);
  writeFileSync(join(api_home, 'image-settings.json'), '{}');
  assert.deepEqual(make({ image_mode: 'both' }).image, { mode: 'both', subscription });
});

test('a read-only specialist may upload generated images, but cannot write there or upload other Codex-home files', t => {
  const root = fixture(t);
  const codex_home = join(root, 'Codex Home');
  const output_dir = join(codex_home, 'generated_images');
  const nested_output = join(output_dir, 'turn');
  const allowed = join(nested_output, 'image.png');
  const denied = join(codex_home, 'outside.png');
  mkdirSync(nested_output, { recursive: true });
  writeFileSync(allowed, 'generated test output');
  writeFileSync(denied, 'unrelated test file');
  const original_home = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex_home;
  t.after(() => {
    if (original_home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original_home;
  });

  const preset = BUILTIN_EXPERT_PRESETS.find(item => item.name === 'Codex-image');
  const member = { name: preset.name, role: 'member' };
  const config = { site: 'http://localhost:1', room: 'test', directory: join(root, 'runtime'), project: resolve('.'),
    cwd: join(root, 'project'), api_home: root, image_generation: true, image_mode: 'codex',
    members: { [preset.name]: { token: 'm'.repeat(32) } },
    participants: { [preset.name]: { adapter: 'codex_cli', project_access: preset.project_access } } };
  const task = free_task_files(config, member, { id: 1, requests: [{ id: 1, message_id: 9, purpose: 'ask' }] }, {});
  const scope = JSON.parse(readFileSync(task.access_path, 'utf8')).file_scope;
  assert.ok(scope.read.includes(output_dir));
  assert.ok(!scope.write.includes(output_dir));

  const python = process.platform === 'win32' ? 'python' : 'python3';
  const check_paths = `
import sys
from runner import discuss
parser, _ = discuss.build_parser()
allowed, denied = sys.argv[1:]
discuss.check_task_files(parser.parse_args(["attachment", "upload", "--file", allowed]))
for arguments in (["attachment", "upload", "--file", denied],
                  ["attachment", "download", "a" * 32, "--dest", allowed]):
    try:
        discuss.check_task_files(parser.parse_args(arguments))
    except discuss.CliError as error:
        assert error.code == 2, str(error)
    else:
        raise AssertionError("accepted a forbidden attachment path")
`;
  const result = spawnSync(python, ['-c', check_paths, allowed, denied], {
    cwd: resolve('.'), encoding: 'utf8', env: { ...process.env, DISCUSS_ACCESS_FILE: task.access_path },
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});
