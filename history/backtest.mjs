#!/usr/bin/env node
// Retrospective backtest (NBA-14): run the existing chronological evaluator
// (chronological-evaluation.mjs: M0 last-20 mean, M1 last-5 mean, M2 minutes-aware
// mean, M3 projection engine) over every played player-game in the target seasons,
// using only games from earlier dates.
//
//   node history/backtest.mjs --target-season 2023-24 --target-season 2024-25
//   node history/backtest.mjs --target-season 2025-26 --final-test   (holdout, run once at the end)
//
// The newest stored regular season is the holdout. It is refused unless --final-test is given.
//
// Timing (retrospective, agreed 8 Dec 2026): NBA.com gives a date, not times. For a game
// on US date D we use start D 17:00 UTC, completion D+1 09:00 UTC and forecast cutoff
// D 16:00 UTC, so the previous night's game counts and same-day games don't. The
// evaluator reports this run as retrospective_chronological, not point-in-time.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { evaluatePlayerProjections } from '../chronological-evaluation.mjs';
import { summarizeMarket } from '../chronological-evaluation-metrics.mjs';
import { openBoxScoreStore } from './box-score-store.mjs';
import { athleteKey, teamKey, gameKey } from './feature-export.mjs';
import { seasonEndingYear } from './nba-stats-gamelog.mjs';

const HOUR = 3600000;
export const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
export const MODELS = ['M0', 'M1', 'M2', 'M3'];
export const THRESHOLDS = { minPairs: 200, minGroupPairs: 20, minPlayers: 30, minTeams: 20 };

const day = gameDate => Date.parse(gameDate + 'T00:00:00Z');
export const timesFor = gameDate => ({
  cutoff: day(gameDate) + 16 * HOUR, startAt: day(gameDate) + 17 * HOUR, finalAt: day(gameDate) + 33 * HOUR
});

// A stored box score in the evaluator's evidence format.
export function evidenceRow(row) {
  const { startAt, finalAt } = timesFor(row.game_date);
  const teamId = teamKey(row.team_id);
  const opponentId = teamKey(row.opponent_team_id);
  const homeTeamId = row.venue === 'home' ? teamId : row.venue === 'away' ? opponentId : null;
  const stats = { PTS: row.pts, REB: row.reb, AST: row.ast, '3PT': row.fg3m, MIN: row.minutes };
  const marketZero = stats.PTS === 0 && stats.REB === 0 && stats.AST === 0 && stats['3PT'] === 0;
  const dnp = row.minutes === 0 && marketZero;
  return {
    event: {
      id: gameKey(row.game_id), startAt, finalAt, season: row.season_start_year + 1, phase: 'regular',
      status: 'final', teamIds: [teamId, opponentId], ...(homeTeamId ? { homeTeamId } : { neutral: true })
    },
    result: {
      eventId: gameKey(row.game_id), athleteId: athleteKey(row.player_id), teamId, status: 'final',
      participation: dnp ? 'dnp' : 'played',
      stats: dnp ? null : { ...stats, MIN: row.minutes > 0 ? row.minutes : null }
    },
    // No availableAt: we only know when the file was downloaded (after every cutoff),
    // not when each box score first became public.
    observation: { kind: 'retrospective_download' }
  };
}

function protocolFor(seasons, targets) {
  const starts = targets.map(target => target.startAt);
  return {
    schemaVersion: 1, modelSet: 'point-v1', evidenceMode: 'retrospective_chronological',
    datasetKind: 'historical', cutoffPolicy: 'explicit_pre_start', outcomePolicy: 'verified_final_played_v1',
    phase: 'regular', seasons, markets: MARKETS,
    period: { from: Math.min(...starts), until: Math.max(...starts) + 1 }, targets, thresholds: THRESHOLDS
  };
}

// Keep what the metrics need; drop per-target training copies. `m3Inputs` keeps the
// recent and preceding minutes and per-minute rates M3 blends, so its weights can be
// re-tuned without re-running the whole pipeline (see tuning-study.mjs).
const slim = row => ({
  target: row.target,
  actuals: row.actuals,
  forecasts: Object.fromEntries(MARKETS.map(market => [market, Object.fromEntries(MODELS.map(model => [
    model, { value: row.forecasts[market][model].value, reasons: row.forecasts[market][model].reasons }
  ]))])),
  m3Inputs: {
    minutesRecent: row.challenger.minutes.recent.value,
    minutesPreceding: row.challenger.minutes.preceding.value,
    rates: Object.fromEntries(MARKETS.map(market => [market, {
      recent: row.challenger.markets[market].recentProductionPerMinute.value,
      preceding: row.challenger.markets[market].precedingProductionPerMinute.value
    }]))
  }
});

function stripPairs(summary) {
  for (const comparison of Object.values(summary.challengerComparisons)) {
    delete comparison.pairs;
    for (const balanced of [comparison.playerBalanced, comparison.teamBalanced]) delete balanced.groups;
  }
  return summary;
}

// Paired comparison of M3 with a baseline on the same player-games, with a standard
// error clustered by player (one player's games are not independent).
export function pairedWithUncertainty(rows, market, baseline) {
  const clusters = new Map();
  let n = 0;
  let total = 0;
  for (const row of rows) {
    const actual = row.actuals[market];
    const m3 = row.forecasts[market].M3.value;
    const base = row.forecasts[market][baseline].value;
    if (actual.status !== 'eligible' || m3 === null || base === null) continue;
    const delta = Math.abs(m3 - actual.value) - Math.abs(base - actual.value);
    const cluster = clusters.get(row.target.athleteId) ?? { sum: 0, count: 0 };
    cluster.sum += delta;
    cluster.count++;
    clusters.set(row.target.athleteId, cluster);
    n++;
    total += delta;
  }
  const players = clusters.size;
  if (n === 0 || players < 2) return { pairedCount: n, players, maeDelta: n ? total / n : null, standardError: null, ci95: null };
  const mean = total / n;
  let squares = 0;
  for (const { sum, count } of clusters.values()) squares += (sum - count * mean) ** 2;
  const standardError = Math.sqrt((players / (players - 1)) * squares) / n;
  return {
    pairedCount: n, players, maeDelta: mean, standardError,
    ci95: [mean - 1.96 * standardError, mean + 1.96 * standardError]
  };
}

export function runBacktest(store, { targetSeasons, onProgress = () => {}, keepRows = false }) {
  const latest = store.db.prepare(`SELECT MAX(season_start_year) AS s FROM game WHERE season_type = 'Regular Season'`).get().s;
  const historySeasons = store.db.prepare(`SELECT DISTINCT season_start_year + 1 AS s FROM game
      WHERE season_type = 'Regular Season' AND season_start_year + 1 <= ? ORDER BY 1`)
    .all(Math.max(...targetSeasons)).map(row => row.s);
  const players = store.db.prepare(`SELECT DISTINCT pg.player_id AS id FROM player_game pg JOIN game g USING(game_id)
      WHERE g.season_type = 'Regular Season' AND g.season_start_year + 1 IN (${targetSeasons.map(() => '?').join(',')})
      ORDER BY 1`).all(...targetSeasons).map(row => row.id);
  const rowsFor = store.db.prepare(`SELECT pg.*, g.game_date, g.season_start_year FROM player_game pg
      JOIN game g USING(game_id) WHERE pg.player_id = ? AND g.season_type = 'Regular Season'
      AND g.season_start_year + 1 <= ? ORDER BY g.game_date, pg.game_id`);

  const started = Date.now();
  const rows = [];
  let skippedDnpTargets = 0;
  players.forEach((playerId, index) => {
    const history = rowsFor.all(playerId, Math.max(...targetSeasons)).map(row => ({ ...row }));
    const evidence = history.map(evidenceRow);
    const targets = [];
    const outcomes = [];
    history.forEach((row, i) => {
      if (!targetSeasons.includes(row.season_start_year + 1)) return;
      if (evidence[i].result.participation !== 'played') { skippedDnpTargets++; return; }
      const { cutoff, startAt } = timesFor(row.game_date);
      const target = { athleteId: athleteKey(playerId), eventId: gameKey(row.game_id), teamId: teamKey(row.team_id),
        season: row.season_start_year + 1, startAt, cutoff };
      targets.push(target);
      outcomes.push({ athleteId: target.athleteId, eventId: target.eventId, evidence: [evidence[i]] });
    });
    if (targets.length) {
      const result = evaluatePlayerProjections({
        protocol: protocolFor(historySeasons, targets),
        historyByAthlete: { [athleteKey(playerId)]: evidence }, outcomes
      });
      for (const row of result.targets) rows.push(slim(row));
    }
    onProgress(index + 1, players.length);
  });

  const metrics = Object.fromEntries(MARKETS.map(market => {
    const summary = stripPairs(summarizeMarket(
      rows.map(row => ({ target: row.target, actual: row.actuals[market], forecasts: row.forecasts[market] })),
      MODELS, THRESHOLDS));
    for (const baseline of ['M0', 'M1', 'M2']) {
      summary.challengerComparisons[baseline].playerClustered = pairedWithUncertainty(rows, market, baseline);
    }
    return [market, summary];
  }));
  return {
    schemaVersion: 1,
    kind: 'retrospective_chronological_backtest',
    pointInTimeVerified: false,
    interpretation: 'descriptive_historical_evaluation',
    timingRule: 'game on US date D: start D 17:00 UTC, final D+1 09:00 UTC, cutoff D 16:00 UTC',
    targetSeasons, historySeasons, holdoutSeason: latest + 1,
    players: players.length, targets: rows.length, skippedDnpTargets,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    thresholds: THRESHOLDS,
    metrics,
    ...(keepRows ? { rows } : {})
  };
}

// A short table: MAE per market and model, and M3's MAE change against each baseline.
export function formatReport(report) {
  const f = value => value == null ? '—' : value.toFixed(2);
  const lines = [
    `Retrospective backtest, target seasons ${report.targetSeasons.map(s => `${s - 1}-${String(s).slice(2)}`).join(', ')}`,
    `${report.targets} player-games, ${report.players} players, ${report.seconds}s. Not point-in-time verified.`,
    '',
    'Market | MAE M0 (last 20) | M1 (last 5) | M2 (minutes-aware) | M3 (projection) | M3 coverage | M3 vs M0 | M3 vs M1 | M3 vs M2',
    '--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:'
  ];
  const d = value => (value > 0 ? '+' : '') + value.toFixed(3);
  const delta = p => p.maeDelta == null ? '—' : p.ci95 ? `${d(p.maeDelta)} [${d(p.ci95[0])}, ${d(p.ci95[1])}]` : d(p.maeDelta);
  for (const market of MARKETS) {
    const { models, challengerComparisons: c } = report.metrics[market];
    lines.push([market, ...MODELS.map(model => f(models[model].mae)),
      models.M3.eligibleOutcomeCoverage == null ? '—' : (100 * models.M3.eligibleOutcomeCoverage).toFixed(0) + '%',
      ...['M0', 'M1', 'M2'].map(base => delta(c[base].playerClustered))].join(' | '));
  }
  lines.push('', 'MAE columns use each model\'s own forecasts, so the player-games differ: M0 needs 20 earlier games, M1 5, M2 12.',
    '"M3 vs" columns: M3 MAE minus baseline MAE on the same player-games, with a 95% interval clustered by player.',
    'Negative means M3 is closer. An interval that crosses 0 means no clear difference.');
  return lines.join('\n');
}

export function run(argv, { log = console.log } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    db: { type: 'string', default: 'data/history.sqlite' },
    'target-season': { type: 'string', multiple: true, default: [] },
    'final-test': { type: 'boolean', default: false },
    out: { type: 'string', default: 'data/backtests' }
  } });
  const targetSeasons = values['target-season'].map(label => {
    const year = seasonEndingYear(label);
    if (!year) throw new Error(`Season must look like 2024-25, got ${label}.`);
    return year;
  });
  if (!targetSeasons.length) throw new Error('Give at least one --target-season.');
  const store = openBoxScoreStore(values.db);
  try {
    const latest = store.db.prepare(`SELECT MAX(season_start_year) + 1 AS s FROM game WHERE season_type = 'Regular Season'`).get().s;
    if (targetSeasons.includes(latest) && !values['final-test']) {
      throw new Error(`${latest - 1}-${String(latest).slice(2)} is the holdout season. Use --final-test only for the final check.`);
    }
    const report = runBacktest(store, { targetSeasons });
    report.finalTest = values['final-test'];
    mkdirSync(values.out, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(values.out, `backtest-${values['final-test'] ? 'FINAL-' : ''}${stamp}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2));
    const table = formatReport(report);
    writeFileSync(file.replace(/\.json$/, '.md'), table + '\n');
    log(table + `\n\nFull report: ${file}`);
    return report;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { run(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
