/** Video API settings belong to this computer. Public settings never include the key. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VIDEO_MODELS } from './adapters/profiles.mjs';
import { api_base_url, api_models, read_saved_api_key } from './discussion_api.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';
import { MODEL_ID } from './image_service.mjs';

const SETTINGS_FILE = 'video-settings.json';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const KEY_REF = /^[a-f0-9-]{36}$/i;
const SIZE = /^[1-9]\d*x[1-9]\d*$/;
export const DEFAULT_VIDEO_LIMITS = Object.freeze({
  max_seconds: 12, allowed_sizes: Object.freeze(['720x1280', '1280x720', '1024x1792', '1792x1024']),
});
const DEFAULT_SECONDS = 4;

/** Fill omitted limits and reject malformed settings. */
function video_limits(limits = {}) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new Error(t('视频限额须为对象'));
  const { max_seconds, allowed_sizes } = { ...DEFAULT_VIDEO_LIMITS, ...limits };
  if (!Number.isSafeInteger(max_seconds) || max_seconds < 1) throw new Error(t('max_seconds 须为正整数'));
  if (!Array.isArray(allowed_sizes) || !allowed_sizes.length || allowed_sizes.some(size => typeof size !== 'string' || !SIZE.test(size))) {
    throw new Error(t('allowed_sizes 须包含至少一个宽x高尺寸'));
  }
  return { max_seconds, allowed_sizes: [...new Set(allowed_sizes)] };
}

/** Resolve explicit request options without relying on provider defaults for billable duration and size. */
export function validate_video_limits(args, limits) {
  const { max_seconds, allowed_sizes } = video_limits(limits);
  const seconds = args.seconds ?? Math.min(DEFAULT_SECONDS, max_seconds);
  const size = args.size ?? allowed_sizes[0];
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > max_seconds) {
    throw new Error(t('视频时长须为 1 到 {max_seconds} 秒的整数', { max_seconds }));
  }
  if (!allowed_sizes.includes(size)) throw new Error(t('该视频尺寸不在允许列表内'));
  return { seconds, size };
}

/** Read settings for the page or management CLI. */
export function video_settings(home) {
  const path = join(home, SETTINGS_FILE);
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const catalog = VIDEO_MODELS;
  const api_key_ref = saved.api_key_ref || '';
  return { base_url: saved.base_url || DEFAULT_BASE_URL, model: saved.model || catalog[0], api_key_ref,
    configured: Boolean(api_key_ref), catalog, limits: video_limits(saved.limits) };
}

/** Save an address, model, opaque key reference and limits. */
export function save_video_settings(home, input) {
  const base_url = api_base_url(String(input.base_url || ''));
  const model = String(input.model || '').trim();
  if (!MODEL_ID.test(model)) throw new Error(t('model 须为有效的模型 ID'));
  const api_key_ref = String(input.api_key_ref || '');
  if (api_key_ref && !KEY_REF.test(api_key_ref)) throw new Error(t('请先保存这个地址对应的 Key'));
  const limits = video_limits(input.limits === undefined ? video_settings(home).limits : input.limits);
  atomic_json(join(home, SETTINGS_FILE), { base_url, model, limits, ...(api_key_ref ? { api_key_ref } : {}) });
  return video_settings(home);
}

/** Return the private configuration only for a room with video enabled. */
export function room_video(home, config) {
  if (!config.video_generation) return null;
  const settings = video_settings(home);
  if (!settings.configured) return null;
  const { base_url, model, limits, api_key_ref } = settings;
  return { base_url: api_base_url(base_url), model, limits, key: read_saved_api_key(home, base_url, api_key_ref) };
}

/** Check the saved key and model list without generating or billing for a video. */
export async function video_check(home) {
  const settings = video_settings(home);
  if (!settings.configured) throw new Error(t('请先填写视频 API Key'));
  const { models } = await api_models(home, { ...settings, api_protocol: 'chat' });
  if (!models.some(item => item.id === settings.model)) {
    throw new Error(t('地址与密钥可用，但这个密钥的模型列表里没有 {model}，请核对模型 ID 或账号是否已开通', { model: settings.model }));
  }
  return { ok: true };
}
