import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  find_room_storage,
  format_storage_bytes,
  normalize_storage_snapshot,
  storage_ratio,
  storage_tone,
} from '../frontend/storage-format.js';
import { member_runtime } from '../runner/free_runner.mjs';
import { sweep_service_home } from '../runner/discussion_service.mjs';
import { DatabaseSync } from 'node:sqlite';
import { panel_clean, panel_repair, panel_storage } from '../runner/admin_maintenance.mjs';
import { storage_details } from '../runner/admin_storage.mjs';
import { block_reason, GIB, MIB, warn_reason } from '../runner/storage_guard.mjs';

test('normalize_storage_snapshot aligns directly with runner/admin_storage.mjs storage_details()', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-storage-ui-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'drafts', 'room-hash-1', 'member-a'), { recursive: true });
  mkdirSync(join(home, 'local'), { recursive: true });
  mkdirSync(join(home, 'yovoice', 'data'), { recursive: true });
  writeFileSync(join(home, 'drafts', 'room-hash-1', 'member-a', 'note.md'), Buffer.alloc(4096));
  writeFileSync(join(home, 'local', 'discuss.sqlite3'), Buffer.alloc(2048));
  writeFileSync(join(home, 'yovoice', 'data', 'model.bin'), Buffer.alloc(8192));

  const raw = await storage_details(home);
  const { groups } = await panel_storage(home, "http://127.0.0.1:8765");
  assert.equal(Object.values(groups).reduce((sum, bytes) => sum + bytes, 0), raw.total_bytes);
  const snap = normalize_storage_snapshot(raw);

  assert.equal(snap.total_bytes, 6144);
  assert.equal(snap.draft_bytes, 4096);
  assert.equal(snap.local_bytes, 2048);
  assert.equal(snap.models.total_bytes, 8192);
  assert.ok(snap.models.entries.some(item => item.name === 'yovoice' && item.bytes === 8192));
  assert.equal(snap.limits.home_limit_bytes, 10 * GIB);
  assert.equal(snap.limits.home_warn_bytes, 8 * GIB);
  assert.equal(snap.limits.draft_bytes, 3 * GIB);
  assert.equal(snap.limits.room_draft_bytes, 1 * GIB);
  assert.equal(snap.limits.warn_ratio, 0.8);
  assert.equal(snap.limits.max_scan_files, 200_000);
  assert.ok(snap.disk && snap.disk.available_bytes >= 0);

  const room = find_room_storage(snap, '', 'room-hash-1');
  assert.ok(room);
  assert.equal(room.bytes, 4096);
  assert.equal(room.members[0].bytes, 4096);
});

test('manual cleanup checks the end time and retains outstanding local deliveries', async t => {
  const home = mkdtempSync(join(tmpdir(), 'storage-clean-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'launches', 'room', 'runtime'), site = 'http://127.0.0.1:8765';
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, 'local'));
  const config = join(root, '..', 'config.json');
  writeFileSync(config, JSON.stringify({ room: 'r', site, data_directory: root }));
  writeFileSync(join(home, 'rooms.json'), JSON.stringify({ configs: [config] }));
  const db = new DatabaseSync(join(home, 'local', 'discuss.sqlite3'));
  db.exec("CREATE TABLE member_executions(id,room_id,status,finished_at); INSERT INTO member_executions VALUES (1,'r','started',0),(2,'r','completed',unixepoch()),(3,'r','completed',1),(4,'r','failed',1)");
  db.close();
  const runtime = new DatabaseSync(join(root, 'runtime.sqlite3'));
  runtime.exec('CREATE TABLE metadata(key,value); CREATE TABLE free_deliveries(execution_id); INSERT INTO free_deliveries VALUES(4)');
  runtime.close();
  const logs = [1, 2, 3, 4].map(id => join(root, 'codex_cli-free-' + id + '.log'));
  for (const log of logs) writeFileSync(log, '123');
  assert.equal((await panel_clean(home, site)).freed_bytes, 3);
  assert.deepEqual(logs.map(path => existsSync(path)), [true, true, false, true]);
  assert.equal(panel_repair(home, site, {}).freed_bytes, 3);
  assert.ok(existsSync(logs[1]));
  panel_repair(home, site, { logs: true, confirm: true });
  assert.deepEqual(logs.map(path => existsSync(path)), [true, false, false, true]);
});

test('manual and weekly cleanup retain original files through follow-ups and idle schedule intervals', async t => {
  const home = mkdtempSync(join(tmpdir(), 'continued-storage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'runtime'), site = 'http://127.0.0.1:8765', room = 'r';
  const config = { directory, data_directory: directory, room, site, token: 'x'.repeat(32),
    participants: { Agent: { adapter: 'antigravity', ipc_directory: directory } }, members: { Agent: { token: 'm'.repeat(32) } } };
  mkdirSync(join(home, 'local'));
  const member = member_runtime(config, 'Agent');
  const other = member_runtime(config, 'Other');
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  writeFileSync(join(home, 'rooms.json'), JSON.stringify({ configs: [join(home, 'config.json')] }));
  const db = new DatabaseSync(join(home, 'local', 'discuss.sqlite3'));
  db.exec("CREATE TABLE member_executions(id,room_id,status,finished_at); CREATE TABLE execution_followups(execution_id,source_id); CREATE TABLE execution_schedules(execution_id,source_id)");
  for (const id of [1,2,3,4,5,6,7,8]) db.prepare('INSERT INTO member_executions VALUES(?,?,?,?)').run(id, room, id === 3 ? 'started' : 'completed', 1);
  db.exec('INSERT INTO execution_schedules VALUES(2,1); INSERT INTO execution_followups VALUES(3,2)');
  db.close();
  const runtime = new DatabaseSync(join(directory, 'runtime.sqlite3'));
  runtime.exec("CREATE TABLE metadata(key,value); CREATE TABLE free_deliveries(member,status,execution_id); INSERT INTO free_deliveries VALUES('Agent','running',3)");
  runtime.prepare('INSERT INTO metadata VALUES(?,?)').run('lingering:123', JSON.stringify({ execution_id: 4 }));
  runtime.prepare('INSERT INTO metadata VALUES(?,?)').run('schedule-listener:5', 'instance');
  runtime.close();
  const keep = [join(directory,'claude-free-1.log'), join(other,'free-1.task.json'), join(other,'free-1.access.json'),
    join(directory,'claude-free-4.log'), join(other,'free-5.access.json'), join(member,'free-6.task.json')];
  const expired = join(directory, 'claude-free-7.log');
  for (const path of [...keep, expired]) writeFileSync(path, 'x');
  assert.equal(panel_repair(home, site, { logs: true, confirm: true }).freed_bytes, 1);
  writeFileSync(expired, 'x');
  assert.equal((await panel_clean(home, site)).freed_bytes, 1);
  writeFileSync(expired, 'x');
  const swept = sweep_service_home(home, Date.now() + 8 * 86400000);
  assert.equal(swept.failures, 0);
  assert.ok(!existsSync(expired));
  for (const path of keep) assert.ok(existsSync(path), path);
});

test('storage_tone and 8 GiB / 80% / 100% thresholds trigger warning and error states accurately', () => {
  assert.equal(storage_tone(799 * MIB, 1 * GIB, 0.8), 'normal');
  assert.equal(storage_tone(820 * MIB, 1 * GIB, 0.8), 'warning');
  assert.equal(storage_tone(1.05 * GIB, 1 * GIB, 0.8), 'error');
  assert.equal(storage_ratio(512 * MIB, 1 * GIB), 0.5);
  assert.equal(storage_ratio(2 * GIB, 1 * GIB), 1);
  assert.equal(format_storage_bytes(1.5 * GIB), '1.5 GiB');
  assert.equal(format_storage_bytes(10 * GIB), '10 GiB');

  const warned = normalize_storage_snapshot({
    total_bytes: 8.2 * GIB,
    draft_bytes: 900 * MIB,
    rooms: [{ key: 'k1', room_id: 'r1', bytes: 900 * MIB, members: [] }],
    models: [],
    model_bytes: 0,
    limits: { home_bytes: 10 * GIB, warn_bytes: 8 * GIB, draft_bytes: 3 * GIB, room_bytes: 1 * GIB, pressure_ratio: 0.8 },
  });
  assert.equal(warned.warning, true);
  assert.equal(warned.over_limit, false);
  const found = find_room_storage(warned, 'r1');
  assert.equal(found.bytes, 900 * MIB);
  assert.equal(storage_tone(found.bytes, warned.limits.room_draft_bytes, warned.limits.warn_ratio), 'warning');
});

const app_source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const storage_controller = app_source.slice(app_source.indexOf('const STORAGE_FRESH_MS'), app_source.indexOf('/** Read local or paired-computer storage usage'));

function storage_browser({ data = new Map(), account = 'alice', restricted = true, computer = null, now = new Date(2026, 11, 1, 23, 59), translate = text => text } = {}) {
  const notices = [];
  const state = { entry_account: account, admin: {}, launch: { projects_restricted: restricted } };
  const localStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const BrowserDate = class extends Date { constructor() { super(now); } };
  const apply = runInNewContext(storage_controller + '\napply_storage_snapshot', {
    state, localStorage, relay_machine: computer, local_connection: null, Date: BrowserDate,
    t: translate, notify: (level, text) => notices.push(text),
  });
  return { apply, notices, state, data };
}

test('storage toast never exposes an administrator reason to a hosted account', () => {
  const snapshot = { total_bytes: 8 * GIB, warning_reason: '请在管理面板清理本机 .codiscuss 数据' };
  const managed = storage_browser();
  managed.apply(snapshot);
  assert.match(managed.notices[0], /当前账号.*接近上限.*房间 → 存储空间.*联系管理员/);
  assert.doesNotMatch(managed.notices[0], /管理面板|\.codiscuss/);
  assert.equal(managed.state.launch.storage.warning_reason, undefined);
  const admin = storage_browser({ account: '', restricted: false });
  admin.apply(snapshot);
  assert.deepEqual(admin.notices, [snapshot.warning_reason]);
  admin.apply({ total_bytes: 10 * GIB });
  assert.match(admin.notices[1], /达到上限.*管理面板/);
});

test('English hosted storage toasts keep every cleanup option within 120 characters', () => {
  const en = JSON.parse(readFileSync(new URL('../frontend/locales/en/app.json', import.meta.url), 'utf8'));
  const browser = storage_browser({ translate: text => en[text] ?? text });
  for (const [index, total_bytes, level] of [[0, 8 * GIB, /near storage limit/], [1, 10 * GIB, /at storage limit/]]) {
    browser.apply({ total_bytes });
    const message = browser.notices[index];
    assert.ok(message.length <= 120, `Toast is ${message.length} characters: ${message}`);
    assert.match(message, level);
    assert.match(message, /clear temp files or attachments in Room → Storage, destroy old rooms, or contact an admin/i);
    assert.equal(warn_reason({ total_bytes }, { locale: 'en', restricted: true }), message);
  }
});

test('storage toast survives reload at the same level and rolls over on the local calendar day', () => {
  const first = storage_browser();
  first.apply({ total_bytes: 8 * GIB - 1 });
  assert.deepEqual(first.notices, []);
  first.apply({ total_bytes: 8 * GIB });
  assert.equal(first.notices.length, 1);
  const reloaded = storage_browser({ data: first.data });
  reloaded.apply({ total_bytes: 9 * GIB });
  assert.deepEqual(reloaded.notices, []);
  assert.equal(reloaded.state.launch.storage.total_bytes, 9 * GIB);
  const tomorrow = storage_browser({ data: first.data, now: new Date(2026, 11, 2, 0, 1) });
  tomorrow.apply({ total_bytes: 9 * GIB });
  assert.equal(tomorrow.notices.length, 1);
  for (const scope of [{ account: 'bob' }, { computer: { id: 'other' } }, { restricted: false }]) {
    const isolated = storage_browser({ data: first.data, ...scope });
    isolated.apply({ total_bytes: 9 * GIB });
    assert.equal(isolated.notices.length, 1);
  }
});

test('storage toast reannounces escalation and reentry after a below-threshold snapshot', () => {
  const first = storage_browser();
  first.apply({ total_bytes: 8 * GIB });
  first.apply({ total_bytes: 8 * GIB, over_limit: true });
  assert.match(first.notices[1], /达到上限/);
  const reloaded = storage_browser({ data: first.data });
  reloaded.apply({ total_bytes: 10 * GIB });
  reloaded.apply({ total_bytes: 9 * GIB });
  assert.deepEqual(reloaded.notices, []);
  reloaded.apply({ total_bytes: 10 * GIB });
  assert.match(reloaded.notices[0], /达到上限/);
  reloaded.apply({ total_bytes: 7 * GIB });
  const recovered = storage_browser({ data: first.data });
  recovered.apply({ total_bytes: 8 * GIB });
  assert.equal(recovered.notices.length, 1);
  assert.match(recovered.notices[0], /接近上限/);
});

test('the runner points hosted-account warnings and dispatch blocks to the right controls in both languages', () => {
  const cases = [
    [null, '', { available_bytes: 1, reserve_bytes: 2 }],
    [{ truncated: true }, '', null],
    [{ rooms: { room: 2 * GIB } }, 'room', null],
    [{ draft_bytes: 4 * GIB }, '', null],
    [{ total_bytes: 11 * GIB }, '', null],
    [{ total_bytes: 11 * GIB, local_bytes: 8 * GIB }, '', null],
  ];
  for (const [locale, admin, account] of [['zh-CN', /管理面板/, /房间 → 存储空间|联系管理员/], ['en', /management panel/, /Room → Storage|contact your administrator/i]]) {
    for (const [snap, room, disk] of cases) {
      assert.match(block_reason(snap, room, disk, { locale }), admin);
      const hosted = block_reason(snap, room, disk, { locale, restricted: true });
      assert.match(hosted, account);
      assert.doesNotMatch(hosted, admin);
    }
    for (const total_bytes of [8 * GIB, 10 * GIB]) {
      assert.match(warn_reason({ total_bytes }, { locale }), admin);
      const hosted = warn_reason({ total_bytes }, { locale, restricted: true });
      assert.match(hosted, account);
      assert.doesNotMatch(hosted, admin);
    }
  }
});
