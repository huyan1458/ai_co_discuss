import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { local_settings } from './discussion_setup.mjs';
import { site_fetch } from './entry_client.mjs';
import { t } from './i18n.mjs';

/** Whether the bound task credential belongs to the MOSS private window. */
function private_window(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')).window === 'private'; }
  catch { return false; }
}

/** Read the local administrator's analytics snapshot and print its summary or complete JSON. */
export async function analytics_cli(args) {
  const { values } = parseArgs({ args, options: {
    range: { type: 'string' }, scope: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) return console.log(t('用法：codiscuss analytics [--range 24h|7d|30d|all] [--scope all|current] [--from YYYY-MM-DD --to YYYY-MM-DD] [--json]'));
  // Task credentials stay refused, except the MOSS private window: the owner's read-only analytics are its job.
  if (process.env.DISCUSS_ACCESS_FILE && private_window(process.env.DISCUSS_ACCESS_FILE) !== true) throw new Error(t('需要管理员身份'));
  const url = new URL('/api/analytics', 'http://127.0.0.1:' + (local_settings().port || 8765));
  for (const key of ['range', 'from', 'to', 'scope']) if (values[key] !== undefined) url.searchParams.set(key, values[key]);
  url.searchParams.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const response = await site_fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  const report = await response.json();
  if (!response.ok) throw new Error(t(report.error || '读取统计失败'));
  if (values.json) return console.log(JSON.stringify(report, null, 2));
  if (report.range?.start_at != null && report.range?.end_at != null) {
    const fmt = (sec) => new Date(sec * 1000).toLocaleString(undefined, { timeZone: report.range.tz || undefined, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    console.log(t('统计期间 {from} 至 {to}，含 {rooms} 个现存房间和 {sealed} 个已销毁房间。', { from: fmt(report.range.start_at), to: fmt(report.range.end_at), rooms: report.scope.rooms, sealed: report.scope.sealed_rooms }));
  } else {
    console.log(t('统计期间 {from} 至 {to}（结束日不含），含 {rooms} 个现存房间和 {sealed} 个已销毁房间。', { ...report.range, rooms: report.scope.rooms, sealed: report.scope.sealed_rooms }));
  }
  console.log(t('发起 {initiated} 次，其中 {answered} 次已获回复。免介入 {unassisted} 条，已结束 {ended} 条。', report.overview));
  if (report.room_performance?.length) {
    console.log(t('每个房间跑得怎样'));
    console.log(t('房间／文件夹 · 折算 token · 覆盖率 · 运行秒数 · 一次交付率 · 用户介入率 · 浪费占比'));
    const rate = value => value == null ? '—' : (100 * value).toFixed(1) + '%';
    for (const row of report.room_performance) {
      console.log([row.folder, row.title].filter(Boolean).join('/') + ' · ' +
        [Math.round(row.tokens), rate(row.coverage), row.seconds, rate(row.first_rate),
          rate(row.intervention), rate(row.waste_rate)].join(' · '));
    }
  }
  console.log(t('最高同时运行 {rooms} 个房间、{members} 位专家，当前排队 {count} 条。', { rooms: report.time.peak.rooms, members: report.time.peak.members ?? 0, count: report.time.queue.count }));
}
