#!/usr/bin/env node
// Context features on top of M3 + teammate absences (NBA-16, step 2).
//
//   node history/feature-study.mjs [--db data/history.sqlite] [--fit 2023-24] [--test 2024-25]
//
// Fits each model on the fit season and compares them on the test season, adding one
// group at a time: absences -> +rest -> +opponent -> +pace -> +venue. Every step is
// compared with the step before it on the same player-games (95% interval clustered by
// player), so each group has to earn its place. The holdout season is never used.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';
import { runBacktest, MARKETS } from './backtest.mjs';
import { buildTeamContext, featureVector, FEATURE_NAMES } from './team-context.mjs';
import { buildGameContext, GROUPS } from './game-context.mjs';
import { leastSquares, dot, samples, mae, compare } from './absence-study.mjs';
import { seasonEndingYear } from './nba-stats-gamelog.mjs';

export const STEPS = ['absences', 'rest', 'opponent', 'pace', 'venue'];
// The model kept after this study: absences + opponent (rest, pace and venue did not help).
export const CHOSEN = ['opponent'];

function withGameContext(list, gameContext) {
  return list.map(item => {
    const gameId = item.row.target.eventId.slice('nba-game-'.length);
    const teamId = item.row.target.teamId.slice('nba-team-'.length);
    return { ...item, game: gameContext.get(`${gameId}:${teamId}`) };
  }).filter(item => item.game);
}

const vector = (item, market, groups) => [
  ...item.x,
  ...groups.flatMap(group => GROUPS[group].terms(item.game, market, item.forecast))
];

export function featureStudy(store, { fitSeason, testSeason }) {
  const backtest = runBacktest(store, { targetSeasons: [fitSeason, testSeason], keepRows: true });
  const teamContext = buildTeamContext(store);
  const gameContext = buildGameContext(store);
  const markets = {};
  for (const market of MARKETS) {
    const fit = withGameContext(samples(backtest.rows, teamContext, market, fitSeason), gameContext);
    const test = withGameContext(samples(backtest.rows, teamContext, market, testSeason), gameContext);
    const y = fit.map(item => item.actual - item.forecast);
    const steps = [];
    let previous = item => item.forecast;
    STEPS.forEach((step, index) => {
      const groups = STEPS.slice(1, index + 1);
      const coefficients = leastSquares(fit.map(item => vector(item, market, groups)), y);
      const model = item => item.forecast + dot(coefficients, vector(item, market, groups));
      steps.push({
        step,
        names: [...FEATURE_NAMES, ...groups.flatMap(group => GROUPS[group].names)],
        coefficients,
        testMae: mae(test, model),
        vsPrevious: compare(test, market, model, previous)
      });
      previous = model;
    });
    const fitModel = groups => {
      const coefficients = leastSquares(fit.map(item => vector(item, market, groups)), y);
      return { coefficients, predict: item => item.forecast + dot(coefficients, vector(item, market, groups)) };
    };
    const absencesOnly = fitModel([]);
    const chosen = fitModel(CHOSEN);
    const m3 = item => item.forecast;
    markets[market] = {
      fitCount: fit.length, testCount: test.length,
      m3TestMae: mae(test, m3),
      steps,
      chosen: {
        groups: ['absences', ...CHOSEN],
        names: [...FEATURE_NAMES, ...CHOSEN.flatMap(group => GROUPS[group].names)],
        coefficients: chosen.coefficients,
        testMae: mae(test, chosen.predict),
        vsAbsencesOnly: compare(test, market, chosen.predict, absencesOnly.predict),
        vsM3: compare(test, market, chosen.predict, m3)
      }
    };
  }
  return {
    schemaVersion: 1, kind: 'context_feature_study', pointInTimeVerified: false,
    note: 'Absences come from the game box score (lineup known). Rest, opponent and pace use only earlier games.',
    fitSeason, testSeason, holdoutSeason: backtest.holdoutSeason, steps: STEPS, markets
  };
}

export function formatFeatureStudy(study) {
  const s = year => `${year - 1}-${String(year).slice(2)}`;
  const f = value => value.toFixed(3);
  const d = p => p.ci95 ? `${p.maeDelta > 0 ? '+' : ''}${f(p.maeDelta)} [${f(p.ci95[0])}, ${f(p.ci95[1])}]` : '—';
  const lines = [
    `Context feature study: fit on ${s(study.fitSeason)}, tested on ${s(study.testSeason)}. Not point-in-time verified.`,
    '',
    'MAE on the test season after each step (each step includes all earlier ones):',
    '',
    `Market | M3 | ${STEPS.map(step => step === 'absences' ? '+absences' : '+' + step).join(' | ')}`,
    `--- | ---:${' | ---:'.repeat(STEPS.length)}`
  ];
  for (const market of MARKETS) {
    const m = study.markets[market];
    lines.push([market, f(m.m3TestMae), ...m.steps.map(step => f(step.testMae))].join(' | '));
  }
  lines.push('', 'Change from the previous step [95% CI, clustered by player]. Negative = the new group helps:', '',
    `Market | ${STEPS.map(step => step === 'absences' ? 'absences vs M3' : step + ' vs previous').join(' | ')}`,
    `---${' | ---'.repeat(STEPS.length)}`);
  for (const market of MARKETS) {
    lines.push([market, ...study.markets[market].steps.map(step => d(step.vsPrevious))].join(' | '));
  }
  lines.push('', `Chosen model: M3 + absences + ${CHOSEN.join(' + ')}:`, '',
    'Market | MAE M3 | MAE chosen | Chosen vs M3 [95% CI] | Relative | Chosen vs absences only [95% CI]',
    '--- | ---: | ---: | --- | ---: | ---');
  for (const market of MARKETS) {
    const m = study.markets[market];
    const c = m.chosen;
    lines.push([market, f(m.m3TestMae), f(c.testMae), d(c.vsM3),
      (100 * c.vsM3.maeDelta / m.m3TestMae).toFixed(1) + '%', d(c.vsAbsencesOnly)].join(' | '));
  }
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
    const study = featureStudy(store, { fitSeason, testSeason });
    mkdirSync(values.out, { recursive: true });
    const file = join(values.out, `feature-study-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(study, null, 2));
    const table = formatFeatureStudy(study);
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
