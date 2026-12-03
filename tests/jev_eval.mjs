/**
 * Regression eval for smart scheduling: run the fixed cases in jev_cases.json against the real decision model and
 * compare each choice and its probability with the expected answer (and optionally with an earlier run).
 * Not part of `npm test`: it sends the case texts to the provider and is billed per call.
 *
 *   node tests/jev_eval.mjs [--provider jev] [--model jev-latest] [--repeat N] [--only S1a,G,round] [--out FILE] [--baseline FILE]
 *
 * --repeat runs every case N times and judges the averaged probabilities, since one call varies by about ±0.1.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { saved_api_keys } from '../runner/discussion_api.mjs';
import { DISCUSSION_GUIDED_PROMPT_VERSION as DISCUSSION_PROMPT_VERSION, GOAL_PROMPT_VERSION, REVIEW_PROMPT_VERSION, ROUTE_GUIDED_PROMPT_VERSION as ROUTE_PROMPT_VERSION, SCHEDULER_MODE, SEQUENCE_PROMPT_VERSION, decide_sequence_checkpoint, SCHEDULER_PROVIDERS, decide_interjection, decide_review_completion,
  GROUP_PROMPT_VERSION, GROUP_COSTLY_PROMPT_VERSION, decide_group_message, decide_group_output, decide_goal_wake, decide_next_speaker, decide_round, route_free_message } from '../runner/scheduler.mjs';

const { values: options } = parseArgs({ options: { provider: { type: 'string', default: 'jev' }, model: { type: 'string' },
  repeat: { type: 'string', default: '1' }, only: { type: 'string' }, out: { type: 'string' }, baseline: { type: 'string' }, home: { type: 'string' } } });
const { fixtures, cases } = JSON.parse(readFileSync(new URL('./jev_cases.json', import.meta.url), 'utf8'));
const home = options.home ?? (await import('../runner/discussion_service.mjs')).service_home();
const provider = SCHEDULER_PROVIDERS[options.provider];
if (!provider) throw new Error(`供应商只能为 ${Object.keys(SCHEDULER_PROVIDERS).join(' / ')}`);
const api_key_ref = saved_api_keys(home)[provider.base_url];
if (!api_key_ref) throw new Error(`本机服务目录 ${home} 没有 ${provider.base_url} 的密钥，请先在新建房间面板保存`);
const scheduler = { provider: options.provider, model: options.model || provider.models[0], base_url: provider.base_url, api_key_ref };
const REPEAT = Math.max(1, Number.parseInt(options.repeat, 10) || 1);

/** Run one case through the same function the runner uses; returns what the system did and what the model chose. */
async function run_case(item) {
  if (['moss_group', 'moss_group_output', 'moss_group_costly', 'moss_group_relation'].includes(item.scene)) return run_group_case(item);
  const context = item.context || [];
  const message = { id: Math.max(0, ...context.map(entry => entry.id)) + 1, author: '用户', text: item.message, reply_to: item.reply_to };
  const free = fixtures.free;
  if (item.scene === 'review') {
    const result = await decide_review_completion(home, scheduler, { ready: true, original: { id: 1, author: '主持人', text: item.original },
      plan: { reviewer_name: 'Codex-review', scope: '核对本批实现和验证' },
      deliveries: item.answers.map((answer, index) => ({ member: String.fromCharCode(65 + index), status: 'completed', answer,
        execution_status: item.reports[index], result: item.reports[index] })) });
    return { result, acted: result.action === 'review' ? 'review' : '__host__' };
  }
  if (item.scene === 'sequence') {
    // Answers sharing a step number are one group step, shown in the order as a list of names.
    const order = item.answers.reduce((steps, answer, index) => {
      const previous = item.answers[index - 1];
      if (answer.step !== undefined && previous?.step === answer.step) steps.at(-1).push(answer.member);
      else steps.push([answer.member]);
      return steps;
    }, []).map(step => step.length > 1 ? step : step[0]);
    const result = await decide_sequence_checkpoint(home, scheduler, { status: 'checkpoint', handoff_status: 'pending', remaining_rounds: 5,
      order, pass: item.pass || 1, origin: { id: 1, author: '主持人', text: item.original }, answers: item.answers });
    return { result, acted: result.action === 'continue' ? 'continue' : '__host__' };
  }
  if (item.scene === 'goal') {
    const members = [{ ...free.host, role: 'host' }, ...free.members.map(member => ({ ...member, role: 'member' }))];
    const result = await decide_goal_wake(home, scheduler, { title: free.title, objective: item.objective, context, host: free.host.name, members });
    return { result, acted: result.action };
  }
  const talk = { ...fixtures.discussion, brief: item.brief ?? fixtures.discussion.brief, arrangement: item.arrangement, context };
  if (item.scene === 'route') {
    const result = await route_free_message(home, scheduler, { title: free.title, goal: free.goal, context, message, host: free.host, members: item.members || free.members });
    return { result, acted: { member: result.member, all: '__all__', sequential: '__all_seq__', none: '__none__', some: result.choice }[result.action] || '__host__' };
  }
  if (item.scene === 'interjection') {
    const experts = [...new Set([...(item.waiting || []), ...(item.spoken || []), talk.host])];
    const result = await decide_interjection(home, scheduler, { ...talk, message, experts, spoken: item.spoken, upcoming: item.upcoming ?? item.waiting ?? [] });
    return { result, acted: { ask: result.expert, note: '__note__' }[result.action] || '__host__' };
  }
  if (item.scene === 'next_speaker') {
    const result = await decide_next_speaker(home, scheduler, { ...talk, candidates: item.candidates, spoken: item.spoken });
    return { result, acted: result.action === 'next' ? result.expert : '__host__' };
  }
  const result = await decide_round(home, scheduler, { ...talk, last_speaker: talk.experts.at(-1) });
  return { result, acted: result.action === 'continue' ? 'continue' : '__host__' };
}

async function run_group_case(item) {
  const input = { title: '社区活动群', moss_name: 'MOSS', ...item.input };
  const output = item.scene === 'moss_group_output';
  const result = await (output ? decide_group_output : decide_group_message)(home, scheduler, input);
  if (result.error) throw new Error(result.error);
  if (output) {
    const evidence = result.detail[item.predicate === 'duplicate' ? 1 : 0];
    result.detail = [{ ...evidence, probabilities: { note: evidence.probabilities['是'], send: evidence.probabilities['否'] } }];
  }
  if (item.scene === 'moss_group_costly') {
    const index = result.input.questions.findIndex(question => question.name === 'costly');
    const evidence = result.detail[index];
    result.detail = [{ ...evidence, probabilities: { costly: evidence.probabilities['是'], small: evidence.probabilities['否'] } }];
    return { result, acted: result.action === 'respond' ? result.costly ? 'costly' : 'small' : result.action };
  }
  if (item.scene === 'moss_group_relation') {
    const index = result.input.questions.findIndex(question => question.name === 'relation');
    result.detail = [result.detail[index]];
    return { result, acted: result.relation };
  }
  const acted = result.action === 'owner' && result.visibility === 'private' ? 'owner_private' : result.action;
  return { result, acted };
}

function group_attributes(item, result) {
  return Object.entries(item.fields || {}).every(([key, expected]) => result[key] === expected);
}

/**
 * PASS: the model chose the expected option (or an acceptable alternative) and the system acted on it.
 * WEAK: only one of the two. FAIL: neither.
 */
function status_of(expect, choice, acted, accept = []) {
  const fine = [expect, ...accept];
  // A no-reply suggestion is deliberately handed to the host.
  const applied = expect === '__none__' ? acted === '__host__' : fine.includes(acted);
  if (fine.includes(choice) && applied) return 'PASS';
  return fine.includes(choice) || applied ? 'WEAK' : 'FAIL';
}

/** Check both the intended first speaker and the actual continuation, including a deliberate handback. */
function first_status(item, result, acted) {
  const first = result.detail[1];
  const chosen = result.detail[0].choice === item.expect && first?.choice === item.expect_first;
  const applied = item.expect_first === '__host__' ? acted === '__host__' : acted === 'continue' && result.first === item.expect_first;
  return chosen && applied ? 'PASS' : chosen || applied ? 'WEAK' : 'FAIL';
}

const filters = options.only ? options.only.split(',') : null;
const selected = cases.filter(item => !filters || filters.some(filter => item.id === filter || item.id.startsWith(filter) || item.scene === filter));
const baseline = options.baseline ? Object.fromEntries(JSON.parse(readFileSync(options.baseline, 'utf8')).results.map(item => [item.id, item])) : {};
const results = [];
/** The most frequent value, so a repeated case reports what the system usually did. */
function most_common(values) {
  const counts = new Map(values.map(value => [value, values.filter(other => other === value).length]));
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0][0];
}
/** Average each option's probability over the runs of one case. */
function mean_probabilities(runs) {
  const options = [...new Set(runs.flatMap(run => Object.keys(run.probabilities || {})))];
  return Object.fromEntries(options.map(option => [option, Number((runs.reduce((sum, run) => sum + (run.probabilities?.[option] || 0), 0) / runs.length).toFixed(2))]));
}
for (const item of selected) {
  try {
    const runs = [];
    for (let index = 0; index < REPEAT; index += 1) runs.push(await run_case(item));
    const asked_runs = runs.map(run => run.result.detail[0]);
    const probabilities = mean_probabilities(asked_runs);
    const choice = Object.entries(probabilities).sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;
    const acted = most_common(runs.map(run => run.acted));
    const probability = probabilities[item.expect] ?? null;
    const spread = REPEAT > 1 ? asked_runs.map(run => run.probabilities?.[item.expect] ?? 0) : [];
    const last = runs.at(-1).result;
    const picked_status = item.expect_first ? most_common(runs.map(run => first_status(item, run.result, run.acted))) : status_of(item.expect, choice, acted, item.accept);
    const fields_match = runs.every(run => group_attributes(item, run.result));
    const entry = { id: item.id, scene: item.scene, note: item.note, expect: item.expect, choice, acted, runs: REPEAT,
      confidence: last.confidence ?? null, expected_probability: probability, probabilities, duration_ms: asked_runs.at(-1).duration_ms,
      status: fields_match ? picked_status : 'FAIL',
      ...(item.fields ? { expected_fields: item.fields, actual_fields: Object.fromEntries(Object.keys(item.fields).map(key => [key, last[key]])) } : {}),
      ...(spread.length ? { expected_range: [Math.min(...spread), Math.max(...spread)] } : {}),
      ...(item.expect_first ? { expect_first: item.expect_first, first_choice: last.detail[1]?.choice ?? null,
        first: last.first ?? null, first_probabilities: last.detail[1]?.probabilities ?? {} } : {}) };
    results.push(entry);
    const before = baseline[item.id]?.expected_probability;
    const delta = typeof before === 'number' && typeof probability === 'number' ? `  Δ${(probability - before >= 0 ? '+' : '')}${(probability - before).toFixed(2)}` : '';
    const range = spread.length ? `（${Math.min(...spread).toFixed(2)}–${Math.max(...spread).toFixed(2)}）` : '';
    const top = Object.entries(probabilities).sort((left, right) => right[1] - left[1]).slice(0, 3)
      .map(([value, share]) => `${value} ${Number(share).toFixed(2)}`).join(' / ');
    const first = item.expect_first ? ` · 首位 ${entry.first_choice} → ${entry.first ?? '未安排'}（期望 ${item.expect_first}）` : '';
    console.log(`${entry.status.padEnd(4)} ${item.id.padEnd(4)} ${item.scene.padEnd(12)} 期望 ${item.expect} · 选 ${choice} · 执行 ${acted} · 期望项概率 ${probability?.toFixed?.(2) ?? '-'}${range}${delta} · ${entry.duration_ms}ms  [${top}]${first}  ${item.note}`);
    if (!fields_match) console.log(`  辅助判断不符：${JSON.stringify(entry.actual_fields)}，期望 ${JSON.stringify(item.fields)}`);
  } catch (error) {
    results.push({ id: item.id, scene: item.scene, expect: item.expect, status: 'ERROR', error: error.message });
    console.log(`ERROR ${item.id} ${error.message}`);
  }
}
const count = status => results.filter(item => item.status === status).length;
console.log(`\n${scheduler.provider}/${scheduler.model} · 每条 ${REPEAT} 次 · 路由提示版本 ${ROUTE_PROMPT_VERSION} · 讨论提示版本 ${DISCUSSION_PROMPT_VERSION} · 评审提示版本 ${REVIEW_PROMPT_VERSION} · 循环提示版本 ${SEQUENCE_PROMPT_VERSION} · Goal 提示版本 ${GOAL_PROMPT_VERSION} · `
  + `群窗口提示版本 ${GROUP_PROMPT_VERSION} · 耗时提示版本 ${GROUP_COSTLY_PROMPT_VERSION} · PASS ${count('PASS')} / WEAK ${count('WEAK')} / FAIL ${count('FAIL')} / ERROR ${count('ERROR')}，共 ${results.length} 条`);
if (options.out) writeFileSync(options.out, JSON.stringify({ provider: scheduler.provider, model: scheduler.model, mode: SCHEDULER_MODE, repeat: REPEAT, route_prompt: ROUTE_PROMPT_VERSION,
  discussion_prompt: DISCUSSION_PROMPT_VERSION, review_prompt: REVIEW_PROMPT_VERSION, sequence_prompt: SEQUENCE_PROMPT_VERSION, goal_prompt: GOAL_PROMPT_VERSION,
  group_prompt: GROUP_PROMPT_VERSION, group_costly_prompt: GROUP_COSTLY_PROMPT_VERSION, ran_at: new Date().toISOString(), results }, null, 2));
if (count('FAIL') || count('ERROR')) process.exitCode = 1;
