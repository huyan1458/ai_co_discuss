/**
 * Run a test command with an isolated temporary directory and no local service credentials.
 *
 * A member that runs the tests from a room task inherits them: the entry key file switches every test server into
 * entry-protected mode (nearly all requests then answer 403), and the service home and access file point the tests at
 * the real service. Usage: node scripts/test_env.mjs COMMAND [ARGS...]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INHERITED = ['DISCUSS_ATTACHMENT_POLICY_FILE', 'DISCUSS_ENTRY_KEY_FILE', 'DISCUSS_ENTRY_PORT', 'DISCUSS_SERVICE_HOME', 'DISCUSS_ACCESS_FILE', 'CODISCUSS_GATEWAY_HOME'];
const TEMP_KEYS = ['TMP', 'TEMP', 'TMPDIR', 'NODE_COMPILE_CACHE'];

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('usage: node scripts/test_env.mjs COMMAND [ARGS...]');
  process.exit(2);
}
const root = join(realpathSync.native(fileURLToPath(new URL('..', import.meta.url))), '.test-tmp');
mkdirSync(root, { recursive: true });
if (realpathSync.native(root) !== root) throw new Error(`Unexpected test temp root: ${root}`);
const directory = mkdtempSync(join(root, 'run-'));
try {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => {
    const name = key.toUpperCase();
    return !INHERITED.includes(name) && !TEMP_KEYS.includes(name);
  }));
  Object.assign(env, { TMP: directory, TEMP: directory, TMPDIR: directory });
  if (Object.keys(process.env).some(key => key.toUpperCase() === 'NODE_COMPILE_CACHE' && process.env[key])) {
    env.NODE_COMPILE_CACHE = join(directory, 'compile-cache');
  }
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}
