#!/usr/bin/env node
// Does knowing which teammates are out improve M3? (NBA-16)
//
//   node history/absence-study.mjs [--db data/history.sqlite] [--fit 2023-24] [--test 2024-25]
//
// 1. Run the NBA-14 backtest to get M3's forecasts for both seasons (earlier games only).
// 2. On the fit season, learn per market how much M3 misses as a function of absent
//    teammates' usual production (least squares on M3's residual).
// 3. On the test season, compare three forecasts on the same player-games:
//      M3                M3 as is
//      M3+bias           M3 rescaled by the fit-season regression on M3 alone
//      M3+absences       M3 + bias + teammate-absence terms
//    The bias-only version shows how much of any gain is just a scale correction.
// The newest season (holdout) is never used.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';
import { runBacktest, pairedWithUncertainty, MARKETS } from './backtest.mjs';
import { buildTeamContext, featureVector, FEATURE_NAMES } from './team-context.mjs';
import { seasonEndingYear } from './nba-stats-gamelog.mjs';

const BIG_ABSENCE_MINUTES = 25;

// Least squares with a tiny ridge on the non-intercept terms, for numerical safety.
export function leastSquares(X, y, ridge = 1e-6) {
  const k = X[0].length;
  const A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  for (let r = 0; r < X.length; r++) {
    const x = X[r];
    for (let i = 0; i < k; i++) {
      A[i][k] += x[i] * y[r];
      for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j];
    }
  }
  for (let i = 1; i < k; i++) A[i][i] += ridge * X.length;
  for (let col = 0; col < k; col++) {
    let pivot = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    [A[col], A[pivot]] = [A[pivot], A[col]];
    if (Math.abs(A[col][col]) < 1e-12) throw new Error('Singular regression.');
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const factor = A[r][col] / A[col][col];
      for (let c = col; c <= k; c++) A[r][c] -= factor * A[col][c];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

export const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const BIAS_TERMS = [0, 5]; // intercept and forecast

export function samples(rows, context, market, season) {
  const out = [];
  for (const row of rows) {
    if (row.target.season !== season) continue;
    const forecast = row.forecasts[market].M3.value;
    const actual = row.actuals[market];
    if (forecast === null || actual.status !== 'eligible') continue;
    const [, gameId] = row.target.eventId.split('nba-game-');
    const playerId = row.target.athleteId.slice('nba-player-'.length);
    const ctx = context.get(`${gameId}:${playerId}`);
    if (!ctx) continue;
    out.push({ row, ctx, forecast, actual: actual.value, x: featureVector(ctx, market, forecast) });
  }
  return out;
}

export function mae(list, value) {
  return list.reduce((sum, item) => sum + Math.abs(value(item) - item.actual), 0) / list.length;
}

export function compare(list, market, model, base) {
  return pairedWithUncertainty(list.map(item => ({
    target: item.row.target,
    actuals: { [market]: { status: 'eligible', value: item.actual } },
    forecasts: { [market]: { M3: { value: model(item) }, M0: { value: base(item) } } }
  })), market, 'M0');
}

export function absenceStudy(store, { fitSeason, testSeason }) {
  const backtest = runBacktest(store, { targetSeasons: [fitSeason, testSeason], keepRows: true });
  const context = buildTeamContext(store);
  const markets = {};
  for (const market of MARKETS) {
    const fit = samples(backtest.rows, context, market, fitSeason);
    const test = samples(backtest.rows, context, market, testSeason);
    const y = fit.map(item => item.actual - item.forecast);
    const full = leastSquares(fit.map(item => item.x), y);
    const bias = leastSquares(fit.map(item => BIAS_TERMS.map(i => item.x[i])), y);
    const m3 = item => item.forecast;
    const withBias = item => item.forecast + dot(bias, BIAS_TERMS.map(i => item.x[i]));
    const withAbsences = item => item.forecast + dot(full, item.x);
    const big = test.filter(item => item.ctx.missing.minutes >= BIG_ABSENCE_MINUTES);
    markets[market] = {
      fitCount: fit.length, testCount: test.length,
      coefficients: Object.fromEntries(FEATURE_NAMES.map((name, i) => [name, full[i]])),
      biasCoefficients: { intercept: bias[0], forecast: bias[1] },
      testMae: { M3: mae(test, m3), 'M3+bias': mae(test, withBias), 'M3+absences': mae(test, withAbsences) },
      absencesVsM3: compare(test, market, withAbsences, m3),
      absencesVsBias: compare(test, market, withAbsences, withBias),
      bigAbsence: {
        minutesThreshold: BIG_ABSENCE_MINUTES, testCount: big.length,
        testMae: big.length ? { M3: mae(big, m3), 'M3+bias': mae(big, withBias), 'M3+absences': mae(big, withAbsences) } : null,
        absencesVsBias: big.length > 1 ? compare(big, market, withAbsences, withBias) : null
      }
    };
  }
  const absentShare = (() => {
    const test = samples(backtest.rows, context, 'PTS', testSeason);
    return test.filter(item => item.ctx.absentCount > 0).length / test.length;
  })();
  return {
    schemaVersion: 1, kind: 'teammate_absence_study', pointInTimeVerified: false,
    lineupAssumption: 'absences taken from the game\'s own box score (stands in for the pre-game injury report)',
    fitSeason, testSeason, holdoutSeason: backtest.holdoutSeason,
    testPlayerGamesWithAnAbsence: absentShare,
    markets
  };
}

export function formatStudy(study) {
  const s = year => `${year - 1}-${String(year).slice(2)}`;
  const f = value => value.toFixed(3);
  const d = p => p.ci95 ? `${p.maeDelta > 0 ? '+' : ''}${f(p.maeDelta)} [${f(p.ci95[0])}, ${f(p.ci95[1])}]` : '—';
  const lines = [
    `Teammate-absence study: fit on ${s(study.fitSeason)}, tested on ${s(study.testSeason)}. Not point-in-time verified; absences taken from the game's box score.`,
    `${(100 * study.testPlayerGamesWithAnAbsence).toFixed(0)}% of test player-games had at least one usual rotation teammate missing.`,
    '',
    'Market | Test n | MAE M3 | M3+bias | M3+absences | Absences vs bias [95% CI] | Big absences n | Big: absences vs bias [95% CI]',
    '--- | ---: | ---: | ---: | ---: | --- | ---: | ---'
  ];
  for (const market of MARKETS) {
    const m = study.markets[market];
    lines.push([market, m.testCount, f(m.testMae.M3), f(m.testMae['M3+bias']), f(m.testMae['M3+absences']),
      d(m.absencesVsBias), m.bigAbsence.testCount, m.bigAbsence.absencesVsBias ? d(m.bigAbsence.absencesVsBias) : '—'].join(' | '));
  }
  lines.push('', `"Big absences": teammates usually playing ${BIG_ABSENCE_MINUTES}+ minutes in total were out.`,
    'Negative = the absence terms reduce the error beyond a plain scale correction.');
  return lines.join('\n');
}

export function run(argv, { log = console.log } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    db: { type: 'string', default: 'data/history.sqlite' },
    fit: { type: 'string', default: '2023-24' },
    test: { type: 'string', default: '2024-25' },
    out: { type: 'string', default: 'data/backtests' }
  } });
  const fitSeason = seasonEndingYear(values.fit);
  const testSeason = seasonEndingYear(values.test);
  if (!fitSeason || !testSeason || testSeason <= fitSeason) throw new Error('Use --fit 2023-24 --test 2024-25 (test after fit).');
  const store = openBoxScoreStore(values.db);
  try {
    const latest = store.db.prepare(`SELECT MAX(season_start_year) + 1 AS s FROM game WHERE season_type = 'Regular Season'`).get().s;
    if (testSeason >= latest) throw new Error('The newest stored season is the holdout and is not used here.');
    const study = absenceStudy(store, { fitSeason, testSeason });
    mkdirSync(values.out, { recursive: true });
    const file = join(values.out, `absence-study-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(study, null, 2));
    const table = formatStudy(study);
    writeFileSync(file.replace(/\.json$/, '.md'), table + '\n');
    log(table + `\n\nFull report: ${file}`);
    return study;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { run(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
