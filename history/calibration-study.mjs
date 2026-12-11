#!/usr/bin/env node
// Calibration check for the board's model (NBA-34). RETROSPECTIVE, point-in-time.
//
//   node history/calibration-study.mjs --data ../nba-betting-data [--out reports/calibration]
//
// Question: are the model's over/under chances right this season, or overconfident?
// For each completed game of the test season, every player who played and had a usual role
// (at least 15 projected minutes and 5 earlier games) is forecast with the saved best model,
// using only games from earlier dates (forecastUpcoming), exactly as the board does. Teammates
// in the usual rotation who did not play count as known absences (the board gets these from
// the injury report; a few late scratches make this slightly kinder than reality).
// Lines: no bookmaker lines exist for past games, so we score the half-point line nearest the
// forecast and 1 and 2 steps either side (history/probability-study.mjs STEP). The far lines
// are where the board's big "value" lives: the model says 65-80% and Betano says about 50%.
//
// Two runs:
//   baseline   model fitted on 2024-25, scored on 2025-26 (out of sample, a normal season)
//   current    model fitted on 2025-26 (what the board uses), scored on 2026-27 so far
// Output: per run, Brier and log loss, and a reliability table on "the side the model favours"
// (its chance of that side vs how often it happened), by band, market, side and role change.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { rebuildStore } from '../cloud/daily-run.mjs';
import { fitBestModel, forecastUpcoming } from '../odds/best-model.mjs';
import { MARKETS } from './backtest.mjs';
import { STEP, centreLine } from './probability-study.mjs';
import { ROTATION_MINUTES } from './team-context.mjs';

const ACTUAL = {
  PTS: r => r.pts, REB: r => r.reb, AST: r => r.ast, '3PT': r => r.fg3m,
  PR: r => r.pts + r.reb, PA: r => r.pts + r.ast, RA: r => r.reb + r.ast, PRA: r => r.pts + r.reb + r.ast
};
const OFFSETS = [-2, -1, 0, 1, 2];
export const BANDS = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 1.0001];
const MIN_MINUTES = 15, MIN_GAMES = 5;

// Forecast every eligible player-game of one season and score the lines around each forecast.
export function scoreSeason(store, model, { seasonStart, before = '9999-12-31', every = 1 }) {
  const games = store.db.prepare(`SELECT game_id, game_date FROM game WHERE season_type = 'Regular Season'
    AND season_start_year = ? AND game_date < ? ORDER BY game_date, game_id`).all(seasonStart, before);
  const rowsOf = store.db.prepare(`SELECT player_id, team_id, opponent_team_id, minutes, pts, reb, ast, fg3m
    FROM player_game WHERE game_id = ? AND minutes > 0`);
  // The team's usual rotation from its previous 10 games this season (who could be "absent").
  const rotation = store.db.prepare(`SELECT pg.player_id, AVG(pg.minutes) m FROM player_game pg JOIN game g USING(game_id)
    WHERE pg.team_id = ? AND g.season_type = 'Regular Season' AND g.season_start_year = ? AND g.game_date < ?
      AND g.game_id IN (SELECT g2.game_id FROM game g2 JOIN player_game p2 USING(game_id) WHERE p2.team_id = ?
        AND g2.season_type = 'Regular Season' AND g2.season_start_year = ? AND g2.game_date < ?
        GROUP BY g2.game_id ORDER BY g2.game_date DESC LIMIT 10)
    GROUP BY pg.player_id HAVING AVG(pg.minutes) >= ?`);
  const out = [];
  games.forEach((g, gi) => {
    if (gi % every) return;
    const rows = rowsOf.all(g.game_id);
    const played = new Set(rows.map(r => r.player_id));
    const absentByTeam = new Map();
    for (const teamId of new Set(rows.map(r => r.team_id))) {
      const usual = rotation.all(teamId, seasonStart, g.game_date, teamId, seasonStart, g.game_date, ROTATION_MINUTES);
      absentByTeam.set(teamId, usual.map(u => u.player_id).filter(id => !played.has(id)));
    }
    for (const r of rows) {
      const f = forecastUpcoming(store, model, { playerId: r.player_id, teamId: r.team_id, opponentId: r.opponent_team_id,
        gameDate: g.game_date, absentPlayerIds: absentByTeam.get(r.team_id) ?? [] });
      if (!(f.gamesBefore >= MIN_GAMES)) continue;
      const projMinutes = Number.isFinite(f.minutesRecent) && Number.isFinite(f.minutesPreceding)
        ? f.minutesPreceding + model.minutesWeight * (f.minutesRecent - f.minutesPreceding) : f.minutesRecent;
      if (!(projMinutes >= MIN_MINUTES)) continue;
      for (const market of MARKETS) {
        const m = f.markets[market];
        if (!m || m.forecast === null || !m.pOver) continue;
        const actual = ACTUAL[market](r);
        const centre = centreLine(m.forecast);
        for (const k of OFFSETS) {
          const line = centre + k * STEP[market];
          if (line < 0.5) continue;
          const p = Math.min(0.999, Math.max(0.001, m.pOver(line)));
          out.push({ gameId: g.game_id, date: g.game_date, playerId: r.player_id, market, offset: k, line,
            forecast: m.forecast, actual, p, over: actual > line ? 1 : 0, roleChange: f.roleChange,
            teamId: r.team_id, projMinutes, minutes: r.minutes });
        }
      }
    }
  });
  return out;
}

// Scores and a reliability table on the favoured side.
export function summarise(items) {
  const n = items.length;
  if (!n) return { n: 0 };
  let brier = 0, logLoss = 0;
  for (const it of items) { brier += (it.p - it.over) ** 2; logLoss -= Math.log(it.over ? it.p : 1 - it.p); }
  // Always-50% and "the base rate" as reference scores.
  const base = items.reduce((s, it) => s + it.over, 0) / n;
  const brierBase = items.reduce((s, it) => s + (base - it.over) ** 2, 0) / n;
  const fav = items.map(it => ({ ...it, side: it.p >= 0.5 ? 'over' : 'under', pSide: Math.max(it.p, 1 - it.p), hit: it.p >= 0.5 ? it.over : 1 - it.over }));
  const bands = [];
  for (let i = 0; i < BANDS.length - 1; i++) {
    const sub = fav.filter(it => it.pSide >= BANDS[i] && it.pSide < BANDS[i + 1]);
    if (!sub.length) continue;
    const predicted = sub.reduce((s, it) => s + it.pSide, 0) / sub.length;
    const observed = sub.reduce((s, it) => s + it.hit, 0) / sub.length;
    bands.push({ band: `${Math.round(BANDS[i] * 100)}–${Math.min(100, Math.round(BANDS[i + 1] * 100))}%`, n: sub.length, predicted, observed, gap: observed - predicted });
  }
  const group = key => Object.fromEntries([...new Set(fav.map(key))].sort().map(k => {
    const sub = fav.filter(it => key(it) === k);
    const predicted = sub.reduce((s, it) => s + it.pSide, 0) / sub.length;
    const observed = sub.reduce((s, it) => s + it.hit, 0) / sub.length;
    return [k, { n: sub.length, predicted, observed, gap: observed - predicted }];
  }));
  // "Confident" = the model gives its side at least 65%, where the board finds its value.
  const confident = fav.filter(it => it.pSide >= 0.65);
  return {
    n, playerGames: new Set(items.map(it => it.gameId + '|' + it.playerId)).size,
    brier: brier / n, logLoss: logLoss / n, brierBaseRate: brierBase,
    bands, bySide: group(it => it.side), byMarket: group(it => it.market), byRoleChange: group(it => (it.roleChange ? 'role change' : 'steady')),
    byOffset: group(it => `${it.offset >= 0 ? '+' : ''}${it.offset} step`),
    confident: confident.length ? { n: confident.length, predicted: confident.reduce((s, it) => s + it.pSide, 0) / confident.length,
      observed: confident.reduce((s, it) => s + it.hit, 0) / confident.length } : null,
    confidentBySide: Object.fromEntries(['over', 'under'].map(side => {
      const sub = confident.filter(it => it.side === side);
      return [side, sub.length ? { n: sub.length, predicted: sub.reduce((s, it) => s + it.pSide, 0) / sub.length,
        observed: sub.reduce((s, it) => s + it.hit, 0) / sub.length } : null];
    }))
  };
}

// Months of the current season, to see whether the gap is shrinking as the season settles.
export function byMonth(items) {
  return Object.fromEntries([...new Set(items.map(it => it.date.slice(0, 7)))].sort().map(month => {
    const s = summarise(items.filter(it => it.date.slice(0, 7) === month));
    return [month, { n: s.n, brier: s.brier, confident: s.confident }];
  }));
}

const pc = v => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const pp = v => `${v >= 0 ? '+' : '−'}${Math.abs(100 * v).toFixed(1)} pts`;

export function renderMarkdown(report) {
  const lines = ['# Calibration check (NBA-34)', '',
    `Retrospective, point-in-time: every forecast uses only games from earlier dates. Generated ${report.generatedAt}.`,
    'No bookmaker lines: each forecast is scored on the half-point line nearest it and 1 and 2 steps either side.', ''];
  for (const run of report.runs) {
    const s = run.summary;
    lines.push(`## ${run.label}`, '', `Model fitted on ${run.fitSeason}, scored on ${run.testSeason}${run.before ? ` (games before ${run.before})` : ''}.`,
      `${s.n.toLocaleString('en')} line checks from ${s.playerGames.toLocaleString('en')} player-games. Brier ${s.brier.toFixed(4)} (base rate only: ${s.brierBaseRate.toFixed(4)}), log loss ${s.logLoss.toFixed(4)}.`, '');
    if (s.confident) lines.push(`**Model gives its side 65% or more:** predicted ${pc(s.confident.predicted)}, happened ${pc(s.confident.observed)} (${pp(s.confident.observed - s.confident.predicted)}; ${s.confident.n.toLocaleString('en')} checks).`, '');
    lines.push('| Model\'s chance for its side | Checks | Predicted | Happened | Gap |', '| --- | ---: | ---: | ---: | ---: |');
    for (const b of s.bands) lines.push(`| ${b.band} | ${b.n.toLocaleString('en')} | ${pc(b.predicted)} | ${pc(b.observed)} | ${pp(b.gap)} |`);
    lines.push('');
    const table = (title, obj) => {
      lines.push(`| ${title} | Checks | Predicted | Happened | Gap |`, '| --- | ---: | ---: | ---: | ---: |');
      for (const [k, v] of Object.entries(obj)) if (v) lines.push(`| ${k} | ${v.n.toLocaleString('en')} | ${pc(v.predicted)} | ${pc(v.observed)} | ${pp(v.observed - v.predicted)} |`);
      lines.push('');
    };
    table('Favoured side', s.bySide);
    table('Favoured side, model 65%+', s.confidentBySide);
    table('Market', s.byMarket);
    table('Minutes', s.byRoleChange);
    table('Line vs forecast', s.byOffset);
    if (run.months) {
      lines.push('| Month | Checks | Brier | Model 65%+: predicted | happened |', '| --- | ---: | ---: | ---: | ---: |');
      for (const [m, v] of Object.entries(run.months)) lines.push(`| ${m} | ${v.n.toLocaleString('en')} | ${v.brier.toFixed(4)} | ${pc(v.confident?.predicted)} | ${pc(v.confident?.observed)} |`);
      lines.push('');
    }
  }
  lines.push('How to read: a well-calibrated model has "Happened" close to "Predicted" in every band. A negative gap that grows with the predicted chance means overconfidence: the model\'s strong opinions come true less often than it says. Line checks from the same player-game are correlated, so the effective sample is closer to the player-game count.');
  return lines.join('\n') + '\n';
}

export function calibrationStudy({ dataDir, workDir = '/tmp/nba-calibration', before, every = 1 }) {
  mkdirSync(workDir, { recursive: true });
  const { store } = rebuildStore(dataDir, join(workDir, 'history.sqlite'));
  try {
    const runs = [];
    const baselineModel = fitBestModel(store, { fitSeason: 2025 });
    const baseline = scoreSeason(store, baselineModel, { seasonStart: 2025, every: every * 3 });
    runs.push({ label: 'Baseline: a normal season, out of sample', fitSeason: '2024-25', testSeason: '2025-26 (every third game)', summary: summarise(baseline) });
    const currentModel = fitBestModel(store, { fitSeason: 2026 });
    const current = scoreSeason(store, currentModel, { seasonStart: 2026, before, every });
    runs.push({ label: 'This season: the model the board uses', fitSeason: '2025-26', testSeason: '2026-27', before, summary: summarise(current), months: byMonth(current) });
    return { generatedAt: new Date().toISOString(), runs };
  } finally {
    try { store.close(); } catch { /* closed */ }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { data: { type: 'string' }, out: { type: 'string', default: 'reports/calibration' },
    before: { type: 'string' }, every: { type: 'string', default: '1' } } });
  if (!values.data) { console.error('Usage: node history/calibration-study.mjs --data <nba-betting-data>'); process.exit(1); }
  const report = calibrationStudy({ dataDir: values.data, before: values.before, every: Number(values.every) || 1 });
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, 'calibration.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(values.out, 'calibration.md'), renderMarkdown(report));
  console.log(renderMarkdown(report));
}
