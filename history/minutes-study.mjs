#!/usr/bin/env node
// Do the pre-game spread and total explain the model's misses? (NBA-37) RETROSPECTIVE,
// point-in-time, walk-forward.
//
//   node history/minutes-study.mjs --data ../nba-betting-data [--lines raw/espn-lines/2026-27.json.gz] [--out reports/minutes]
//
// The 10 Dec misses at Betano's lines were mostly minutes: players on the under side played
// more than the model expected, often in close games. The model uses neither the game's spread
// nor its total. This joins each 2026-27 player-game to the game's pre-game line from ESPN
// (history/espn-game-lines.mjs) and asks:
//   1. Descriptive: are minutes and stats above or below the model's forecast when the game is
//      expected to be close or one-sided, high or low scoring? By minutes tier (30+ = starters).
//   2. Walk-forward: from 10 Nov, each week, fit per market a correction of the forecast
//         forecast x (1 + b0 + b1 * spread + b2 * total + b3 * spread * heavy-minutes)
//      on earlier weeks only, and score P(over) on the lines around each forecast (Brier,
//      calibration by side). 'level' fits b0 only, to separate the line information from a
//      plain level shift. 'slopes' uses the same fit but drops b0: the mean of actual/forecast
//      is biased upwards for small, skewed forecasts (the forecast is a median), so only the
//      line terms are applied.
// No odds are needed beyond ESPN's pre-game line; no OddsPapi request.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { rebuildStore } from '../cloud/daily-run.mjs';
import { fitBestModel } from '../odds/best-model.mjs';
import { empiricalOver } from './probability-study.mjs';
import { leastSquares } from './absence-study.mjs';
import { scoreSeason, summarise } from './calibration-study.mjs';
import espnInjuries from '../functions/espn-injuries.js';

const { TEAM_ALIASES } = espnInjuries;
export const METHODS = ['none', 'level', 'lines', 'slopes'];
const clamp = p => Math.min(0.999, Math.max(0.001, p));
const HEAVY = 30;   // projected minutes: starters / heavy-minute players

// (date, team abbreviation) -> the team's view of the pre-game line.
export function gameLineIndex(games) {
  const index = new Map();
  for (const g of games) {
    if (!g.odds || !g.home?.abbr || !g.away?.abbr || !Number.isFinite(g.odds.homeSpread)) continue;
    const home = TEAM_ALIASES[g.home.abbr] ?? g.home.abbr, away = TEAM_ALIASES[g.away.abbr] ?? g.away.abbr;
    index.set(`${g.gameDate}|${home}`, { teamSpread: g.odds.homeSpread, total: g.odds.overUnder });
    index.set(`${g.gameDate}|${away}`, { teamSpread: -g.odds.homeSpread, total: g.odds.overUnder });
  }
  return index;
}

// Features: |spread| (how one-sided), total, and |spread| for heavy-minute players.
export const features = it => {
  const spread = (Math.abs(it.teamSpread) - 6) / 10;
  const total = (it.total - 228) / 10;
  return [1, spread, total, it.projMinutes >= HEAVY ? spread : 0];
};

export function fitCorrections(items, method) {
  const out = {};
  const byMarket = new Map();
  for (const it of items) {
    if (it.offset !== 0 || !(it.forecast > 0.5)) continue;
    (byMarket.get(it.market) ?? byMarket.set(it.market, []).get(it.market)).push(it);
  }
  for (const [market, list] of byMarket) {
    if (list.length < 300) { out[market] = null; continue; }
    const y = list.map(it => it.actual / it.forecast - 1);
    if (method === 'level') out[market] = [y.reduce((s, v) => s + v, 0) / y.length, 0, 0, 0];
    else out[market] = leastSquares(list.map(features), y, 1e-3);
  }
  return out;
}

export function adjusted(it, coefficients, empirical) {
  const c = coefficients?.[it.market];
  if (!c) return it.p;
  const x = features(it);
  const scale = Math.max(0.5, Math.min(1.5, 1 + x.reduce((s, v, i) => s + v * c[i], 0)));
  return clamp(empiricalOver(empirical[it.market], it.forecast * scale, it.line));
}
export function adjustedSlopes(it, coefficients, empirical) {
  const c = coefficients?.[it.market];
  if (!c) return it.p;
  const x = features(it);
  const scale = Math.max(0.5, Math.min(1.5, 1 + x.slice(1).reduce((s, v, i) => s + v * c[i + 1], 0)));
  return clamp(empiricalOver(empirical[it.market], it.forecast * scale, it.line));
}

// Descriptive tables: mean (actual - forecast) minutes and stat by spread and total bands.
export function describe(items) {
  const pg = new Map();
  for (const it of items) if (it.offset === 0) {
    const key = `${it.gameId}|${it.playerId}`;
    const row = pg.get(key) ?? { teamSpread: it.teamSpread, total: it.total, projMinutes: it.projMinutes, minutes: it.minutes, stats: {} };
    row.stats[it.market] = { forecast: it.forecast, actual: it.actual };
    pg.set(key, row);
  }
  const rows = [...pg.values()];
  const band = (v, cuts) => cuts.find(([lo, hi]) => v >= lo && v < hi)?.[2];
  const spreadBands = [[0, 3, '0–3'], [3, 6, '3–6'], [6, 10, '6–10'], [10, 99, '10+']];
  const totalBands = [[0, 222, 'under 222'], [222, 230, '222–230'], [230, 238, '230–238'], [238, 999, '238+']];
  const table = (key, bands, valueOf) => bands.map(([, , label]) => {
    const out = { band: label };
    for (const tier of ['heavy', 'other']) {
      const sub = rows.filter(r => band(valueOf(r), bands) === label && (tier === 'heavy') === (r.projMinutes >= HEAVY));
      const mean = f => { const v = sub.map(f).filter(Number.isFinite); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
      out[tier] = { n: sub.length, minutes: mean(r => r.minutes - r.projMinutes),
        pts: mean(r => r.stats.PTS ? r.stats.PTS.actual - r.stats.PTS.forecast : NaN),
        pra: mean(r => r.stats.PRA ? r.stats.PRA.actual - r.stats.PRA.forecast : NaN) };
    }
    return out;
  });
  return { playerGames: rows.length, bySpread: table('spread', spreadBands, r => Math.abs(r.teamSpread)), byTotal: table('total', totalBands, r => r.total) };
}

export function walkForward(items, model, { from }) {
  const empirical = Object.fromEntries(Object.entries(model.markets).map(([m, v]) => [m, v.variants.withAbsences.empirical]));
  const scored = Object.fromEntries(METHODS.map(m => [m, []]));
  const weeks = [];
  const last = items.reduce((d, it) => (it.date > d ? it.date : d), '');
  for (let start = from; start <= last;) {
    const end = new Date(Date.parse(start + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10);
    const prior = items.filter(it => it.date < start);
    const fits = { level: fitCorrections(prior, 'level'), lines: fitCorrections(prior, 'lines') };
    const test = items.filter(it => it.date >= start && it.date < end);
    if (test.length) {
      weeks.push({ start, lines: fits.lines });
      scored.none.push(...test);
      for (const m of ['level', 'lines']) scored[m].push(...test.map(it => ({ ...it, p: adjusted(it, fits[m], empirical) })));
      scored.slopes.push(...test.map(it => ({ ...it, p: adjustedSlopes(it, fits.lines, empirical) })));
    }
    start = end;
  }
  const results = Object.fromEntries(METHODS.map(m => [m, summarise(scored[m])]));
  // The part that matters for Betano: favoured side by heavy vs other minutes.
  const tier = Object.fromEntries(METHODS.map(m => [m, {
    heavy: summarise(scored[m].filter(it => it.projMinutes >= HEAVY)), other: summarise(scored[m].filter(it => it.projMinutes < HEAVY)) }]));
  return { weeks, results, tier };
}

const f1 = v => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}`);
const pc = v => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
export function renderMarkdown(r) {
  const out = ['# Pre-game spread and total vs the model\'s misses (NBA-37)', '',
    `Retrospective, point-in-time. ${r.joined.toLocaleString('en')} of ${r.total.toLocaleString('en')} line checks joined to a pre-game line (${r.description.playerGames.toLocaleString('en')} player-games). Generated ${r.generatedAt}.`, '',
    '## Actual minus forecast, by how one-sided the game was expected to be (|spread|)', '',
    '| |spread| | Heavy (30+ min): n | minutes | PTS | PRA | Others: n | minutes | PTS | PRA |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const b of r.description.bySpread) out.push(`| ${b.band} | ${b.heavy.n} | ${f1(b.heavy.minutes)} | ${f1(b.heavy.pts)} | ${f1(b.heavy.pra)} | ${b.other.n} | ${f1(b.other.minutes)} | ${f1(b.other.pts)} | ${f1(b.other.pra)} |`);
  out.push('', '## Actual minus forecast, by the pre-game total', '',
    '| Total | Heavy: n | minutes | PTS | PRA | Others: n | minutes | PTS | PRA |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const b of r.description.byTotal) out.push(`| ${b.band} | ${b.heavy.n} | ${f1(b.heavy.minutes)} | ${f1(b.heavy.pts)} | ${f1(b.heavy.pra)} | ${b.other.n} | ${f1(b.other.minutes)} | ${f1(b.other.pts)} | ${f1(b.other.pra)} |`);
  out.push('', `## Walk-forward from ${r.from}: does a correction using the line help?`, '',
    '| Method | Checks | Brier | Favoured over: pred / happened | Favoured under: pred / happened | Heavy: Brier | Others: Brier |', '| --- | ---: | ---: | --- | --- | ---: | ---: |');
  for (const m of METHODS) {
    const s = r.walk.results[m], t = r.walk.tier[m];
    out.push(`| ${m} | ${s.n.toLocaleString('en')} | ${s.brier.toFixed(4)} | ${pc(s.bySide.over?.predicted)} / ${pc(s.bySide.over?.observed)} | ${pc(s.bySide.under?.predicted)} / ${pc(s.bySide.under?.observed)} | ${t.heavy.brier?.toFixed(4) ?? '–'} | ${t.other.brier?.toFixed(4) ?? '–'} |`);
  }
  const lastWeek = r.walk.weeks.at(-1);
  if (lastWeek) {
    out.push('', `Corrections fitted for the last week (from ${lastWeek.start}): forecast × (1 + b0 + b1·(|spread|−6)/10 + b2·(total−228)/10 + b3·heavy·(|spread|−6)/10)`, '',
      '| Market | b0 | b1 spread | b2 total | b3 heavy × spread |', '| --- | ---: | ---: | ---: | ---: |');
    for (const [m, c] of Object.entries(lastWeek.lines).sort()) if (c) out.push(`| ${m} | ${c.map(v => f1(v * 100) + '%').join(' | ')} |`);
  }
  out.push('', 'Lower Brier is better. Brier differences of a few ten-thousandths are within noise for this sample.');
  return out.join('\n') + '\n';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { data: { type: 'string' }, lines: { type: 'string' }, out: { type: 'string', default: 'reports/minutes' }, from: { type: 'string', default: '2026-11-10' } } });
  if (!values.data) { console.error('Usage: node history/minutes-study.mjs --data <nba-betting-data>'); process.exit(1); }
  const linesFile = values.lines ?? join(values.data, 'raw', 'espn-lines', '2026-27.json.gz');
  if (!existsSync(linesFile)) { console.error(`No ESPN game lines at ${linesFile}.`); process.exit(1); }
  const index = gameLineIndex(JSON.parse(gunzipSync(readFileSync(linesFile)).toString('utf8')).games);
  mkdirSync('/tmp/nba-minutes', { recursive: true });
  const { store } = rebuildStore(values.data, '/tmp/nba-minutes/history.sqlite');
  try {
    const abbr = new Map(store.db.prepare('SELECT team_id, abbreviation FROM team').all().map(t => [t.team_id, t.abbreviation]));
    const model = fitBestModel(store, { fitSeason: 2026 });
    const all = scoreSeason(store, model, { seasonStart: 2026 });
    const items = all.map(it => ({ ...it, ...(index.get(`${it.date}|${abbr.get(it.teamId)}`) ?? {}) })).filter(it => Number.isFinite(it.teamSpread) && Number.isFinite(it.total));
    const report = { generatedAt: new Date().toISOString(), from: values.from, total: all.length, joined: items.length,
      description: describe(items), walk: walkForward(items, model, { from: values.from }) };
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, 'minutes.json'), JSON.stringify(report, null, 2) + '\n');
    writeFileSync(join(values.out, 'minutes.md'), renderMarkdown(report));
    console.log(renderMarkdown(report));
  } finally { store.close(); }
}
