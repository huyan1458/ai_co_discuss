/** Language selection for CLI output and message-channel text. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import english from './i18n_en.mjs';

const SYSTEM_LOCALE = Intl.DateTimeFormat().resolvedOptions().locale;

/**
 * Resolve the CLI language: a supported CODISCUSS_LANG override, then the system locale.
 * @param {object} environment Environment variables to inspect.
 * @param {string} system_locale System locale used when no supported override is set.
 * @returns {'zh-CN'|'en'} The interface language.
 */
export function resolve_locale(environment = process.env, system_locale = SYSTEM_LOCALE) {
  if (['zh-CN', 'en'].includes(environment.CODISCUSS_LANG)) return environment.CODISCUSS_LANG;
  return /^zh/i.test(system_locale) ? 'zh-CN' : 'en';
}

const channel_context = new AsyncLocalStorage();

/** Read the workspace language chosen for this computer's message channels. */
export function channel_locale(home) {
  if (home) {
    try {
      const { channel_locale: saved } = JSON.parse(readFileSync(join(home, 'launch-settings.json'), 'utf8'));
      if (saved === 'zh-CN' || saved === 'en') return saved;
    } catch { /* settings unavailable: use the normal runner language */ }
  }
  return resolve_locale();
}

/** Keep each delivery's language isolated from other computers and concurrent CLI work. */
export function with_channel_locale(home, operation) {
  return channel_context.run({ home }, operation);
}

/** Use the current delivery language inside channel operations and the CLI language elsewhere. */
export function text_locale() {
  const context = channel_context.getStore();
  return context ? context.locale ??= channel_locale(context.home) : resolve_locale();
}

/**
 * Translate a Chinese source literal, substituting named parameters in either language.
 * @param {string} source Chinese source text, also the dictionary key.
 * @param {object} [params] Values for {name} placeholders.
 * @param {string} [locale] Interface language of the caller, defaulting to the CLI language.
 * @returns {string} The translated text, falling back to the source when a key is missing.
 */
export function t(source, params, locale = text_locale()) {
  const text = (locale === 'en' && english[source]) || source;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match);
}
