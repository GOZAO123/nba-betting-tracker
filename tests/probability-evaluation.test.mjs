import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { evaluateMarketProbabilities as evaluate } from '../probability-evaluation.mjs';
import { reliabilityBins, scoreProbability, summarizeProbabilityStratum } from '../probability-evaluation-metrics.mjs';

const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const MODELS = ['P0', 'P1', 'P2', 'B0', 'B1', 'R0'];
const versions = {
  P0: 'empirical-geometric-v1', P1: 'rounded-normal-v1', P2: 'poisson-mode-sum-v1',
  B0: 'btNextForecast-original-line-v1', B1: 'btMinutesAwareForecast-original-line-v1', R0: 'uninformed-binary-v1'
};
const halfStratum = 'half_point:synthetic_research:declared_synthetic';
const intStratum = 'integer:synthetic_research:declared_synthetic';
const time = index => 100000000 + index * 100000;
const t = (index = 30, athleteId = 'a', teamId = 'red') => ({
  eventId: 'event-' + index, athleteId, teamId, season: 2026, startAt: time(index), cutoff: time(index) - 100
});
function source(index, stats = { PTS: 2, REB: 2, AST: 1, '3PT': 1, MIN: 20 }, athleteId = 'a') {
  const target = t(index, athleteId);
  return {
    event: { id: target.eventId, startAt: target.startAt, finalAt: target.startAt + 500,
      season: 2026, phase: 'regular', teamIds: ['red', 'blue'], status: 'final' },
    result: { eventId: target.eventId, athleteId, teamId: 'red', status: 'final', participation: 'played', stats },
    observation: { kind: 'archived_snapshot', observedAt: target.startAt + 1000 }
  };
}
const history = (count = 20, statsAt, athleteId = 'a') =>
  Array.from({ length: count }, (_, i) => source(i + 1, statsAt?.(i), athleteId));
const line = (value, extra = {}) => ({ value, kind: 'synthetic_research', ...extra });
const observed = (value, extra = {}) => line(value, { kind: 'observed_bookmaker', ...extra });
const obs = (target, market, value, observationId = market) => ({
  eventId: target.eventId, athleteId: target.athleteId, observationId, market, line: value
});
const outcome = (target, stats, adjust) => {
  const row = source(Number(target.eventId.slice(6)), stats, target.athleteId);
  adjust?.(row);
  return { eventId: target.eventId, athleteId: target.athleteId, evidence: [row] };
};
function fixture(targets = [t()], observations = [obs(t(), 'PTS', line(2.5))], extras = {}) {
  const protocol = {
    schemaVersion: 1, modelSet: 'probability-v1', modelVersions: { ...versions }, evidenceMode: 'strict_point_in_time',
    datasetKind: 'synthetic', phase: 'regular', seasons: [2026], markets: [...MARKETS], cutoffPolicy: 'explicit_pre_start',
    outcomePolicy: 'verified_final_played_v1', linePolicy: 'predeclared_supplied_v1',
    period: { from: time(25), until: time(50) },
    thresholds: { minPairs: 2, minGroupPairs: 1, minPlayers: 2, minTeams: 2 }, targets, lineObservations: observations
  };
  return { protocol, historyByAthlete: { a: history() }, outcomes: [], ...extras };
}
const near = (actual, expected, tolerance = 1e-12) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, String(actual) + ' ≠ ' + expected);

test('all eight markets have all six compatible models, with same-game combined outcomes', () => {
  const target = t();
  const values = [2, 2, 1, 1, 4, 3, 3, 5];
  const input = fixture([target], MARKETS.map((market, i) => obs(target, market, line(values[i] + 0.5))), {
    outcomes: [outcome(target, { PTS: 3, REB: 2, AST: 1, '3PT': 1, MIN: 20, PRA: 999 })]
  });
  const result = evaluate(input);
  assert.deepEqual(Object.keys(result.metrics), MARKETS);
  assert.equal(result.interpretation, 'software_validation_only');
  assert.equal(result.targets[0].observations.find(row => row.market === 'PRA').actual.value, 6);
  for (const row of result.targets[0].observations) {
    for (const id of MODELS) assert.ok(row.forecasts[id].eligible, row.market + ' ' + id);
  }
  assert.equal(result.metrics.PTS[halfStratum].models.R0.scores.brier, 0.25);
});

test('legacy formulas match actual index.html and require the original training line', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const sourceCode = html.slice(html.indexOf('function btNormalCdf('), html.indexOf('function btWalkForward('));
  const { btNextForecast, btMinutesAwareForecast } = new Function(sourceCode +
    '\nreturn {btNextForecast,btMinutesAwareForecast};')();
  const rows = history(20, i => ({ PTS: i === 18 ? null : i, MIN: i < 15 ? 29 : 14 }));
  const training = rows.map(row => ({ value: row.result.stats.PTS, minutes: row.result.stats.MIN }))
    .filter(row => row.value !== null).slice(-12);
  const original = btNextForecast(training.map(row => row.value));
  const originalChallenger = btMinutesAwareForecast(training, original);
  const target = t();
  const historical = { a: rows };
  const observations = [
    obs(target, 'PTS', line(original.line), 'matching'),
    obs(target, 'PTS', line(original.line + 1), 'mismatch'),
    obs(target, 'PTS', observed(original.line, { sourceId: 'source', observedAt: target.cutoff - 10,
      availabilityRef: 'archive' }), 'bookmaker'),
    obs(target, 'PTS', line(10), 'integer')
  ];
  const results = Object.fromEntries(evaluate(fixture([target], observations, { historyByAthlete: historical }))
    .targets[0].observations.map(row => [row.observationId, row]));
  assert.equal(results.matching.forecasts.B0.probabilities.over, original.p);
  assert.equal(results.matching.forecasts.B1.probabilities.over, originalChallenger.p);
  assert.deepEqual(results.mismatch.forecasts.B1.reasons, ['line_differs_from_original_training_line']);
  assert.deepEqual(results.bookmaker.forecasts.B0.reasons, ['original_model_requires_synthetic_line']);
  for (const id of ['B0', 'B1', 'R0']) assert.equal(results.integer.forecasts[id].probabilities, null);
  rows[19].result.stats.MIN = 61;
  const badMinutes = evaluate(fixture([target], [observations[0]], { historyByAthlete: historical })).targets[0].observations
    .find(row => row.observationId === 'matching');
  assert.ok(badMinutes.forecasts.B0.eligible);
  assert.deepEqual(badMinutes.forecasts.B1.reasons, ['invalid_minutes_in_last_12_market_values']);
});

test('strict forecasts exclude target, future games and late corrections, independently of outcomes', () => {
  const target = t();
  const replacement = source(20, { PTS: 99, MIN: 60 });
  replacement.observation.observedAt = target.cutoff;
  const rows = [...history(), replacement, source(30), source(31)];
  const inputs = actual => fixture([target], [obs(target, 'PTS', line(2.5))], {
    historyByAthlete: { a: rows }, outcomes: [outcome(target, { PTS: actual, MIN: actual })]
  });
  const before = evaluate(inputs(9)).targets[0];
  const after = evaluate(inputs(0)).targets[0];
  const get = row => row.observations.find(item => item.market === 'PTS');
  assert.deepEqual(get(before).forecasts, get(after).forecasts);
  assert.equal(get(before).actual.category, 'over');
  assert.equal(get(after).actual.category, 'under');
  assert.equal(before.training.records.length, 20);
  assert.equal(before.training.adapterQuality.rejectedRowsByReason.snapshot_at_or_after_cutoff, 1);
});

test('retrospective evaluation stays separate and excludes known late values and unverified completion', () => {
  const rows = history().map(row => ({ ...row, observation: { kind: 'retrospective_download' } }));
  rows[0].observation.availableAt = t().cutoff;
  delete rows[1].event.finalAt;
  const input = fixture(undefined, undefined, { historyByAthlete: { a: rows } });
  assert.equal(evaluate(input).targets[0].training.records.length, 0);
  input.protocol.evidenceMode = 'retrospective_chronological';
  const retro = evaluate(input);
  assert.equal(retro.evidenceMode, 'retrospective_chronological');
  assert.equal(retro.pointInTimeVerified, false);
  assert.equal(retro.targets[0].training.records.length, 18);
  assert.equal(retro.targets[0].training.retrospectiveValuesKnownLate, 1);
  assert.equal(retro.targets[0].training.missingRetrospectiveCompletion, 1);
  assert.ok(retro.targets[0].observations.find(row => row.market === 'PTS').forecasts.P1.eligible);
});

test('line provenance is frozen and detectable future, target-derived, mismatched and duplicate lines are rejected', () => {
  const target = t();
  const good = observed(2.5, { observedAt: target.cutoff - 1, sourceId: 'book', originalLine: '2.50',
    sourceEventId: target.eventId, availabilityRef: 'record' });
  const observations = [
    obs(target, 'PTS', good, 'good'),
    obs(target, 'PTS', observed(3.5), 'unverified'),
    obs(target, 'PTS', { ...good, observedAt: target.cutoff }, 'future'),
    obs(target, 'PTS', line(4.5, { derivedFromEventIds: [target.eventId] }), 'target-derived'),
    obs(target, 'PTS', line(5.5, { derivedFromEventIds: ['event-31'] }), 'future-derived'),
    obs(target, 'PTS', { ...good, value: 6.5, originalLine: 6, observedAt: target.cutoff - 2 }, 'line-mismatch')
  ];
  const input = fixture([target], observations);
  const report = evaluate(input);
  const rows = Object.fromEntries(report.targets[0].observations.map(row => [row.observationId, row]));
  assert.deepEqual(rows.good.line, good);
  assert.equal(rows.good.provenanceStatus, 'caller_attested_observation');
  assert.equal(rows.unverified.lineStatus, 'strict_line_availability_unverified');
  assert.equal(rows.future.lineStatus, 'line_at_or_after_cutoff');
  assert.equal(rows['target-derived'].lineStatus, 'line_uses_ineligible_history');
  assert.equal(rows['future-derived'].lineStatus, 'line_uses_ineligible_history');
  assert.equal(rows['line-mismatch'].lineStatus, 'original_line_mismatch');
  assert.equal(rows.future.forecasts.P0.probabilities, null);
  input.protocol.evidenceMode = 'retrospective_chronological';
  const retro = evaluate(input).targets[0].observations.find(row => row.observationId === 'unverified');
  assert.equal(retro.lineStatus, 'eligible');
  assert.equal(retro.provenanceStatus, 'missing_or_unverified');
  assert.throws(() => evaluate(fixture([target], [...observations, { ...observations[0], observationId: 'duplicate' }])), /Duplicate/);
  const incompatible = fixture();
  incompatible.protocol.modelVersions.P1 = 'unspecified';
  assert.throws(() => evaluate(incompatible), /model versions/);
});

test('binary, multiclass and log scoring arithmetic preserve exact zero loss policy', () => {
  const p = { over: 0.2, under: 0.3, push: 0.5 };
  near(scoreProbability({ over: 0.25, under: 0.75, push: 0 }, 'over', 'half_point').brier, 0.5625);
  const integer = scoreProbability(p, 'push', 'integer');
  near(integer.brier, 0.38);
  near(integer.logLoss, Math.log(2));
  near(integer.sensitivityLogLoss, integer.logLoss);
  const zero = scoreProbability({ over: 0, under: 1, push: 0 }, 'over', 'half_point');
  assert.equal(zero.logLoss, null);
  assert.equal(zero.logLossStatus, 'infinite');
  near(zero.sensitivityLogLoss, -Math.log(1e-12));
  assert.equal(scoreProbability({ over: 1, under: 0, push: 0 }, 'over', 'half_point').logLoss, 0);
});

test('stratifies binary, integer, synthetic and observed lines and reports infinite loss without clipping', () => {
  const target = t();
  const picks = [
    obs(target, 'PTS', line(0.5), 'binary'),
    obs(target, 'PTS', line(1), 'integer'),
    obs(target, 'PTS', observed(0.5, { sourceId: 'book', observedAt: target.cutoff - 1, availabilityRef: 'record' }), 'observed')
  ];
  const result = evaluate(fixture([target], picks, {
    historyByAthlete: { a: history(20, () => ({ PTS: 0, MIN: 20 })) }, outcomes: [outcome(target, { PTS: 1 })]
  }));
  const metrics = result.metrics.PTS;
  const binary = metrics[halfStratum];
  const integer = metrics[intStratum];
  assert.equal(binary.models.P2.scores.brier, 1);
  assert.equal(integer.models.P2.scores.brier, 2);
  assert.deepEqual(binary.models.P2.scores.exactLogLoss, { status: 'infinite', infiniteCount: 1, mean: null });
  assert.equal(binary.comparisons['P0-P2'].delta.exactLogLoss, null);
  assert.equal(binary.comparisons['P0-P2'].delta.exactLogLossStatus, 'nonfinite_comparison');
  assert.equal(integer.models.R0.abstentionCount, 1);
  assert.deepEqual(Object.keys(binary.models.P2.reliability), ['over']);
  assert.deepEqual(Object.keys(integer.models.P2.reliability), ['over', 'under', 'push']);
  assert.equal(metrics['half_point:observed_bookmaker:caller_attested_observation'].validMarketLineCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('reliability includes exact 0, decimal boundaries, 1 and sparse and empty bins', () => {
  const data = [
    { probability: 0, occurred: false }, { probability: 0.1, occurred: true },
    { probability: 0.3 - Number.EPSILON / 4, occurred: false }, { probability: 0.3, occurred: true },
    ...Array.from({ length: 19 }, () => ({ probability: 0.9, occurred: false })),
    { probability: 1, occurred: true }
  ];
  const bins = reliabilityBins(data);
  assert.deepEqual(bins.map(bin => bin.count), [1, 1, 1, 1, 0, 0, 0, 0, 0, 20]);
  assert.equal(bins[0].averageProbability, 0);
  assert.equal(bins[4].averageProbability, null);
  assert.equal(bins[3].interpretable, false);
  assert.equal(bins[9].includesUpper, true);
  assert.equal(bins[9].interpretable, true);
  near(bins[9].observedFrequency, 0.05);
  near(bins[9].forecastMinusObserved, 0.855);
});

test('reports outcome exceptions, explicit DNP, missing forecasts and archive gaps', () => {
  const targets = [t(30), t(31), t(32), t(33), t(34), t(35)];
  const input = fixture(targets, targets.slice(0, 5).map((target, i) => obs(target, 'PRA', line(6.5), 'row-' + i)), {
    outcomes: [
      outcome(targets[0], null, row => { row.result.participation = 'dnp'; }),
      outcome(targets[1], { PTS: 1, REB: 2, PRA: 3 }),
      outcome(targets[2], {}, row => { row.event.status = 'postponed'; }),
      outcome(targets[3], {}, row => { row.result.teamId = 'wrong'; })
    ],
    archiveCoverage: [{ eventId: targets[0].eventId, athleteId: 'a', attestation: {
      status: 'known_incomplete', sourceRef: 'coverage', appearanceIds: ['missing-event']
    } }]
  });
  const report = evaluate(input);
  const rows = report.targets.map(row => row.observations.find(obs => obs.market === 'PRA'));
  assert.deepEqual(rows.map(row => row.actual.status),
    ['dnp', 'missing_statistics', 'postponed', 'identity_mismatch', 'missing_outcome', 'missing_outcome']);
  assert.ok(rows.every(row => row.scores.P0 === null));
  assert.equal(rows[5].lineStatus, 'line_missing');
  assert.equal(report.archiveCoverageSummary.known_incomplete, 1);
  assert.deepEqual(report.targets[0].archiveCoverage.missingEventIds, ['missing-event']);
  assert.equal(report.metrics.PRA[halfStratum].dnpCount, 1);
});

function scored(id, athleteId, teamId, actual, left, right, event = id) {
  const forecast = over => over === null ? { probabilities: null, reasons: ['abstained'] }
    : { probabilities: { over, under: 1 - over, push: 0 }, reasons: [] };
  const forecasts = { P0: forecast(left), P1: forecast(right) };
  return {
    target: { athleteId, teamId, eventId: event }, observationId: id, lineStatus: 'eligible',
    archiveCoverageStatus: 'unknown', actual: { status: 'eligible', category: actual }, forecasts,
    scores: Object.fromEntries(Object.entries(forecasts).map(([key, f]) =>
      [key, f.probabilities ? scoreProbability(f.probabilities, actual, 'half_point') : null]))
  };
}
const summarize = rows => summarizeProbabilityStratum(rows, ['P0', 'P1'],
  { minPairs: 2, minGroupPairs: 1, minPlayers: 2, minTeams: 2 }, 'half_point');

test('paired identical targets expose a misleading unpaired result and preserve abstentions', () => {
  const summary = summarize([
    scored('one', 'a', 'red', 'over', 0.6, 0.9), scored('two', 'b', 'blue', 'over', null, 0.01)
  ]);
  assert.ok(summary.models.P0.scores.brier < summary.models.P1.scores.brier);
  const pair = summary.comparisons['P0-P1'];
  assert.deepEqual(pair.observationIds, ['one']);
  near(pair.delta.brier, 0.15);
  assert.equal(pair.reportingFloorMet, false);
  assert.equal(summary.models.P0.abstentionCount, 1);
});

test('equal-player and team weights use within-group scores and count distinct game-player targets', () => {
  const result = summarize([
    scored('one', 'a', 'red', 'over', 0.6, 0.9, 'same'),
    scored('two', 'a', 'red', 'over', 0.6, 0.9, 'same'),
    scored('three', 'b', 'blue', 'over', 0.9, 0.6)
  ]).comparisons['P0-P1'];
  near(result.delta.brier, 0.05);
  near(result.playerBalanced.equalWeightDelta.brier, 0);
  near(result.teamBalanced.equalWeightDelta.brier, 0);
  assert.equal(result.pairedCount, 3);
  assert.equal(result.distinctPairedTargets, 2);
  assert.equal(result.playerBalanced.groups.a.distinctTargetCount, 1);
  assert.equal(result.teamBalanced.weighting, 'equal_team_weight_on_observation_mean_deltas');
});

test('better directional accuracy does not guarantee a better probability score', () => {
  const rows = [
    scored('one', 'a', 'red', 'over', 0.51, 0.99),
    scored('two', 'a', 'red', 'over', 0.51, 0.49)
  ];
  assert.deepEqual(['P0', 'P1'].map(id => rows.filter(row => row.forecasts[id].probabilities.over > 0.5).length), [2, 1]);
  const pair = summarize(rows).comparisons['P0-P1'];
  near(pair.left.brier, 0.2401);
  near(pair.right.brier, 0.1301);
  assert.ok(pair.delta.exactLogLoss > 0);
});

test('frozen inputs are unchanged and versioned results are deterministic JSON', () => {
  const input = fixture();
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const before = JSON.stringify(input);
  const result = evaluate(freeze(input));
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(evaluate(input), result);
  assert.equal(evaluate(fixture([], [])).predeclaredTargetCount, 0);
});

test('evaluator runs with only local ES modules and no host I/O capabilities', async () => {
  const deny = () => { throw new Error('Unexpected host operation'); };
  const context = createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny, structuredClone });
  const names = ['probability-evaluation', 'probability-evaluation-metrics', 'legacy-probability-comparators',
    'chronological-evaluation', 'chronological-evaluation-metrics', 'historical-evidence-adapter',
    'player-statistical-features', 'player-projection', 'market-probabilities', 'market-count-distributions'];
  const sources = new Map(names.map(name => {
    const filename = name + '.mjs';
    return ['./' + filename, new SourceTextModule(readFileSync(new URL('../' + filename, import.meta.url), 'utf8'), {
      context, importModuleDynamically: deny
    })];
  }));
  const entry = sources.get('./probability-evaluation.mjs');
  await entry.link(specifier => sources.get(specifier) ?? deny());
  await entry.evaluate();
  const report = entry.namespace.evaluateMarketProbabilities(fixture());
  assert.equal(report.metrics.PTS[halfStratum].models.P0.forecastCount, 1);
});
