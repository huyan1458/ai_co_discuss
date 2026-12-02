import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ADAPTER_PROFILES, DEFAULT_API_MAX_REQUESTS, MAX_API_MAX_REQUESTS, platform_adapters } from './adapters/profiles.mjs';
import { API_PROVIDERS } from './discussion_api.mjs';
import { check_extra_directories } from './discussion_runner.mjs';
import { atomic_json } from './files.mjs';
import { HOST_ITEMS } from './host_permissions.mjs';
import { t } from './i18n.mjs';
import { SCHEDULER_PROVIDERS } from './scheduler.mjs';

const STORE = 'room-templates.json';
const BUILTIN_ID = 'default';
const DEFAULT_CHAIN_ROUNDS = 10;
const MIGRATED_FIELDS = ['scheduler', 'image_generation', 'image_mode', 'video_generation', 'model_generation', 'drive', 'max_rounds', 'max_minutes', 'named_followup',
  'goal_max_continues', 'goal_max_minutes', 'goal_idle_seconds', 'host_workflows', 'host_permissions', 'host_strategy', 'chain_rounds', 'api_max_requests'];
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MEMBER_NAME = /^(\w+?)(?:-[0-9A-Za-z_]{1,16})?$/;
const PLATFORMS = new Set([...Object.keys(API_PROVIDERS), ...Object.values(ADAPTER_PROFILES).map(item => item.platform).filter(Boolean)]);
const LIMITS = { max_rounds: [0, 100], max_minutes: [0, 1440], goal_max_continues: [0, 1000],
  goal_max_minutes: [0, 10080], goal_idle_seconds: [30, 1800], chain_rounds: [0, 100], api_max_requests: [0, MAX_API_MAX_REQUESTS] };

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boolean = value => typeof value === 'boolean';
const string = value => typeof value === 'string' && value.length <= 200;
const one_of = (...choices) => value => choices.includes(value);
const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const id_valid = value => typeof value === 'string' && ID.test(value);
const fail = field => { throw new Error(t('房间模板字段无效：{field}', { field })); };

function fields(value, rules, label) {
  if (!object(value)) fail(label);
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(rules, key) || !rules[key](item)) fail(`${label}.${key}`);
  }
}

function member_valid(member) {
  const platform = typeof member?.name === 'string' && MEMBER_NAME.exec(member.name)?.[1];
  const adapters = PLATFORMS.has(platform) ? platform_adapters(platform) : null;
  if (!adapters || !['cli', 'manual'].includes(member.mode)) return false;
  fields(member, { name: string, mode: string, preset_key: string, adapter: value => adapters.includes(value),
    model: string, effort: string, service_tier: string, project_access: one_of('read', 'write', 'auto', 'full') }, 'members');
  return true;
}

function directories_valid(template) {
  if (!template.include_directories) {
    if (Object.hasOwn(template, 'cwd') || Object.hasOwn(template, 'extra_directories')) fail('include_directories');
    return;
  }
  for (const entry of template.extra_directories || []) {
    if (typeof entry !== 'string') fields(entry, { path: value => typeof value === 'string' && isAbsolute(value),
      access: one_of('read', 'write') }, 'extra_directories');
  }
  check_extra_directories(template.cwd, template.extra_directories || [], { exists: false });
}

/** Validate the reusable fields, including nested allowlists. */
function validate_template(template) {
  fields(template, {
    members: value => Array.isArray(value) && value.every(member_valid) && new Set(value.map(item => item.name)).size === value.length,
    host: string, include_directories: boolean, cwd: value => typeof value === 'string' && (!value || isAbsolute(value)), extra_directories: Array.isArray,
    scheduler: value => {
      fields(value, { enabled: boolean, provider: item => item === '' || (string(item) && Object.hasOwn(SCHEDULER_PROVIDERS, item)), model: string }, 'scheduler');
      return boolean(value.enabled) && string(value.provider) && string(value.model);
    },
    host_permissions: value => {
      fields(value, { items: items => Array.isArray(items) && items.every(item => HOST_ITEMS.includes(item)),
        room_limit: integer(0, Number.MAX_SAFE_INTEGER) }, 'host_permissions');
      return Array.isArray(value.items);
    },
    host_strategy: value => typeof value === 'string' && value.length <= 4000,
    image_generation: boolean, image_mode: one_of('api', 'codex', 'both'), video_generation: boolean, model_generation: boolean,
    drive: one_of('free', 'discussion', 'goal'), named_followup: boolean, host_workflows: boolean,
    ...Object.fromEntries(Object.entries(LIMITS).map(([key, range]) => [key, integer(...range)])),
  }, 'template');
  if (!Array.isArray(template.members)) fail('members');
  if (template.host && !template.members.some(member => member.name === template.host && member.mode === 'cli')) fail('host');
  directories_valid(template);
  return { host: '', include_directories: false, ...template };
}

/** The reset state of the template library. A blank timestamp identifies the untouched built-in. */
export function builtin_room_templates() {
  return { default_id: BUILTIN_ID, templates: [{
    id: BUILTIN_ID, name: '默认', updated_at: '', members: [], host: '', include_directories: false,
    scheduler: { enabled: false, provider: '', model: '' }, image_generation: false, image_mode: 'api', video_generation: false, model_generation: false, drive: 'free',
    max_rounds: 0, max_minutes: 0, named_followup: false, goal_max_continues: 0, goal_max_minutes: 0,
    goal_idle_seconds: 120, host_workflows: false, host_strategy: '', chain_rounds: DEFAULT_CHAIN_ROUNDS,
    api_max_requests: DEFAULT_API_MAX_REQUESTS,
  }] };
}

function migrate_room_templates(home) {
  const store = builtin_room_templates();
  let preferences;
  try { preferences = JSON.parse(readFileSync(join(home, 'launch-settings.json'), 'utf8'))?.create_preferences; }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  if (!object(preferences)) return store;
  const template = store.templates[0];
  for (const key of MIGRATED_FIELDS) {
    if (!Object.hasOwn(preferences, key)) continue;
    let value = preferences[key];
    if (key === 'chain_rounds' && value === 0) value = DEFAULT_CHAIN_ROUNDS;
    if (key === 'scheduler' && object(value)) {
      const { enabled, provider, model } = value;
      value = { enabled: enabled ?? false, provider: provider ?? '', model: model ?? '' };
    }
    try { validate_template({ members: [], [key]: value }); }
    catch { continue; }
    if (key === 'scheduler' ? Object.keys(value).some(field => value[field] !== template.scheduler[field]) : value !== template[key])
      template.updated_at = new Date().toISOString();
    template[key] = value;
  }
  return store;
}

function stored_template_valid(item) {
  if (!object(item) || !id_valid(item.id) || (item.updated_at !== undefined && typeof item.updated_at !== 'string')) return false;
  try {
    template_name(item.name);
    const { id: _id, name: _name, updated_at: _updated_at, ...body } = item;
    validate_template(body);
    return true;
  } catch { return false; }
}

function load_template_store(home) {
  try {
    const store = JSON.parse(readFileSync(join(home, STORE), 'utf8'));
    if (!object(store) || !Array.isArray(store.templates) || store.templates.some(item => !stored_template_valid(item))) fail('store');
    if (!store.templates.length) return { state: builtin_room_templates(), dirty: true };
    if (!store.templates.some(item => item.id === store.default_id))
      return { state: { ...store, default_id: store.templates[0].id }, dirty: true };
    return { state: store, dirty: false };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { state: migrate_room_templates(home), dirty: true };
  }
}

/** Read the durable library, migrating or repairing it under the same lock as writes. */
export function read_room_templates(home) {
  const current = load_template_store(home);
  if (!current.dirty) return current.state;
  return with_template_lock(home, () => {
    const { state, dirty } = load_template_store(home);
    if (dirty) atomic_json(join(home, STORE), state);
    return state;
  });
}

/** Use the built-in if a malformed library is left on disk for repair. */
export function default_room_template(home) {
  let store;
  try { store = read_room_templates(home); }
  catch { store = builtin_room_templates(); }
  return store.templates.find(item => item.id === store.default_id);
}

function template_name(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 60) fail('name');
  return name;
}

function update_templates(state, input, guard) {
  const { action, id } = input;
  const old = state.templates.find(item => item.id === id);
  if (action === 'save') {
    fields(input, { action: string, id: id_valid, name: string, template: object, set_default: boolean }, 'request');
    if (id !== undefined && !old) fail('id');
    const template = { ...validate_template(input.template), id: id || randomUUID(),
      name: template_name(input.name), updated_at: new Date().toISOString() };
    guard(template);
    if (old) state.templates[state.templates.indexOf(old)] = template;
    else state.templates.push(template);
    if (input.set_default === true) state.default_id = template.id;
    return template;
  }
  fields(input, { action: string, id: value => value === '' || id_valid(value), ...(action === 'rename' ? { name: string } : {}) }, 'request');
  if (action === 'set-default' && id === '')
    throw new Error(t('始终需要一个默认模板，请将其他模板设为默认。'));
  if (!old) fail('id');
  if (action === 'rename') {
    old.name = template_name(input.name);
    old.updated_at = new Date().toISOString();
    return old;
  }
  if (action === 'delete') {
    if (state.templates.length === 1 && old.id === BUILTIN_ID && old.name === '默认' && !old.updated_at)
      throw new Error(t('至少保留一个默认模板。'));
    state.templates = state.templates.filter(item => item !== old);
    if (!state.templates.length) Object.assign(state, builtin_room_templates());
    else if (state.default_id === id) {
      const eligible = state.templates.find(item => { try { guard(item); return true; } catch { return false; } });
      if (!eligible) guard(state.templates[0]);
      state.default_id = eligible.id;
    }
  } else if (action === 'set-default') {
    if (old) guard(old);
    state.default_id = id;
  } else fail('action');
  return null;
}

/** Serialize read-modify-write across CLI, HTTP and relay processes. */
function with_template_lock(home, work) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(home, 'room-templates-lock.sqlite3'));
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const result = work();
    lock.exec('COMMIT');
    return result;
  } finally { lock.close(); }
}

/** Read or update the library and preserve a valid default across mutations. */
export function room_templates_command(home, input = {}, guard = () => {}) {
  if (!object(input)) fail('request');
  if (!Object.hasOwn(input, 'action') || input.action === 'list') {
    fields(input, { action: one_of('list') }, 'request');
    return read_room_templates(home);
  }
  return with_template_lock(home, () => {
    const { state } = load_template_store(home);
    const template = update_templates(state, input, guard);
    atomic_json(join(home, STORE), state);
    return { ...state, template };
  });
}
