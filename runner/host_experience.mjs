import { createHash, randomUUID } from 'node:crypto';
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
const expired_entry = item => item.expires_at != null && Date.parse(item.expires_at) <= Date.now();
export const has_expired_entries = state => state.entries.some(item => item.enabled && expired_entry(item));

function expire_entries(state) {
  for (const item of state.entries.filter(row => row.enabled && expired_entry(row))) {
    Object.assign(item, { enabled: false, updated_at: now() });
    state.history = [...(state.history || []), { id: 'expiry-' + item.id + '-' + item.expires_at,
      kind: 'rule', scene: 'room', status: 'expired', entry_id: item.id, text: item.text,
      expires_at: item.expires_at, decided_at: now() }].slice(-HISTORY);
  }
}

function entry(id, text, source) {
  const created_at = now();
  return { id, text, scope: 'global', source, enabled: true, created_at, updated_at: created_at, uses: 0, last_used_at: null };
}

/** Read a legacy paragraph as one entry until the next atomic settings write persists it. */
export function experiences(settings) {
  if (settings.host_experience) return settings.host_experience;
  const text = settings.system_prompts?.host;
  return { entries: text ? [entry(LEGACY, text, { kind: 'user' })] : [], suggestions: [] };
}

export function legacy_text(state) { return state.entries.find(item => item.id === LEGACY)?.text || ''; }

/** Render all enabled rules for the host. */
export function applicable_text(state) {
  // Built again from the kept sections so a stored text follows formatting fixes.
  if (!has_expired_entries(state) && state.organized?.entries_revision === experience_entries_revision(state) && state.organized.text)
    return state.organized.sections ? sections_text(state.entries, state.organized.sections) : state.organized.text;
  return state.entries.filter(item => item.enabled && !expired_entry(item))
    .map(item => `[${item.id}] ${item.text}`).join('\n\n');
}

// A room intent nobody acted on lapses after a day; a finished suggestion after a week.
const lapses_at = item => item.application_pending || item.merge_id ? Infinity : Date.parse(item.created_at) + (item.stage === 'intent' && (item.status || 'pending') === 'pending' ? DAY : WEEK);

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
    message_id: source.message_id, execution_id: item.execution_id ?? null, entry_id, decided_at: now(),
    ...(item.summary_message_id ? { summary_message_id: item.summary_message_id, evidence_count: item.evidence_count } : {}),
    ...(item.room_id ? { room_id: item.room_id } : {}),
    ...(item.merge_id ? { merge_id: item.merge_id } : {}),
    ...(item.workflow_action ? { workflow: item.workflow, workflow_action: item.workflow_action } : {}),
    ...(is_candidate(item) ? { source, sources: source_rows(item), before: item.previous || null,
      after: item.remove ? null : item.text, ...(status === 'expired' ? { candidate: item } : {}) } : {}) }].slice(-HISTORY);
  state.suggestions = state.suggestions.filter(row => row.id !== item.id);
}

/** Move lapsed suggestions into the history as expired. */
function prune(state) {
  expire_entries(state);
  migrate_rule_admissions(state);
  const batch = (state.admissions || []).find(job => job.operation === 'merge' && job.status === 'checking');
  if (batch && timed_out(batch)) finish_batch_failure(state, batch, 'failed', { failure: 'timeout' });
  for (const item of state.suggestions.filter(row => lapses_at(row) <= Date.now())) settle(state, item, 'expired');
  state.suggestions = active_suggestions(state);
}

function checked_text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw new Error(t('经验正文须为 1 至 4000 字。'));
  return value.trim();
}

function replace_entry(state, current, replacement) {
  if (replacement.enabled && !current?.enabled && state.entries.filter(item => item.enabled).length >= LIMIT)
    throw new Error(t('最多启用 20 条经验。'));
  if (current) state.entries[state.entries.indexOf(current)] = replacement;
  else state.entries.push(replacement);
  return replacement;
}

function review_details(rooms, tokens) {
  const unknown = t('未知');
  const labels = { friction: t('介入多的'), smooth: t('做得好的'), costly: t('花得多的'), used_rules: t('用过经验的') };
  const lines = rooms.map(row => {
    const reasons = [...(row.pinned ? [t('指定房间')] : []), ...row.lenses.map(lens => labels[lens])].join(' / ');
    return '- ' + t('{room}（{reasons}）：抽样任务最高 {tokens} Token，累计执行耗时最高 {seconds} 秒。', {
      room: row.room_id, reasons, tokens: row.max_tokens ?? unknown, seconds: row.max_elapsed_seconds ?? unknown,
    });
  });
  return [t('本次选入房间'), ...(lines.length ? lines : [t('没有入选房间。')]),
    t('本次复盘使用 Token：{tokens}。', { tokens: tokens ?? unknown })].join('\n');
}

/** A review's conclusion. A daily review's suggestions already name it (`review_id`, set by the runner when MOSS pushed them). */
function record_review(state, input, source) {
  if (!source?.message_id || !source.room_id) throw new Error(t('建议须引用本房间的用户消息或派活记录。'));
  const matches = item => item.source.room_id === source.room_id && item.source.message_id === source.message_id;
  const review = (state.reviews || []).find(matches);
  const reviews = (state.reviews || []).filter(item => !matches(item));
  const { review_rooms: rooms, review_tokens, ...location } = source;
  const text = checked_text(input.text) + (rooms ? '\n\n' + review_details(rooms, review_tokens) : '');
  state.reviews = [...reviews, { source: location, text, ...(rooms ? { rooms, review_tokens } : {}),
    created_at: review?.created_at || now() }].slice(-HISTORY);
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
    // A send-back the owner withdrew is finished too: sending that same submission again must not take over a later round.
    if (suggestion.status === 'refining' && (!input.submission || stored.refine_submission === input.submission))
      Object.assign(stored, { status: 'pending', refine_at: null, refine_submission: null,
        refined_by: input.submission ? stored.refined_by : [...(stored.refined_by || []), stored.refine_submission].filter(Boolean) });
    return;
  }
  if (action === 'refine') {
    if (intent || suggestion.source?.kind !== 'moss') throw new Error(t('只有每日复盘的建议可以交给 MOSS 继续深化。'));
    // The same send-back sent again (an unanswered first try) changes nothing once bound or already answered by MOSS.
    if (input.submission && (stored.refine_submission === input.submission || (stored.refined_by || []).includes(input.submission) ||
        (suggestion.status === 'refining' && stored.refine_submission))) return;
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
  const saved = change_experience(state, { action: old ? 'edit' : 'add', id: old?.id, text }, suggestion.source);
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
  const kind = (input.kind ?? (input.update != null ? previous?.kind : undefined)) === 'workflow' ? 'workflow' : source.summary_message_id && input.kind === 'room_strategy' ? 'room_strategy' : 'rule';
  if (input.intent != null && (!previous || previous.stage !== 'intent' || !['working', 'failed'].includes(previous.status) || source.kind !== 'host' || previous.source.room_id !== source.room_id))
    throw new Error(t('找不到要完成的意图。'));
  if (input.update != null && (!previous || previous.status !== 'refining' || source.kind !== 'moss'))
    throw new Error(t('只能更新正在深化的建议。'));
  if ((input.remove && ((source.kind !== 'moss' && !source.summary_message_id) || !id)) || (id && !current)) throw new Error(t('经验编号不存在。'));
  const limit = stage === 'intent' ? INTENT_CHARS : 300;
  if (typeof input.text === 'string' && [...input.text].length > limit)
    throw new Error(stage === 'intent' ? t('意图最多 {max} 字。', { max: INTENT_CHARS }) : t('主持人建议最多 300 字。'));
  // A finished suggestion being updated already occupies its place.
  const replacing_product = previous && (previous.stage || 'product') === 'product';
  if (stage === 'product' && !replacing_product &&
      state.suggestions.filter(item => (item.stage || 'product') === 'product').length >= PENDING)
    throw new Error(t('最多保留 10 条待确认建议。'));
  const sources = [source, ...(Array.isArray(input.extra_sources) ? input.extra_sources : [])];
  const summary_fields = source.summary_message_id ? { summary_message_id: source.summary_message_id,
    evidence_count: sources.length,
    ...(kind === 'room_strategy' ? { room_id: source.room_id } : {}),
    ...(kind === 'workflow' ? { workflow_action: input.workflow_action } : {}),
    ...(Object.hasOwn(input, 'expires_at') ? { expires_at: input.expires_at } : {}) } : {};
  const suggestion = { id: previous?.id || randomUUID(), kind, stage, status: 'pending', origin: previous?.origin || (stage === 'intent' ? 'intent' : 'review'), target: id || previous?.target || null, previous: current?.text || previous?.previous || '',
    selected: previous?.selected ?? false, previous_version: current?.updated_at ?? previous?.previous_version, remove: input.remove === true || (input.update != null && Boolean(previous?.remove)), scope: 'global', text: checked_text(input.text),
    complete: stage === 'intent' && input.complete === true, workflow: kind !== 'workflow' ? null : typeof input.workflow === 'string' ? input.workflow : previous?.workflow ?? null,
    source: previous?.source || source, sources: previous ? merged_sources(previous, sources) : sources,
    execution_id: previous?.execution_id ?? source.execution_id ?? null, review_id: previous?.review_id ?? source.review_id ?? null,
    created_at: previous?.created_at || now(), ...summary_fields,
    ...(input.update != null ? { refined_at: now(), refined_by: [...(previous.refined_by || []), previous.refine_submission].filter(Boolean) } : {}) };
  if (previous) state.suggestions[state.suggestions.indexOf(previous)] = suggestion;
  else state.suggestions.push(suggestion);
}

/** Normalize an explicit future deadline, or clear it with null. */
export function normalize_experience_expiry(value) {
  if (value === null) return null;
  const instant = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!(instant > Date.now()) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10))
    throw new Error(t('到期时间须使用将来含时区的 ISO 8601 时间。'));
  return new Date(instant).toISOString();
}

function update_entry_expiry(state, id, value) {
  const item = state.entries.find(row => row.id === id);
  if (!item) throw new Error(t('经验编号不存在。'));
  const expires_at = normalize_experience_expiry(value);
  const previous_expires_at = item.expires_at ?? null;
  if (expires_at === previous_expires_at) return item;
  const decided_at = now();
  Object.assign(item, { expires_at, updated_at: decided_at });
  state.history = [...(state.history || []), {
    id: randomUUID(), kind: 'rule', status: 'expiry_changed', actor: 'owner', entry_id: item.id,
    previous_expires_at, expires_at, decided_at,
    text: t('房主将经验期限从 {before} 改为 {after}。', {
      before: previous_expires_at ?? t('长期'), after: expires_at ?? t('长期'),
    }),
  }].slice(-HISTORY);
  return item;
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
    return replace_entry(state, null, entry(randomUUID(), checked_text(input.text), source || { kind: 'user' }));
  }
  if (!current) throw new Error(t('经验编号不存在。'));
  if (action === 'remove') { state.entries = state.entries.filter(item => item !== current); return; }
  if (!['enable', 'disable', 'edit'].includes(action)) throw new Error(t('未知的经验操作。'));
  const patch = action === 'edit' ? { text: checked_text(input.text), scope: 'global', source: source || current.source, user_modified: !source || Boolean(current.user_modified) }
    : { enabled: action === 'enable' };
  return replace_entry(state, current, { ...current, ...patch, updated_at: now() });
}

const ADMISSION_TIMEOUT = 10 * 60000;
const CLOSED = new Set(['effective', 'unreviewed', 'dismissed', 'undone']);
const SECTIONS = ['requirements', 'delegation', 'progress'];
const source_rows = row => row?.sources || (row?.source ? [row.source] : []);
const same_source = (left, right) => left.room_id === right.room_id && left.message_id === right.message_id;
const timed_out = job => job.deadline && Date.parse(job.deadline) <= Date.now();

/** Version only the ledger, not page acknowledgements or pending work. */
export function experience_entries_revision(state) {
  return createHash('sha256').update(JSON.stringify(state.entries)).digest('hex');
}

export function admission_view(state, moss_configured = true) {
  const revision = experience_entries_revision(state);
  return { entries_revision: revision,
    organized: state.organized ? { ...state.organized, stale: state.organized.entries_revision !== revision } : null,
    admissions: (state.admissions || []).filter(job => CLOSED.has(job.status) || !job.suggestion_id ||
      active_suggestions(state).some(row => row.id === job.suggestion_id)).map(job => ({
        ...Object.fromEntries(Object.entries(job).filter(([key]) => !['rollback', 'staged_entries'].includes(key))),
        ...(job.status === 'checking' && timed_out(job) ? { status: 'failed', failure: 'timeout' } : {}),
        can_direct_enable: can_direct_enable(job, revision, moss_configured),
        ...(job.operation === 'merge' ? { can_undo: job.status === 'effective' && !!job.rollback && job.applied_revision === revision } : {}),
      })) };
}

const is_candidate = row => row && (row.kind || 'rule') === 'rule' && row.stage !== 'intent';
const legacy_open_rule = job => !CLOSED.has(job.status) && !['merge', 'room_strategy', 'workflow'].includes(job.operation);
export const needs_experience_maintenance = state => (state.admissions || []).some(job =>
  legacy_open_rule(job) || job.operation === 'merge' && job.status === 'checking' && timed_out(job));

function migrate_rule_admissions(state) {
  if (!state.admissions?.some(legacy_open_rule)) return;
  for (const job of state.admissions.filter(legacy_open_rule)) {
    const row = state.suggestions.find(item => item.id === job.suggestion_id);
    if (row) { delete row.admission_id; continue; }
    const target = state.entries.find(item => item.id === job.target);
    const source = { kind: 'user' };
    state.suggestions.push({ id: job.id, kind: 'rule', stage: 'product', status: 'pending',
      operation: job.operation, target: job.target, previous: target?.text || '', revoke_source: job.revoke_source,
      text: job.text, remove: job.operation === 'remove', source, sources: [source], selected: true, created_at: job.created_at });
  }
  state.admissions = state.admissions.filter(job => !legacy_open_rule(job));
}

/** Project the proposer wording separately from the current target and the saved original. */
export function experience_suggestions(state) {
  return active_suggestions(state).map(row => {
    if (!is_candidate(row)) return row;
    const target = state.entries.find(item => item.id === row.target);
    return { ...row, selected: row.selected === true, operation: candidate_operation(row),
      before: target?.text ?? (row.previous || null), after: row.remove ? null : row.text,
      target_missing: Boolean(row.target && !target), candidate_expires_at: new Date(Date.parse(row.created_at) + WEEK).toISOString() };
  });
}

function candidate_operation(row) {
  return row.operation || (row.remove ? 'remove' : row.target ? 'edit' : 'add');
}

function candidate_job(row) {
  return { id: row.id, operation: candidate_operation(row), target: row.target,
    entry_id: row.target || row.id, origin: row.source?.kind === 'user' ? 'owner' : 'ai',
    sources: source_rows(row), revoke_source: row.revoke_source, summary_message_id: row.summary_message_id,
    ...(Object.hasOwn(row, 'expires_at') ? { expires_at: row.expires_at } : {}) };
}

function selected_candidates(state, input, pending = false) {
  const ids = input.ids ?? (input.id ? [input.id] : []);
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.length > PENDING)
    throw new Error(t('请选择有效的经验候选。'));
  const rows = ids.map(id => state.suggestions.find(row => row.id === id));
  if (rows.some(row => !is_candidate(row) || row.merge_id || (pending && row.status !== 'pending')))
    throw new Error(t('请选择有效的经验候选。'));
  return rows;
}

function owner_candidate(state, input) {
  const { id, text, remove } = input;
  const target = state.entries.find(row => row.id === id);
  if ((id && !target) || (!id && remove)) throw new Error(t('经验编号不存在。'));
  if (state.suggestions.filter(row => row.stage !== 'intent').length >= PENDING)
    throw new Error(t('最多保留 10 条待确认建议。'));
  const source = { kind: 'user' };
  state.suggestions.push({ id: randomUUID(), kind: 'rule', stage: 'product', status: 'pending',
    source, sources: [source], selected: true, created_at: now(), target: target?.id ?? null,
    remove: remove === true, text: checked_text(text ?? (remove ? target.text : null)), previous: target?.text || '' });
}

function direct_rule_change(state, input) {
  const target = input.action === 'add' ? null : state.entries.find(row => row.id === input.id);
  if (input.action !== 'add' && !target) throw new Error(t('经验编号不存在。'));
  const revoke_source = input.action === 'revoke-source' ? { room_id: input.room_id, message_id: Number(input.message_id) } : null;
  if (revoke_source && !source_rows(target).some(source => same_source(source, revoke_source)))
    throw new Error(t('未找到要撤销的经验出处。'));
  const text = input.action === 'add' || input.action === 'edit' ? checked_text(input.text) : target.text;
  const job = { entry_id: target?.id || randomUUID(), target: target?.id, origin: 'owner', operation: input.action,
    sources: [], revoke_source };
  state.entries = candidate_entries(state, job, { text });
  const current = state.entries.find(row => row.id === job.entry_id);
  state.history = [...(state.history || []), { id: randomUUID(), kind: 'rule', status: 'direct_edit', operation: input.action,
    actor: 'owner', entry_id: job.entry_id, before: target?.text ?? null, after: current?.text ?? null,
    text: text, decided_at: now() }].slice(-HISTORY);
  return current;
}

function checked_revision(state, revision) {
  if (revision && revision === experience_entries_revision(state)) return;
  throw Object.assign(new Error(t('经验账本已变更，请重新读取。')), {
    code: revision ? 'stale_experience_ledger' : 'experience_ledger_required', http_status: revision ? 409 : 400,
  });
}

function finish_batch_failure(state, job, status, detail) {
  for (const row of state.suggestions.filter(item => item.merge_id === job.id)) {
    delete row.merge_id;
    row.selected = false;
  }
  delete job.staged_entries;
  return Object.assign(job, { status, ...detail, finished_at: now() });
}

function apply_batch(state, job, entries, sections) {
  if (entries.filter(row => row.enabled).length > Math.max(LIMIT, state.entries.filter(row => row.enabled).length))
    throw new Error(t('最多启用 20 条经验。'));
  const organized_text = sections ? sections_text(entries, sections) : null;
  const before = sections ? applicable_text(state) : null;
  job.rollback = { entries: structuredClone(state.entries), organized: state.organized,
    candidates: state.suggestions.filter(row => row.merge_id === job.id).map(({ merge_id, ...row }) => row) };
  state.entries = entries;
  job.applied_revision = experience_entries_revision(state);
  if (sections) state.organized = { text: organized_text, sections, entries_revision: job.applied_revision,
    version: (state.organized?.version || 0) + 1, updated_at: now() };
  for (const row of job.rollback.candidates) settle(state, { ...row, merge_id: job.id }, job.dismiss_ids?.includes(row.id) ? 'dismissed' : 'accepted');
  delete job.staged_entries;
  return Object.assign(job, { status: 'effective', before, after: organized_text, applied_at: now() });
}

const CONFLICT_SENTENCE_LIMIT = 160;

function conflict_sentence(value) {
  const text = checked_text(value);
  if ([...text].length > CONFLICT_SENTENCE_LIMIT || /[\r\n]|[。！？!?]\s*\S|\.\s+\S/u.test(text))
    throw new Error(t('冲突原因和场景须各为一句，不超过 {limit} 字。', { limit: CONFLICT_SENTENCE_LIMIT }));
  return text;
}

function batch_conflicts(state, job, conflicts) {
  const rows = new Map(job.staged_entries.map(row => [row.id, row.text]));
  const candidates = new Map(state.suggestions.filter(row => row.merge_id === job.id && !job.dismiss_ids?.includes(row.id))
    .map(row => [row.target || row.id, row]));
  if (!Array.isArray(conflicts) || !conflicts.length || conflicts.length > PENDING)
    throw new Error(t('经验检查结果无效。'));
  return conflicts.map(({ left_id, right_id, scenario }) => {
    if (left_id === right_id || !rows.has(left_id) || !rows.has(right_id)) throw new Error(t('经验检查结果无效。'));
    const left = candidates.get(left_id), right = candidates.get(right_id);
    return { left_id, right_id, left_text: rows.get(left_id), right_text: rows.get(right_id),
      left_candidate_id: left?.id ?? null, right_candidate_id: right?.id ?? null,
      left_source: left?.source ?? null, right_source: right?.source ?? null, scenario: conflict_sentence(scenario) };
  });
}

function merged_batch_entries(job, rules) {
  const untouched = job.staged_entries.filter(row => !row.enabled);
  const pool = new Map(job.staged_entries.filter(row => row.enabled).map(row => [row.id, row]));
  if (!Array.isArray(rules)) throw new Error(t('经验检查结果无效。'));
  const merged = rules.map(rule => {
    const ids = [rule.id, ...(rule.merge_ids || [])];
    const rows = ids.map(id => pool.get(id));
    if (new Set(ids).size !== ids.length || rows.some(row => !row) || new Set(rows.map(row => row.expires_at ?? null)).size !== 1)
      throw new Error(t('经验检查结果无效。'));
    for (const id of ids) pool.delete(id);
    const [main, ...others] = rows;
    const text = checked_text(rule.text);
    const sources = next_sources(main, { sources: others.flatMap(source_rows) });
    return { ...main, text, sources, ...(main.evidence_count === undefined ? {} : { evidence_count: sources.length }),
      ...(text === main.text && !others.length ? {} : { updated_at: now() }) };
  });
  if (pool.size) throw new Error(t('经验检查结果无效。'));
  return [...untouched, ...merged];
}

function finish_batch(state, job, input) {
  if (job.status !== 'checking' || job.attempt !== input.attempt || job.entries_revision !== input.entries_revision || timed_out(job))
    throw new Error(t('这次经验检查已失效，请重新读取。'));
  if (job.entries_revision !== experience_entries_revision(state) || has_expired_entries({ entries: job.staged_entries }))
    return finish_batch_failure(state, job, 'failed', { failure: 'stale' });
  if (input.outcome === 'failed') return finish_batch_failure(state, job, 'failed', { failure: 'moss' });
  if (input.outcome === 'conflict') {
    const conflicts = batch_conflicts(state, job, input.conflicts);
    const reason = conflict_sentence(input.reason ?? conflicts[0].scenario);
    return finish_batch_failure(state, job, 'conflict', { conflicts, reason });
  }
  if (input.outcome !== 'pass' || !input.sections) throw new Error(t('经验检查结果无效。'));
  return apply_batch(state, job, merged_batch_entries(job, input.rules), input.sections);
}

function conflict_choices(job, choices) {
  const conflicts = job.conflicts;
  if (!Array.isArray(choices) || choices.length !== conflicts.length) throw new Error(t('请为每处冲突选择保留哪一条。'));
  const keep = new Set(), drop = new Set(), dismiss = new Set(job.dismiss_ids || []), remove = new Set(job.remove_ids || []);
  for (const conflict of conflicts) {
    const choice = choices.find(row => row?.left_id === conflict.left_id && row?.right_id === conflict.right_id);
    if (!choice || ![conflict.left_id, conflict.right_id].includes(choice.keep_id))
      throw new Error(t('请为每处冲突选择保留哪一条。'));
    const left_wins = choice.keep_id === conflict.left_id;
    const loser = left_wins ? conflict.right_id : conflict.left_id;
    const candidate = left_wins ? conflict.right_candidate_id : conflict.left_candidate_id;
    keep.add(choice.keep_id);
    drop.add(loser);
    if (candidate) dismiss.add(candidate);
    else remove.add(loser);
  }
  if ([...keep].some(id => drop.has(id))) throw new Error(t('同一条经验不能同时保留和移除。'));
  return { dismiss_ids: [...dismiss], remove_ids: [...remove] };
}

function conflict_edits(state, job, edits) {
  const ids = new Set(job.conflicts.flatMap(row => [row.left_candidate_id, row.right_candidate_id]).filter(Boolean));
  if (!Array.isArray(edits) || !edits.length || edits.length > ids.size || new Set(edits.map(row => row?.id)).size !== edits.length)
    throw new Error(t('只能修改这一批中出现冲突的候选正文。'));
  const additions = edits.map(row => {
    const candidate = state.suggestions.find(candidate => candidate.id === row?.id);
    if (!ids.has(row?.id) || !candidate || candidate.remove) throw new Error(t('只能修改这一批中出现冲突的候选正文。'));
    return [row.id, checked_text(row.text)];
  });
  return Object.assign({}, job.candidate_edits, Object.fromEntries(additions));
}

function retry_batch(state, input, moss_configured, authorization = null) {
  const previous = state.admissions?.find(row => row.id === input.id && row.operation === 'merge');
  if (authorization && previous?.status !== 'conflict')
    throw Object.assign(new Error(t('这批经验已不在冲突状态。')), { http_status: 409, code: 'experience_conflict_closed' });
  if (!previous || !['conflict', 'failed'].includes(previous.status)) throw new Error(t('当前状态不能执行此经验操作。'));
  checked_revision(state, input.entries_revision);
  if (previous.status === 'conflict') checked_revision(state, previous.entries_revision);
  if (authorization && (input.choices === undefined) === (input.edits === undefined))
    throw new Error(t('请提交冲突取舍或候选改文，二选一。'));
  const matching = previous.entries_revision === input.entries_revision;
  const resolution = matching ? { dismiss_ids: previous.dismiss_ids, remove_ids: previous.remove_ids,
    candidate_edits: previous.candidate_edits, authorization: previous.authorization } : {};
  if (previous.status === 'conflict') {
    if (authorization && input.edits !== undefined) resolution.candidate_edits = conflict_edits(state, previous, input.edits);
    else Object.assign(resolution, conflict_choices(previous, input.choices));
  }
  if (authorization) Object.assign(resolution, { authorization, retry_of: previous.id });
  const result = submit_batch(state, { ids: previous.candidate_ids, entries_revision: input.entries_revision }, moss_configured, resolution, previous);
  previous.status = 'dismissed';
  return result;
}

function restore_candidate(state, id) {
  const row = state.history?.find(item => item.id === id && item.status === 'expired' && is_candidate(item.candidate));
  if (!row) throw new Error(t('建议已处理或过期。'));
  if (state.suggestions.filter(item => item.stage !== 'intent').length >= PENDING)
    throw new Error(t('最多保留 10 条待确认建议。'));
  state.history = state.history.filter(item => item.id !== id);
  state.suggestions.push({ ...row.candidate, selected: false, status: 'pending', created_at: now() });
}

function submit_batch(state, input, moss_configured, resolution = {}, previous = null) {
  checked_revision(state, input.entries_revision);
  if ((state.admissions || []).some(job => job !== previous && job.operation === 'merge' && ['checking', 'conflict'].includes(job.status)))
    throw Object.assign(new Error(t('还有一批经验正在合并。')), { http_status: 409, code: 'experience_merge_busy' });
  const candidates = selected_candidates(state, input, true);
  const applying = candidates.filter(row => !resolution.dismiss_ids?.includes(row.id));
  const targets = applying.filter(row => row.target).map(row => row.target);
  if (new Set(targets).size !== targets.length) throw new Error(t('一批中不能同时修改同一条经验。'));
  let entries = state.entries.filter(row => !resolution.remove_ids?.includes(row.id));
  for (const row of applying) {
    if (row.expires_at && expired_entry(row) && !row.remove) throw new Error(t('短期经验已到期。'));
    entries = candidate_entries({ entries }, candidate_job(row), { text: resolution.candidate_edits?.[row.id] ?? row.text }, true, true);
  }
  const job = { id: randomUUID(), operation: 'merge', candidate_ids: candidates.map(row => row.id),
    created_at: now(), staged_entries: entries, ...resolution };
  for (const row of candidates) row.merge_id = job.id;
  const jobs = state.admissions || [];
  state.admissions = [...jobs.filter(row => row.operation !== 'merge'), ...jobs.filter(row => row.operation === 'merge').slice(-(HISTORY - 1)), job];
  if (!moss_configured) return apply_batch(state, job, entries, null);
  start_check(state, job);
  job.deadline = new Date(Date.now() + ADMISSION_TIMEOUT).toISOString();
  return job;
}

function undo_batch(state, id) {
  const job = (state.admissions || []).find(row => row.id === id && row.operation === 'merge' && row.status === 'effective');
  if (!job?.rollback) throw new Error(t('找不到可撤销的经验合并。'));
  checked_revision(state, job.applied_revision);
  const { entries, organized, candidates } = job.rollback;
  state.entries = entries;
  state.organized = organized;
  state.suggestions.push(...candidates.map(row => ({ ...row, selected: true })));
  state.history = [...(state.history || []).filter(row => !job.candidate_ids.includes(row.id)), {
    id: randomUUID(), kind: 'rule', status: 'merge_undone', actor: 'owner', merge_id: id, decided_at: now(),
    text: t('房主撤销了这一批经验合并。'),
  }].slice(-HISTORY);
  expire_entries(state);
  delete job.rollback;
  return Object.assign(job, { status: 'undone', undone_at: now() });
}

function start_check(state, job) {
  const revision = experience_entries_revision(state);
  const review_again = Boolean(job.entries_revision && job.entries_revision !== revision) || Boolean(job.review_again);
  Object.assign(job, { status: 'checking', attempt: randomUUID(), entries_revision: revision, review_again,
    submitted_at: null, deadline: null, failure: null, proposal: null, conflicts: null });
  return job;
}

function sections_text(entries, sections) {
  if (!sections || Object.keys(sections).length !== SECTIONS.length || SECTIONS.some(key => !Array.isArray(sections[key])))
    throw new Error(t('整理稿须包含三个规定章节。'));
  const ids = SECTIONS.flatMap(key => sections[key]);
  const enabled = entries.filter(row => row.enabled);
  if (ids.length !== enabled.length || new Set(ids).size !== ids.length || ids.some(id => !enabled.some(row => row.id === id)))
    throw new Error(t('整理稿必须恰好引用每条启用经验一次。'));
  const labels = [t('硬性要求'), t('选人与分工'), t('推进与确认')];
  return SECTIONS.map((key, i) => sections[key].length ? '### ' + labels[i] + '\n' +
    sections[key].map(id => strategy_item(entries.find(row => row.id === id).text, id)).join('\n') : '').filter(Boolean).join('\n\n');
}

// An entry written as a list keeps its own markers; another "- " in front would nest its first line.
const strategy_item = (text, id) => (/^\s*[-*] /.test(text) ? text : '- ' + text) + ' [' + id + ']';

function next_sources(row, job) {
  if (job.operation === 'revoke-source') return source_rows(row).filter(source => !same_source(source, job.revoke_source));
  if (row?.distilled || job.operation === 'distill') return [];
  const sources = source_rows(row).slice();
  for (const source of job.sources) if (!sources.some(old => same_source(old, source))) sources.push(source);
  return sources;
}

const separate_product = job => ['room_strategy', 'workflow'].includes(job.operation);

function candidate_entries(state, job, { text, merge_into = null }, reviewed = true, allow_overflow = false) {
  if (separate_product(job)) {
    if (merge_into || job.resolution?.choice === 'replace') throw new Error(t('此建议不能合并或替换全局经验。'));
    return state.entries;
  }
  const id = merge_into || job.entry_id;
  const row = state.entries.find(item => item.id === id);
  if ((job.target && !state.entries.some(item => item.id === job.target)) ||
      (merge_into && (!row?.enabled || job.target || (job.expires_at ?? null) !== (row.expires_at ?? null) || job.operation !== 'add')))
    throw new Error(t('原经验已变更，请重新复盘。'));
  const sources = next_sources(row, job);
  const removes = job.operation === 'remove' || (job.operation === 'revoke-source' && !sources.length);
  const drop = job.resolution?.choice === 'replace' ? job.resolution.ids : [];
  const next = state.entries.filter(item => !(item.id !== id && drop.includes(item.id)) && !(removes && item.id === id));
  if (removes) return next;
  const replacement = { ...(row || entry(id, text, { kind: 'user' })), text, scope: 'global', sources, source: sources[0] || { kind: 'user' },
    ...(Object.hasOwn(job, 'expires_at') ? { expires_at: job.expires_at } : {}),
    ...(job.summary_message_id || row?.evidence_count !== undefined ? { evidence_count: sources.length } : {}),
    enabled: job.operation !== 'disable' && (!row || row.enabled || job.operation === 'enable') &&
      !expired_entry({ expires_at: Object.hasOwn(job, 'expires_at') ? job.expires_at : row?.expires_at }),
    distilled: job.operation === 'distill' || Boolean(row?.distilled), unreviewed: !reviewed, updated_at: now(),
    user_modified: job.origin === 'owner' || Boolean(row?.user_modified) };
  if (row) next[next.findIndex(item => item.id === id)] = replacement;
  else next.push(replacement);
  if (!allow_overflow && next.filter(item => item.enabled).length > Math.max(LIMIT, state.entries.filter(item => item.enabled).length))
    throw new Error(t('最多启用 20 条经验。'));
  return next;
}

function apply_admission(state, job, proposal, reviewed) {
  const entries = candidate_entries(state, job, proposal, reviewed);
  const text = reviewed ? sections_text(entries, proposal.sections) : null;
  const affected = new Set([job.target, proposal.merge_into, ...(job.resolution?.choice === 'replace' ? job.resolution.ids : [])]);
  state.entry_history = [...(state.entry_history || []), ...state.entries.filter(row => affected.has(row.id))
    .map(row => ({ ...row, admission_id: job.id, superseded_at: now() }))].slice(-HISTORY);
  state.entries = entries;
  if (reviewed) state.organized = { text, sections: proposal.sections, entries_revision: experience_entries_revision(state),
    version: (state.organized?.version || 0) + 1, updated_at: now() };
  const suggestion = state.suggestions.find(item => item.id === job.suggestion_id);
  if (suggestion) settle(state, suggestion, 'accepted', separate_product(job) ? null : proposal.merge_into || job.entry_id);
  Object.assign(job, { status: reviewed ? 'effective' : 'unreviewed', applied_at: now() });
  return job;
}

function check_conflicts(state, job, input) {
  const list = input.conflicts;
  if (!Array.isArray(list) || !list.length || new Set(list.map(item => item?.id)).size !== list.length)
    throw new Error(t('请提供冲突经验编号和冲突场景。'));
  const conflicts = list.map(item => {
    const row = state.entries.find(row => row.enabled && row.id === item?.id && row.id !== job.entry_id);
    if (!row) throw new Error(t('请提供冲突经验编号和冲突场景。'));
    return { id: row.id, text: row.text, scenario: checked_text(item.scenario) };
  });
  Object.assign(job, { status: 'conflict', conflicts });
  return job;
}

function finish_check(state, job, input) {
  if (job.status !== 'checking' || job.attempt !== input.attempt || job.entries_revision !== input.entries_revision || timed_out(job))
    throw new Error(t('这次经验检查已失效，请重新读取。'));
  if (job.entries_revision !== experience_entries_revision(state)) return start_check(state, job);
  if (input.outcome === 'conflict') return check_conflicts(state, job, input);
  if (input.outcome === 'failed') return Object.assign(job, { status: 'failed', failure: 'moss' });
  if (!['pass', 'revise'].includes(input.outcome)) throw new Error(t('经验检查结果无效。'));
  const text = checked_text(input.text ?? job.text), merge_into = input.merge_into || null;
  const entries = candidate_entries(state, job, { text, merge_into });
  const organized_text = sections_text(entries, input.sections);
  const id = merge_into || job.entry_id;
  const removed = state.entries.filter(row => !entries.some(entry => entry.id === row.id)).map(row => ({ id: row.id, text: row.text }));
  const proposal = { text, merge_into, sections: input.sections, organized_text, removed,
    before: state.entries.find(row => row.id === id)?.text ?? null, after: entries.find(row => row.id === id)?.text ?? null };
  if (input.outcome === 'pass' && text === job.text && !merge_into && !job.resolution && !job.review_again && job.origin === 'owner' &&
      ['add', 'edit', 'enable'].includes(job.operation))
    return apply_admission(state, job, proposal, true);
  return Object.assign(job, { status: 'awaiting_confirmation', proposal });
}

function dismiss_admission(state, job) {
  const suggestion = state.suggestions.find(item => item.id === job.suggestion_id);
  if (suggestion) settle(state, suggestion, 'dismissed');
  return Object.assign(job, { status: 'dismissed' });
}

function confirm_admission(state, job, input) {
  if (input.attempt !== job.attempt || input.entries_revision !== job.entries_revision) {
    const missing = !input.attempt || !input.entries_revision;
    throw Object.assign(new Error(t('这次经验检查已失效，请重新读取。')), {
      code: missing ? 'experience_check_required' : 'stale_experience_check', http_status: missing ? 400 : 409, details: {},
    });
  }
  if (job.application_pending && input.action === 'confirm') return job;
  if (job.entries_revision !== experience_entries_revision(state)) return start_check(state, job);
  if (input.action === 'confirm') {
    if (job.operation === 'room_strategy') {
      job.application_pending = true;
      state.suggestions.find(row => row.id === job.suggestion_id).application_pending = true;
      return job;
    }
    if (expired_entry(job) && job.operation !== 'remove') throw new Error(t('短期经验已到期。'));
    return apply_admission(state, job, job.proposal, true);
  }
  if (input.choice === 'discard') return dismiss_admission(state, job);
  if (!['replace', 'separate'].includes(input.choice) || (separate_product(job) && input.choice === 'replace')) throw new Error(t('经验检查结果无效。'));
  job.resolution = { choice: input.choice, ids: job.conflicts.map(item => item.id) };
  if (input.choice === 'separate' && input.text) job.text = checked_text(input.text);
  return start_check(state, job);
}

function admission_failed(job) {
  return job.status === 'failed' || (job.status === 'checking' && timed_out(job));
}

function can_direct_enable(job, revision, moss_configured) {
  return !moss_configured && admission_failed(job) && job.origin === 'owner' &&
    ['add', 'edit', 'enable'].includes(job.operation) && !job.resolution && job.entries_revision === revision;
}

function manage_admission(state, job, input, internal, moss_configured) {
  const { action } = input;
  if (action === 'strategy-applied' && internal && job.application_pending) {
    const suggestion = state.suggestions.find(row => row.id === job.suggestion_id);
    if (suggestion) settle(state, suggestion, 'accepted');
    return Object.assign(job, { status: 'effective', applied_at: now(), application_pending: false });
  }
  if (job.application_pending && action === 'confirm' && !job.attempt) return job;
  if (job.application_pending && action !== 'confirm') throw new Error(t('当前状态不能执行此经验操作。'));
  if (job.operation === 'merge') {
    if (action === 'admission-result' && internal) return finish_batch(state, job, input);
    if (action === 'admission-refresh' && internal && job.status === 'checking' && job.attempt === input.attempt &&
        job.entries_revision !== experience_entries_revision(state))
      return finish_batch_failure(state, job, 'failed', { failure: 'stale' });
    if (action !== 'admission-delivery' || !internal) throw new Error(t('当前状态不能执行此经验操作。'));
  } else if (action === 'admission-result' && internal) return finish_check(state, job, input);
  if (action === 'admission-refresh' && internal) {
    if (job.status === 'checking' && job.attempt === input.attempt && job.entries_revision !== experience_entries_revision(state))
      return start_check(state, job);
    return job;
  }
  if (action === 'admission-delivery' && internal) {
    if (job.status !== 'checking' || job.attempt !== input.attempt) return job;
    if (input.failure) return job.operation === 'merge'
      ? finish_batch_failure(state, job, 'failed', { failure: input.failure })
      : Object.assign(job, { status: 'failed', failure: input.failure });
    if (!job.deadline) job.deadline = new Date(Date.now() + ADMISSION_TIMEOUT).toISOString();
    if (!input.begin && !job.submitted_at) job.submitted_at = now();
    return job;
  }
  if (action === 'direct-enable' && can_direct_enable(job, experience_entries_revision(state), moss_configured))
    return apply_admission(state, job, { text: job.text }, false);
  if (action === 'retry' && admission_failed(job)) return start_check(state, job);
  if (action === 'reject' && !CLOSED.has(job.status)) return dismiss_admission(state, job);
  if ((action === 'confirm' && job.status === 'awaiting_confirmation') || (action === 'resolve' && job.status === 'conflict'))
    return confirm_admission(state, job, input);
  throw new Error(t('当前状态不能执行此经验操作。'));
}

/** The account boundary: rules are checked before becoming active; workflow drafts keep their existing flow. */
export function change_managed_experience(state, input, source, internal = false, moss_configured = true) {
  const { action, id } = input;
  prune(state);
  if (state.admissions) state.admissions = state.admissions.filter(row => CLOSED.has(row.status) ||
    !row.suggestion_id || state.suggestions.some(item => item.id === row.suggestion_id));
  if (!source && action === 'expiry') return update_entry_expiry(state, id, input.expires_at);
  if (!source && action === 'suggest') return owner_candidate(state, input);
  if (!source && action === 'merge') return submit_batch(state, input, moss_configured);
  if (!source && action === 'undo-merge') return undo_batch(state, id);
  if (!source && action === 'retry-merge') return retry_batch(state, input, moss_configured);
  if (internal && action === 'conflict-retry' && input.authorization)
    return retry_batch(state, input, moss_configured, input.authorization);
  if (!source && action === 'restore-candidate') return restore_candidate(state, id);
  if (!source && action === 'release-merge') {
    const job = state.admissions?.find(row => row.id === id && row.operation === 'merge');
    if (!job || !['conflict', 'failed'].includes(job.status)) throw new Error(t('当前状态不能执行此经验操作。'));
    job.status = 'dismissed';
    return job;
  }
  if (!source && action === 'select') {
    if (typeof input.selected !== 'boolean') throw new Error(t('请选择有效的经验候选。'));
    for (const row of selected_candidates(state, input)) row.selected = input.selected;
    return;
  }
  if (action === 'room-summary' && source?.kind === 'host' && source.summary_message_id) {
    const previous = (state.reviews || []).find(row => row.source.room_id === source.room_id &&
      row.source.summary_message_id === source.summary_message_id);
    if (previous) return previous;
    for (const draft of input.suggestions) {
      change_managed_experience(state, { ...draft.input, action: 'propose' }, draft.source, internal, moss_configured);
    }
    const { rule, workflow, room_strategy } = input.counts;
    const review = { source, counts: input.counts, created_at: now(),
      text: t('房间总结：{rule} 条调度经验、{workflow} 条工作流建议、{room_strategy} 条房间策略建议。', { rule, workflow, room_strategy }) };
    state.reviews = [...(state.reviews || []), review].slice(-HISTORY);
    return review;
  }
  const job = state.admissions?.find(item => item.id === id);
  const suggestion = state.suggestions.find(item => item.id === id);
  if (job && ['admission-result', 'admission-delivery', 'admission-refresh', 'strategy-applied', 'confirm', 'resolve', 'direct-enable', 'retry', 'reject', 'dismiss', 'accept'].includes(action))
    return manage_admission(state, job, { ...input, action: action === 'dismiss' ? 'reject' : action === 'accept' ? 'confirm' : action }, internal, moss_configured);
  if ((job && ['refine', 'unrefine'].includes(action)) || suggestion?.merge_id ||
      (input.update && state.suggestions.some(row => row.id === input.update && row.merge_id)))
    throw new Error(t('当前状态不能执行此经验操作。'));
  if (!source && ['add', 'edit', 'enable', 'disable', 'remove', 'revoke-source', 'distill'].includes(action))
    return direct_rule_change(state, input);
  if (!source && action === 'accept' && is_candidate(suggestion)) {
    suggestion.selected = true;
    return suggestion;
  }
  if (!source && action === 'accept' && suggestion?.kind === 'room_strategy')
    return queue_room_strategy(state, suggestion);
  if (action === 'go' && suggestion?.kind === 'rule') {
    if (suggestion.stage !== 'intent') throw new Error(t('找不到要完成的意图。'));
    Object.assign(suggestion, { stage: 'product', status: 'pending', created_at: now(),
      text: checked_text(suggestion.source?.full_text || suggestion.source?.excerpt || suggestion.text) });
    return suggestion;
  }
  if (Array.isArray(input.ids) && ['accept', 'reject', 'dismiss', 'refine', 'unrefine'].includes(action)) {
    for (const item of input.ids) change_managed_experience(state, { ...input, ids: undefined, id: item }, source);
    return;
  }
  if (action === 'propose' && input.intent && state.suggestions.find(item => item.id === input.intent)?.kind !== 'workflow')
    throw new Error(t('经验意图由 MOSS 整理。'));
  return change_experience(state, input, source);
}

function queue_room_strategy(state, suggestion) {
  const job = { id: suggestion.id, operation: 'room_strategy', suggestion_id: suggestion.id, status: 'awaiting_confirmation',
    application_pending: true, target: null, room_id: suggestion.source.room_id, sources: source_rows(suggestion),
    proposal: { text: suggestion.text }, created_at: now() };
  state.admissions = [...(state.admissions || []), job];
  Object.assign(suggestion, { admission_id: job.id, application_pending: true });
  return job;
}

/** Apply the account owner's compatibility prompt directly while preserving its known entry ID. */
export function set_legacy_experience(state, text) {
  prune(state);
  const current = state.entries.find(row => row.id === LEGACY);
  if (!text) { state.entries = state.entries.filter(row => row !== current); return; }
  if (!current) return replace_entry(state, null, entry(LEGACY, checked_text(text), { kind: 'user' }));
  return direct_rule_change(state, { action: 'edit', id: LEGACY, text });
}
