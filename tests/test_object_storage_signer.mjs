import { createHmac } from 'node:crypto';
import { s3_signing_key, s3_signature, s3_request, create_object_storage_signer } from '../runner/object_storage_signer.mjs';
import { save_object_storage, clear_object_storage, object_key, object_storage_status } from '../runner/attachment_policy.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { add_account, account_home, instance_home, read_accounts } from '../gateway/gateway.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { list_keys, create_panel } from '../runner/admin_panel.mjs';
import { grant_admin_storage } from '../runner/object_storage_signer.mjs';
import { listen_local } from './local_port.mjs';

const exec_file = promisify(execFile);
const TOKEN = 'ab'.repeat(32);
const OWNER_KEY = 'administrator-key-not-for-tenants';
const LIMIT = 1024 ** 2;
const TTL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function fake_center(clock) {
  const objects = new Map(), requests = [];
  let active_key = OWNER_KEY;
  let copy_unavailable = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = data => response.end(JSON.stringify({ succeed: true, data }));
    if (request.headers['x-api-key'] !== active_key) {
      response.writeHead(403).end('{}');
      return;
    }
    requests.push(url.pathname);
    if (url.pathname === '/upload-credential') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { fileName, maxSizeBytes } = JSON.parse(Buffer.concat(chunks));
      const key = 'bound/' + fileName;
      const policy = Buffer.from(JSON.stringify({ expiration: new Date(clock() + TTL_MS).toISOString(),
        conditions: [{ key }, ['content-length-range', 1, maxSizeBytes + Number(fileName.endsWith('/unsafe'))]] })).toString('base64');
      send({ key, policy, url: 'https://cos.example.test', qAk: 'cos-account',
        qKeyTime: 'key-time', qSignature: 'signature', qSignAlgorithm: 'sha1' });
      return;
    }
    if (url.pathname === '/copy' && request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { sourceFileName, destFileName } = JSON.parse(Buffer.concat(chunks));
      if (!objects.has(sourceFileName)) { response.writeHead(404).end('{}'); return; }
      if (copy_unavailable) { response.writeHead(503).end('{}'); return; }
      objects.set(destFileName, objects.get(sourceFileName));
      send(null);
      return;
    }
    const name = url.searchParams.get('fileName');
    if (url.pathname === '/file') { objects.delete(name); send(null); return; }
    if (!objects.has(name)) { response.writeHead(404).end('{}'); return; }
    send(url.pathname === '/file-info' ? { size: objects.get(name), extra: OWNER_KEY }
      : { url: 'https://cos.example.test/download', expiresAt: 'soon', extra: OWNER_KEY });
  });
  return { server, objects, requests, rotate_key: value => { active_key = value; }, fail_copy: () => { copy_unavailable = true; } };
}

async function setup(t) {
  const data = mkdtempSync(join(tmpdir(), 'storage-signer-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, 'local'), { recursive: true });
  writeFileSync(join(data, 'local-settings.json'), '{"hosting":true}');
  add_account(data, 'demo');
  t.after(() => rmSync(account_home(data, 'demo'), { recursive: true, force: true }));
  const time = { now: Date.now() };
  const clock = () => time.now;
  const storage = fake_center(clock);
  await listen_local(storage.server);
  t.after(() => storage.server.close());
  const options = { data, key: 'panel-key', port: 0,
    ops: { storage_isolated: () => true, storage_token: () => TOKEN, now: clock } };
  const panel = await listen_local(create_panel(options));
  t.after(() => panel.close());
  const url = 'http://127.0.0.1:' + storage.server.address().port;
  const bind_key = async (api_key, base_url = url) => {
    const { api_key_ref } = await panel.api('POST', '/api/owner/keys', { base_url, api_key });
    await panel.api('POST', '/api/storage/object', { base_url, api_key_ref });
  };
  await bind_key(OWNER_KEY);
  const settings = await admin_cli(['storage', 'object', '--data', data, '--account', 'demo', '--use-admin', '--quota-mib', '1'], {
    client: async () => (route, body) => panel.api(body ? 'POST' : 'GET', '/api/' + route, body),
    print: output => assert.ok(!output.includes(OWNER_KEY)),
  });
  assert.equal(settings.mode, 'admin');
  assert.equal(settings.configured, true);
  assert.equal(settings.api_key_ref, '');
  assert.ok(!readFileSync(join(instance_home(data, 'demo'), 'object-storage-settings.json'), 'utf8').includes(OWNER_KEY));
  return { ...storage, options, panel, time, bind_key, url, home: instance_home(data, 'demo') };
}

async function request(panel, action, name, options = {}) {
  const { token = TOKEN, size = LIMIT, origin, account = 'demo', source_name } = options;
  const response = await fetch('http://127.0.0.1:' + panel.address().port + '/internal/object-storage/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ account, name, size, source_name, content_type: 'application/octet-stream' }),
  });
  const body = await response.json();
  assert.ok(!JSON.stringify(body).includes(OWNER_KEY));
  return { status: response.status, body };
}

test('administrator signer denies wrong tokens, other namespaces and unconstrained upload policies', async t => {
  const { panel, requests } = await setup(t);
  const name = 'codiscuss/demo/cloud/id/unsafe';
  assert.equal((await request(panel, 'upload-credential', name, { token: 'cd'.repeat(32) })).status, 403);
  assert.equal((await request(panel, 'upload-credential', name, { origin: 'http://evil.test' })).status, 403);
  for (const invalid of ['codiscuss/other/cloud/id/file', 'codiscuss/demo/../other/file', 'codiscuss/demo/%2e%2e/other/file',
    'codiscuss/demo//中文.txt', 'codiscuss/demo/中\\文.txt', 'codiscuss/demo/中\u0085文.txt']) {
    for (const action of ['upload-credential', 'file-info', 'presigned-download-url', 'file']) {
      assert.equal((await request(panel, action, invalid)).status, 403);
    }
  }
  assert.deepEqual(requests, []);
  assert.equal((await request(panel, 'upload-credential', name)).status, 503);
  assert.deepEqual(requests, ['/upload-credential']);
  assert.equal((await request(panel, 'upload-credential', 'codiscuss/demo/cloud/id/safe')).status, 200);
  await panel.api('POST', '/api/accounts/demo/object-storage', { mode: 'own' });
  assert.equal((await request(panel, 'file-info', name)).status, 403);
});

test('administrator signing preserves Unicode object keys in all storage operations', async t => {
  const { panel, objects } = await setup(t);
  const path = 'codiscuss/demo/cloud/id/项目 初稿 🧪 100%.pdf';
  const upload = await request(panel, 'upload-credential', path);
  assert.equal(upload.status, 200);
  assert.equal(upload.body.data.key, 'bound/' + path);
  objects.set(path, LIMIT);
  assert.deepEqual((await request(panel, 'file-info', path)).body.data, { size: LIMIT });
  assert.equal((await request(panel, 'presigned-download-url', path)).status, 200);
  assert.equal((await request(panel, 'file', path)).status, 200);
  assert.equal(objects.has(path), false);
});

test('administrator copy validates both exact namespace paths before contacting storage', async t => {
  const { panel, requests } = await setup(t);
  const target = 'codiscuss/demo/cloud/target', source = 'codiscuss/demo/cloud/source';
  for (const invalid of ['codiscuss/other/cloud/file', 'codiscuss/demo2/cloud/file',
    'codiscuss/demo/../other/file', 'codiscuss/demo/%2e%2e/other/file', 'codiscuss/demo//file']) {
    assert.equal((await request(panel, 'copy', target, { source_name: invalid })).status, 403);
    assert.equal((await request(panel, 'copy', invalid, { source_name: source })).status, 403);
  }
  assert.equal((await request(panel, 'copy', target, { source_name: target })).status, 400);
  assert.equal((await request(panel, 'copy', target, { source_name: source, token: 'cd'.repeat(32) })).status, 403);
  assert.deepEqual(requests, []);
});

test('Resource Center copy charges the copy once, preserves its source and survives a signer restart', async t => {
  const { panel, options, objects, requests } = await setup(t);
  const source = 'codiscuss/demo/cloud/原件 100%.pdf', target = 'codiscuss/demo/cloud/云盘 副本.pdf';
  const half = LIMIT / 2;
  assert.equal((await request(panel, 'upload-credential', source, { size: half })).status, 200);
  objects.set(source, String(half));
  assert.equal((await request(panel, 'copy', target, { source_name: source, size: 1 })).status, 503);
  const too_large = await request(panel, 'copy', target, { source_name: source, size: LIMIT });
  assert.equal(too_large.status, 409);
  assert.equal(too_large.body.error_text.params.used, half);
  assert.equal(requests.includes('/copy'), false);
  const competing = await Promise.all([target, target + '.other'].map(name =>
    request(panel, 'copy', name, { source_name: source, size: half })));
  assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
  const accepted = competing[0].status === 200 ? target : target + '.other';
  assert.equal(objects.get(accepted), String(half));
  assert.equal(objects.get(source), String(half));
  assert.equal((await request(panel, 'upload-credential', accepted, { size: half })).status, 409);
  const restarted = await listen_local(create_panel(options));
  t.after(() => restarted.close());
  assert.deepEqual((await request(restarted, 'copy', accepted, { source_name: source, size: half })).body.data, { size: half });
  assert.equal(requests.filter(path => path === '/copy').length, 1);
  const over = await request(restarted, 'upload-credential', target + '.third', { size: 1 });
  assert.equal(over.body.error_text.params.used, LIMIT);
  assert.equal((await request(restarted, 'file', accepted)).status, 200);
  assert.equal(objects.has(source), true);
  assert.equal((await request(restarted, 'upload-credential', target + '.third', { size: half })).status, 200);
});

test('an uncertain copy keeps its quota after delete until the sweep can remove a late result', async t => {
  const { panel, objects, time, fail_copy } = await setup(t);
  const source = 'codiscuss/demo/cloud/source', name = 'codiscuss/demo/cloud/copy';
  const extra = 'codiscuss/demo/cloud/extra', half = LIMIT / 2;
  assert.equal((await request(panel, 'upload-credential', source, { size: half })).status, 200);
  objects.set(source, half);
  assert.equal((await request(panel, 'file-info', source)).status, 200);
  fail_copy();
  assert.equal((await request(panel, 'copy', name, { source_name: source, size: half })).status, 503);
  assert.equal((await request(panel, 'file', name)).status, 200);
  assert.equal((await request(panel, 'upload-credential', extra, { size: 1 })).status, 409);
  objects.set(name, half); // The provider completed the interrupted write after the first delete.
  time.now += DAY_MS;
  await panel.sweep_object_storage();
  assert.equal(objects.has(name), false);
  assert.equal(objects.get(source), half);
  assert.equal((await request(panel, 'upload-credential', extra, { size: half })).status, 200);
});

test('administrator quota serializes concurrent reservations and retains signed capacity across restarts', async t => {
  const { panel, options, time, objects } = await setup(t);
  const left = 'codiscuss/demo/cloud/id/left', right = 'codiscuss/demo/cloud/id/right';
  const outcomes = await Promise.all([request(panel, 'upload-credential', left), request(panel, 'upload-credential', right)]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
  const accepted = outcomes[0].status === 200 ? left : right;
  const refused = accepted === left ? right : left;
  const restarted = await listen_local(create_panel(options));
  t.after(() => restarted.close());
  assert.equal((await request(restarted, 'upload-credential', refused)).status, 409);
  objects.set(accepted, LIMIT);
  assert.deepEqual((await request(restarted, 'file-info', accepted)).body.data, { size: LIMIT });
  assert.equal((await request(restarted, 'presigned-download-url', accepted)).body.data.expiresAt, 'soon');
  assert.equal((await request(restarted, 'file', accepted)).status, 200);
  assert.equal((await request(restarted, 'upload-credential', refused)).status, 409);
  objects.set(accepted, LIMIT); // A still-valid POST credential can recreate the object.
  time.now += TTL_MS + 1;
  await restarted.sweep_object_storage();
  assert.equal(objects.has(accepted), false);
  assert.equal((await request(restarted, 'upload-credential', refused)).status, 200);
  assert.equal((await request(restarted, 'file-info', refused)).status, 404);
  assert.equal((await request(restarted, 'upload-credential', accepted)).status, 409);
  time.now += DAY_MS;
  await restarted.sweep_object_storage();
  assert.equal((await request(restarted, 'upload-credential', accepted)).status, 200);
});

test('administrator Key rotation at the same address preserves upload access and occupied quota', async t => {
  const { panel, bind_key, rotate_key, url, requests, objects } = await setup(t);
  const original = 'codiscuss/demo/cloud/id/original', next = 'codiscuss/demo/cloud/id/next';
  const half = LIMIT / 2;
  assert.equal((await request(panel, 'upload-credential', original, { size: half })).status, 200);
  objects.set(original, half);
  assert.equal((await request(panel, 'file-info', original)).status, 200);

  const new_key = 'rotated-owner-key';
  rotate_key(new_key);
  await bind_key(new_key);
  assert.equal((await request(panel, 'presigned-download-url', original)).status, 200);
  assert.equal((await request(panel, 'upload-credential', next, { size: half })).status, 200);
  const over = await request(panel, 'upload-credential', 'codiscuss/demo/cloud/id/over', { size: 1 });
  assert.equal(over.status, 409);
  assert.equal(over.body.error_text.params.used, LIMIT);

  await bind_key(new_key, url + '/other');
  const count = requests.length;
  assert.equal((await request(panel, 'upload-credential', next, { size: half })).status, 503);
  assert.equal(requests.length, count);
});

test('the cloud storage namespace is reserved for both new accounts and legacy signer access', async t => {
  const { panel, options: { data }, requests } = await setup(t);
  const reserved = error => error.error_text?.params.name === 'cloud';
  assert.throws(() => add_account(data, 'cloud'), reserved);
  const accounts = read_accounts(data);
  writeFileSync(join(data, 'gateway-accounts.json'), JSON.stringify({ ...accounts, cloud: accounts.demo }));
  await assert.rejects(panel.api('POST', '/api/accounts/cloud/object-storage', { mode: 'admin' }), reserved);
  grant_admin_storage(data, 'cloud', true);
  assert.equal((await request(panel, 'file', 'codiscuss/cloud/id/original', { account: 'cloud' })).status, 403);
  assert.deepEqual(requests, []);
});

test('Python administrator client reports exhausted quota and a stopped signer', async t => {
  const { home, panel } = await setup(t);
  const file = join(home, 'test-token.json');
  writeFileSync(file, JSON.stringify({ account: 'demo', token: TOKEN, port: panel.address().port }));
  const script = [
    'from backend.object_storage import configured_storage, storage_http_error, StorageUnavailable',
    'client = configured_storage("rooms.sqlite")',
    'for label in ["first", "next"]:',
    '    try:',
    '        print(client.upload("codiscuss/cloud/id/" + label, 1048576, "application/octet-stream")["fields"]["key"])',
    '    except StorageUnavailable as error:',
    '        response = storage_http_error(error)',
    '        print(response.status, str(response) if response.status == 503 else "", sep=":")',
  ].join('\n');
  const env = { ...process.env, PYTHONIOENCODING: 'utf8', PYTHONDONTWRITEBYTECODE: '1',
    DISCUSS_SERVICE_HOME: home, DISCUSS_OBJECT_STORAGE_ADMIN_FILE: file };
  const run = () => exec_file(process.env.PYTHON || 'python', ['-c', script], { env, windowsHide: true });
  assert.deepEqual((await run()).stdout.trim().split(/\r?\n/), ['bound/codiscuss/demo/cloud/id/first', '409:']);
  await new Promise(resolve => panel.close(resolve));
  assert.deepEqual((await run()).stdout.trim().split(/\r?\n/),
    Array(2).fill('503:云空间暂不可用（管理员服务未运行）'));
});

test('Python copies through an account signer or directly using the Resource Center contract', async t => {
  const { home, panel, objects, url } = await setup(t);
  const file = join(home, 'test-token.json');
  writeFileSync(file, JSON.stringify({ account: 'demo', token: TOKEN, port: panel.address().port }));
  objects.set('codiscuss/demo/cloud/原件', 1);
  objects.set('codiscuss/cloud/原件', 1);
  const script = `import sys
from backend.object_storage import AdministratorStorage, ResourceCenter
AdministratorStorage(sys.argv[1]).copy('codiscuss/cloud/原件', 'codiscuss/cloud/管理副本', 1)
ResourceCenter(sys.argv[2], sys.argv[3]).copy('codiscuss/cloud/原件', 'codiscuss/cloud/自有副本', 1)
`;
  await exec_file(process.env.PYTHON || 'python', ['-X', 'utf8', '-c', script, file, url, OWNER_KEY]);
  assert.equal(objects.get('codiscuss/demo/cloud/管理副本'), 1);
  assert.equal(objects.get('codiscuss/cloud/自有副本'), 1);
});


// Official AWS POST example: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-post-example.html
const AWS_POLICY = 'eyAiZXhwaXJhdGlvbiI6ICIyMDE1LTEyLTMwVDEyOjAwOjAwLjAwMFoiLA0KICAiY29uZGl0aW9ucyI6IFsNCiAgICB7ImJ1Y2tldCI6ICJzaWd2NGV4YW1wbGVidWNrZXQifSwNCiAgICBbInN0YXJ0cy13aXRoIiwgIiRrZXkiLCAidXNlci91c2VyMS8iXSwNCiAgICB7ImFjbCI6ICJwdWJsaWMtcmVhZCJ9LA0KICAgIHsic3VjY2Vzc19hY3Rpb25fcmVkaXJlY3QiOiAiaHR0cDovL3NpZ3Y0ZXhhbXBsZWJ1Y2tldC5zMy5hbWF6b25hd3MuY29tL3N1Y2Nlc3NmdWxfdXBsb2FkLmh0bWwifSwNCiAgICBbInN0YXJ0cy13aXRoIiwgIiRDb250ZW50LVR5cGUiLCAiaW1hZ2UvIl0sDQogICAgeyJ4LWFtei1tZXRhLXV1aWQiOiAiMTQzNjUxMjM2NTEyNzQifSwNCiAgICB7IngtYW16LXNlcnZlci1zaWRlLWVuY3J5cHRpb24iOiAiQUVTMjU2In0sDQogICAgWyJzdGFydHMtd2l0aCIsICIkeC1hbXotbWV0YS10YWciLCAiIl0sDQoNCiAgICB7IngtYW16LWNyZWRlbnRpYWwiOiAiQUtJQUlPU0ZPRE5ON0VYQU1QTEUvMjAxNTEyMjkvdXMtZWFzdC0xL3MzL2F3czRfcmVxdWVzdCJ9LA0KICAgIHsieC1hbXotYWxnb3JpdGhtIjogIkFXUzQtSE1BQy1TSEEyNTYifSwNCiAgICB7IngtYW16LWRhdGUiOiAiMjAxNTEyMjlUMDAwMDAwWiIgfQ0KICBdDQp9';
const S3 = { provider: 's3', base_url: 'https://127.0.0.1:9443', bucket: 'test-bucket', region: 'us-east-1',
  access_key: 'AKIAIOSFODNN7EXAMPLE', secret_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };

test('S3 official AWS POST vector agrees in Node and Python', async () => {
  const expected = '8afdbf4008c03f22c2cd3cdb72e4afbb1f6a588f3255ac628749a66d7f09699e';
  assert.equal(createHmac('sha256', s3_signing_key(S3.secret_key, '20151229', S3.region)).update(AWS_POLICY).digest('hex'), expected);
  const { stdout } = await exec_file('python', ['-c', `import hmac,hashlib; from backend.object_storage import S3Storage; s=S3Storage('${S3.base_url}','${S3.region}','${S3.bucket}','${S3.access_key}','${S3.secret_key}'); print(hmac.new(s.signing_key('20151229'),b'${AWS_POLICY}',hashlib.sha256).hexdigest())`]);
  assert.equal(stdout.trim(), expected);
});

test('S3 settings keep secrets private and POST policy binds exact object, MIME and size', async () => {
  const home = mkdtempSync(join(tmpdir(), 's3-policy-'));
  try {
    const status = save_object_storage(home, S3);
    assert.equal(status.configured, true);
    assert.equal(JSON.stringify(status).includes(S3.secret_key), false);
    assert.equal(readFileSync(join(home, 'object-storage-settings.json'), 'utf8').includes(S3.secret_key), false);
    assert.equal(object_key(home).secret_key, S3.secret_key);
    const name = 'codiscuss/alice/a b.txt';
    const ticket = s3_signature(S3, 'POST', name, { size: 12, content_type: 'text/plain' });
    const policy = JSON.parse(Buffer.from(ticket.fields.policy, 'base64'));
    assert.ok(policy.conditions.some(rule => rule.key === name));
    assert.ok(policy.conditions.some(rule => rule['Content-Type'] === 'text/plain'));
    assert.ok(policy.conditions.some(rule => rule[0] === 'content-length-range' && rule[2] === 12));
    const link = s3_signature(S3, 'GET', name);
    assert.equal(new URL(link.url).pathname, '/test-bucket/codiscuss/alice/a%20b.txt');
    assert.equal(new URL(link.url).searchParams.get('X-Amz-Expires'), '600');
    grant_admin_storage(home, 'alice', true);
    const signer = create_object_storage_signer(home, () => TOKEN);
    assert.throws(() => signer.request('upload-credential', { account: 'alice', name: 'codiscuss/bob/x', size: 1, content_type: 'text/plain' }, 'Bearer ' + TOKEN), { status: 403 });
    const delegated = await signer.request('upload-credential', { account: 'alice', name, size: 12, content_type: 'text/plain' }, 'Bearer ' + TOKEN);
    assert.equal(delegated.fields.key, name);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('S3 HEAD parses size and DELETE tolerates missing objects without redirects', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, 'error');
      assert.match(new URL(url).searchParams.get('X-Amz-Signature'), /^[a-f0-9]{64}$/);
      return new Response(null, { status: init.method === 'DELETE' ? 404 : 200, headers: { 'content-length': '42' } });
    };
    assert.deepEqual(await s3_request(S3, 'file-info', 'codiscuss/alice/x'), { size: 42 });
    assert.equal(await s3_request(S3, 'file', 'codiscuss/alice/x'), null);
    globalThis.fetch = async () => new Response(null, { status: 404 });
    await assert.rejects(s3_request(S3, 'file-info', 'codiscuss/alice/x'), {
      status: 404, message: '文件已不在对象存储中',
      error_text: { template: '文件已不在对象存储中', params: {} },
    });
  } finally { globalThis.fetch = original; }
});

test('administrator S3 copy signs its Unicode source and rejects errors inside HTTP 200', async () => {
  const home = mkdtempSync(join(tmpdir(), 's3-copy-'));
  const original = globalThis.fetch;
  const source = 'codiscuss/alice/原件 100%.pdf', name = 'codiscuss/alice/副本.pdf';
  const source_header = '/test-bucket/codiscuss/alice/%E5%8E%9F%E4%BB%B6%20100%25.pdf';
  let put, reject_copy = true, copied = false;
  try {
    save_object_storage(home, S3);
    grant_admin_storage(home, 'alice', true);
    const signer = create_object_storage_signer(home, () => TOKEN);
    globalThis.fetch = async (url, init) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (init.method === 'HEAD') {
        const present = path === '/test-bucket/' + source || copied;
        return new Response(null, { status: present ? 200 : 404, headers: { 'content-length': '42' } });
      }
      assert.equal(init.method, 'PUT');
      assert.equal(init.redirect, 'error');
      assert.equal(path, '/test-bucket/' + name);
      assert.equal(init.headers['x-amz-copy-source'], source_header);
      assert.equal(new URL(url).searchParams.get('X-Amz-SignedHeaders'), 'host;x-amz-copy-source');
      put = url;
      if (reject_copy) return new Response('<Error><Code>InternalError</Code></Error>');
      copied = true;
      return new Response(' \n<?xml version="1.0"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>test</ETag></CopyObjectResult>');
    };
    const copy = () => signer.request('copy', { account: 'alice', name, source_name: source, size: 42 }, 'Bearer ' + TOKEN);
    await assert.rejects(copy(), { status: 503 });
    reject_copy = false;
    assert.deepEqual(await copy(), { size: 42 });
    const stamp = new URL(put).searchParams.get('X-Amz-Date');
    const script = `import json,sys
from datetime import datetime,timezone
from unittest.mock import patch
from backend.object_storage import S3Storage,StorageUnavailable
c=json.loads(sys.argv[1]); storage=S3Storage(c['base_url'],c['region'],c['bucket'],c['access_key'],c['secret_key'])
stamp=datetime.strptime(sys.argv[2],'%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
with patch('backend.object_storage.datetime') as clock, patch('backend.object_storage.build_opener') as opener:
 clock.now.return_value=stamp
 response=opener.return_value.open.return_value.__enter__.return_value
 response.read.side_effect=[b'<Error/>', b' \\n<?xml version="1.0"?><CopyObjectResult/>']
 try: storage.copy(sys.argv[3],sys.argv[4],42); raise AssertionError('embedded error accepted')
 except StorageUnavailable: pass
 storage.copy(sys.argv[3],sys.argv[4],42)
 request=opener.return_value.open.call_args.args[0]
 assert request.get_method()=='PUT'
 assert request.get_header('X-amz-copy-source')==sys.argv[5]
 print(request.full_url)
`;
    const { stdout } = await exec_file(process.env.PYTHON || 'python', ['-X', 'utf8', '-c', script,
      JSON.stringify(S3), stamp, source, name, source_header]);
    assert.equal(stdout.trim(), put);
  } finally {
    globalThis.fetch = original;
    rmSync(home, { recursive: true, force: true });
  }
});


test('S3 Python configuration, HEAD, missing DELETE and presigned URLs use the same contract', async () => {
  const script = `import json,tempfile,pathlib,os
from unittest.mock import patch,MagicMock
from urllib.error import HTTPError
from backend.object_storage import S3Storage,configured_storage,ObjectMissing
with tempfile.TemporaryDirectory() as d:
 p=pathlib.Path(d); (p/'api-keys').mkdir(); ref='12345678-1234-1234-1234-123456789abc'
 (p/'object-storage-settings.json').write_text(json.dumps(dict(provider='s3',base_url='https://example.com',region='us-east-1',bucket='test-bucket',api_key_ref=ref)))
 (p/'api-keys'/f'{ref}.json').write_text(json.dumps(dict(base_url='https://example.com',access_key='test',secret_key='secret')))
 with patch.dict(os.environ,{'DISCUSS_SERVICE_HOME':d}):
  s=configured_storage(p/'db.sqlite'); assert isinstance(s,S3Storage)
  ticket=s.upload('codiscuss/alice/x',12,'text/plain'); assert ticket['fields']['key']=='codiscuss/alice/x'
  import base64,re
  assert re.fullmatch(r'\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z',json.loads(base64.b64decode(ticket['fields']['policy']))['expiration'])
  assert 'X-Amz-Expires=600' in s.download('codiscuss/alice/x')['url']
  with patch('backend.object_storage.build_opener') as opener:
   opener.return_value.open.return_value.__enter__.return_value.headers={'Content-Length':'42'}
   assert s.file_size('x')==42
   opener.return_value.open.side_effect=[HTTPError('https://example.com',404,'missing',{},None) for _ in range(2)]
   s.delete('x')
   try: s.file_size('x'); raise AssertionError('missing HEAD accepted')
   except ObjectMissing: pass
`;
  await exec_file('python', ['-c', script]);
});


test('S3 CLI sends credentials only to the panel and prints test certificate expiry', async () => {
  const home = mkdtempSync(join(tmpdir(), 's3-cli-'));
  const calls = [];
  try {
    const file = join(home, 'key.json');
    writeFileSync(file, JSON.stringify({ access_key: 'access', secret_key: 'private' }));
    const client = async () => async (path, body) => { calls.push({ path, body }); return { ok: true, certificate_expires_at: '2026-12-01T00:00:00.000Z' }; };
    await admin_cli(['storage', 'object', '--provider', 's3', '--url', 'https://example.com', '--region', 'us-east-1', '--bucket', 'test-bucket', '--key-file', file], { client, print: () => {} });
    assert.equal(calls[0].body.provider, 's3');
    assert.equal(calls[0].body.secret_key, 'private');
    let printed = '';
    await admin_cli(['storage', 'object', '--test'], { client, print: value => { printed += value; } });
    assert.match(printed, /certificate_expires_at/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test('S3 rotation, clear and rejected writes leave no obsolete credentials', () => {
  const home = mkdtempSync(join(tmpdir(), 's3-rotation-'));
  try {
    const first = save_object_storage(home, S3);
    const directory = join(home, 'api-keys');
    const first_file = join(directory, first.api_key_ref + '.json');
    assert.equal(existsSync(first_file), true);
    for (const input of [{ ...S3, mode: 'admin' }, { ...S3, retention_days: 100 },
      { ...S3, bucket: undefined }, { ...S3, bucket: ['bucket'] }, { ...S3, region: 123 },
      { ...S3, base_url: ['https://example.com'] }, { ...S3, access_key: {} }, { ...S3, secret_key: 123 }]) {
      assert.throws(() => save_object_storage(home, input));
      assert.deepEqual(readdirSync(directory), [first.api_key_ref + '.json']);
    }
    const next = save_object_storage(home, { ...S3, secret_key: 'rotated-secret' });
    assert.equal(existsSync(first_file), false);
    assert.equal(object_key(home).secret_key, 'rotated-secret');
    const listed = list_keys(home);
    assert.equal(listed[0].provider, 's3');
    assert.equal(listed[0].tail, S3.access_key.slice(-4));
    assert.equal(JSON.stringify(listed).includes('rotated-secret'), false);
    clear_object_storage(home);
    assert.deepEqual(readdirSync(directory), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('panel refuses a hosted account using the administrator S3 bucket before saving keys', async t => {
  const { panel, home } = await setup(t);
  await panel.api('POST', '/api/storage/object', S3);
  await assert.rejects(panel.api('POST', '/api/accounts/demo/object-storage', S3), /administrator cloud storage|管理员云空间/);
  assert.equal(existsSync(join(home, 'api-keys')), false);
  const independent = await panel.api('POST', '/api/accounts/demo/object-storage', { ...S3, bucket: 'independent-bucket' });
  assert.equal(independent.configured, true);
});

test('S3 CLI malformed, missing and invalid typed credentials return a fixed private error', async () => {
  const home = mkdtempSync(join(tmpdir(), 's3-cli-private-'));
  try {
    const file = join(home, 'key.json');
    for (const input of ['private-secret-not-json', '{"access_key":123,"secret_key":"private-secret"}', '{"access_key":" ","secret_key":"private-secret"}', '{}']) {
      writeFileSync(file, input);
      await assert.rejects(admin_cli(['storage', 'object', '--provider', 's3', '--url', 'https://example.com',
        '--region', 'us-east-1', '--bucket', 'test-bucket', '--key-file', file],
        { client: async () => () => assert.fail('invalid key sent to panel'), print: () => {} }), error => {
          assert.equal(error.message.includes('private-secret'), false);
          assert.match(error.message, /access_key.*secret_key/);
          return true;
        });
    }
    rmSync(file);
    await assert.rejects(admin_cli(['storage', 'object', '--provider', 's3', '--url', 'https://example.com', '--region', 'us-east-1', '--bucket', 'test-bucket', '--key-file', file], { client: async () => () => assert.fail(), print: () => {} }), /access_key.*secret_key/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test('S3 named downloads sign the encoded disposition while previews stay inline in Python and Node', async () => {
  const file_name = '中文 空格 "quote" \'single\'.png';
  const date = new Date('2026-11-28T00:00:00Z');
  const name = 'codiscuss/alice/object.png';
  const inline = s3_signature(S3, 'GET', name, undefined, date);
  const download = s3_signature(S3, 'GET', name, undefined, { now: date, download_name: file_name });
  const query = new URL(download.url).searchParams;
  const disposition = query.get('response-content-disposition');
  assert.equal(disposition, "attachment; filename*=UTF-8''" + encodeURIComponent(file_name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
  assert.equal(new URL(inline.url).searchParams.has('response-content-disposition'), false);
  assert.notEqual(query.get('X-Amz-Signature'), new URL(inline.url).searchParams.get('X-Amz-Signature'));
  const script = `import sys,json
from datetime import datetime,timezone
from unittest.mock import patch
from backend.object_storage import S3Storage,ResourceCenter,AdministratorStorage
c=json.loads(sys.argv[1]); s=S3Storage(c['base_url'],c['region'],c['bucket'],c['access_key'],c['secret_key'])
with patch('backend.object_storage.datetime') as clock:
 clock.now.return_value=datetime(2026,11,28,tzinfo=timezone.utc)
 print(s.signed_url('GET',sys.argv[2],sys.argv[3]))
with patch.object(AdministratorStorage,'request',return_value={}) as request:
 AdministratorStorage('unused').download_request('codiscuss/x',sys.argv[3])
 assert request.call_args.kwargs['download_name']==sys.argv[3]
with patch.object(ResourceCenter,'request',return_value={}) as request:
 ResourceCenter('https://example.com','test').download_request('x',sys.argv[3])
 assert 'download_name' not in request.call_args.kwargs
`;
  const { stdout } = await exec_file('python', ['-c', script, JSON.stringify(S3), name, file_name]);
  assert.equal(stdout.trim(), download.url);
  const home = mkdtempSync(join(tmpdir(), 's3-disposition-'));
  try {
    save_object_storage(home, S3);
    grant_admin_storage(home, 'alice', true);
    const signer = create_object_storage_signer(home, () => TOKEN);
    const result = await signer.request('presigned-download-url', { account: 'alice', name, download_name: file_name }, 'Bearer ' + TOKEN);
    assert.equal(new URL(result.url).searchParams.get('response-content-disposition'), disposition);
    const preview = await signer.request('presigned-download-url', { account: 'alice', name }, 'Bearer ' + TOKEN);
    assert.equal(new URL(preview.url).searchParams.has('response-content-disposition'), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
