#!/usr/bin/env node
// Fine-tune the best model (NBA-15 and the median fit).
//
//   node history/tuning-study.mjs [--db data/history.sqlite] [--fit 2023-24] [--test 2024-25]
//
// 1. M3 weights: M3 blends recent form into the longer-term level with hand-picked
//    weights (minutes 0.35, rate 0.25). On the fit season, search a grid for the minutes
//    weight (shared by all markets) and a rate weight per market that minimise the error.
// 2. Correction fit: refit the absences + opponent correction on top of the tuned M3,
//    once as before (least squares: the average miss) and once for the median miss
//    (least absolute deviations), which is what MAE rewards.
// Everything is chosen on the fit season and judged once on the test season, against
// plain M3 and against the current best model. The holdout season is never used.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';
import { runBacktest, MARKETS } from './backtest.mjs';
import { buildTeamContext, featureVector } from './team-context.mjs';
import { buildGameContext, GROUPS } from './game-context.mjs';
import { leastSquares, dot, mae, compare } from './absence-study.mjs';
import { seasonEndingYear } from './nba-stats-gamelog.mjs';

// The configuration player-projection.mjs uses today.
export const CURRENT = Object.freeze({ minutesWeight: 0.35, rateWeight: 0.25, minMultiplier: 0.8, maxMultiplier: 1.2 });
const GRID = Array.from({ length: 21 }, (_, i) => i / 20);   // 0, 0.05, ..., 1
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const blend = (recent, preceding, weight) => preceding + weight * (recent - preceding);

// M3's point projection from its inputs, with any weights. Same formula as player-projection.mjs.
export function projectM3(inputs, market, { minutesWeight, rateWeight, minMultiplier, maxMultiplier }) {
  const { minutesRecent: mr, minutesPreceding: mp } = inputs;
  const { recent: rr, preceding: rp } = inputs.rates[market];
  if (![mr, mp, rr, rp].every(Number.isFinite)) return null;
  const minutes = clamp(clamp(blend(mr, mp, minutesWeight), minMultiplier * mp, maxMultiplier * mp), 1, 48);
  return minutes * blend(rr, rp, rateWeight);
}

// Weighted least squares; with all weights 1 this is ordinary least squares.
function weightedLeastSquares(X, y, w) {
  const k = X[0].length;
  const A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  for (let r = 0; r < X.length; r++) {
    const x = X[r];
    for (let i = 0; i < k; i++) {
      A[i][k] += w[r] * x[i] * y[r];
      for (let j = 0; j < k; j++) A[i][j] += w[r] * x[i] * x[j];
    }
  }
  const total = w.reduce((sum, value) => sum + value, 0);
  for (let i = 1; i < k; i++) A[i][i] += 1e-6 * total;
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

// Least absolute deviations (fits the median miss) by iteratively reweighted least squares.
export function leastAbsoluteDeviations(X, y, { iterations = 40, floor = 0.05 } = {}) {
  let beta = leastSquares(X, y);
  for (let it = 0; it < iterations; it++) {
    const weights = X.map((x, i) => 1 / Math.max(Math.abs(y[i] - dot(beta, x)), floor));
    beta = weightedLeastSquares(X, y, weights);
  }
  return beta;
}

export const correctionVector = (item, market, forecast) => [
  ...featureVector(item.ctx, market, forecast),
  ...GROUPS.opponent.terms(item.game, market, forecast)
];

export function itemsFor(rows, teamContext, gameContext, market, season) {
  const out = [];
  for (const row of rows) {
    if (row.target.season !== season) continue;
    const m3 = row.forecasts[market].M3.value;
    const actual = row.actuals[market];
    if (m3 === null || actual.status !== 'eligible') continue;
    const gameId = row.target.eventId.slice('nba-game-'.length);
    const playerId = row.target.athleteId.slice('nba-player-'.length);
    const teamId = row.target.teamId.slice('nba-team-'.length);
    const ctx = teamContext.get(`${gameId}:${playerId}`);
    const game = gameContext.get(`${gameId}:${teamId}`);
    if (!ctx || !game) continue;
    out.push({ row, ctx, game, actual: actual.value, m3, inputs: row.m3Inputs });
  }
  return out;
}

// Grid search on the fit season: shared minutes weight, rate weight per market.
export function tuneWeights(fitByMarket) {
  let best = null;
  for (const minutesWeight of GRID) {
    const rateWeights = {};
    let score = 0;
    for (const market of MARKETS) {
      const items = fitByMarket[market];
      const baseline = mae(items, item => item.m3);
      let bestRate = null;
      for (const rateWeight of GRID) {
        const config = { ...CURRENT, minutesWeight, rateWeight };
        const error = mae(items, item => projectM3(item.inputs, market, config));
        if (!bestRate || error < bestRate.error) bestRate = { rateWeight, error };
      }
      rateWeights[market] = bestRate.rateWeight;
      score += bestRate.error / baseline;   // relative, so every market counts equally
    }
    if (!best || score < best.score) best = { minutesWeight, rateWeights, score };
  }
  return best;
}

export function tuningStudy(store, { fitSeason, testSeason }) {
  const backtest = runBacktest(store, { targetSeasons: [fitSeason, testSeason], keepRows: true });
  const teamContext = buildTeamContext(store);
  const gameContext = buildGameContext(store);
  const fit = {};
  const test = {};
  let reproductionError = 0;
  for (const market of MARKETS) {
    fit[market] = itemsFor(backtest.rows, teamContext, gameContext, market, fitSeason);
    test[market] = itemsFor(backtest.rows, teamContext, gameContext, market, testSeason);
    for (const item of [...fit[market], ...test[market]]) {
      reproductionError = Math.max(reproductionError, Math.abs(projectM3(item.inputs, market, CURRENT) - item.m3));
    }
  }
  if (!(reproductionError < 1e-9)) throw new Error(`projectM3 does not reproduce M3 (max difference ${reproductionError}).`);

  const tuned = tuneWeights(fit);
  const markets = {};
  for (const market of MARKETS) {
    const config = { ...CURRENT, minutesWeight: tuned.minutesWeight, rateWeight: tuned.rateWeights[market] };
    const tunedM3 = item => projectM3(item.inputs, market, config);
    const fitItems = fit[market];
    const y = base => fitItems.map(item => item.actual - base(item));
    const X = base => fitItems.map(item => correctionVector(item, market, base(item)));
    const make = (base, beta) => item => base(item) + dot(beta, correctionVector(item, market, base(item)));

    const currentBest = make(item => item.m3, leastSquares(X(item => item.m3), y(item => item.m3)));
    const tunedOls = make(tunedM3, leastSquares(X(tunedM3), y(tunedM3)));
    const tunedLad = make(tunedM3, leastAbsoluteDeviations(X(tunedM3), y(tunedM3)));
    const t = test[market];
    const m3 = item => item.m3;
    markets[market] = {
      fitCount: fitItems.length, testCount: t.length,
      weights: { minutesWeight: tuned.minutesWeight, rateWeight: tuned.rateWeights[market] },
      testMae: {
        M3: mae(t, m3), 'M3 tuned': mae(t, tunedM3), 'current best': mae(t, currentBest),
        'tuned + correction (mean fit)': mae(t, tunedOls), 'tuned + correction (median fit)': mae(t, tunedLad)
      },
      tunedVsM3: compare(t, market, tunedM3, m3),
      meanFitVsCurrentBest: compare(t, market, tunedOls, currentBest),
      medianFitVsMeanFit: compare(t, market, tunedLad, tunedOls),
      medianFitVsCurrentBest: compare(t, market, tunedLad, currentBest),
      medianFitVsM3: compare(t, market, tunedLad, m3)
    };
  }
  return {
    schemaVersion: 1, kind: 'model_tuning_study', pointInTimeVerified: false,
    fitSeason, testSeason, holdoutSeason: backtest.holdoutSeason,
    currentWeights: CURRENT, tunedMinutesWeight: tuned.minutesWeight, reproductionError,
    markets
  };
}

export function formatTuningStudy(study) {
  const s = year => `${year - 1}-${String(year).slice(2)}`;
  const f = value => value.toFixed(3);
  const d = p => p.ci95 ? `${p.maeDelta > 0 ? '+' : ''}${f(p.maeDelta)} [${f(p.ci95[0])}, ${f(p.ci95[1])}]` : '—';
  const lines = [
    `Model tuning study: chosen on ${s(study.fitSeason)}, judged on ${s(study.testSeason)}. Not point-in-time verified.`,
    `M3 weights today: minutes ${study.currentWeights.minutesWeight}, rate ${study.currentWeights.rateWeight}. Tuned minutes weight: ${study.tunedMinutesWeight}.`,
    '',
    'Market | Tuned rate weight | MAE M3 | M3 tuned | Current best | Tuned + mean fit | Tuned + median fit',
    '--- | ---: | ---: | ---: | ---: | ---: | ---:'
  ];
  for (const market of MARKETS) {
    const m = study.markets[market];
    const e = m.testMae;
    lines.push([market, m.weights.rateWeight, f(e.M3), f(e['M3 tuned']), f(e['current best']),
      f(e['tuned + correction (mean fit)']), f(e['tuned + correction (median fit)'])].join(' | '));
  }
  lines.push('', 'Paired changes on the test season [95% CI, clustered by player]. Negative = better:', '',
    'Market | Tuned M3 vs M3 | Median fit vs mean fit | Median fit vs current best | Median fit vs M3',
    '--- | --- | --- | --- | ---');
  for (const market of MARKETS) {
    const m = study.markets[market];
    lines.push([market, d(m.tunedVsM3), d(m.medianFitVsMeanFit), d(m.medianFitVsCurrentBest), d(m.medianFitVsM3)].join(' | '));
  }
  lines.push('', '"Current best" = M3 + absences + opponent with the mean fit (context feature study).');
  return lines.join('\n');
}

export function run(argv, { log = console.log } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    db: { type: 'string', default: 'data/history.sqlite' },
    fit: { type: 'string', default: '2023-24' },
    test: { type: 'string', default: '2024-25' },
    out: { type: 'string', default: 'data/backtests' },
    'final-test': { type: 'boolean', default: false }
  } });
  const fitSeason = seasonEndingYear(values.fit);
  const testSeason = seasonEndingYear(values.test);
  if (!fitSeason || !testSeason || testSeason <= fitSeason) throw new Error('Use --fit 2023-24 --test 2024-25 (test after fit).');
  const store = openBoxScoreStore(values.db);
  try {
    const latest = store.db.prepare(`SELECT MAX(season_start_year) + 1 AS s FROM game WHERE season_type = 'Regular Season'`).get().s;
    if (testSeason > latest) throw new Error('The test season is not in the store.');
    if (testSeason === latest && !values['final-test']) {
      throw new Error('The newest stored season is the holdout. Use --final-test only for the one final check (docs/final-holdout-protocol.md).');
    }
    const study = tuningStudy(store, { fitSeason, testSeason });
    mkdirSync(values.out, { recursive: true });
    const file = join(values.out, `tuning-study-${values['final-test'] ? 'FINAL-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(study, null, 2));
    const table = formatTuningStudy(study);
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
