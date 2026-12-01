import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(new URL('../scripts/test_env.mjs', import.meta.url));
const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const inherited = ['DISCUSS_ATTACHMENT_POLICY_FILE', 'DISCUSS_ENTRY_KEY_FILE', 'DISCUSS_ENTRY_PORT',
  'DISCUSS_SERVICE_HOME', 'DISCUSS_ACCESS_FILE', 'CODISCUSS_GATEWAY_HOME'];

function probe(status) {
  const env = { ...process.env, NODE_COMPILE_CACHE: join(root, '.test-tmp', 'unused-probe-cache'), NODE_DISABLE_COMPILE_CACHE: '1' };
  for (const name of inherited) env[name] = 'must not reach the child';
  const script = `
    const { writeFileSync } = require('node:fs');
    writeFileSync(require('node:path').join(process.env.TMPDIR, 'leftover'), 'test');
    console.log(JSON.stringify({ tmp: require('node:os').tmpdir(), env: [
      process.env.TMP, process.env.TEMP, process.env.TMPDIR, process.env.NODE_COMPILE_CACHE,
    ], isolated: ${JSON.stringify(inherited)}.every(name => !(name in process.env)) }));
    setTimeout(() => process.exit(${status}), 150);
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [wrapper, process.execPath, '-e', script], { env }, (error, stdout) => {
      if ((error?.code ?? 0) !== status) return reject(error ?? new Error('Expected the child to fail'));
      resolve(stdout.trim());
    });
  });
}

test('test commands use private temporary directories and remove them on success and failure', async () => {
  const results = (await Promise.all([probe(0), probe(7)])).map(JSON.parse);
  assert.notEqual(results[0].tmp, results[1].tmp);
  for (const { tmp, env, isolated } of results) {
    assert.equal(dirname(tmp), join(root, '.test-tmp'));
    assert.deepEqual(env, [tmp, tmp, tmp, join(tmp, 'compile-cache')]);
    assert.equal(isolated, true);
    assert.equal(existsSync(tmp), false);
  }
});
