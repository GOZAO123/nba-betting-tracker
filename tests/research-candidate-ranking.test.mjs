import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import { rankResearchCandidates as rank } from '../research-candidate-ranking.mjs';
import { adaptHistoricalEvidence } from '../historical-evidence-adapter.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { estimateMarketProbabilities } from '../market-probabilities.mjs';

const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const time = index => 100000000 + index * 100000;
const stats = (PTS = 2, MIN = 20) => ({ PTS, REB: 2, AST: 1, '3PT': 1, MIN, PRA: 999 });
const target = (athleteId = 'a', index = 30) => ({
  eventId: 'event-' + index, athleteId, teamId: 'red', opponentId: 'blue',
  season: 2026, phase: 'regular', startAt: time(index), cutoff: time(index) - 100
});
function source(index, athleteId = 'a', values = stats()) {
  const match = target(athleteId, index);
  return {
    event: { id: match.eventId, startAt: match.startAt, finalAt: match.startAt + 500,
      season: 2026, phase: 'regular', teamIds: ['red', 'blue'], status: 'final' },
    result: { eventId: match.eventId, athleteId, teamId: 'red', status: 'final', participation: 'played', stats: values },
    observation: { kind: 'archived_snapshot', observedAt: match.startAt + 1000 }
  };
}
const history = (count = 20, athleteId = 'a', valuesAt) =>
  Array.from({ length: count }, (_, i) => source(i + 1, athleteId, valuesAt?.(i)));
const line = (value, extra = {}) => ({ value, kind: 'synthetic_research', ...extra });
const observed = (value, extra = {}) => line(value, { kind: 'observed_bookmaker', ...extra });
const candidate = (observationId, overrides = {}) => {
  const chosen = overrides.target ?? target();
  return { observationId, target: chosen, targetEvidence: { ...chosen, sourceRef: 'target-receipt' },
    evidenceMode: 'strict_point_in_time', market: 'PTS', line: line(2.5), ...overrides };
};
const request = (candidates, historyByAthlete = { a: history() }, extra = {}) =>
  ({ schemaVersion: 1, reportCutoff: time(40), datasetKind: 'synthetic', candidates, historyByAthlete, ...extra });
const flat = result => result.groups.flatMap(group => group.observations);
const keyed = result => Object.fromEntries(flat(result).map(row => [row.observationId, row]));
const codes = row => row.explanations.map(item => item.code);

test('all markets reuse joint statistics, projection and probability outputs exactly', () => {
  const items = markets.map(market => candidate(market, { market }));
  const rows = history();
  const report = rank(request(items, { a: rows }));
  const match = target();
  const adapted = adaptHistoricalEvidence({ evidence: rows, cutoff: match.cutoff,
    athleteId: 'a', season: 2026, phase: 'regular' });
  const lines = Object.fromEntries(markets.map(market => [market, 2.5]));
  const profile = buildPlayerStatisticalFeatures({ ...adapted.featureInput, lines });
  const point = projectPlayerMarkets(profile);
  const probability = estimateMarketProbabilities({ profile, lines: Object.fromEntries(markets.map(market => [market, line(2.5)])) });
  assert.equal(report.summary.researchReady, 8);
  assert.deepEqual(Object.keys(keyed(report)).sort(), [...markets].sort());
  for (const row of flat(report)) {
    assert.equal(row.pointProjection.modelVersion, point.modelVersion);
    assert.deepEqual(row.pointProjection, { modelVersion: point.modelVersion, ...point.markets[row.market] });
    assert.deepEqual(row.probabilities, probability.markets[row.market].models);
    assert.deepEqual(row.disagreement, probability.markets[row.market].disagreement);
    assert.equal(row.training.admittedEventIds.length, 20);
  }
  assert.equal(keyed(report).PRA.pointProjection.projection, 5);
});

test('accepts multiple athletes and events with structural linkage and verified opponent context', () => {
  const first = target('a', 30);
  const second = target('b', 31);
  const report = rank(request([
    candidate('first', { target: first }),
    candidate('second', { target: { ...second, opponentId: null }, targetEvidence: { ...second, sourceRef: 'b-link' } })
  ], { a: history(), b: history(20, 'b') }));
  assert.equal(report.summary.totalObservations, 2);
  assert.equal(keyed(report).second.target.athleteId, 'b');
  assert.equal(keyed(report).second.target.eventId, 'event-31');
  assert.equal(keyed(report).second.target.opponentId, 'blue');
  assert.equal(keyed(report).second.evidence.verifiedOpponentId, 'blue');
  assert.equal(keyed(report).second.evidence.pointInTimeIndependentlyVerified, null);
});

test('missing lines preserve point research while malformed and late lines are quarantined', () => {
  const match = target();
  const report = rank(request([
    candidate('missing', { line: null }), candidate('invalid', { line: line(2.25) }),
    candidate('late', { line: observed(3.5, { observedAt: match.cutoff, sourceId: 'book', availabilityRef: 'record' }) }),
    candidate('linked-late', { line: line(4.5, { derivedFromEventIds: [match.eventId] }) })
  ]));
  const rows = keyed(report);
  assert.equal(rows.missing.classification, 'missing_line');
  assert.ok(rows.missing.pointProjection.eligible);
  assert.equal(rows.missing.probabilities.P0.probabilities, null);
  assert.equal(rows.invalid.classification, 'invalid_or_conflicting_input');
  assert.ok(codes(rows.invalid).includes('invalid_market_line'));
  assert.ok(codes(rows.late).includes('line_at_or_after_cutoff'));
  assert.ok(codes(rows['linked-late']).includes('line_uses_ineligible_history'));
  assert.equal(rows.late.probabilities.P1.probabilities, null);
  assert.equal(report.summary.invalidOrAbstained, 4);
});

test('strict training excludes target and future rows and known late revisions', () => {
  const late = source(20, 'a', stats(99));
  late.observation.observedAt = target().cutoff;
  const report = rank(request([candidate('first')], { a: [...history(), late, source(30, 'a', stats(120)), source(32)] }));
  const row = keyed(report).first;
  assert.equal(row.pointProjection.projection, 2);
  assert.equal(row.training.chronologyExclusions.scopeOrTarget, 1);
  assert.equal(row.training.adapterQuality.rejectedRowsByReason.snapshot_at_or_after_cutoff, 1);
  assert.equal(row.training.adapterQuality.rejectedRowsByReason.start_at_or_after_cutoff, 1);
  assert.ok(!row.training.admittedEventIds.includes('event-30'));
});

test('keeps strict, retrospective, synthetic and observed groups separate', () => {
  const match = target();
  const old = observed(2.5, { originalLine: '2.50', observedAt: match.cutoff - 1000,
    sourceId: 'book', availabilityRef: 'record', bookmaker: 'Example' });
  const retro = history().map(row => ({ ...row, observation: { kind: 'retrospective_download' } }));
  retro[0].observation.availableAt = match.cutoff;
  delete retro[1].event.finalAt;
  const report = rank(request([
    candidate('strict-synthetic'), candidate('strict-observed', { line: old }),
    candidate('retro-synthetic', { evidenceMode: 'retrospective_chronological' }),
    candidate('retro-observed', { evidenceMode: 'retrospective_chronological', line: old })
  ], { a: [...history(), ...retro] }));
  assert.equal(report.groups.length, 4);
  const rows = keyed(report);
  assert.equal(rows['strict-synthetic'].training.admittedEventIds.length, 20);
  assert.equal(rows['retro-synthetic'].training.admittedEventIds.length, 18);
  assert.equal(rows['retro-synthetic'].training.chronologyExclusions.knownLateRetrospectiveValues, 1);
  assert.equal(rows['retro-synthetic'].training.chronologyExclusions.missingRetrospectiveCompletion, 1);
  assert.equal(rows['retro-synthetic'].evidence.pointInTimeIndependentlyVerified, false);
  assert.ok(codes(rows['retro-synthetic']).includes('retrospective_evidence_only'));
  assert.equal(rows['strict-observed'].line.originalLine, '2.50');
  assert.equal(rows['strict-observed'].line.observedAt, old.observedAt);
  assert.equal(rows['strict-observed'].evidence.currentBookmakerAvailability, null);
  assert.equal(report.summary.syntheticObservations, 2);
  assert.equal(report.summary.observedBookmakerObservations, 2);
});

test('preserves unknown archive coverage and explicit incomplete archive gaps', () => {
  const ids = history().map(row => row.event.id);
  const report = rank(request([
    candidate('unknown'),
    candidate('incomplete', { line: line(3.5), archiveCoverage: { status: 'complete',
      sourceRef: 'archive', appearanceIds: [...ids.slice(0, 19), 'gap'] } }),
    candidate('complete', { line: line(4.5), archiveCoverage: { status: 'complete', sourceRef: 'archive', appearanceIds: ids } })
  ]));
  assert.deepEqual(flat(report).map(row => row.observationId), ['complete', 'incomplete', 'unknown']);
  const rows = keyed(report);
  assert.equal(rows.unknown.archiveCoverage.status, 'unknown');
  assert.equal(rows.unknown.history.validSampleSize, 20);
  assert.equal(rows.incomplete.archiveCoverage.status, 'known_incomplete');
  assert.deepEqual(rows.incomplete.archiveCoverage.missingEventIds, ['gap']);
  assert.ok(codes(rows.incomplete).includes('archive_incomplete'));
});

test('rejects duplicate IDs, quarantines duplicate observations and preserves distinct timestamps', () => {
  const record = observed(2.5, { sourceId: 'book', observedAt: time(24), availabilityRef: 'record' });
  assert.throws(() => rank(request([candidate('same'), candidate('same')])), /unique/);
  const report = rank(request([
    candidate('duplicate-1'), candidate('duplicate-2'),
    candidate('obs-1', { line: record }), candidate('obs-2', { line: { ...record, observedAt: time(25) } })
  ]));
  const rows = keyed(report);
  for (const id of ['duplicate-1', 'duplicate-2']) {
    assert.equal(rows[id].classification, 'invalid_or_conflicting_input');
    assert.ok(codes(rows[id]).includes('duplicate_observation'));
  }
  assert.equal(rows['obs-1'].classification, 'research_ready');
  assert.equal(rows['obs-2'].classification, 'research_ready');
});

test('quarantines contradictory declarations, linked identity mismatches and historical conflicting copies', () => {
  const conflict = { ...target(), teamId: 'blue', opponentId: 'red' };
  const b = target('b', 31);
  const wrongHistory = source(1, 'b');
  wrongHistory.result.athleteId = 'wrong';
  const report = rank(request([
    candidate('reference'), candidate('declaration', { target: conflict, market: 'REB' }),
    candidate('linked', { target: b, targetEvidence: { ...b, eventId: 'wrong', sourceRef: 'ref' } }),
    candidate('separate', { target: target('b', 32) })
  ], { a: history(), b: [...history(20, 'b'), wrongHistory] }));
  const rows = keyed(report);
  assert.ok(codes(rows.reference).includes('conflicting_target_identity'));
  assert.ok(codes(rows.declaration).includes('conflicting_target_identity'));
  assert.ok(codes(rows.linked).includes('contradictory_target_evidence'));
  assert.ok(codes(rows.separate).includes('historical_identity_mismatch'));
  assert.ok(codes(rows.separate).includes('historical_event_conflict'));
  assert.ok(!rows.separate.training.admittedEventIds.includes('event-1'));
});

test('declared event phase and exact athlete-team conflicts exclude only the contradicting historical rows in both modes', () => {
  for (const evidenceMode of ['strict_point_in_time', 'retrospective_chronological']) {
    const rows = history();
    if (evidenceMode === 'retrospective_chronological') {
      for (const row of rows) row.observation = { kind: 'retrospective_download' };
    }
    const earlierPhase = { ...target('a', 18), phase: 'postseason' };
    const earlierTeam = { ...target('a', 19), teamId: 'blue', opponentId: 'red' };
    const observations = [
      candidate('phase', { target: earlierPhase, evidenceMode }),
      candidate('team', { target: earlierTeam, evidenceMode }),
      candidate('matching', { target: target('a', 20), evidenceMode }),
      candidate('later', { evidenceMode })
    ];
    const report = rank(request(observations, { a: rows }));
    const later = keyed(report).later;
    assert.deepEqual(later.training.chronologyExclusions.declaredPhaseConflictEventIds, ['event-18']);
    assert.deepEqual(later.training.chronologyExclusions.declaredAthleteTeamConflictEventIds, ['event-19']);
    assert.equal(later.training.chronologyExclusions.conflictingDeclaredEvents, 2);
    assert.ok(codes(later).includes('historical_event_conflict'));
    assert.deepEqual(later.training.admittedEventIds,
      rows.map(row => row.event.id).filter(id => !['event-18', 'event-19'].includes(id)));
    assert.equal(later.classification, 'research_ready');
    assert.equal(report.bettingRecommendations.count, 0);
    assert.deepEqual(rank(request([...observations].reverse(), { a: rows })), report);
  }
});

test('team assignments are scoped to an exact game and athlete, preserving trades and undeclared players', () => {
  for (const evidenceMode of ['strict_point_in_time', 'retrospective_chronological']) {
    const rows = history();
    if (evidenceMode === 'retrospective_chronological') {
      for (const row of rows) row.observation = { kind: 'retrospective_download' };
    }
    rows[17].result.teamId = 'blue';
    const observations = [
      candidate('before-trade', { target: { ...target('a', 18), teamId: 'blue', opponentId: 'red' }, evidenceMode }),
      candidate('after-trade', { target: target('a', 19), evidenceMode }),
      candidate('other-athlete', { target: { ...target('b', 20), teamId: 'blue', opponentId: 'red' }, evidenceMode }),
      candidate('later', { evidenceMode })
    ];
    const later = keyed(rank(request(observations, { a: rows }))).later;
    assert.deepEqual(later.training.admittedEventIds, rows.map(row => row.event.id));
    assert.deepEqual(later.training.chronologyExclusions.declaredAthleteTeamConflictEventIds, []);
    assert.deepEqual(later.training.chronologyExclusions.declaredPhaseConflictEventIds, []);
  }
});

test('classifications distinguish partial results, no statistical evidence and unknown observed provenance', () => {
  const report = rank(request([
    candidate('no-source', { targetEvidence: null }),
    candidate('partial-models', { target: target('b', 31) }),
    candidate('no-stats', { target: target('c', 32) }),
    candidate('line-unverified', { line: observed(8.5) })
  ], {
    a: history(), b: history(12, 'b'),
    c: history(20, 'c', () => ({ MIN: 20 }))
  }));
  const rows = keyed(report);
  assert.equal(rows['no-source'].classification, 'partial_research');
  assert.equal(rows['partial-models'].classification, 'partial_research');
  assert.ok(rows['partial-models'].probabilities.P0.eligible);
  assert.equal(rows['partial-models'].pointProjection.projection, null);
  assert.equal(rows['no-stats'].classification, 'insufficient_evidence');
  assert.equal(rows['no-stats'].history.validSampleSize, 0);
  assert.equal(rows['line-unverified'].classification, 'partial_research');
  assert.ok(codes(rows['line-unverified']).includes('strict_line_availability_unverified'));
});

test('ordering follows structural evidence before coverage and is stable under permutations', () => {
  const items = [
    candidate('z-smaller', { target: target('b', 31) }),
    candidate('a-larger', { target: target('a', 30) }),
    candidate('z-tie', { target: target('c', 32), line: line(3.5) }),
    candidate('a-tie', { target: target('c', 32), line: line(5.5) }),
    candidate('weak', { target: target('a', 30), line: line(6.5), targetEvidence: null })
  ];
  const histories = { a: history(), b: history(15, 'b'), c: history(18, 'c') };
  const forward = rank(request(items, histories));
  const reverse = rank(request([...items].reverse(), histories));
  assert.deepEqual(reverse, forward);
  assert.deepEqual(flat(forward).map(row => row.observationId),
    ['a-larger', 'a-tie', 'z-tie', 'z-smaller', 'weak']);
});

test('a higher Over probability never breaks a structural tie and no model validates a pick', () => {
  const report = rank(request([
    candidate('z-high-over', { line: line(0.5), independentlyVerified: true }),
    candidate('a-low-over', { line: line(1e6), validated: true })
  ], undefined, { validated: true }));
  assert.deepEqual(flat(report).map(row => row.observationId), ['a-low-over', 'z-high-over']);
  const rows = keyed(report);
  assert.ok(rows['z-high-over'].probabilities.P0.probabilities.over > rows['a-low-over'].probabilities.P0.probabilities.over);
  assert.equal(rows['a-low-over'].disagreement.over, 0);
  assert.equal(report.summary.researchReady, 2);
  assert.equal(report.summary.validatedBettingRecommendations, 0);
  assert.deepEqual(report.bettingRecommendations, { status: 'no_validated_betting_recommendations', count: 0 });
});

test('supports empty input, rejects malformed context and returns deterministic JSON without mutation', () => {
  const empty = rank(request([], {}));
  assert.deepEqual(empty.groups, []);
  assert.equal(empty.summary.totalObservations, 0);
  assert.equal(empty.bettingRecommendations.count, 0);
  const input = request([candidate('one')]);
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const before = JSON.stringify(input);
  const result = rank(freeze(input));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(rank(input), result);
  assert.equal(JSON.stringify(input), before);
  assert.throws(() => rank({ ...input, schemaVersion: 2 }), /version 1/);
  const bad = rank(request([candidate('bad', { target: { ...target(), cutoff: target().startAt } })]));
  assert.equal(keyed(bad).bad.classification, 'invalid_or_conflicting_input');
});

test('runs in an isolated VM without network, filesystem or external imports', async () => {
  const deny = () => { throw new Error('Unexpected host operation'); };
  const context = createContext({ fetch: deny, XMLHttpRequest: deny, WebSocket: deny, structuredClone });
  const names = ['research-candidate-ranking', 'probability-evaluation', 'probability-evaluation-metrics',
    'legacy-probability-comparators', 'chronological-evaluation', 'chronological-evaluation-metrics',
    'historical-evidence-adapter', 'player-statistical-features', 'player-projection',
    'market-probabilities', 'market-count-distributions'];
  const sources = new Map(names.map(name => {
    const filename = name + '.mjs';
    return ['./' + filename, new SourceTextModule(readFileSync(new URL('../' + filename, import.meta.url), 'utf8'), {
      context, importModuleDynamically: deny
    })];
  }));
  const entry = sources.get('./research-candidate-ranking.mjs');
  await entry.link(specifier => sources.get(specifier) ?? deny());
  await entry.evaluate();
  const result = entry.namespace.rankResearchCandidates(request([candidate('one')]));
  assert.equal(result.summary.researchReady, 1);
});
