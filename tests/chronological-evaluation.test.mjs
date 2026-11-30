import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { evaluatePlayerProjections as evaluate } from '../chronological-evaluation.mjs';

const hour = 3600000;
const day = 24 * hour;
const time = index => Date.UTC(2026, 9, 1) + index * day;
const ids = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const target = (athleteId = 'a', index = 25, teamId = 'red') => ({
  athleteId, eventId: 'event-' + index, teamId, season: 2027, startAt: time(index), cutoff: time(index) - hour
});
function protocol(targets, extra = {}) {
  return {
    schemaVersion: 1, modelSet: 'point-v1', evidenceMode: 'strict_point_in_time', datasetKind: 'synthetic',
    phase: 'regular', seasons: [2027], markets: ids, cutoffPolicy: 'explicit_pre_start',
    outcomePolicy: 'verified_final_played_v1', period: { from: time(21), until: time(50) },
    thresholds: { minPairs: 2, minGroupPairs: 1, minPlayers: 2, minTeams: 2 }, targets, ...extra
  };
}
function record(index, athleteId = 'a', stats = { PTS: 10, REB: 6, AST: 4, '3PT': 2, MIN: 20 }, teamId = 'red') {
  const eventId = 'event-' + index;
  return {
    event: { id: eventId, startAt: time(index), finalAt: time(index) + 2 * hour, status: 'final',
      season: 2027, phase: 'regular', teamIds: [teamId, 'opponent'] },
    result: { eventId, athleteId, teamId, status: 'final', participation: 'played', stats },
    observation: { kind: 'archived_snapshot', observedAt: time(index) + 3 * hour }
  };
}
const history = (id = 'a', count = 20, statsAt, teamId) => Array.from({ length: count },
  (_, i) => record(i + 1, id, statsAt?.(i + 1), teamId));
const output = (t, stats, change) => {
  const source = record(Number(t.eventId.slice(6)), t.athleteId, stats, t.teamId);
  change?.(source);
  return { eventId: t.eventId, athleteId: t.athleteId, evidence: [source] };
};
const run = (targets, historyByAthlete, outcomes = [], extra = {}, archiveCoverage = []) =>
  evaluate({ protocol: protocol(targets, extra), historyByAthlete, outcomes, archiveCoverage });
const near = (value, expected) => assert.ok(typeof value === 'number' && Math.abs(value - expected) < 1e-10,
  'expected ' + expected + ', got ' + value);
const shift = i => ({ PTS: i > 15 ? 30 : 10, MIN: 20 });

test('strict forecasts exclude target, future games, future revisions and late availability', () => {
  const t = target();
  const lateRevision = record(20, 'a', { PTS: 900, MIN: 20 });
  lateRevision.observation.observedAt = t.cutoff;
  const disguisedTarget = record(21);
  disguisedTarget.result.eventId = t.eventId;
  const lateGame = record(22);
  lateGame.event.finalAt = t.cutoff;
  lateGame.observation.observedAt = t.cutoff + hour;
  const sources = [...history().reverse(), record(25), record(26), lateRevision, disguisedTarget, lateGame];
  const report = run([t], { a: sources }, [output(t, { PTS: 9000, MIN: 60 })]);
  const row = report.targets[0];
  assert.equal(report.interpretation, 'software_validation_only');
  assert.equal(row.actuals.PTS.value, 9000);
  assert.equal(row.forecasts.PTS.M0.value, 10);
  assert.equal(row.forecasts.PTS.M3.value, 10);
  assert.deepEqual(row.training.records.map(x => x.id), history().map(x => x.event.id));
  assert.equal(row.training.provenance.at(-1).observedAt, time(20) + 3 * hour);
  assert.equal(row.training.adapterQuality.rejectedRowsByReason.snapshot_at_or_after_cutoff, 1);
  assert.equal(row.training.adapterQuality.rejectedRowsByReason.final_at_or_after_cutoff, 1);
  assert.deepEqual(run([t], { a: sources }, [output(t, { PTS: 1, MIN: 1 })]).targets[0].forecasts, row.forecasts);
});

test('each cutoff can use an earlier held-out event only through independent eligible historical evidence', () => {
  const first = target('a', 25);
  const second = target('a', 26);
  const inputs = history();
  const outcome = output(first, { PTS: 99, MIN: 20 });
  const without = run([second, first], { a: inputs }, [outcome]);
  assert.deepEqual(without.targets.map(row => row.target.eventId), [first.eventId, second.eventId]);
  assert.ok(without.targets.every(row => !row.forecasts.PTS.M1.trainingEventIds.includes(first.eventId)));
  const withEvidence = run([second, first], { a: [...inputs, ...outcome.evidence] }, [outcome]);
  assert.equal(withEvidence.targets[0].forecasts.PTS.M1.value, 10);
  near(withEvidence.targets[1].forecasts.PTS.M1.value, 27.8);
});

test('separates retrospective evidence and requires a real earlier completion time', () => {
  const t = target();
  const evidence = history();
  for (const row of evidence) row.observation = { kind: 'retrospective_download', observedAt: time(40) };
  delete evidence[0].event.finalAt;
  evidence[1].event.finalAt = t.cutoff;
  evidence[2].observation.availableAt = t.cutoff + hour;
  const archived = record(21);
  const strict = run([t], { a: [...evidence, archived] });
  assert.equal(strict.targets[0].training.records.length, 1);
  const retro = run([t], { a: [...evidence, archived] }, [], { evidenceMode: 'retrospective_chronological' });
  assert.equal(retro.pointInTimeVerified, false);
  assert.equal(retro.targets[0].training.missingRetrospectiveCompletion, 1);
  assert.equal(retro.targets[0].training.separatelyScopedRetrospective, 1);
  assert.equal(retro.targets[0].training.retrospectiveValuesKnownLate, 1);
  assert.equal(retro.targets[0].training.records.length, 17);
  assert.equal(retro.targets[0].training.records[0].completedAt, undefined);
  assert.equal(retro.targets[0].training.provenance[0].finalAt, time(4) + 2 * hour);
  assert.equal(retro.targets[0].training.provenance[0].observedAt, time(40));
  assert.equal(retro.targets[0].forecasts.PTS.M2.value, 10);
  assert.deepEqual(retro.targets[0].forecasts.PTS.M3.reasons, ['strict_feature_profile_unavailable']);
});

test('archive status relies on an external attestation and exact ordered coverage', () => {
  const targets = [target('a', 25), target('a', 26), target('a', 27), target('a', 28)];
  const rows = history();
  const full = rows.map(row => row.event.id);
  const attestation = (t, status, appearanceIds) => ({
    eventId: t.eventId, athleteId: t.athleteId,
    attestation: { status, sourceRef: 'synthetic-manifest', appearanceIds }
  });
  const report = run(targets, { a: rows }, [], {}, [
    attestation(targets[0], 'complete', full),
    attestation(targets[1], 'complete', [...full.slice(1), 'gap']),
    attestation(targets[2], 'known_incomplete', full)
  ]);
  assert.deepEqual(report.archiveCoverageSummary, { complete_verified: 1, known_incomplete: 2, unknown: 1 });
  assert.deepEqual(report.targets[1].archiveCoverage.missingEventIds, ['gap']);
  assert.deepEqual(report.targets[1].archiveCoverage.unexpectedEventIds, ['event-1']);
  assert.equal(report.targets[3].archiveCoverage.status, 'unknown');
  assert.equal(report.targets[3].forecasts.PTS.M0.value, 10);
});

test('rejects duplicate or contradictory targets and cutoffs at event start', () => {
  const t = target();
  assert.throws(() => run([t, t], {}), /Duplicate/);
  assert.throws(() => run([t, { ...t, teamId: 'orange' }], {}), /Duplicate/);
  assert.throws(() => run([t, { ...t, athleteId: 'b', startAt: time(26) }], {}), /Contradictory/);
  assert.throws(() => run([{ ...t, cutoff: t.startAt }], {}), /cutoff/);
  assert.throws(() => run([t], {}, [], { modelSet: 'unfrozen' }), /protocol/);
  assert.throws(() => run([t], {}, [output(target('b'))]), /Unexpected/);
});

test('reports outcome identity, conflicts, DNP, missing stats, postponement and incomplete events', () => {
  const targets = Array.from({ length: 11 }, (_, i) => target('a', 25 + i));
  const outcomes = [
    output(targets[0], undefined, row => { row.result.athleteId = 'wrong'; }),
    output(targets[1], undefined, row => { row.result.eventId = 'wrong'; }),
    output(targets[2], undefined, row => { row.result.teamId = 'wrong'; }),
    output(targets[3], null, row => { row.result.participation = 'dnp'; }),
    output(targets[4], { REB: 1 }),
    output(targets[5], { PTS: -5 }),
    output(targets[6], undefined, row => { row.event.status = 'postponed'; }),
    output(targets[7], undefined, row => { row.event.status = 'in_progress'; }),
    output(targets[8], undefined),
    output(targets[9], undefined, row => { row.event.startAt -= day; })
  ];
  outcomes[8].evidence.push(...output(targets[8], { PTS: 11 }).evidence);
  const report = run(targets, { a: history() }, outcomes);
  assert.deepEqual(report.targets.map(row => row.actuals.PTS.status), [
    'identity_mismatch', 'identity_mismatch', 'identity_mismatch', 'dnp', 'missing_statistics',
    'invalid_statistics', 'postponed', 'incomplete', 'conflicting_result', 'identity_mismatch', 'missing_outcome'
  ]);
  const m0 = report.metrics.PTS.models.M0;
  assert.equal(m0.forecastCount, 11);
  assert.equal(m0.eligibleOutcomeCount, 0);
  assert.equal(m0.pairedCount, 0);
  assert.equal(m0.mae, null);
  assert.equal(m0.rmse, null);
  assert.equal(m0.meanSignedError, null);
  assert.equal(m0.eligibleOutcomeCoverage, null);
  assert.equal(m0.unavailableOutcomes.dnp, 1);
});

test('executes all four models and all eight same-game outcomes', () => {
  const t = target();
  const report = run([t], { a: history() }, [output(t, { PTS: 10, REB: 6, AST: 4, '3PT': 2, PRA: 999 })]);
  const row = report.targets[0];
  [10, 6, 4, 2, 16, 14, 10, 20].forEach((value, i) => {
    assert.equal(row.actuals[ids[i]].value, value);
    for (const model of ['M0', 'M1', 'M2', 'M3']) near(row.forecasts[ids[i]][model].value, value);
  });
  const partial = run([t], { a: history() }, [output(t, { PTS: 1, REB: 2, PRA: 5 })]);
  assert.deepEqual(partial.targets[0].actuals.PR, { status: 'eligible', value: 3 });
  assert.deepEqual(partial.targets[0].actuals.PRA, { status: 'missing_statistics', value: null });
});

test('M2 matches the production point formula and its last-twelve market and minutes gates', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const compiled = new Function(html.slice(html.indexOf('function btNormalCdf('), html.indexOf('function btWalkForward(')) +
    '\nreturn {btNextForecast,btMinutesAwareForecast};')();
  const t = target();
  const series = history('a', 20, i => ({ PTS: i === 19 ? null : i, MIN: i > 16 ? 7 : 30 }));
  const train = series.filter(row => row.result.stats.PTS !== null).slice(-12)
    .map(row => ({ value: row.result.stats.PTS, minutes: row.result.stats.MIN }));
  const expected = compiled.btMinutesAwareForecast(train, compiled.btNextForecast(train.map(row => row.value)));
  const forecast = run([t], { a: series }).targets[0].forecasts.PTS.M2;
  assert.equal(forecast.value, expected.adjustedMean);
  assert.equal(forecast.trainingEventIds[0], 'event-8');
  assert.ok(!forecast.trainingEventIds.includes('event-19'));
  series[19].result.stats.MIN = 61;
  const invalid = run([t], { a: series }).targets[0].forecasts.PTS.M2;
  assert.deepEqual(invalid.reasons, ['invalid_minutes_in_last_12_market_values']);
});

test('computes signed errors, MAE and RMSE and reports sample thresholds', () => {
  const targets = [target('a', 25), target('a', 26)];
  const report = run(targets, { a: history() }, targets.map((t, i) => output(t, { PTS: i ? 14 : 8 })));
  const m = report.metrics.PTS.models.M0;
  assert.equal(m.predeclaredCount, 2);
  assert.equal(m.eligibleOutcomeCount, 2);
  assert.equal(m.mae, 3);
  assert.equal(m.rmse, Math.sqrt(10));
  assert.equal(m.meanSignedError, -1);
  assert.equal(m.status, 'meets_reporting_floor');
  assert.equal(report.metrics.PTS.challengerComparisons.M0.maeDelta, 0);
  const sparse = run(targets.slice(0, 1), { a: history() }, [output(targets[0], { PTS: 8 })]);
  assert.equal(sparse.metrics.PTS.models.M0.status, 'insufficient');
  assert.equal(sparse.metrics.PTS.challengerComparisons.M0.status, 'insufficient');
});

test('unpaired errors can favor the challenger while fair paired errors favor the simple baseline', () => {
  const t1 = target('a', 25);
  const t2 = target('b', 26);
  const report = run([t1, t2], { a: history('a', 20, shift), b: history('b', 5) },
    [output(t1, { PTS: 30 }), output(t2, { PTS: 100 })]);
  const m = report.metrics.PTS;
  assert.equal(m.models.M1.mae, 45);
  assert.equal(m.models.M3.mae, 15);
  assert.equal(m.models.M3.coverage, 0.5);
  assert.equal(m.models.M3.abstentionCount, 1);
  assert.equal(m.models.M3.abstentionReasons.insufficient_preceding_minutes, 1);
  const paired = m.challengerComparisons.M1;
  assert.equal(paired.pairedCount, 1);
  assert.equal(paired.baseline.mae, 0);
  assert.equal(paired.challenger.mae, 15);
  assert.equal(paired.maeDelta, 15);
  assert.deepEqual(paired.pairs.map(row => row.eventId), [t1.eventId]);
});

test('equal-player and team summaries avoid weighting repeat observations as separate groups', () => {
  const targets = [target('a', 25), target('a', 26), target('b', 27, 'blue')];
  const report = run(targets, { a: history('a', 20, shift), b: history('b', 20, shift, 'blue') },
    targets.map((t, i) => output(t, { PTS: i < 2 ? 30 : 15 })));
  const comparison = report.metrics.PTS.challengerComparisons.M1;
  assert.equal(comparison.maeDelta, 5);
  assert.equal(comparison.playerBalanced.groups.a.pairedCount, 2);
  assert.equal(comparison.playerBalanced.equalWeightMaeDelta, 0);
  assert.equal(comparison.teamBalanced.equalWeightMaeDelta, 0);
  assert.equal(comparison.teamBalanced.groups.blue.maeDelta, -15);
  const stricter = run(targets, { a: history('a', 20, shift), b: history('b', 20, shift, 'blue') },
    targets.map((t, i) => output(t, { PTS: i < 2 ? 30 : 15 })),
    { thresholds: { minPairs: 2, minGroupPairs: 2, minPlayers: 2, minTeams: 2 } });
  assert.equal(stricter.metrics.PTS.challengerComparisons.M1.teamBalanced.equalWeightMaeDelta, null);
});

test('handles empty cohorts, preserves original source values and never mutates frozen inputs', () => {
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const t = target();
  const fixture = freeze({
    protocol: protocol([t]), historyByAthlete: { a: history() }, outcomes: [output(t, { PTS: '10' })]
  });
  const before = JSON.stringify(fixture);
  const report = evaluate(fixture);
  assert.equal(JSON.stringify(fixture), before);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  assert.deepEqual(evaluate(fixture), report);
  assert.equal(report.sourceEvidence.outcomes[0].evidence[0].result.stats.PTS, '10');
  assert.equal(run([], {}).metrics.PTS.models.M0.coverage, null);
});

test('extreme finite M2 errors keep RMSE finite and serializable', () => {
  const t = target();
  const report = run([t], { a: history('a', 20, () => ({ MIN: 1e-200, PTS: 10 })) },
    [output(t, { PTS: 0 })]);
  const m2 = report.metrics.PTS.models.M2;
  assert.ok(m2.mae > 1e200);
  assert.equal(m2.rmse, m2.mae);
  assert.equal(JSON.parse(JSON.stringify(m2)).rmse, m2.rmse);
});

test('loads only the offline modules and evaluates in a VM without external capabilities', async () => {
  const deny = () => { throw new Error('Unexpected host operation'); };
  const context = createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny, structuredClone });
  const names = ['chronological-evaluation', 'chronological-evaluation-metrics', 'historical-evidence-adapter',
    'player-statistical-features', 'player-projection'];
  const sources = new Map(names.map(name => {
    const filename = name + '.mjs';
    return ['./' + filename, new SourceTextModule(readFileSync(new URL('../' + filename, import.meta.url), 'utf8'), {
      context, importModuleDynamically: deny
    })];
  }));
  const entry = sources.get('./chronological-evaluation.mjs');
  await entry.link(specifier => sources.get(specifier) ?? deny());
  await entry.evaluate();
  const t = target();
  const report = entry.namespace.evaluatePlayerProjections({ protocol: protocol([t]), historyByAthlete: { a: history() } });
  assert.equal(report.targets[0].forecasts.PTS.M3.value, 10);
});
