/** Last successful local CLI catalogs. This module never refreshes a catalog or launches software. */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { adapter_profile, uses_configured_model } from './adapters/profiles.mjs';

export const MODEL_CACHE_MS = 24 * 60 * 60 * 1000;

/** Invalidate the saved catalog when the executable changes. */
function executable_stamp(profile) {
  try { const file = statSync(profile.executable); return `${file.size}:${file.mtimeMs}`; } catch { return ''; }
}

/** Use the same key when publishing and reading a catalog. */
export function model_catalog_key(profile) {
  return JSON.stringify([profile.adapter, profile.executable || '', executable_stamp(profile)]);
}

/** Read a previously confirmed native default only while its setting marker and freshness still match. */
export function cached_model_default(home, profile, marker, max_age) {
  if (!marker) return '';
  try {
    const cache = JSON.parse(readFileSync(join(home, 'model-catalogs.json'), 'utf8'));
    const entry = cache[JSON.stringify(['defaults', profile.adapter, profile.executable || ''])];
    return entry?.confirmed === true && entry.setting === marker && Date.now() - entry.at < max_age && typeof entry.result?.model === 'string'
      ? entry.result.model : '';
  } catch { return ''; }
}

/** Read a service home's catalog at most once per check, reusing results by executable. */
export function model_catalog_reader(home) {
  let cache;
  const entries = new Map();
  return profile => {
    const executable = JSON.stringify([profile.adapter, profile.executable || '']);
    if (!entries.has(executable)) {
      if (!cache) {
        try { cache = JSON.parse(readFileSync(join(home, 'model-catalogs.json'), 'utf8')) || {}; } catch { cache = {}; }
      }
      const result = cache[model_catalog_key(profile)]?.result;
      entries.set(executable, !result?.error && Array.isArray(result?.models)
        && result.models.every(model => typeof model?.id === 'string' && model.id.trim()) ? result.models : undefined);
    }
    return entries.get(executable);
  };
}

/** Return the configured ID only when a closed catalog definitively omits it. */
export function unknown_model(home, profile, catalog = model_catalog_reader(home)) {
  if (!profile?.model || !uses_configured_model(profile)) return '';
  const facts = adapter_profile(profile.adapter);
  if (facts?.kind !== 'cli' || facts.models !== true || facts.models_open) return '';
  const models = catalog(profile);
  return models?.length && !models.some(model => model.id === profile.model) ? profile.model : '';
}
