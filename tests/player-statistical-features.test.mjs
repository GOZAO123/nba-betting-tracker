import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { buildPlayerStatisticalFeatures as build } from '../player-statistical-features.mjs';

const day = 86400000;
const epoch = Date.UTC(2026, 9, 1);
const time = index => epoch + index * day;
const row = (index, overrides = {}) => ({
  id: 'event-' + index, athleteId: 'player-1', teamId: 'team-1',
  season: 2027, date: time(index), completedAt: time(index) + 3 * 3600000,
  completed: true, played: true, venue: 'home', opponentId: 'team-2',
  stats: { PTS: index, REB: 2, AST: 3, '3PT': 1, MIN: 20 },
  ...overrides
});
const options = appearances => ({ appearances, cutoff: time(30), athleteId: 'player-1', season: 2027 });
const profile = (appearances, overrides) => build({ ...options(appearances), ...overrides });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, String(actual));

test('sorts unsorted input and selects last 5/10/20 appearances before market filtering', () => {
  const games = Array.from({ length: 22 }, (_, index) => row(index + 1));
  games[21].stats.PTS = null;
  const { windows, appearances } = profile(games.reverse());
  assert.deepEqual(appearances.map(game => game.date), Array.from({ length: 22 }, (_, i) => time(i + 1)));
  for (const n of [5, 10, 20]) {
    const window = windows['last' + n];
    assert.deepEqual(window.eventIds, Array.from({ length: n }, (_, i) => 'event-' + (23 - n + i)));
    assert.equal(window.requestedSampleSize, n);
    assert.equal(window.appearanceCount, n);
    assert.equal(window.markets.PTS.validSampleSize, n - 1);
    assert.equal(window.markets.PTS.completeness, 'partial');
    assert.equal(window.markets.REB.completeness, 'complete');
  }
});

test('excludes starts and completion evidence at or after the cutoff', () => {
  const result = profile([
    row(3), row(2), row(1), row(4, { completedAt: time(6) }),
    row(0, { completedAt: time(2) - 1 })
  ], { cutoff: time(2) });
  assert.deepEqual(result.windows.last5.eventIds, ['event-0', 'event-1']);
  assert.equal(result.dataQuality.atOrAfterCutoff, 3);
  assert.equal(profile([row(1, { completedAt: time(2) })], { cutoff: time(2) }).appearances.length, 0);
  assert.equal(profile([row(1, { completedAt: time(3) })], { cutoff: time(2) }).appearances.length, 0);
});

test('season-to-date uses explicit season and reports available history only', () => {
  const result = profile([row(1, { season: 2026 }), row(2, { season: undefined }), row(3)]);
  assert.deepEqual(result.windows.seasonToDate.eventIds, ['event-3']);
  assert.equal(result.windows.seasonToDate.requestedSampleSize, null);
  assert.equal(result.seasonHistoryCoverage, 'available_only');
  assert.equal(result.dataQuality.missing.season, 1);
  assert.equal(result.dataQuality.outOfSeasonAppearances, 1);
  assert.equal(result.windows.last5.appearanceCount, 3);
});

test('computes all eight markets, sample dispersion and line pushes', () => {
  const { markets, minutes } = profile([
    row(1, { stats: { PTS: 2, REB: 4, AST: 0, '3PT': 0, MIN: 10 } }),
    row(2, { stats: { PTS: 4, REB: 2, AST: 0, '3PT': 1, MIN: 30 } }),
    row(3, { stats: { PTS: 6, REB: 0, AST: 0, '3PT': 2, MIN: 20 } })
  ], { lines: { PTS: 4, '3PT': 0.5 } }).windows.last5;
  assert.deepEqual(Object.values(markets).map(market => market.mean), [4, 2, 0, 1, 6, 4, 2, 6]);
  assert.equal(markets.PTS.median, 4);
  assert.equal(markets.PTS.sampleVariance, 4);
  assert.equal(markets.PTS.sampleStandardDeviation, 2);
  assert.equal(markets.PTS.coefficientOfVariation, 0.5);
  assert.equal(markets.PTS.min, 2);
  assert.equal(markets.PTS.max, 6);
  assert.equal(markets.AST.coefficientOfVariation, null);
  assert.equal(markets.PR.sampleVariance, 0);
  assert.equal(markets.PRA.sampleVariance, 0);
  assert.equal(minutes.mean, 20);
  assert.equal(minutes.median, 20);
  assert.equal(minutes.sampleVariance, 100);
  assert.equal(minutes.totalValidMinutes, 60);
  assert.deepEqual(markets.PTS.lineAnalysis, {
    line: 4, over: 1, under: 1, push: 1, validSampleSize: 3,
    historicalFrequencies: { over: 1 / 3, under: 1 / 3, push: 1 / 3 }
  });
  assert.deepEqual(markets['3PT'].lineAnalysis.historicalFrequencies, { over: 2 / 3, under: 1 / 3, push: 0 });
});

test('preserves partial windows and represents empty or undefined statistics with null', () => {
  const empty = profile([], { lines: { PTS: 5 } });
  const result = empty.windows.last5.markets.PTS;
  assert.equal(empty.dataQuality.shortfalls.last5, 5);
  assert.equal(empty.windows.last5.appearanceTargetMet, false);
  assert.equal(result.completeness, 'empty');
  assert.equal(result.mean, null);
  assert.equal(result.median, null);
  assert.equal(result.min, null);
  assert.equal(result.sampleVariance, null);
  assert.equal(result.productionRate.perMinute, null);
  assert.equal(result.lineAnalysis.historicalFrequencies.over, null);
  const single = profile([row(1)]).windows.last5.markets.PTS;
  assert.equal(single.completeness, 'partial');
  assert.equal(single.sampleStandardDeviation, null);
});

test('minutes-weighted rates use only matching valid market and minute samples', () => {
  const result = profile([
    row(1, { stats: { PTS: 10, MIN: 10 } }),
    row(2, { stats: { PTS: 12, MIN: 30 } }),
    row(3, { stats: { PTS: 100 } }),
    row(4, { stats: { MIN: 22 } }),
    row(5, { stats: { PTS: 6, MIN: 0 } }),
    row(6, { stats: { PTS: 6, MIN: Infinity } }),
    row(7, { stats: { PTS: 6, MIN: '12:00' } })
  ]);
  const { minutes, markets } = result.windows.last10;
  assert.equal(minutes.totalValidMinutes, 62);
  assert.equal(markets.PTS.validSampleSize, 6);
  assert.deepEqual(markets.PTS.productionRate, {
    sampleSize: 2, totalMatchingMinutes: 40, totalProduction: 22,
    perMinute: 0.55, per36Minutes: 0.55 * 36
  });
  assert.equal(result.dataQuality.missing.minutes, 4);
  assert.equal(result.dataQuality.invalidMinutesValues, 3);
});

test('trends compare the last five against up to fifteen disjoint earlier games', () => {
  const games = Array.from({ length: 21 }, (_, i) => row(i + 1, {
    stats: i === 0 ? { MIN: 50, PTS: 90 } : i < 16 ? { MIN: 10, PTS: 10 } : { MIN: 30, PTS: 12 }
  }));
  const { trends } = profile(games);
  assert.equal(trends.recentAppearances, 5);
  assert.equal(trends.baselineAppearances, 15);
  assert.deepEqual(trends.minutes, {
    recentSampleSize: 5, baselineSampleSize: 15, recentValue: 30, baselineValue: 10, delta: 20
  });
  close(trends.productionPer36.PTS.delta, -21.6);
  assert.equal(trends.productionPer36.REB.delta, null);
  assert.equal(profile(games.slice(0, 5)).trends.minutes.delta, null);
});

test('recomputes combined markets and rejects missing, fractional or unsafe component counts', () => {
  const result = profile([row(1, { stats: { PTS: 9, REB: 1.5, AST: 2, '3PT': -1, PR: 99, PA: 99 } }),
    row(2, { stats: { PTS: Number.MAX_SAFE_INTEGER, AST: 1 } })]);
  const { markets } = result.windows.last5;
  assert.equal(markets.PR.mean, null);
  assert.equal(markets.PA.mean, 11);
  assert.equal(markets.PRA.validSampleSize, 0);
  assert.equal(markets['3PT'].validSampleSize, 0);
  assert.equal(result.dataQuality.invalidStatisticValues, 3);
});

test('deduplicates equivalent rows and quarantines eligible conflicting events', () => {
  const a = row(1);
  const b = row(2);
  const c = row(3);
  const result = profile([
    a, { ...a, stats: { ...a.stats, PRA: 999 } }, b, { ...b, venue: 'away' }, c, { ...c, played: false },
    { ...a, completedAt: time(31), stats: { PTS: 999 } }
  ]);
  assert.deepEqual(result.windows.last5.eventIds, ['event-1']);
  assert.equal(result.dataQuality.duplicateRows, 3);
  assert.equal(result.dataQuality.conflictingEvents, 2);
});

test('rejects invalid rows, DNP, missing completion proof and exact identity mismatches', () => {
  const result = profile([
    null, row(1, { played: false }), row(2, { played: undefined }),
    row(3, { athleteId: 'Player-1' }), row(4, { teamId: 'team-3' }),
    row(5, { completed: undefined }), row(6, { completedAt: undefined }),
    row(7, { completedAt: time(6) }), row(8, { stats: [] }), row(9)
  ], { teamId: 'team-1' });
  assert.deepEqual(result.windows.last5.eventIds, ['event-9']);
  assert.equal(result.dataQuality.invalidRecords, 3);
  assert.equal(result.dataQuality.didNotPlay, 1);
  assert.equal(result.dataQuality.identityMismatches, 2);
  assert.equal(result.dataQuality.unverifiedCompletion, 3);
  assert.equal(profile([row(4, { teamId: 'team-3' })]).appearances.length, 1);
});

test('season venue and opponent splits expose sample counts and unknown context', () => {
  const result = profile([
    row(1), row(2, { venue: 'away' }), row(3, { venue: 'neutral', opponentId: 'team-3' }),
    row(4, { venue: null, opponentId: null }), row(5, { season: 2026 })
  ]);
  assert.equal(result.context.venueMissing, 1);
  assert.equal(result.context.opponentMissing, 1);
  assert.equal(result.context.byVenue.home.appearanceCount, 1);
  assert.equal(result.context.byVenue.away.markets.PTS.mean, 2);
  assert.equal(result.context.byVenue.neutral.markets.PTS.validSampleSize, 1);
  assert.equal(result.context.byOpponent['team-2'].appearanceCount, 2);
  assert.equal(result.context.byOpponent['team-3'].markets.PTS.mean, 3);
});

test('validates options and produces deterministic JSON without mutating frozen input', () => {
  assert.throws(() => build({ ...options([]), cutoff: undefined }), TypeError);
  assert.throws(() => profile([], { lines: { PTS: 0.25 } }), TypeError);
  assert.throws(() => profile([], { lines: { PTS: 5n } }), TypeError);
  assert.throws(() => profile([], { lines: { BLK: 1 } }), TypeError);
  const games = Object.freeze([row(2), row(1, { date: time(2), completedAt: time(2) + 3600000 })].map(game =>
    Object.freeze({ ...game, stats: Object.freeze(game.stats) })));
  const input = Object.freeze({ ...options(games), lines: Object.freeze({ PTS: 2 }) });
  const before = JSON.stringify(input);
  const result = build(input);
  assert.deepEqual(result.windows.last5.eventIds, ['event-1', 'event-2']);
  assert.deepEqual(result, profile([...games].reverse(), { lines: { PTS: 2 } }));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(JSON.stringify(input), before);
});

test('evaluates in an isolated JS context without network, filesystem, host imports or DOM', async () => {
  const url = new URL('../player-statistical-features.mjs', import.meta.url);
  const deny = () => { throw new Error('Unexpected host operation'); };
  const module = new SourceTextModule(readFileSync(url, 'utf8'), {
    context: createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny }),
    importModuleDynamically: deny
  });
  await module.link(deny);
  await module.evaluate();
  const result = module.namespace.buildPlayerStatisticalFeatures(options([row(1)]));
  assert.equal(result.windows.last5.markets.PTS.mean, 1);
});
