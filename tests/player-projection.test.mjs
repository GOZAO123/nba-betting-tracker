import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { adaptHistoricalEvidence as adapt } from '../historical-evidence-adapter.mjs';
import { buildPlayerStatisticalFeatures as features } from '../player-statistical-features.mjs';
import { projectPlayerMarkets as project } from '../player-projection.mjs';

const day = 86400000;
const hour = 3600000;
const time = index => Date.UTC(2026, 9, 1) + index * day;
const eventId = index => 'event-' + index;
function row(index, { event = {}, result = {}, observation = {} } = {}) {
  return {
    event: {
      id: eventId(index), startAt: time(index), season: 2027, phase: 'regular',
      teamIds: ['team-1', 'team-2'], homeTeamId: 'team-1', status: 'final',
      finalAt: time(index) + 2 * hour, ...event
    },
    result: {
      eventId: eventId(index), athleteId: 'athlete-1', teamId: 'team-1',
      status: 'final', participation: 'played',
      stats: { PTS: 20, REB: 10, AST: 4, '3PT': 2, MIN: 20 }, ...result
    },
    observation: { kind: 'archived_snapshot', observedAt: time(index) + 3 * hour, ...observation }
  };
}
const options = evidence => ({ evidence, cutoff: time(30), athleteId: 'athlete-1', season: 2027, phase: 'regular' });
const adaptRows = (rows, overrides) => adapt({ ...options(rows), ...overrides });
const pipeline = rows => project(features(adaptRows(rows).featureInput));
const equalNumber = (actual, expected) => {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 1e-10, String(actual));
};
const rows = (statsFor, count = 20) => Array.from({ length: count }, (_, i) =>
  row(i + 1, statsFor ? { result: { stats: statsFor(i) } } : undefined));

test('preserves verified linkage, season, phase, venue, original stats and distinct evidence times', () => {
  const historical = row(1, { observation: { availableAt: time(1) + 2.5 * hour } });
  const result = adaptRows([row(3, { event: { phase: 'postseason' } }), historical]);
  assert.deepEqual(result.featureInput.appearances, [{
    id: 'event-1', date: time(1), athleteId: 'athlete-1', teamId: 'team-1', opponentId: 'team-2',
    season: 2027, phase: 'regular', venue: 'home', completed: true, played: true,
    stats: historical.result.stats, completedAt: time(1) + 3 * hour
  }]);
  assert.deepEqual(result.strictProvenance, [{
    id: 'event-1', finalAt: time(1) + 2 * hour, observedAt: time(1) + 3 * hour,
    availableAt: time(1) + 2.5 * hour
  }]);
  assert.equal(result.dataQuality.rejectedRowsByReason.outside_phase, 1);
});

test('rejects event, athlete and team identity mismatches and quarantines eligible linked conflicts', () => {
  const evidence = [
    row(1), row(1, { result: { eventId: 'event-77' } }),
    row(2, { result: { athleteId: 'Athlete-1' } }),
    row(3, { result: { teamId: 'team-3' } }),
    row(4, { event: { teamIds: ['team-1', 'team-1'] } }),
    row(5, { result: { teamId: 'team-2' } }),
    row(6)
  ];
  const result = adaptRows(evidence, { teamId: 'team-1' });
  assert.deepEqual(result.featureInput.appearances.map(x => x.id), ['event-6']);
  assert.equal(result.dataQuality.rejectedRowsByReason.identity_mismatch, 4);
  assert.deepEqual(result.dataQuality.strictConflictingEventIds, ['event-1', 'event-2', 'event-3', 'event-4']);
});

test('requires explicit Final and participation evidence and recognizes postponement', () => {
  const result = adaptRows([
    row(1, { event: { status: 'postponed' } }),
    row(2, { event: { status: 'in_progress' } }),
    row(3, { result: { status: undefined } }),
    row(4, { result: { participation: undefined } }),
    row(5, { result: { participation: 'dnp', stats: null } }),
    row(6, { result: { participation: 'dnp' } })
  ]);
  assert.deepEqual(result.dataQuality.rejectedRowsByReason, {
    contradictory_dnp: 1, postponed: 1, unverified_final: 2, unverified_participation: 1
  });
  assert.equal(result.featureInput.appearances[0].played, false);
  assert.equal(features(result.featureInput).dataQuality.didNotPlay, 1);
  assert.equal(features(result.featureInput).windows.last5.appearanceCount, 0);
});

test('requires strict chronology across event start, Final and archived statistics observation', () => {
  const cutoff = time(10);
  const original = row(1);
  const result = adaptRows([
    original,
    row(1, { result: { stats: { PTS: 999 } }, observation: { observedAt: cutoff + 1 } }),
    row(10),
    row(2, { event: { finalAt: cutoff }, observation: { observedAt: cutoff + 1 } }),
    row(3, { observation: { observedAt: cutoff } }),
    row(4, { observation: { observedAt: cutoff + 1, availableAt: cutoff - 1 } }),
    row(5, { event: { finalAt: time(5) - 1 } }),
    row(6, { observation: { availableAt: time(6) + 4 * hour } })
  ], { cutoff });
  assert.deepEqual(result.dataQuality.rejectedRowsByReason, {
    final_at_or_after_cutoff: 1, invalid_timing: 2, snapshot_at_or_after_cutoff: 3, start_at_or_after_cutoff: 1
  });
  assert.equal(result.featureInput.appearances.length, 1);
  assert.equal(features(result.featureInput).windows.last5.markets.PTS.mean, 20);
  assert.equal(result.dataQuality.strictConflictingEventIds.length, 0);
});

test('keeps retrospective evidence separate and never fabricates a missing final timestamp', () => {
  const result = adaptRows([
    row(1, { observation: { kind: 'retrospective_download', observedAt: time(31), availableAt: time(1) + 3 * hour } }),
    row(2, { observation: { observedAt: undefined } }),
    row(3, { event: { finalAt: undefined } })
  ]);
  assert.deepEqual(result.retrospectiveOnly.map(x => [x.record.id, x.classification]),
    [['event-1', 'retrospective_only'], ['event-2', 'retrospective_only']]);
  assert.equal(result.retrospectiveOnly[0].record.completedAt, undefined);
  assert.deepEqual(result.strictProvenance, [{
    id: 'event-3', finalAt: null, observedAt: time(3) + 3 * hour, availableAt: null
  }]);
  assert.deepEqual(features(result.featureInput).windows.last5.eventIds, ['event-3']);
});

test('collapses identical evidence and quarantines contradictions regardless of input order', () => {
  const evidence = [
    row(1), row(1, { observation: { observedAt: time(1) + 5 * hour } }),
    row(2), row(2, { result: { stats: { PTS: 33 } } }),
    row(3), row(3, { result: { participation: 'dnp', stats: null } }),
    row(4), row(4, { event: { startAt: time(4) + hour } }),
    row(5, { event: { finalAt: undefined } }), row(5),
    row(5, { event: { finalAt: time(5) + 2.5 * hour } })
  ];
  const result = adaptRows(evidence);
  assert.deepEqual(result.dataQuality.strictConflictingEventIds, ['event-2', 'event-3', 'event-4', 'event-5']);
  assert.equal(result.dataQuality.duplicateRows, 6);
  assert.deepEqual(result.strictProvenance.map(x => x.observedAt), [time(1) + 3 * hour]);
  assert.deepEqual(adaptRows(evidence.reverse()), result);
});

test('preserves invalid scalar fields for the feature parser and treats missing fields as missing', () => {
  const adaptation = adaptRows([
    null, row(1, { event: { season: null } }), row(2, { result: { stats: [] } }),
    row(3, { event: { neutral: true }, result: { stats: { PTS: 9, REB: -1, AST: '2', MIN: Infinity } } }),
    row(4, { result: { stats: null } })
  ]);
  assert.deepEqual(adaptation.dataQuality.rejectedRowsByReason, { invalid_event: 1, invalid_season: 1, invalid_stats: 1 });
  assert.equal(adaptation.dataQuality.invalidStatValues, 3);
  assert.deepEqual(adaptation.featureInput.appearances[0].stats, { PTS: 9, REB: -1, AST: '2', MIN: null });
  const profile = features(adaptation.featureInput);
  assert.equal(profile.windows.last5.markets.PTS.mean, 9);
  assert.equal(profile.windows.last5.markets.PR.mean, null);
  assert.equal(profile.windows.last5.minutes.validSampleSize, 0);
  assert.equal(profile.context.byVenue.neutral.appearanceCount, 1);
});

test('projects all eight markets through 76.0B and recomputes joint market history', () => {
  const result = pipeline(rows(() => ({ PTS: 20, REB: 10, AST: 4, '3PT': 2, MIN: 20, PRA: 999 })));
  assert.equal(result.modelVersion, 'minutes-rate-v1');
  assert.equal(result.minutes.expectedMinutes, 20);
  assert.deepEqual(Object.keys(result.markets), ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA']);
  [20, 10, 4, 2, 30, 24, 14, 34].forEach((value, index) => {
    const market = Object.values(result.markets)[index];
    assert.equal(market.eligible, true);
    equalNumber(market.projection, value);
    assert.deepEqual(market.longerTermBaseline, {
      window: 'last20', sampleSize: 20, mean: value, sampleVariance: 0, sampleStandardDeviation: 0
    });
  });
  assert.deepEqual(result.featureCoverage.recentEventIds, ['event-16', 'event-17', 'event-18', 'event-19', 'event-20']);
  assert.equal(result.featureCoverage.precedingEventIds.length, 15);
});

test('adjusts projected minutes at a stable rate and projected rate at stable minutes', () => {
  const minutesShift = pipeline(rows(i => i < 15 ? { MIN: 20, PTS: 20, REB: 10, AST: 4 }
    : { MIN: 30, PTS: 30, REB: 15, AST: 6 }));
  equalNumber(minutesShift.minutes.expectedMinutes, 23.5);
  equalNumber(minutesShift.markets.PTS.projection, 23.5);
  equalNumber(minutesShift.markets.PRA.expectedProductionPerMinute, 1.7);
  equalNumber(minutesShift.markets.PRA.projection, 39.95);
  const rateShift = pipeline(rows(i => ({ MIN: 20, PTS: i < 15 ? 20 : 40 })));
  assert.equal(rateShift.minutes.expectedMinutes, 20);
  equalNumber(rateShift.markets.PTS.expectedProductionPerMinute, 1.25);
  equalNumber(rateShift.markets.PTS.projection, 25);
});

test('uses pooled matching rates and joint sample coverage instead of backfilling or imputing zeros', () => {
  const result = pipeline(rows(i => {
    if (i < 15) return { MIN: 20, PTS: 20, REB: 10, AST: 4 };
    return [
      { MIN: 10, PTS: 10, REB: 4 }, { MIN: 30, PTS: 10, REB: 4 }, { MIN: 10, PTS: 10 },
      { MIN: 10 }, { PTS: 100, REB: 22 }
    ][i - 15];
  }));
  assert.equal(result.minutes.recent.sampleSize, 4);
  assert.equal(result.markets.PTS.recentProductionPerMinute.sampleSize, 3);
  equalNumber(result.markets.PTS.recentProductionPerMinute.value, 0.6);
  assert.equal(result.markets.PTS.eligible, true);
  assert.equal(result.markets.PR.eligible, false);
  assert.equal(result.markets.PR.projection, null);
  assert.deepEqual(result.markets.PR.reasons, ['insufficient_recent_matched_rate']);
});

test('requires enough minutes and pairs in both windows, with 60 percent coverage', () => {
  const empty = pipeline([]);
  assert.deepEqual(empty.markets.PTS.reasons, [
    'insufficient_recent_minutes', 'insufficient_preceding_minutes',
    'insufficient_recent_matched_rate', 'insufficient_preceding_matched_rate'
  ]);
  assert.equal(pipeline(rows(undefined, 12)).markets.PTS.eligible, false);
  assert.equal(pipeline(rows(undefined, 13)).markets.PTS.eligible, true);
  const partial = pipeline(rows(i => ({ MIN: 20, PTS: i >= 7 ? 20 : null })));
  assert.equal(partial.markets.PTS.precedingProductionPerMinute.sampleSize, 8);
  assert.deepEqual(partial.markets.PTS.reasons, ['insufficient_preceding_matched_rate']);
});

test('applies absolute and relative minute bounds', () => {
  const minutesFor = (baseline, recent) => pipeline(rows(i =>
    ({ MIN: i < 15 ? baseline : recent, PTS: 20 }))).minutes.expectedMinutes;
  equalNumber(minutesFor(20, 60), 24);
  equalNumber(minutesFor(40, 4), 32);
  equalNumber(minutesFor(55, 60), 48);
  equalNumber(minutesFor(0.5, 0.25), 1);
});

test('keeps output deterministic, serializable and isolated from input and config mutation', () => {
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const input = freeze(options(rows()));
  const before = JSON.stringify(input);
  const adapted = freeze(adapt(input));
  const profile = freeze(features(adapted.featureInput));
  const result = project(profile);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  result.configuration.recentMinutesWeight = 1;
  assert.equal(project(profile).configuration.recentMinutesWeight, 0.35);
  assert.deepEqual(project(profile), pipeline([...input.evidence].reverse()));
  assert.throws(() => project({ schemaVersion: 2 }), TypeError);
  assert.throws(() => adaptRows([], { phase: 'unknown' }), TypeError);
});

test('executes both modules and feature integration with no host imports or I/O capabilities', async () => {
  const deny = () => { throw new Error('Unexpected host operation'); };
  const context = createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny, structuredClone });
  const load = async name => {
    const url = new URL('../' + name, import.meta.url);
    const module = new SourceTextModule(readFileSync(url, 'utf8'), { context, importModuleDynamically: deny });
    await module.link(deny);
    await module.evaluate();
    return module.namespace;
  };
  const adapter = await load('historical-evidence-adapter.mjs');
  const featureEngine = await load('player-statistical-features.mjs');
  const projection = await load('player-projection.mjs');
  const result = projection.projectPlayerMarkets(featureEngine.buildPlayerStatisticalFeatures(
    adapter.adaptHistoricalEvidence(options(rows())).featureInput));
  assert.equal(result.markets.PTS.projection, 20);
});
