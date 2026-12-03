import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize, relative, sep } from 'node:path';
import { t } from './i18n.mjs';

const LIMIT = 20;
const DAY = 86400000;
const WEEK = 7 * DAY;
// A suggestion sent back to MOSS returns to the owner unchanged if MOSS has not updated it in this time.
const REFINE_MS = 30 * 60000;
// A room intent handed to the host shows as not done if no suggestion came back in this time, so the owner can retry.
const WORK_MS = 60 * 60000;
const PENDING = 10;
const HISTORY = 200;
const INTENT_CHARS = 120;
const LEGACY = 'host';
const now = () => new Date().toISOString();

function entry(id, text, scope, source) {
  const created_at = now();
  return { id, text, scope, source, enabled: true, created_at, updated_at: created_at, uses: 0, last_used_at: null };
}

/** Read a legacy paragraph as one entry until the next atomic settings write persists it. */
export function experiences(settings) {
  if (settings.host_experience) return settings.host_experience;
  const text = settings.system_prompts?.host;
  return { entries: text ? [entry(LEGACY, text, 'global', { kind: 'user' })] : [], suggestions: [] };
}

export function legacy_text(state) { return state.entries.find(item => item.id === LEGACY)?.text || ''; }

function same_scope(left, right) {
  return left === right || (left !== 'global' && right && right !== 'global' && !relative(left, right));
}

export function applies(scope, directory) {
  if (scope === 'global') return true;
  if (!directory || !scope || !isAbsolute(scope) || !isAbsolute(directory)) return false;
  const rest = relative(scope, directory);
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

/** Render the enabled rules for this room's primary project. */
export function applicable_text(state, directory) {
  return state.entries.filter(item => item.enabled && applies(item.scope, directory))
    .map(item => `[${item.id}] ${item.text}`).join('\n\n');
}

// A room intent nobody acted on lapses after a day; a finished suggestion after a week.
const lapses_at = item => Date.parse(item.created_at) + (item.stage === 'intent' && (item.status || 'pending') === 'pending' ? DAY : WEEK);

/** Suggestions still waiting, a stale refinement shown as waiting again. */
export function active_suggestions(state) {
  return state.suggestions.filter(item => lapses_at(item) > Date.now())
    .map(item => item.status === 'refining' && Date.parse(item.refine_at) + REFINE_MS <= Date.now() ? { ...item, status: 'pending' }
      : item.status === 'working' && Date.parse(item.go_at) + WORK_MS <= Date.now() ? { ...item, status: 'failed' } : item);
}

/** Keep what became of a suggestion, so a room's intent line and MOSS's review can show its outcome. */
function settle(state, item, status, entry_id = null) {
  const { source = {} } = item;
  state.history = [...(state.history || []).filter(row => row.id !== item.id), {
    id: item.id, kind: item.kind || 'rule', stage: item.stage || 'product', origin: item.origin || 'review', text: item.text, scope: item.scope, status,
    scene: source.kind === 'moss' ? 'daily' : 'room', review_id: item.review_id ?? null, room_id: source.room_id,
    message_id: source.message_id, execution_id: item.execution_id ?? null, entry_id, decided_at: now() }].slice(-HISTORY);
  state.suggestions = state.suggestions.filter(row => row.id !== item.id);
}

/** Move lapsed suggestions into the history as expired. */
function prune(state) {
  for (const item of state.suggestions.filter(row => lapses_at(row) <= Date.now())) settle(state, item, 'expired');
  state.suggestions = active_suggestions(state);
}

function checked_text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw new Error(t('经验正文须为 1 至 4000 字。'));
  return value.trim();
}

function checked_scope(scope = 'global') {
  if (scope === 'global') return scope;
  if (typeof scope !== 'string' || !isAbsolute(scope)) throw new Error(t('请选择全局或项目的绝对路径。'));
  return normalize(scope);
}

function replace_entry(state, current, replacement) {
  const rest = state.entries.filter(item => item !== current);
  if (replacement.enabled && rest.filter(item => item.enabled && same_scope(item.scope, replacement.scope)).length >= LIMIT)
    throw new Error(t('每个范围最多启用 20 条经验。'));
  if (current) state.entries[state.entries.indexOf(current)] = replacement;
  else state.entries.push(replacement);
  return replacement;
}

/** A review's conclusion. A daily review's suggestions already name it (`review_id`, set by the runner when MOSS pushed them). */
function record_review(state, input, source) {
  if (!source?.message_id || !source.room_id) throw new Error(t('建议须引用本房间的用户消息或派活记录。'));
  const reviews = (state.reviews || []).filter(item => item.source.room_id !== source.room_id || item.source.message_id !== source.message_id);
  state.reviews = [...reviews, { source, text: checked_text(input.text), created_at: now() }].slice(-HISTORY);
}

/** The owner's answer to one suggestion, or the program marking a background request as failed. */
function answer_suggestion(state, action, id, input) {
  const suggestion = active_suggestions(state).find(item => item.id === id);
  if (!suggestion) throw new Error(t('建议已处理或过期。'));
  const stored = state.suggestions.find(item => item.id === id);
  const intent = suggestion.stage === 'intent';
  if (action === 'reject' || action === 'dismiss') return settle(state, suggestion, 'dismissed');
  if (action === 'go' || action === 'fail') {
    if (!intent) throw new Error(t('只有意图可以交给主持人去做。'));
    // A wake whose answer was lost is sent again as the same attempt, so the host is not woken twice for it.
    if (action === 'go') Object.assign(stored, { status: 'working', go_at: now(), attempts: (stored.attempts || 0) + (stored.unconfirmed ? 0 : 1), unconfirmed: false });
    else Object.assign(stored, input.unconfirmed ? { unconfirmed: true } : { status: 'failed', unconfirmed: false });
    return;
  }
  if (action === 'unrefine') {
    // A refused send undoes only its own binding; the owner's 撤回 (no submission) undoes any.
    if (suggestion.status === 'refining' && (!input.submission || stored.refine_submission === input.submission))
      Object.assign(stored, { status: 'pending', refine_at: null, refine_submission: null });
    return;
  }
  if (action === 'refine') {
    if (intent || suggestion.source?.kind !== 'moss') throw new Error(t('只有每日复盘的建议可以交给 MOSS 继续深化。'));
    // The same send-back sent again (an unanswered first try) changes nothing once bound or already answered by MOSS.
    if (input.submission && (stored.refine_submission === input.submission || (stored.refined_by || []).includes(input.submission))) return;
    Object.assign(stored, { status: 'refining', refine_at: now(), refine_submission: input.submission || null });
    return;
  }
  if (suggestion.status === 'refining') throw new Error(t('这条建议正在由 MOSS 深化。'));
  if (intent && !suggestion.complete) throw new Error(t('这条意图还没有做成可采纳的建议。'));
  // A workflow draft is saved on the 工作流 page, which has no place for suggestions yet; marking it here would claim a save.
  if ((suggestion.kind || 'rule') === 'workflow') throw new Error(t('工作流草稿请在工作流页查看和保存。'));
  const old = state.entries.find(item => item.id === suggestion.target);
  if (suggestion.target && old?.updated_at !== suggestion.previous_version) throw new Error(t('原经验已变更，请重新复盘。'));
  if (suggestion.remove) {
    change_experience(state, { action: 'remove', id: suggestion.target });
    return settle(state, suggestion, 'accepted', suggestion.target);
  }
  const text = input.text ?? suggestion.text;
  const saved = change_experience(state, { action: old ? 'edit' : 'add', id: old?.id, scope: suggestion.scope, text }, suggestion.source);
  if (saved.text !== suggestion.text) saved.user_modified = true;
  settle(state, suggestion, saved.text !== suggestion.text ? 'edited' : 'accepted', saved.id);
}

/** Earlier evidence stays when a suggestion is finished or refined; new verified sources are added once. */
function merged_sources(previous, sources) {
  const list = [...(previous.sources || [previous.source])];
  for (const item of sources) if (!list.some(old => old.room_id === item.room_id && old.message_id === item.message_id)) list.push(item);
  return list;
}

/**
 * A suggestion from a host (a room intent, or a finished rule or workflow) or from MOSS's daily review (finished only).
 * `intent` finishes that room intent in place; `update` replaces a suggestion the owner sent back to MOSS.
 */
function propose(state, input, source, current) {
  if (!source?.message_id || !source.room_id) throw new Error(t('建议须引用本房间的用户消息或派活记录。'));
  const { id } = input;
  const stage = input.stage === 'intent' ? 'intent' : 'product';
  if (stage === 'intent' && source.kind !== 'host') throw new Error(t('只有房间主持人可以提出意图。'));
  const replacing = input.intent ?? input.update;
  const previous = replacing == null ? null : state.suggestions.find(item => item.id === replacing);
  const kind = (input.kind ?? (input.update != null ? previous?.kind : undefined)) === 'workflow' ? 'workflow' : 'rule';
  if (input.intent != null && (!previous || previous.stage !== 'intent' || !['working', 'failed'].includes(previous.status) || source.kind !== 'host' || previous.source.room_id !== source.room_id))
    throw new Error(t('找不到要完成的意图。'));
  if (input.update != null && (!previous || previous.status !== 'refining' || source.kind !== 'moss'))
    throw new Error(t('只能更新正在深化的建议。'));
  // A refinement is checked against the room the suggestion came from, not MOSS's own window it was discussed in.
  const project = input.update != null ? previous.source.project : source.project;
  if (kind === 'rule' && current && !applies(current.scope, project)) throw new Error(t('请选择当前项目或全局范围。'));
  if ((input.remove && (source.kind !== 'moss' || !id)) || (id && !current)) throw new Error(t('经验编号不存在。'));
  const scope = kind === 'rule' ? checked_scope(input.scope ?? current?.scope ?? (input.update != null ? previous.scope : undefined)) : 'global';
  if (kind === 'rule' && !applies(scope, project)) throw new Error(t('请选择当前项目或全局范围。'));
  const limit = stage === 'intent' ? INTENT_CHARS : 300;
  if (typeof input.text === 'string' && [...input.text].length > limit)
    throw new Error(stage === 'intent' ? t('意图最多 {max} 字。', { max: INTENT_CHARS }) : t('主持人建议最多 300 字。'));
  // Intents do not hold a place; finished suggestions are limited per scope, workflow drafts together.
  const waiting = state.suggestions.filter(item => item !== previous && (item.stage || 'product') === 'product' &&
    (item.kind || 'rule') === kind && (kind === 'workflow' || same_scope(item.scope, scope)));
  if (stage === 'product' && waiting.length >= PENDING) throw new Error(t('每个范围最多保留 10 条待确认建议。'));
  const sources = [source, ...(Array.isArray(input.extra_sources) ? input.extra_sources : [])];
  const suggestion = { id: previous?.id || randomUUID(), kind, stage, status: 'pending', origin: previous?.origin || (stage === 'intent' ? 'intent' : 'review'), target: id || previous?.target || null, previous: current?.text || previous?.previous || '',
    previous_version: current?.updated_at ?? previous?.previous_version, remove: input.remove === true || (input.update != null && Boolean(previous?.remove)), scope, text: checked_text(input.text),
    complete: stage === 'intent' && input.complete === true, workflow: kind !== 'workflow' ? null : typeof input.workflow === 'string' ? input.workflow : previous?.workflow ?? null,
    source: previous?.source || source, sources: previous ? merged_sources(previous, sources) : sources,
    execution_id: previous?.execution_id ?? source.execution_id ?? null, review_id: previous?.review_id ?? source.review_id ?? null,
    created_at: previous?.created_at || now(),
    ...(input.update != null ? { refined_at: now(), refined_by: [...(previous.refined_by || []), previous.refine_submission].filter(Boolean) } : {}) };
  if (previous) state.suggestions[state.suggestions.indexOf(previous)] = suggestion;
  else state.suggestions.push(suggestion);
}

/** Apply one owner operation, or a proposal whose source has already been verified by the runner. */
export function change_experience(state, input, source = null) {
  const { action, id } = input;
  const current = state.entries.find(item => item.id === id);
  prune(state);
  if (action === 'list') return;
  if (action === 'record') return record_review(state, input, source);
  if (action === 'seen') {
    for (const suggestion of state.suggestions) if (Array.isArray(input.ids) && input.ids.includes(suggestion.id)) suggestion.seen = true;
    if (Array.isArray(input.reviews)) state.seen_reviews = [...new Set([...(state.seen_reviews || []), ...input.reviews.map(Number).filter(Number.isSafeInteger)])].slice(-HISTORY);
    return;
  }
  // Several suggestions at once (the batch bar): each is handled as if chosen alone, all or nothing.
  if (Array.isArray(input.ids) && ['accept', 'reject', 'dismiss', 'refine', 'unrefine'].includes(action)) {
    for (const item of input.ids) change_experience(state, { action, id: item, submission: input.submission });
    return;
  }
  if (['accept', 'reject', 'dismiss', 'go', 'fail', 'refine', 'unrefine'].includes(action)) return answer_suggestion(state, action, id, input);
  if (action === 'propose') return propose(state, input, source, current);
  if (action === 'add') {
    return replace_entry(state, null, entry(randomUUID(), checked_text(input.text), checked_scope(input.scope), source || { kind: 'user' }));
  }
  if (!current) throw new Error(t('经验编号不存在。'));
  if (action === 'remove') { state.entries = state.entries.filter(item => item !== current); return; }
  if (!['enable', 'disable', 'edit'].includes(action)) throw new Error(t('未知的经验操作。'));
  const patch = action === 'edit' ? { text: checked_text(input.text), scope: checked_scope(input.scope ?? current.scope), source: source || current.source, user_modified: !source || Boolean(current.user_modified) }
    : { enabled: action === 'enable' };
  return replace_entry(state, current, { ...current, ...patch, updated_at: now() });
}

export function replace_legacy(state, text) {
  const current = state.entries.find(item => item.id === LEGACY);
  if (!text) { if (current) change_experience(state, { action: 'remove', id: LEGACY }); return; }
  replace_entry(state, current, { ...entry(LEGACY, text, 'global', { kind: 'user' }), created_at: current?.created_at || now() });
}
