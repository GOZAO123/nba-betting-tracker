#!/usr/bin/env node
// Over-drift fix, tested on past games (NBA-36). RETROSPECTIVE, point-in-time, walk-forward.
//
//   node history/drift-study.mjs --data ../nba-betting-data [--out reports/drift] [--from 2026-11-10]
//
// The calibration check (NBA-34) found the board's model (fitted on 2025-26) about 2.5–3 points
// too optimistic on overs in 2026-27. Candidate fixes, each scored week by week on games it
// has not seen, using only earlier 2026-27 games to learn anything:
//   none        the model as the board uses it
//   D           P(over) − 3 points (shadow board D, fixed 11 Dec)
//   level       per market, scale the forecast by k = median(actual / forecast) of this season's
//               earlier player-games, then recompute P(over) with the model's own spread
//   level-half  the same, moved only half way (k^0.5), less exposed to noise
// The forecast scale changes where the line falls in the model's empirical distribution, so it
// fixes the level, not only the over side.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { rebuildStore } from '../cloud/daily-run.mjs';
import { fitBestModel } from '../odds/best-model.mjs';
import { empiricalOver } from './probability-study.mjs';
import { scoreSeason, summarise } from './calibration-study.mjs';

export const METHODS = ['none', 'D', 'level', 'level-half'];
const MIN_PRIOR = 200;   // player-games per market before a level is learned
const clamp = p => Math.min(0.999, Math.max(0.001, p));
const median = xs => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

// Per market, k = median(actual / forecast) over one row per player-game (the centre line).
export function learnLevels(items) {
  const byMarket = new Map();
  for (const it of items) {
    if (it.offset !== 0 || !(it.forecast > 0.5)) continue;
    const list = byMarket.get(it.market) ?? [];
    list.push(it.actual / it.forecast);
    byMarket.set(it.market, list);
  }
  return Object.fromEntries([...byMarket].map(([m, ratios]) => [m, ratios.length >= MIN_PRIOR ? { k: median(ratios), n: ratios.length } : { k: 1, n: ratios.length }]));
}

export function adjusted(it, method, { levels, empirical }) {
  if (method === 'none') return it.p;
  if (method === 'D') return clamp(it.p - 0.03);
  const k = levels[it.market]?.k ?? 1;
  const scale = method === 'level' ? k : Math.sqrt(k);
  return clamp(empiricalOver(empirical[it.market], it.forecast * scale, it.line));
}

// Walk forward a week at a time from `from`.
export function walkForward(items, model, { from }) {
  const empirical = Object.fromEntries(Object.entries(model.markets).map(([m, v]) => [m, v.variants.withAbsences.empirical]));
  const weeks = [];
  let start = from;
  const last = items.reduce((d, it) => (it.date > d ? it.date : d), '');
  const scored = Object.fromEntries(METHODS.map(m => [m, []]));
  while (start <= last) {
    const end = new Date(Date.parse(start + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10);
    const levels = learnLevels(items.filter(it => it.date < start));
    const test = items.filter(it => it.date >= start && it.date < end);
    if (test.length) {
      weeks.push({ start, end, levels });
      for (const method of METHODS) scored[method].push(...test.map(it => ({ ...it, p: adjusted(it, method, { levels, empirical }) })));
    }
    start = end;
  }
  return { weeks, results: Object.fromEntries(METHODS.map(m => [m, summarise(scored[m])])) };
}

const pc = v => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const pp = v => `${v >= 0 ? '+' : '−'}${Math.abs(100 * v).toFixed(1)} pts`;
export function renderMarkdown({ generatedAt, from, weeks, results }) {
  const out = ['# Over-drift fix, tested on past games (NBA-36)', '',
    `Retrospective, point-in-time, walk-forward: each week from ${from} is scored with levels learned only from earlier 2026-27 games. Model fitted on 2025-26 (as the board). Generated ${generatedAt}.`, '',
    '| Method | Checks | Brier | Favoured over: predicted / happened | Favoured under: predicted / happened | 65%+ over: gap | 65%+ under: gap |',
    '| --- | ---: | ---: | --- | --- | ---: | ---: |'];
  for (const m of METHODS) {
    const s = results[m];
    const o = s.bySide.over, u = s.bySide.under, co = s.confidentBySide.over, cu = s.confidentBySide.under;
    out.push(`| ${m} | ${s.n.toLocaleString('en')} | ${s.brier.toFixed(4)} | ${pc(o?.predicted)} / ${pc(o?.observed)} | ${pc(u?.predicted)} / ${pc(u?.observed)} | ${co ? pp(co.observed - co.predicted) : '–'} | ${cu ? pp(cu.observed - cu.predicted) : '–'} |`);
  }
  out.push('', '## Levels learned (k = median of actual / forecast), per week', '', '| Week from | ' + Object.keys(weeks[0]?.levels ?? {}).sort().join(' | ') + ' |',
    '| --- | ' + Object.keys(weeks[0]?.levels ?? {}).map(() => '---:').join(' | ') + ' |');
  for (const w of weeks) out.push(`| ${w.start} | ${Object.keys(w.levels).sort().map(m => w.levels[m].k.toFixed(3)).join(' | ')} |`);
  out.push('', 'A lower Brier is better. A fix works if the over and under gaps both move towards zero without the Brier getting worse.');
  return out.join('\n') + '\n';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { data: { type: 'string' }, out: { type: 'string', default: 'reports/drift' }, from: { type: 'string', default: '2026-11-10' } } });
  if (!values.data) { console.error('Usage: node history/drift-study.mjs --data <nba-betting-data>'); process.exit(1); }
  mkdirSync('/tmp/nba-drift', { recursive: true });
  const { store } = rebuildStore(values.data, '/tmp/nba-drift/history.sqlite');
  try {
    const model = fitBestModel(store, { fitSeason: 2026 });
    const items = scoreSeason(store, model, { seasonStart: 2026 });
    const report = { generatedAt: new Date().toISOString(), from: values.from, ...walkForward(items, model, { from: values.from }) };
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, 'drift.json'), JSON.stringify({ ...report, results: report.results }, null, 2) + '\n');
    writeFileSync(join(values.out, 'drift.md'), renderMarkdown(report));
    console.log(renderMarkdown(report));
  } finally { store.close(); }
}
