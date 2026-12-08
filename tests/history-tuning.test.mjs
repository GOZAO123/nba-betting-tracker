import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { MARKETS } from '../history/backtest.mjs';
import { projectM3, leastAbsoluteDeviations, tuneWeights, tuningStudy, formatTuningStudy, CURRENT }
  from '../history/tuning-study.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

const inputs = (mr, mp, rr, rp) => ({
  minutesRecent: mr, minutesPreceding: mp,
  rates: Object.fromEntries(MARKETS.map(market => [market, { recent: rr, preceding: rp }]))
});

test('projectM3 applies the blend and both clamps like player-projection.mjs', () => {
  // minutes: 30 + 0.35 * (40 - 30) = 33.5, within [24, 36]; rate 0.5 + 0.25 * (0.7 - 0.5) = 0.55
  assert.ok(Math.abs(projectM3(inputs(40, 30, 0.7, 0.5), 'PTS', CURRENT) - 33.5 * 0.55) < 1e-12);
  // blended minutes 20 + 0.35 * 40 = 34 are capped at 1.2 * 20 = 24
  assert.ok(Math.abs(projectM3(inputs(60, 20, 0.5, 0.5), 'PTS', CURRENT) - 24 * 0.5) < 1e-12);
  // never above 48 minutes
  assert.ok(Math.abs(projectM3(inputs(60, 45, 1, 1), 'PTS', { ...CURRENT, minutesWeight: 1 }) - 48) < 1e-12);
  assert.equal(projectM3(inputs(null, 30, 0.5, 0.5), 'PTS', CURRENT), null);
});

test('the current configuration in player-projection.mjs is the one projectM3 reproduces', () => {
  const profile = { schemaVersion: 1, windows: { last5: { eventIds: [] }, last20: { eventIds: [], markets: {} } },
    trends: { recentAppearances: 5, baselineAppearances: 15, productionPer36: {},
      minutes: { recentValue: 34, baselineValue: 30, recentSampleSize: 5, baselineSampleSize: 15 } },
    dataQuality: {} };
  for (const market of MARKETS) {
    profile.windows.last20.markets[market] = { validSampleSize: 20, mean: 1, sampleVariance: 1, sampleStandardDeviation: 1 };
    profile.trends.productionPer36[market] = { recentValue: 24, baselineValue: 18, recentSampleSize: 5, baselineSampleSize: 15 };
  }
  const projection = projectPlayerMarkets(profile);
  assert.equal(projection.configuration.recentMinutesWeight, CURRENT.minutesWeight);
  assert.equal(projection.configuration.recentRateWeight, CURRENT.rateWeight);
  const expected = projectM3(inputs(34, 30, 24 / 36, 18 / 36), 'PTS', CURRENT);
  assert.ok(Math.abs(projection.markets.PTS.projection - expected) < 1e-9);
});

test('least absolute deviations fits the median, not the mean', () => {
  // y = 10 for 80% of rows and 40 for 20%: mean 16, median 10.
  const X = Array.from({ length: 100 }, () => [1]);
  const y = Array.from({ length: 100 }, (_, i) => (i < 80 ? 10 : 40));
  const [median] = leastAbsoluteDeviations(X, y);
  assert.ok(Math.abs(median - 10) < 0.1, `got ${median}`);
});

test('the weight search recovers weights that generated the data', () => {
  const truth = { ...CURRENT, minutesWeight: 0.6, rateWeight: 0.4 };
  const fitByMarket = {};
  for (const market of MARKETS) {
    fitByMarket[market] = Array.from({ length: 200 }, (_, i) => {
      const item = { inputs: inputs(20 + (i % 17), 22 + (i % 5), 0.3 + (i % 7) / 20, 0.4 + (i % 3) / 20) };
      item.actual = projectM3(item.inputs, market, truth);
      item.m3 = projectM3(item.inputs, market, CURRENT);
      return item;
    });
  }
  const tuned = tuneWeights(fitByMarket);
  assert.equal(tuned.minutesWeight, 0.6);
  for (const market of MARKETS) assert.equal(tuned.rateWeights[market], 0.4);
});

test('the tuning study runs end to end on fit and test seasons only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nba-tuning-'));
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    for (const [start, seasonId] of [['2096-10-20', '22096'], ['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]) {
      const lines = season({ games: 30, start }).map(row => ({ ...row, SEASON_ID: seasonId,
        GAME_ID: '00' + seasonId.slice(3) + row.GAME_ID.slice(4) }));
      const data = payload(lines);
      s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    }
    const study = tuningStudy(s, { fitSeason: 2098, testSeason: 2099 });
    s.close();
    assert.equal(study.holdoutSeason, 2100);
    assert.ok(study.reproductionError < 1e-9);
    assert.ok(study.markets.PTS.testCount > 0);
    assert.match(formatTuningStudy(study), /Tuned \+ median fit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
