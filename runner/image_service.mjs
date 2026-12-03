/**
 * Image generation as a service of this computer: one Images API address, key and image model, set once in the page's
 * settings like read-aloud, and used by any member of a room whose owner turned drawing on (the room's
 * `image_generation`). CLI members draw with `codiscuss launch image --file REQUEST` (discussion_launch.mjs), API
 * members with their image tools; both run `run_image_tool` (adapters/api_images.mjs).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api_base_url, api_models, read_saved_api_key } from './discussion_api.mjs';
import { adapter_capabilities, IMAGE_MODELS } from './adapters/profiles.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

const SETTINGS_FILE = 'image-settings.json';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const KEY_REF = /^[a-f0-9-]{36}$/i;
const QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_IMAGE_LIMITS = Object.freeze({ max_n: 10, max_quality: 'max', max_pixels: 8_294_400 });

/** Fill old or partial settings and reject invalid configured ceilings. */
function image_limits(limits = {}) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new Error(t('生图限额须为对象'));
  const { max_n, max_quality, max_pixels } = { ...DEFAULT_IMAGE_LIMITS, ...limits };
  if (!Number.isInteger(max_n) || max_n < 1 || max_n > DEFAULT_IMAGE_LIMITS.max_n) throw new Error(t('max_n 须为 1 到 10 的整数'));
  if (!QUALITIES.includes(max_quality)) throw new Error(t('max_quality 须为 low、medium、high、xhigh 或 max'));
  if (!Number.isSafeInteger(max_pixels) || max_pixels < 1 || max_pixels > DEFAULT_IMAGE_LIMITS.max_pixels) {
    throw new Error(t('max_pixels 须为 1 到 8294400 的整数'));
  }
  return { max_n, max_quality, max_pixels };
}

/** Check request options before billing and pin omitted quality when the provider default could exceed the cap. */
export function validate_image_limits(args, limits) {
  const { max_n, max_quality, max_pixels } = image_limits(limits);
  const { n = 1, size = 'auto', quality = 'auto' } = Object.fromEntries(Object.entries(args).filter(([, value]) => value != null));
  if (!Number.isInteger(n) || n < 1 || n > max_n) throw new Error(t('生成张数须为 1 到 {max_n} 的整数', { max_n }));
  const quality_index = QUALITIES.indexOf(quality);
  if (quality !== 'auto' && (quality_index === -1 || quality_index > QUALITIES.indexOf(max_quality))) {
    throw new Error(t('生图画质无效或超过限额 {max_quality}', { max_quality }));
  }
  if (size === 'auto') {
    if (max_pixels < DEFAULT_IMAGE_LIMITS.max_pixels) throw new Error(t('设置像素限额后须指定宽x高，不能使用自动尺寸'));
  } else {
    const dimensions = typeof size === 'string' && /^([1-9]\d*)x([1-9]\d*)$/.exec(size);
    if (!dimensions || Number(dimensions[1]) * Number(dimensions[2]) > max_pixels) {
      throw new Error(t('生图尺寸无效或超过 {max_pixels} 像素', { max_pixels }));
    }
  }
  return quality === 'auto' && max_quality !== 'max' ? { ...args, quality: max_quality } : args;
}

function saved_participants(home) {
  if (!home) return {};
  try {
    return JSON.parse(readFileSync(join(home, 'launch-settings.json'), 'utf8')).participants || {};
  } catch { return {}; }
}

/** Configured local platforms whose adapters provide native subscription image generation. */
export function native_image_platforms(home) {
  return Object.entries(saved_participants(home)).filter(([, profile]) =>
    profile?.executable && adapter_capabilities(profile.adapter).native_image_gen).map(([name]) => name);
}

/** Migrate the first saved image model from a legacy API member card. */
function legacy_settings(home) {
  const profile = Object.values(saved_participants(home)).find(item => item?.image_model && item.base_url && item.api_key_ref);
  return profile ? { base_url: profile.base_url, model: profile.image_model, api_key_ref: profile.api_key_ref } : null;
}

/** This computer's image settings `{base_url, model, api_key_ref, configured, catalog}`; never the key itself. */
export function image_settings(home) {
  const path = join(home, SETTINGS_FILE);
  let saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : legacy_settings(home);
  // Saved once, so the old card setting survives the next save of the defaults, which drops it.
  if (saved && !existsSync(path)) atomic_json(path, saved);
  saved ||= {};
  const settings = { base_url: saved.base_url || DEFAULT_BASE_URL, model: saved.model || IMAGE_MODELS[0], api_key_ref: saved.api_key_ref || '' };
  return { ...settings, configured: Boolean(settings.api_key_ref), catalog: IMAGE_MODELS, limits: image_limits(saved.limits) };
}

/** Save the image settings; the key itself is saved beforehand through `api-key`, which returns its reference. */
export function save_image_settings(home, input) {
  const base_url = api_base_url(String(input.base_url || ''));
  const model = String(input.model || '').trim();
  if (!MODEL_ID.test(model)) throw new Error('图片模型只能是模型 ID，例如 gpt-image-2.6-flare');
  const api_key_ref = String(input.api_key_ref || '');
  if (api_key_ref && !KEY_REF.test(api_key_ref)) throw new Error('请先保存这个地址对应的 Key');
  const limits = image_limits(input.limits === undefined ? image_settings(home).limits : input.limits);
  atomic_json(join(home, SETTINGS_FILE), { base_url, model, limits, ...(api_key_ref ? { api_key_ref } : {}) });
  return image_settings(home);
}

/** Private service configuration, or null when API drawing is disabled or no key is set. */
export function room_image(home, config) {
  if (!config.image_generation || config.image_mode === 'codex') return null;
  const settings = image_settings(home);
  if (!settings.configured) return null;
  return { model: settings.model, base_url: api_base_url(settings.base_url), limits: settings.limits,
    key: read_saved_api_key(home, settings.base_url, settings.api_key_ref) };
}

/** A refusal the page shows in its own language (`error_text`, see expert_failure in discussion_launch.mjs). */
function check_failure(template, params = {}) {
  return Object.assign(new Error(template.replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match)), { error_text: { template, params } });
}

/**
 * Check the saved address, key and image model without drawing (drawing is billed per image): list the models the key
 * can see and look for the chosen one. It cannot tell whether the account may actually draw (balance, verification).
 */
export async function image_check(home) {
  const settings = image_settings(home);
  if (!settings.configured) throw check_failure('请先填写生图 API Key');
  const { models } = await api_models(home, { base_url: settings.base_url, api_protocol: 'chat', model: settings.model, api_key_ref: settings.api_key_ref });
  if (!models.some(item => item.id === settings.model)) throw check_failure('地址与密钥可用，但这个密钥的模型列表里没有 {model}，请核对模型 ID 或账号是否已开通', { model: settings.model });
  return { ok: true };
}
