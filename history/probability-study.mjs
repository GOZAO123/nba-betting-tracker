#!/usr/bin/env node
// Over/under probabilities for the best model (NBA-17).
//
//   node history/probability-study.mjs [--db data/history.sqlite] [--fit 2023-24] [--test 2024-25]
//
// Starting from the best point model (tuned M3 + absences + opponent; median and mean
// fits), compare ways of turning a forecast into P(over a half-point line):
//   poisson     Poisson around the mean forecast (what market-probabilities.mjs P2 does)
//   normal      rounded normal around the median forecast, variance = a x forecast (a fitted)
//   negbin      negative binomial around the mean forecast, size fitted per market
//   empirical   how actual / median forecast was spread on the fit season, by forecast size
// Lines: the half-point nearest the median forecast (where a bookmaker's line would sit),
// plus 1 and 2 steps either side. No real bookmaker lines are used.
// Everything is fitted on the fit season and scored once on the test season.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';
import { runBacktest, MARKETS } from './backtest.mjs';
import { buildTeamContext } from './team-context.mjs';
import { buildGameContext } from './game-context.mjs';
import { leastSquares, dot } from './absence-study.mjs';
import { projectM3, leastAbsoluteDeviations, itemsFor, correctionVector, tuneWeights, CURRENT } from './tuning-study.mjs';
import { roundedNormalProbabilities, poissonProbabilities } from '../market-count-distributions.mjs';
import { reliabilityBins } from '../probability-evaluation-metrics.mjs';
import { seasonEndingYear } from './nba-stats-gamelog.mjs';

// Line spacing per market for the off-centre lines.
export const STEP = { PTS: 2, REB: 1, AST: 1, '3PT': 1, PR: 2, PA: 2, RA: 1, PRA: 3 };
export const OFFSETS = [-2, -1, 0, 1, 2];
export const METHODS = ['poisson', 'normal', 'negbin', 'empirical'];
const BUCKETS = 10;

// Half-point line nearest the forecast, never below 0.5.
export const centreLine = forecast => Math.max(0.5, Math.floor(forecast) + 0.5);

// Negative binomial P(X > line) for a half-point line, mean mu, size r.
export function negativeBinomialOver(mu, r, line) {
  if (mu <= 0) return 0;
  const p = r / (r + mu);
  let pmf = Math.exp(r * Math.log(p));
  let cdf = pmf;
  for (let k = 0; k < Math.floor(line); k++) {
    pmf *= ((k + r) / (k + 1)) * (1 - p);
    cdf += pmf;
  }
  return Math.min(1, Math.max(0, 1 - cdf));
}

function negativeBinomialLogPmf(x, mu, r) {
  const lgamma = z => {          // Lanczos approximation
    const g = 7;
    const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
      -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
    z -= 1;
    let a = c[0];
    const t = z + g + 0.5;
    for (let i = 1; i < g + 2; i++) a += c[i] / (z + i);
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
  };
  return lgamma(x + r) - lgamma(r) - lgamma(x + 1) + r * Math.log(r / (r + mu)) + x * Math.log(mu / (r + mu));
}

// Maximum-likelihood size on a geometric grid.
export function fitNegativeBinomialSize(pairs) {
  let best = null;
  for (let i = 0; i <= 60; i++) {
    const r = 0.5 * Math.pow(1.15, i);    // 0.5 ... ~2200
    let ll = 0;
    for (const { mu, actual } of pairs) ll += negativeBinomialLogPmf(actual, Math.max(mu, 0.05), r);
    if (!best || ll > best.ll) best = { r, ll };
  }
  return best.r;
}

// Variance = a x forecast, fitted by matching squared misses around the median forecast.
export function fitNormalScale(pairs) {
  const num = pairs.reduce((sum, { m, actual }) => sum + (actual - m) ** 2, 0);
  const den = pairs.reduce((sum, { m }) => sum + Math.max(m, 0.25), 0);
  return num / den;
}

// Empirical: distribution of actual / median forecast in forecast-size buckets.
export function fitEmpirical(pairs) {
  const sorted = [...pairs].sort((a, b) => a.m - b.m);
  const size = Math.ceil(sorted.length / BUCKETS);
  const buckets = [];
  for (let i = 0; i < sorted.length; i += size) {
    const part = sorted.slice(i, i + size);
    buckets.push({ upper: part.at(-1).m, ratios: part.map(p => p.actual / Math.max(p.m, 0.25)).sort((a, b) => a - b) });
  }
  return buckets;
}

export function empiricalOver(buckets, m, line) {
  const bucket = buckets.find(b => m <= b.upper) ?? buckets.at(-1);
  const cut = line / Math.max(m, 0.25);
  // fraction of ratios strictly above the cut, with a small prior to avoid 0 and 1
  let lo = 0;
  let hi = bucket.ratios.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (bucket.ratios[mid] <= cut) lo = mid + 1; else hi = mid; }
  const above = bucket.ratios.length - lo;
  return (above + 0.5) / (bucket.ratios.length + 1);
}

export function probabilityStudy(store, { fitSeason, testSeason }) {
  const backtest = runBacktest(store, { targetSeasons: [fitSeason, testSeason], keepRows: true });
  const teamContext = buildTeamContext(store);
  const gameContext = buildGameContext(store);
  const fit = {};
  const test = {};
  for (const market of MARKETS) {
    fit[market] = itemsFor(backtest.rows, teamContext, gameContext, market, fitSeason);
    test[market] = itemsFor(backtest.rows, teamContext, gameContext, market, testSeason);
  }
  const tuned = tuneWeights(fit);
  const markets = {};
  for (const market of MARKETS) {
    const config = { ...CURRENT, minutesWeight: tuned.minutesWeight, rateWeight: tuned.rateWeights[market] };
    const base = item => projectM3(item.inputs, market, config);
    const X = fit[market].map(item => correctionVector(item, market, base(item)));
    const y = fit[market].map(item => item.actual - base(item));
    const medianBeta = leastAbsoluteDeviations(X, y);
    const meanBeta = leastSquares(X, y);
    const forecasts = item => {
      const b = base(item);
      const v = correctionVector(item, market, b);
      return { m: Math.max(0, b + dot(medianBeta, v)), mu: Math.max(0.05, b + dot(meanBeta, v)) };
    };
    const fitPairs = fit[market].map(item => ({ ...forecasts(item), actual: item.actual }));
    const params = {
      normalScale: fitNormalScale(fitPairs),
      negbinSize: fitNegativeBinomialSize(fitPairs),
      empirical: fitEmpirical(fitPairs)
    };
    const over = {
      poisson: (f, line) => poissonProbabilities(f.mu, line, 1e-300).over,
      normal: (f, line) => roundedNormalProbabilities(f.m, Math.sqrt(params.normalScale * Math.max(f.m, 0.25)), line).over,
      negbin: (f, line) => negativeBinomialOver(f.mu, params.negbinSize, line),
      empirical: (f, line) => empiricalOver(params.empirical, f.m, line)
    };

    const scores = Object.fromEntries(METHODS.map(method => [method, { byOffset: {}, observations: [], centre: [] }]));
    for (const item of test[market]) {
      const f = forecasts(item);
      const centre = centreLine(f.m);
      for (const offset of OFFSETS) {
        const line = centre + offset * STEP[market];
        if (line < 0.5) continue;
        const occurred = item.actual > line;
        for (const method of METHODS) {
          const probability = over[method](f, line);
          const s = scores[method];
          const bucket = (s.byOffset[offset] ??= { n: 0, brier: 0, logLoss: 0, predicted: 0, occurred: 0 });
          bucket.n++;
          bucket.brier += (probability - Number(occurred)) ** 2;
          bucket.logLoss += -Math.log(Math.min(1 - 1e-6, Math.max(1e-6, occurred ? probability : 1 - probability)));
          bucket.predicted += probability;
          bucket.occurred += Number(occurred);
          s.observations.push({ probability, occurred });
        }
      }
    }
    markets[market] = {
      fitCount: fit[market].length, testCount: test[market].length,
      parameters: { normalScale: params.normalScale, negbinSize: params.negbinSize, empiricalBuckets: params.empirical.length },
      methods: Object.fromEntries(METHODS.map(method => {
        const s = scores[method];
        const all = Object.values(s.byOffset).reduce((acc, b) => ({
          n: acc.n + b.n, brier: acc.brier + b.brier, logLoss: acc.logLoss + b.logLoss
        }), { n: 0, brier: 0, logLoss: 0 });
        const bins = reliabilityBins(s.observations);
        const calibrationError = bins.reduce((sum, bin) => sum + (bin.count ? bin.count * Math.abs(bin.forecastMinusObserved) : 0), 0) /
          s.observations.length;
        return [method, {
          brier: all.brier / all.n, logLoss: all.logLoss / all.n, calibrationError,
          byOffset: Object.fromEntries(Object.entries(s.byOffset).map(([offset, b]) => [offset, {
            n: b.n, brier: b.brier / b.n, logLoss: b.logLoss / b.n,
            averageProbability: b.predicted / b.n, observedFrequency: b.occurred / b.n
          }])),
          reliability: bins
        }];
      }))
    };
  }
  return {
    schemaVersion: 1, kind: 'over_under_probability_study', pointInTimeVerified: false,
    note: 'Synthetic half-point lines around the median forecast; no bookmaker lines.',
    fitSeason, testSeason, holdoutSeason: backtest.holdoutSeason, offsets: OFFSETS, step: STEP, methods: METHODS,
    markets
  };
}

export function formatProbabilityStudy(study) {
  const s = year => `${year - 1}-${String(year).slice(2)}`;
  const f = (value, digits = 4) => value.toFixed(digits);
  const lines = [
    `Over/under probability study: fitted on ${s(study.fitSeason)}, scored on ${s(study.testSeason)}. Synthetic half-point lines, no bookmaker lines.`,
    '',
    'Brier score over all lines (lower is better) and calibration error (average |predicted - observed| across reliability bins):',
    '',
    `Market | ${study.methods.map(m => `${m} Brier`).join(' | ')} | ${study.methods.map(m => `${m} calib.`).join(' | ')}`,
    `---${' | ---:'.repeat(study.methods.length * 2)}`
  ];
  for (const market of MARKETS) {
    const m = study.markets[market].methods;
    lines.push([market, ...study.methods.map(x => f(m[x].brier)), ...study.methods.map(x => f(m[x].calibrationError, 3))].join(' | '));
  }
  lines.push('', 'At the centre line (nearest the forecast): average predicted P(over) vs how often it went over:', '',
    `Market | Observed | ${study.methods.join(' | ')}`, `---${' | ---:'.repeat(study.methods.length + 1)}`);
  for (const market of MARKETS) {
    const m = study.markets[market].methods;
    lines.push([market, f(m[study.methods[0]].byOffset[0].observedFrequency, 3),
      ...study.methods.map(x => f(m[x].byOffset[0].averageProbability, 3))].join(' | '));
  }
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
    const study = probabilityStudy(store, { fitSeason, testSeason });
    mkdirSync(values.out, { recursive: true });
    const file = join(values.out, `probability-study-${values['final-test'] ? 'FINAL-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(study, null, 2));
    const table = formatProbabilityStudy(study);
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
