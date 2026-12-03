import { createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { t } from './i18n.mjs';
import { read_saved_api_key, save_api_key } from './discussion_api.mjs';

const NO_TRIPO = Object.freeze({ TRIPO_API_KEY: null, TRIPO_REGION: null });
const ENDPOINT = 'https://openapi.tripo3d.ai';
const directory = home => join(home, 'model-service');
const database = home => join(directory(home), 'settings.sqlite3');

function open_database(home, options) {
  const path = database(home);
  const db = new DatabaseSync(path, options);
  try {
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    return db;
  } catch (error) { db.close(); throw error; }
}

function read_settings(home, read) {
  if (!home || !existsSync(database(home))) return read({});
  const db = open_database(home, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    const initialized = db.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get();
    return read(initialized ? db.prepare('SELECT ref, region FROM settings').get() || {} : {});
  } finally { db.close(); }
}

/** Report availability without exposing the saved credential or key reference. */
export function model_configured(home) {
  return read_settings(home, row => Boolean(row.ref));
}

/** Read and update the computer's Tripo settings. Web clients submit RSA-OAEP ciphertext. */
export function model_settings(home, input = {}) {
  if (Object.keys(input).some(key => !['region', 'clear', 'sealed_key'].includes(key))
      || ('region' in input && !['global', 'cn'].includes(input.region))
      || ('clear' in input && typeof input.clear !== 'boolean') || (input.clear && input.sealed_key))
    throw new Error('Invalid Tripo settings');
  const dir = directory(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = open_database(home, {});
  let new_ref;
  const discard = ref => ref && rmSync(join(dir, 'api-keys', ref + '.json'), { force: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS settings (pem TEXT, ref TEXT, region TEXT)');
    let row = db.prepare('SELECT * FROM settings').get();
    if (!row) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
      row = { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), ref: '', region: 'global' };
      db.prepare('INSERT INTO settings VALUES (?, ?, ?)').run(row.pem, row.ref, row.region);
    }
    if ('sealed_key' in input) {
      let key;
      try { key = privateDecrypt({ key: row.pem, oaepHash: 'sha256' }, Buffer.from(input.sealed_key, 'base64')).toString('utf8'); }
      catch { throw new Error('Invalid encrypted Tripo API Key'); }
      new_ref = save_api_key(dir, { base_url: ENDPOINT, api_key: key }).api_key_ref;
    }
    const ref = input.clear ? '' : new_ref || row.ref;
    const region = input.region || row.region;
    db.prepare('UPDATE settings SET ref=?, region=?').run(ref, region);
    db.exec('COMMIT');
    new_ref = null;
    if (row.ref !== ref) discard(row.ref);
    return { configured: Boolean(ref), region, public_key: createPublicKey(row.pem).export({ format: 'jwk' }) };
  } catch (error) { discard(new_ref); throw error; }
  finally { db.close(); }
}

/** Translate the administrator's private local input file to the same format as web updates. */
export function seal_admin_model_settings(home, { api_key, ...fields }) {
  if (api_key === undefined) return fields;
  const { public_key } = model_settings(home);
  const key = createPublicKey({ key: public_key, format: 'jwk' });
  return { ...fields, sealed_key: publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(api_key)).toString('base64') };
}

// Member IDs come from the room backend and survive display-name edits.
export function model_specialist_patch(input, roster = []) {
  if (input.model_generation === false || input.model_specialist === '') return { model_specialist: '', model_specialist_id: null };
  if (input.model_specialist === undefined) return {};
  const member = roster.find(item => item.name === input.model_specialist && item.status === 'active');
  if (!member || !Number.isSafeInteger(member.id)) throw new Error(t('请选择本房间在场的成员'));
  return { model_specialist: member.name, model_specialist_id: member.id };
}

/** Match the room owner's choice against the live member, including its immutable ID. */
export function is_model_specialist(config, member) {
  return Boolean(config.model_generation && member && config.model_specialist_id &&
    member.id === config.model_specialist_id && member.name === config.model_specialist);
}

/** Resolve credentials only when spawning the selected member's room task. */
export function model_environment(config, member) {
  if (!is_model_specialist(config, member)) return NO_TRIPO;
  return read_settings(config.api_home, ({ ref, region }) => ref
    ? { TRIPO_API_KEY: read_saved_api_key(directory(config.api_home), ENDPOINT, ref), TRIPO_REGION: region }
    : NO_TRIPO);
}
