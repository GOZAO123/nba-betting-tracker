import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { freezeCohort, evaluateCohort } from '../tools/cohort-admission.mjs';

const start = Date.UTC(2026, 10, 25, 2);
const dayMs = 86400000;
const proof = { identity: 'verified', integrity: 'verified', revision: 'resolved', chronology: 'verified' };
const stats = MIN => ({ PTS: 22, REB: 7, AST: 4, '3PT': 3, MIN });
const empty = datasetKind => ({ datasetKind, historyByAthlete: {}, outcomes: [] });
const uuid = n => '11111111-2222-4333-8444-' + String(n).padStart(12, '0');

function candidate({ athlete = 'fixtureAthlete', event = 'fixtureEvent', team = 'fixtureTeam',
  date = '2026-11-24', at = start } = {}) {
  const native = { athleteId: athlete, eventId: event, teamId: team };
  return { native, day: date, season: 2027, targetEvidence: {
    target: { ...native, startAt: at, cutoff: at - 600000, season: 2027, teamIds: [team, 'opposingTeam'] },
    timing: 'qualified', proof
  }};
}

function inventory(candidates = [candidate()], overrides = {}) {
  return {
    datasetKind: 'synthetic', evidenceMode: 'strict_point_in_time', season: 2027, phase: 'regular',
    fromDay: '2026-10-20', holdoutDay: '2026-11-15', untilDay: '2026-12-02',
    thresholds: { minPairs: 1, minPlayers: 1, minEvents: 1 }, candidates, ...overrides
  };
}

function sample({ eventId, athleteId, teamId, startAt }, minutes, seconds, extras = {}) {
  return { proof,
    ...(seconds == null ? { minutesPrecision: 'whole_minutes' }
      : { minutesPrecision: 'exact_seconds', exactSeconds: seconds }),
    row: {
      event: { id: eventId, startAt, finalAt: startAt + 7200000, season: 2027, phase: 'regular',
        teamIds: [teamId, 'opposingTeam'], status: 'final' },
      result: { eventId, athleteId, teamId, status: 'final', participation: 'played', stats: stats(minutes) },
      observation: { kind: 'archived_snapshot', observedAt: startAt + 10800000 },
      ...extras
    }};
}

function evidenceFor(candidates, length = 20) {
  const evidence = empty('synthetic');
  candidates.forEach((row, i) => {
    const target = row.targetEvidence.target;
    evidence.historyByAthlete[target.athleteId] ??= Array.from({ length }, (_, week) => sample({
      ...target, eventId: 'earlier' + week + '_' + i, startAt: target.startAt - (length - week) * dayMs
    }, week < length - 5 ? 20 : 30));
    evidence.outcomes.push({ eventId: target.eventId, athleteId: target.athleteId, evidence: [sample(target, 35)] });
  });
  return evidence;
}
const run = (input, evidence = empty(input.datasetKind)) => evaluateCohort(input, evidence, freezeCohort(input).cohortSha256);
const count = (report, reason) => report.admission.allReasons[reason];

test('exact canonical duplicates collapse, preserve the raw denominator, and are order invariant', () => {
  const a = candidate();
  const b = candidate({ athlete: 'anotherAthlete' });
  const first = freezeCohort(inventory([a, b, structuredClone(a)]));
  const second = freezeCohort(inventory([b, structuredClone(a), a]));
  assert.equal(first.rawSuppliedRows, 3);
  assert.equal(first.targets, 2);
  assert.deepEqual(first, second);
  assert.notEqual(first.cohortSha256, freezeCohort(inventory([a, b])).cohortSha256);
});

test('same native player-game with incompatible evidence has one primary exclusion', () => {
  const a = candidate();
  const b = structuredClone(a);
  b.targetEvidence.target.cutoff--;
  const report = run(inventory([a, b]));
  assert.equal(report.rawSuppliedRows, 2);
  assert.equal(report.admission.excluded, 1);
  assert.equal(report.admission.primaryReasons.duplicate_conflict, 1);
  assert.equal(report.admission.defectivePrimary, 1);
});

test('a same-event conflict spanning the partition boundary moves all its rows out of both periods', () => {
  const a = candidate({ date: '2026-11-14' });
  const b = candidate({ date: '2026-11-15', athlete: 'anotherAthlete' });
  const report = run(inventory([a, b]));
  assert.equal(report.periods.development.screened.targets, 0);
  assert.equal(report.periods.holdout.screened.targets, 0);
  assert.equal(report.periods.unassigned.admission.primaryReasons.duplicate_conflict, 2);
});

test('a verified event stays together and frozen split or model input scope changes fail before evaluation', () => {
  const a = candidate({ event: 'early', date: '2026-11-10', at: start - 14 * dayMs });
  const b = candidate();
  const c = candidate({ athlete: 'anotherAthlete' });
  const initial = inventory([a, b, c]);
  const frozen = freezeCohort(initial);
  assert.equal(frozen.development.targets, 1);
  assert.equal(frozen.holdout.targets, 2);
  assert.equal(frozen.holdout.games, 1);
  const changed = { ...initial, holdoutDay: '2026-11-12' };
  assert.throws(() => evaluateCohort(changed, empty('synthetic'), frozen.cohortSha256), /COHORT_FINGERPRINT_MISMATCH/);
});

test('historical chronology excludes a future game and the target game', () => {
  const row = candidate();
  const input = inventory([row]);
  const evidence = evidenceFor([row], 5);
  const actual = row.targetEvidence.target;
  const history = evidence.historyByAthlete[actual.athleteId];
  history.push(sample({ ...actual, eventId: 'future', startAt: start + dayMs }, 57));
  history.push(sample({ ...actual, startAt: start - 4 * dayMs }, 58));
  const report = run(input, evidence);
  assert.equal(report.periods.holdout.minutes.singleModel.last5.models.last5.meanSignedError, -5);
  assert.equal(count(report, 'history_not_available_at_cutoff'), 1);
});

test('late archive and declared late availability stay out of strict history', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const [a, b] = evidence.historyByAthlete.fixtureAthlete;
  a.row.observation.observedAt = start;
  b.row.observation.observedAt = start + dayMs;
  b.row.observation.availableAt = start;
  const report = run(inventory([row]), evidence);
  assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(count(report, 'history_not_available_at_cutoff'), 1);
});

test('retrospective mode requires qualifying completion and respects a later availability statement', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const wrappers = evidence.historyByAthlete.fixtureAthlete;
  for (const w of wrappers) w.row.observation = { kind: 'retrospective_download', observedAt: start + dayMs };
  const input = inventory([row], { evidenceMode: 'retrospective_chronological' });
  assert.equal(run(input, evidence).periods.holdout.minutes.forecastCounts.last5.targets, 1);
  assert.equal(run(inventory([row]), evidence).periods.holdout.minutes.forecastCounts.last5.targets, 0);
  wrappers[0].row.observation.availableAt = start;
  assert.equal(run(input, evidence).periods.holdout.minutes.forecastCounts.last5.targets, 0);
  delete wrappers[0].row.observation.availableAt;
  delete wrappers[0].row.event.finalAt;
  assert.equal(run(input, evidence).periods.holdout.minutes.forecastCounts.last5.targets, 0);
});

test('identity mismatch in outcomes and history cannot create a qualifying pair', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  evidence.outcomes[0].evidence[0].row.result.teamId = 'wrongTeam';
  evidence.historyByAthlete.fixtureAthlete[0].row.result.athleteId = 'wrongPlayer';
  const report = run(inventory([row]), evidence);
  assert.equal(report.admission.verifiedPlayedTargets.targets, 0);
  assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(count(report, 'identity_unverified'), 1);
});

test('outcome linkage stays separate and postponed, DNP and unknown participation never score', () => {
  const row = candidate();
  const input = inventory([row]);
  for (const [status, reason, change] of [
    ['mismatched event', 'identity_unverified', w => { w.row.result.eventId = 'wrongEvent'; }],
    ['postponed', 'outcome_unverified', w => { w.row.event.status = 'postponed'; }],
    ['DNP', 'did_not_play', w => { w.row.result.participation = 'dnp'; w.row.result.stats = null; }],
    ['unknown', 'participation_unverified', w => { delete w.row.result.participation; }],
    ['incomplete', 'outcome_unverified', w => { w.row.result.status = 'scheduled'; }]
  ]) {
    const evidence = evidenceFor([row], 5);
    change(evidence.outcomes[0].evidence[0]);
    const report = run(input, evidence);
    assert.equal(report.periods.holdout.minutes.eligibleOutcomes.targets, 0, status);
    assert.equal(count(report, reason), 1, status);
  }
});

test('conflicting eligible history is quarantined and contradictory outcome minutes remain unavailable', () => {
  const row = candidate();
  const input = inventory([row]);
  const evidence = evidenceFor([row], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const conflict = structuredClone(history[0]);
  conflict.row.result.stats.MIN = 31;
  history.push(conflict);
  const outcome = structuredClone(evidence.outcomes[0].evidence[0]);
  outcome.row.result.stats.MIN = 36;
  evidence.outcomes[0].evidence.push(outcome);
  const report = run(input, evidence);
  assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(report.periods.holdout.minutes.eligibleOutcomes.targets, 0);
  assert.equal(count(report, 'revision_ambiguity'), 1);
});

test('whole reported minutes and exact seconds preserve separate precision and numerical errors', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const w = evidence.outcomes[0].evidence[0];
  const initial = run(inventory([row]), evidence).periods.holdout.minutes;
  assert.deepEqual(initial.outcomePrecision, { exact_seconds: 0, whole_minutes: 1 });
  assert.equal(initial.singleModel.last5.models.last5.mae, 5);
  w.minutesPrecision = 'exact_seconds';
  w.exactSeconds = 2101;
  w.row.result.stats.MIN = 2101 / 60;
  const report = run(inventory([row]), evidence).periods.holdout.minutes;
  assert.equal(report.outcomePrecision.exact_seconds, 1);
  assert.ok(Math.abs(report.singleModel.last5.models.last5.mae - (5 + 1 / 60)) < 1e-10);
  delete w.exactSeconds;
  assert.equal(run(inventory([row]), evidence).periods.holdout.minutes.eligibleOutcomes.targets, 0);
});

test('unknown training precision abstains for minutes without changing published point forecasts', () => {
  const row = candidate();
  const evidence = evidenceFor([row]);
  delete evidence.historyByAthlete.fixtureAthlete[19].minutesPrecision;
  const report = run(inventory([row]), evidence).periods.holdout;
  assert.equal(report.minutes.forecastCounts.M3.targets, 0);
  assert.equal(report.minutes.forecastCounts.last5.targets, 0);
  assert.equal(report.markets.PTS.forecastCounts.M3.targets, 1);
  assert.equal(report.minutes.legacyM2, 'no_standalone_minutes_output');
});

test('minutes and market comparisons use identical paired targets and report chronological coverage', () => {
  const a = candidate();
  const b = candidate({ athlete: 'anotherAthlete', event: 'otherEvent', date: '2026-11-25', at: start + dayMs });
  const evidence = evidenceFor([a]);
  const partial = evidenceFor([b], 5);
  Object.assign(evidence.historyByAthlete, partial.historyByAthlete);
  evidence.outcomes.push(...partial.outcomes);
  const { minutes, markets } = run(inventory([a, b]), evidence).periods.holdout;
  assert.equal(minutes.singleModel.last5.targets, 2);
  assert.equal(minutes.singleModel.last20.targets, 1);
  assert.equal(minutes.pairs.last5_minus_last20.targets, 1);
  assert.equal(minutes.pairs.last5_minus_last20.pairedAbsoluteErrorDifference, -7.5);
  assert.equal(minutes.pairs.last5_minus_last20.players, 1);
  assert.equal(minutes.pairs.last5_minus_last20.games, 1);
  assert.equal(minutes.pairs.last5_minus_last20.firstDay, '2026-11-24');
  assert.equal(markets.PRA.pairs.M0_minus_M1.targets, 1);
});

test('raw genuine coverage can validly return an empty cohort without copying input IDs', () => {
  const native = { eventId: uuid(41), athleteId: uuid(42), teamId: uuid(43) };
  const input = inventory([{ native, day: '2026-11-22', season: 2027 }], {
    datasetKind: 'historical', thresholds: { minPairs: 30, minPlayers: 10, minEvents: 10 }
  });
  const report = run(input);
  assert.equal(report.evaluationStatus, 'no_eligible_pairs');
  assert.equal(report.admission.evidenceQualifiedTargets.targets, 0);
  assert.equal(report.admission.primaryReasons.identity_unverified, 1);
  assert.equal(count(report, 'missing_independent_timing'), 1);
  assert.equal(report.admission.defectivePrimary, 0);
  assert.ok(!JSON.stringify(report).includes(native.athleteId));
  assert.throws(() => run(input, empty('synthetic')), /MIXED_DATASET/);
});

test('historical evidence must have a matching attested row fingerprint and qualifying chronology', () => {
  const native = { eventId: uuid(51), athleteId: uuid(52), teamId: uuid(53) };
  const row = candidate({ event: native.eventId, athlete: native.athleteId, team: native.teamId });
  const input = inventory([row], { datasetKind: 'historical', thresholds: { minPairs: 30, minPlayers: 10, minEvents: 10 } });
  const evidence = evidenceFor([row], 5);
  evidence.datasetKind = 'historical';
  for (const w of [...evidence.historyByAthlete[native.athleteId], ...evidence.outcomes[0].evidence]) {
    const canon = JSON.stringify({ row: w.row, minutesPrecision: w.minutesPrecision, exactSeconds: w.exactSeconds ?? null }, (_k, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    w.proof = { ...proof, evidenceSha256: createHash('sha256').update(canon).digest('hex') };
  }
  const initial = run(input, evidence);
  assert.equal(initial.admission.verifiedPlayedTargets.targets, 1);
  assert.equal(initial.periods.holdout.minutes.singleModel.last5.status, 'insufficient_reporting_support');
  assert.equal(initial.periods.holdout.minutes.singleModel.last5.models.last5.mae, null);
  evidence.outcomes[0].evidence[0].minutesPrecision = 'exact_seconds';
  evidence.outcomes[0].evidence[0].exactSeconds = 2100;
  const changed = run(input, evidence);
  assert.equal(changed.admission.verifiedPlayedTargets.targets, 0);
  assert.equal(changed.admission.primaryReasons.source_integrity_conflict, 1);
});

test('CLI is aggregate-only for success and conflicts and redacts malformed inputs and I/O exceptions', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'nba-cohort-test-'));
  const cli = fileURLToPath(new URL('../tools/cohort-admission.mjs', import.meta.url));
  const secret = 'fixturePrivateIdentifierNeverEcho';
  const privatePath = join(scratch, secret + '.json');
  const outcomes = join(scratch, 'evidence.json');
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  function noLeak(result) {
    assert.ok(!result.stdout.includes(secret));
    assert.ok(!result.stderr.includes(secret));
    assert.ok(!result.stderr.includes(scratch));
    assert.ok(!result.stdout.includes(scratch));
  }
  try {
    const row = candidate({ athlete: secret });
    const data = inventory([row]);
    writeFileSync(privatePath, JSON.stringify(data));
    writeFileSync(outcomes, JSON.stringify(evidenceFor([row])));
    const pin = invoke('freeze', privatePath);
    assert.equal(pin.status, 0);
    noLeak(pin);
    const success = invoke('report', privatePath, outcomes, JSON.parse(pin.stdout).cohortSha256);
    assert.equal(success.status, 0);
    noLeak(success);
    const conflict = structuredClone(row);
    conflict.targetEvidence.target.cutoff--;
    writeFileSync(privatePath, JSON.stringify(inventory([row, conflict])));
    const conflictPin = invoke('freeze', privatePath);
    const rejected = invoke('report', privatePath, outcomes, JSON.parse(conflictPin.stdout).cohortSha256);
    assert.equal(rejected.status, 0);
    assert.equal(JSON.parse(rejected.stdout).admission.primaryReasons.duplicate_conflict, 1);
    noLeak(rejected);
    writeFileSync(privatePath, '{ broken ' + secret);
    const malformed = invoke('freeze', privatePath);
    assert.equal(malformed.status, 1);
    assert.deepEqual(JSON.parse(malformed.stderr), { error: 'INVALID_OR_UNREADABLE_EVIDENCE' });
    noLeak(malformed);
    const unreadable = invoke('freeze', privatePath + '.missing');
    assert.equal(unreadable.status, 1);
    noLeak(unreadable);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('native-to-canonical linkage is explicit and conflicting cross-provider athlete maps quarantine both targets', () => {
  const a = candidate();
  const b = candidate({ athlete: 'anotherNative', event: 'otherEvent', date: '2026-11-25', at: start + dayMs });
  a.targetEvidence.target.athleteId = 'commonProviderIdentity';
  b.targetEvidence.target.athleteId = 'commonProviderIdentity';
  a.targetEvidence.crossProvider = 'required';
  assert.equal(run(inventory([a])).admission.primaryReasons.identity_unverified, 1);
  a.targetEvidence.crossProvider = 'verified';
  b.targetEvidence.crossProvider = 'verified';
  const report = run(inventory([a, b]));
  assert.equal(report.admission.primaryReasons.duplicate_conflict, 2);
});

function evidencePin(wrapper) {
  const serialized = JSON.stringify({
    row: wrapper.row, minutesPrecision: wrapper.minutesPrecision ?? null, exactSeconds: wrapper.exactSeconds ?? null
  }, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(serialized).digest('hex');
}

test('independent means include all admitted played appearances and do not backfill a missing minute', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 20);
  // Missing preceding minutes put M3 below its separate coverage threshold.
  const history = evidence.historyByAthlete.fixtureAthlete;
  for (const wrapper of history.slice(0, 8)) delete wrapper.row.result.stats.MIN;
  const report = run(inventory([row]), evidence).periods.holdout.minutes;
  assert.equal(report.singleModel.last5.models.last5.mae, 5);
  assert.equal(report.forecastCounts.last20.targets, 0);
  assert.equal(report.forecastCounts.M3.targets, 0);

  const short = evidenceFor([row], 6);
  delete short.historyByAthlete.fixtureAthlete[5].row.result.stats.MIN;
  const noBackfill = run(inventory([row]), short).periods.holdout.minutes;
  assert.equal(noBackfill.forecastCounts.last5.targets, 0);
});

test('a proved DNP is not a played window member and history is sorted independently', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const dnp = sample({ ...row.targetEvidence.target, eventId: 'earlierDnp', startAt: start - dayMs / 2 }, 23);
  dnp.row.result.stats = null;
  dnp.row.result.participation = 'dnp';
  history.push(dnp);
  history.reverse();
  const report = run(inventory([row]), evidence).periods.holdout.minutes;
  assert.equal(report.singleModel.last5.models.last5.mae, 5);
  assert.equal(report.forecastCounts.M3.targets, 0);
});

test('an unresolved contemporaneous copy quarantines its entire event even if another wrapper passes', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  for (const change of [
    w => { w.proof.revision = 'ambiguous'; },
    w => { w.proof.integrity = 'unverified'; },
    w => { w.row.result.participation = 'unknown'; },
    w => { w.row.result.eventId = 'wrongEvent'; }
  ]) {
    const conflicting = structuredClone(history[0]);
    conflicting.row.result.stats.MIN = 31;
    change(conflicting);
    history.push(conflicting);
    const report = run(inventory([row]), evidence);
    assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
    assert.equal(report.periods.holdout.markets.PTS.forecastCounts.M1.targets, 0);
    assert.equal(count(report, 'revision_ambiguity'), 1);
    history.pop();
  }
});

test('historical row fingerprint failure cannot be filtered aside to score the remaining event copy', () => {
  const native = { eventId: uuid(51), athleteId: uuid(52), teamId: uuid(53) };
  const row = candidate({ event: native.eventId, athlete: native.athleteId, team: native.teamId });
  const input = inventory([row], { datasetKind: 'historical', thresholds: { minPairs: 30, minPlayers: 10, minEvents: 10 } });
  const evidence = evidenceFor([row], 5);
  evidence.datasetKind = 'historical';
  const history = evidence.historyByAthlete[native.athleteId];
  for (const w of [...history, ...evidence.outcomes[0].evidence]) {
    w.proof = { ...proof, evidenceSha256: evidencePin(w) };
  }
  const broken = structuredClone(history[0]);
  broken.row.result.stats.MIN = 26;
  history.push(broken);
  const result = run(input, evidence);
  assert.equal(result.periods.holdout.markets.PTS.forecastCounts.M1.targets, 0);
  assert.equal(count(result, 'source_integrity_conflict'), 1);
  assert.equal(result.prospective, false);
});

test('an independently resolved revision must bind to an eligible replacement', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const obsolete = structuredClone(history[0]);
  obsolete.row.result.stats.MIN = 29;
  obsolete.proof = { ...proof, revision: 'superseded', revisionDecision: 'verified', supersededBySha256: evidencePin(history[0]) };
  history.push(obsolete);
  const outcome = structuredClone(evidence.outcomes[0].evidence[0]);
  outcome.row.result.stats.MIN = 33;
  outcome.proof = { ...proof, revision: 'superseded', revisionDecision: 'verified',
    supersededBySha256: evidencePin(evidence.outcomes[0].evidence[0]) };
  evidence.outcomes[0].evidence.push(outcome);
  const report = run(inventory([row]), evidence);
  assert.equal(report.periods.holdout.minutes.singleModel.last5.models.last5.mae, 5);
  obsolete.proof.supersededBySha256 = 'f'.repeat(64);
  outcome.proof.revisionDecision = 'unverified';
  const unresolved = run(inventory([row]), evidence);
  assert.equal(unresolved.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(unresolved.periods.holdout.minutes.eligibleOutcomes.targets, 0);
});

test('a relevant contradictory revision is late for the earlier cutoff only', () => {
  const early = candidate({ event: 'earlyTarget', date: '2026-11-14', at: start - 11 * dayMs });
  const late = candidate();
  const evidence = evidenceFor([early, late], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const revised = structuredClone(history[0]);
  revised.row.result.stats.MIN = 31;
  revised.proof = { ...proof, revision: 'ambiguous' };
  revised.row.observation.observedAt = early.targetEvidence.target.startAt + dayMs;
  history.push(revised);
  const report = run(inventory([early, late]), evidence);
  assert.equal(report.periods.development.minutes.singleModel.last5.models.last5.mae, 5);
  assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(report.periods.development.admission.allReasons.revision_ambiguity, 0);
  assert.equal(report.periods.holdout.admission.allReasons.revision_ambiguity, 1);
});

test('unrelated malformed evidence does not block a valid cohort and cannot surface private fields', () => {
  const row = candidate();
  const input = inventory([row]);
  const evidence = evidenceFor([row], 5);
  const secret = 'fixtureNeverEchoOpaqueProviderKey';
  evidence.historyByAthlete.fixtureAthlete.push(null, { row: { event: { id: secret, phase: 'preseason' } } });
  const report = run(input, evidence);
  assert.equal(report.periods.holdout.minutes.singleModel.last5.models.last5.mae, 5);
  assert.ok(!JSON.stringify(report).includes(secret));
});

test('the frozen opposing team must match before minutes or market outcomes qualify', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 20);
  evidence.outcomes[0].evidence[0].row.event.teamIds[1] = 'differentOpponent';
  const report = run(inventory([row]), evidence);
  assert.equal(report.admission.pairable, 0);
  assert.equal(report.periods.holdout.minutes.eligibleOutcomes.targets, 0);
  assert.equal(report.periods.holdout.markets.PTS.eligibleOutcomes.targets, 0);
  assert.equal(report.periods.holdout.markets.PTS.forecastCounts.M1.targets, 1);
});

test('genuine reporting floor cannot be lowered while synthetic fixtures have their own policy', () => {
  const current = inventory([], { datasetKind: 'historical', thresholds: { minPairs: 29, minPlayers: 10, minEvents: 10 } });
  assert.throws(() => freezeCohort(current), /INVALID_INPUT/);
  const report = run(inventory([candidate()]), evidenceFor([candidate()]));
  assert.equal(report.admission.pairable, 1);
  assert.equal(report.interpretation, 'software_validation_only');
  assert.equal(report.prospective, false);
});


test('a later resolved replacement does not erase the verified earlier as-of record', () => {
  const early = candidate({ event: 'earlyTarget', date: '2026-11-14', at: start - 11 * dayMs });
  const late = candidate();
  const evidence = evidenceFor([early, late], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const replacement = structuredClone(history[0]);
  replacement.row.result.stats.MIN = 31;
  replacement.row.observation.observedAt = early.targetEvidence.target.startAt + dayMs;
  history[0].proof = { ...proof, revision: 'superseded', revisionDecision: 'verified',
    supersededBySha256: evidencePin(replacement) };
  history.push(replacement);
  const report = run(inventory([early, late]), evidence);
  assert.equal(report.periods.development.minutes.singleModel.last5.models.last5.mae, 5);
  assert.ok(Math.abs(report.periods.holdout.minutes.singleModel.last5.models.last5.mae - 4.8) < 1e-10);
});


test('late retrieval cannot erase an independently attested earlier availability conflict', () => {
  const row = candidate();
  const evidence = evidenceFor([row], 5);
  const history = evidence.historyByAthlete.fixtureAthlete;
  const revision = structuredClone(history[0]);
  revision.row.result.stats.MIN = 31;
  revision.row.observation.observedAt = start + dayMs;
  revision.row.observation.availableAt = start - dayMs;
  revision.proof = { ...proof, revision: 'ambiguous' };
  history.push(revision);
  const report = run(inventory([row]), evidence);
  assert.equal(report.periods.holdout.minutes.forecastCounts.last5.targets, 0);
  assert.equal(count(report, 'revision_ambiguity'), 1);
});
