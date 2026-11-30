import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { buildPlayerStatisticalFeatures, buildRetrospectivePlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { estimateMarketProbabilities as estimate } from '../market-probabilities.mjs';

const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const cutoff = 10000000;
const scope = { cutoff, athleteId: 'player', teamId: 'team', season: 2026 };
const countStats = (PTS = 2, MIN = 20) => ({ PTS, REB: 2, AST: 1, '3PT': 1, MIN, PRA: 999 });
const source = (count = 20, statsAt = () => countStats()) => Array.from({ length: count }, (_, i) => ({
  id: 'game-' + i, athleteId: 'player', teamId: 'team', season: 2026, date: i * 1000,
  completed: true, played: true, completedAt: i * 1000 + 500, stats: statsAt(i)
}));
const line = (value, kind = 'synthetic_research') => ({ value, kind });
const profileFor = (appearances, lines) => buildPlayerStatisticalFeatures({
  ...scope, appearances, lines: Object.fromEntries(Object.entries(lines).map(([market, item]) => [market, item.value]))
});
const run = (appearances, lines, options = {}) => estimate({ profile: profileFor(appearances, lines), lines, ...options });
const near = (actual, expected, tolerance = 1e-12) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, String(actual) + ' ≠ ' + expected);

test('all eight markets have three estimates and combined markets use joint totals', () => {
  const lines = Object.fromEntries(markets.map(market => [market, line(2.5)]));
  const result = run(source(), lines);
  assert.deepEqual(Object.keys(result.markets), markets);
  assert.deepEqual(Object.values(result.markets).map(m => m.pointProjection), [2, 2, 1, 1, 4, 3, 3, 5]);
  for (const { models } of Object.values(result.markets)) {
    for (const model of Object.values(models)) {
      assert.equal(model.eligible, true);
      assert.equal(model.probabilities.push, 0);
    }
  }
  assert.equal(result.markets.PRA.history.counts.over, 20);
  assert.equal(result.markets.PRA.history.sampleVariance, 0);
});

test('supplied projection must equal recomputed identity, cutoff, season, history and provenance', () => {
  const lines = { PTS: line(2) };
  const profile = profileFor(source(), lines);
  const projection = projectPlayerMarkets(profile);
  assert.deepEqual(estimate({ profile, lines }), estimate({ profile, lines, projection }));
  const mutants = [
    p => { p.identity.athleteId = 'wrong'; }, p => { p.identity.teamId = 'wrong'; },
    p => { p.season++; }, p => { p.cutoff--; }, p => { p.featureCoverage.recentEventIds.reverse(); },
    p => { p.evidenceMode = 'retrospective_chronological'; }, p => { p.markets.PTS.projection++; }
  ];
  for (const mutate of mutants) {
    const wrong = structuredClone(projection);
    mutate(wrong);
    assert.throws(() => estimate({ profile, lines, projection: wrong }), /does not match/);
  }
  const badProfile = structuredClone(profile);
  badProfile.appearances[0].completedAt = cutoff;
  assert.throws(() => estimate({ profile: badProfile, lines }), /chronology/);
  const badWindows = structuredClone(profile);
  badWindows.windows.last20.eventIds.reverse();
  assert.throws(() => estimate({ profile: badWindows, lines }), /windows/);
  const badSignal = structuredClone(profile);
  badSignal.trends.productionPer36.PTS.baselineValue = -1;
  assert.throws(() => estimate({ profile: badSignal, lines }), /signals/);
});

test('target and line provenance are preserved and target timing and linkage are checked', () => {
  const lines = { PTS: line(2.5, 'observed_bookmaker') };
  const target = { eventId: 'target', startAt: cutoff + 100, athleteId: 'player', teamId: 'team', season: 2026 };
  const result = run(source(), lines, { target });
  assert.equal(result.markets.PTS.line.kind, 'observed_bookmaker');
  assert.equal(result.target.eventId, 'target');
  assert.equal(result.evidence.pointInTimeVerified, null);
  assert.equal(result.evidence.authenticity, 'upstream_caller_responsibility');
  for (const change of [{ startAt: cutoff }, { eventId: 'game-1' }, { teamId: 'wrong' }]) {
    assert.throws(() => run(source(), lines, { target: { ...target, ...change } }), /Target/);
  }
});

test('retrospective provenance and real evidence times survive without being promoted to strict', () => {
  const rows = source();
  const profile = buildRetrospectivePlayerStatisticalFeatures({ ...scope, lines: { PTS: 2 },
    retrospectiveOnly: rows.map(({ completedAt, ...record }) => ({
      classification: 'retrospective_only', record, finalAt: completedAt, observedAt: cutoff + 100
    }))
  });
  const result = estimate({ profile, lines: { PTS: line(2) } });
  assert.equal(result.evidence.mode, 'retrospective_chronological');
  assert.equal(result.evidence.pointInTimeVerified, false);
  assert.deepEqual(result.trainingEvidence[0], {
    eventId: 'game-0', finalAt: 500, observedAt: cutoff + 100, availableAt: null
  });
  assert.deepEqual(result.markets.PTS.models, run(rows, { PTS: line(2) }).markets.PTS.models);
  const bad = structuredClone(profile);
  bad.pointInTimeVerified = true;
  assert.throws(() => estimate({ profile: bad, lines: { PTS: line(2) } }), /provenance/);
});

test('missing lines abstain, invalid lines reject, and empirical counts must match the supplied line', () => {
  const rows = source();
  assert.deepEqual(run(rows, {}).markets.PTS.models.P0.reasons, ['line_not_supplied']);
  const profile = profileFor(rows, { PTS: line(2) });
  for (const bad of [line(-1), line(1.25), line(Infinity), line('2'), { value: 1 }, null]) {
    assert.throws(() => estimate({ profile, lines: { PTS: bad } }), /explicit/);
  }
  assert.throws(() => estimate({ profile, lines: { BLK: line(1) } }), /markets?|map/);
  assert.throws(() => estimate({ profile, lines: { PTS: line(2.5) } }), /incompatible/);
  const badCounts = structuredClone(profile);
  badCounts.windows.last20.markets.PTS.lineAnalysis.push = -1;
  assert.throws(() => estimate({ profile: badCounts, lines: { PTS: line(2) } }), /counts/);
  for (const field of ['sampleVariance', 'sampleStandardDeviation']) {
    const bad = structuredClone(profile);
    bad.windows.last20.markets.PTS[field] = -1;
    assert.throws(() => estimate({ profile: bad, lines: { PTS: line(2) } }), /summary/);
  }
  const noCounts = estimate({ profile: profileFor(rows, {}), lines: { PTS: line(2) } });
  assert.deepEqual(noCounts.markets.PTS.models.P0.reasons, ['historical_line_counts_unavailable']);
  assert.ok(noCounts.markets.PTS.models.P1.eligible);
});

test('empirical smoothing is exact and raw frequencies are reported separately', () => {
  const rows = source();
  const whole = run(rows, { PTS: line(2) }).markets.PTS;
  assert.deepEqual(whole.history.counts, { over: 0, under: 0, push: 20 });
  assert.deepEqual(whole.history.rawFrequencies, { over: 0, under: 0, push: 1 });
  assert.deepEqual(whole.models.P0.probabilities, { over: 0.5 / 24, under: 3 / 24, push: 20.5 / 24 });
  assert.deepEqual(run(rows, { PTS: line(2.5) }).markets.PTS.models.P0.probabilities,
    { over: 0.5 / 24, under: 23.5 / 24, push: 0 });
});

test('empirical count and coverage floors use fixed appearance membership', () => {
  const lines = { PTS: line(2.5) };
  assert.deepEqual(run(source(11), lines).markets.PTS.models.P0.reasons, ['insufficient_valid_history']);
  assert.ok(run(source(12), lines).markets.PTS.models.P0.eligible);
  const incomplete = run(source(23, i => countStats(i < 17 ? 2 : null)), lines).markets.PTS;
  assert.equal(incomplete.history.validSampleSize, 14);
  assert.equal(incomplete.history.coverage, 0.7);
  assert.deepEqual(incomplete.models.P0.reasons, ['insufficient_history_coverage']);
  const boundary = run(source(20, i => countStats(i < 15 ? 2 : null)), lines).markets.PTS.models.P0;
  assert.ok(boundary.eligible);
});

test('rounded normal uses half-unit boundaries and folds negative outcomes into zero', () => {
  const rows = source();
  const result = run(rows, { PTS: line(2) }).markets.PTS.models.P1;
  assert.equal(result.normalLocation, 2);
  assert.equal(result.effectiveSigma, 0.5);
  assert.equal(result.sigmaFloorApplied, true);
  near(result.probabilities.over, 0.15865525393145707, 1e-7);
  near(result.probabilities.under, 0.15865525393145707, 1e-7);
  near(result.probabilities.push, 0.6826894921370859, 2e-7);
  const half = run(rows, { PTS: line(2.5) }).markets.PTS.models.P1.probabilities;
  assert.equal(half.push, 0);
  assert.equal(half.over, result.probabilities.over);
  const zero = run(source(20, () => countStats(0)), { PTS: line(0) }).markets.PTS.models.P1.probabilities;
  assert.equal(zero.under, 0);
  near(zero.push, 0.8413447460685429, 1e-7);
});

test('missing dispersion and projection eligibility abstain with distinct reasons', () => {
  const lines = { PTS: line(2) };
  const profile = profileFor(source(), lines);
  profile.windows.last20.markets.PTS.sampleStandardDeviation = null;
  const missing = estimate({ profile, lines }).markets.PTS;
  assert.deepEqual(missing.models.P1.reasons, ['historical_dispersion_unavailable']);
  assert.ok(missing.models.P2.eligible);
  const sparse = run(source(3), lines).markets.PTS;
  assert.equal(sparse.pointProjection, null);
  assert.ok(sparse.models.P1.reasons.includes('point_projection_ineligible'));
  assert.ok(sparse.models.P2.reasons.includes('point_projection_ineligible'));
  assert.equal(sparse.models.P2.probabilities, null);
  assert.equal(sparse.disagreement.over, null);
});

test('Poisson matches analytic reference probabilities, including zero and tiny rates', () => {
  const rows = source();
  const whole = run(rows, { PTS: line(2) }).markets.PTS.models.P2.probabilities;
  const e = Math.exp(-2);
  near(whole.under, 3 * e);
  near(whole.push, 2 * e);
  near(whole.over, 1 - 5 * e);
  const half = run(rows, { PTS: line(2.5) }).markets.PTS.models.P2.probabilities;
  near(half.under, 5 * e);
  assert.equal(half.push, 0);
  const zeroRows = source(20, () => countStats(0));
  assert.deepEqual(run(zeroRows, { PTS: line(0) }).markets.PTS.models.P2.probabilities,
    { over: 0, under: 0, push: 1 });
  assert.deepEqual(run(zeroRows, { PTS: line(0.5) }).markets.PTS.models.P2.probabilities,
    { over: 0, under: 1, push: 0 });
  for (const model of Object.values(run(rows, { PTS: line(0) }).markets.PTS.models)) {
    assert.equal(model.probabilities.under, 0);
  }
});

test('extreme inputs conserve probabilities and Poisson abstains outside its numerical domain', () => {
  const high = source(20, () => countStats(10000));
  const atMode = run(high, { PTS: line(10000) }).markets.PTS.models.P2.probabilities;
  near(atMode.push, 0.003989389558962826, 1e-12);
  assert.ok(atMode.over > 0.49 && atMode.over < 0.51);
  const farTail = run(source(), { PTS: line(12) }).markets.PTS.models.P1.probabilities;
  assert.ok(farTail.over > 0 && farTail.over < 1e-90);
  const extreme = source(20, i => countStats(i % 2 ? 10 ** 12 : 0));
  const result = run(extreme, { PTS: line(5 * 10 ** 11) }).markets.PTS;
  assert.equal(result.models.P2.eligible, false);
  assert.deepEqual(result.models.P2.reasons, ['rate_outside_numerical_domain']);
  assert.ok(result.models.P1.probabilities.push > 0);
  for (const rows of [source(), high, extreme]) {
    const models = run(rows, { PTS: line(Number.MAX_SAFE_INTEGER / 2) }).markets.PTS.models;
    for (const model of Object.values(models).filter(model => model.eligible)) {
      const values = Object.values(model.probabilities);
      assert.ok(values.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
      near(values.reduce((sum, value) => sum + value, 0), 1);
    }
  }
});

test('Over and Under are monotonic, and disagreement summarizes eligible probability ranges', () => {
  const rows = source(20, i => countStats(i % 5));
  const predictions = Array.from({ length: 41 }, (_, i) => run(rows, { PTS: line(i / 2) }).markets.PTS);
  for (const id of ['P0', 'P1', 'P2']) {
    let previous = { over: 1, under: 0 };
    for (const prediction of predictions) {
      const p = prediction.models[id].probabilities;
      assert.ok(p.over <= previous.over + 1e-12);
      assert.ok(p.under >= previous.under - 1e-12);
      near(p.over + p.under + p.push, 1);
      previous = p;
    }
  }
  const mid = predictions[3];
  const values = Object.values(mid.models).map(model => model.probabilities.over);
  near(mid.disagreement.over, Math.max(...values) - Math.min(...values));
  assert.ok(mid.history.varianceToMean > 0 && mid.history.meanToVariance > 0);
});

test('input is immutable, output is reproducible and returned configuration does not share state', () => {
  const lines = { PTS: Object.freeze(line(2)) };
  Object.freeze(lines);
  const profile = profileFor(source(), lines);
  const before = JSON.stringify(profile);
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
  };
  freeze(profile);
  const input = Object.freeze({ profile, lines });
  const result = estimate(input);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(estimate(input), result);
  assert.equal(JSON.stringify(profile), before);
  result.probabilityModels.P0.priorStrength = 100;
  assert.equal(estimate(input).probabilityModels.P0.priorStrength, 4);
});

test('modules execute in an isolated VM without network, filesystem or external imports', async () => {
  const deny = () => { throw new Error('Unexpected host operation'); };
  const context = createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny, structuredClone });
  const names = ['market-probabilities', 'market-count-distributions', 'player-projection'];
  const sources = new Map(names.map(name => {
    const filename = name + '.mjs';
    return ['./' + filename, new SourceTextModule(readFileSync(new URL('../' + filename, import.meta.url), 'utf8'), {
      context, importModuleDynamically: deny
    })];
  }));
  const entry = sources.get('./market-probabilities.mjs');
  await entry.link(specifier => sources.get(specifier) ?? deny());
  await entry.evaluate();
  const lines = { PTS: line(2) };
  const result = entry.namespace.estimateMarketProbabilities({ profile: profileFor(source(), lines), lines });
  assert.equal(result.markets.PTS.models.P2.eligible, true);
});
