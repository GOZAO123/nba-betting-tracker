import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preserveProspectiveForecast, reconcileProspectiveForecast } from '../tools/prospective-forecast.mjs';
import { generateEvidenceBridgeReport } from '../tools/offline-evidence-bridge.mjs';
import { validateResearchReport } from '../research-center-report.mjs';

const fixture = file => fileURLToPath(new URL('./fixtures/evidence-bridge/' + file, import.meta.url));
const exportFile = fixture('synthetic-collector-export.json');
const saved = JSON.parse(readFileSync(exportFile)).content.attempts[0].observation;
const MINUTE = 60000;
const capture = Date.parse(saved.body.capturedAt);
const scheduledStartAt = saved.body.scope.start;
const cutoff = capture + MINUTE;
const generation = capture + 2 * MINUTE;
const actualStartAt = scheduledStartAt + 5 * MINUTE;
const target = { eventId: '201', athleteId: '701', teamId: '601', opponentId: '602',
  season: 2027, phase: 'regular', scheduledStartAt, seasonSourceRef: 'synthetic-season-context' };
const tempRoot = resolve(tmpdir());
const scratch = mkdtempSync(join(tempRoot, 'nba-prospective-test-'));
after(() => {
  if (/^nba-prospective-test-[A-Za-z0-9]+$/.test(relative(tempRoot, scratch))) {
    rmSync(scratch, { recursive: true, force: true });
  }
});
function history(kind = 'archived_snapshot') {
  return Array.from({ length: 20 }, (_, i) => {
    const startAt = capture - (20 - i) * 86400000;
    const eventId = String(900 + i);
    return {
      event: { id: eventId, startAt, finalAt: startAt + 2 * 3600000, status: 'final', season: 2027,
        phase: 'regular', teamIds: ['601', '602'] },
      result: { eventId, athleteId: '701', teamId: '601', status: 'final', participation: 'played',
        stats: { PTS: 14 + i % 4, REB: 6, AST: 4, '3PT': 1, MIN: 28 + i % 4 } },
      observation: { kind, observedAt: kind === 'archived_snapshot' ? startAt + 3 * 3600000 : cutoff + MINUTE }
    };
  });
}
const request = changes => ({
  schemaVersion: 1, datasetKind: 'synthetic', evidenceMode: 'strict_point_in_time',
  observationDigest: saved.digest, target: { ...target }, cutoff, history: history(), ...changes
});
const preserve = (outDirectory, changes, clock = () => generation, input = exportFile) =>
  preserveProspectiveForecast({ exportFile: input, request: request(changes), outDirectory, syntheticClock: clock });
const evidence = changes => ({
  ...target, schemaVersion: 1, status: 'started', actualStartAt, observedAt: actualStartAt + MINUTE,
  sourceRef: 'synthetic-game-start-evidence', ...changes
});
const reconcile = (directory, outputFile, details) => reconcileProspectiveForecast({
  forecastDirectory: directory, confirmationFile: outputFile, actualEvidence: details,
  syntheticClock: () => actualStartAt + 2 * MINUTE
});

test('preserves a complete pregame forecast and receipt while actual start is unknown', () => {
  const directory = join(scratch, 'happy');
  const times = [generation, generation + 10, generation + 20];
  const result = preserve(directory, { generatedAt: 0, preservedAt: 0 }, () => times.shift());
  const forecast = result.forecast.record;
  assert.equal(forecast.datasetKind, 'synthetic');
  assert.equal(forecast.target.actualStartAt, null);
  assert.equal(forecast.target.scheduledStartAt, scheduledStartAt);
  assert.equal(forecast.timing.pregame.observedAt, saved.body.bound.capturedAt);
  assert.equal(forecast.timing.pregame.sourceSha256, saved.body.sources.scoreboard);
  assert.equal(forecast.timing.generatedAt, generation + 10);
  assert.equal(result.publication.record.preservedAt, generation + 20);
  assert.equal(result.publication.record.forecastSha256, result.forecast.sha256);
  assert.equal(forecast.pointProjection.eligible, true);
  assert.ok(Object.values(forecast.marketProbabilities.models).every(model => model.eligible));
  assert.equal(forecast.history.admittedEventIds.length, 20);
  const observation = forecast.collector.observation;
  assert.equal(observation.originalCaptureTimestamp, saved.body.capturedAt);
  assert.equal(observation.selectedPrice, 1.875);
  assert.equal(observation.outcomes.Under.price, 2.125);
  assert.equal(observation.side, 'Over');
  assert.deepEqual(observation.lexical, { line: '12.500', price: '1.8750' });
  assert.equal(observation.bookmakerVerification, 'UNVERIFIED');
  assert.equal(forecast.validatedBettingRecommendations, 0);
  assert.throws(() => validateResearchReport(forecast), /Unsupported research report schema/);
  assert.throws(() => preserve(directory), { code: 'EEXIST' });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'forecast.json'))), result.forecast);
});

test('rejects retrospective requests, preserves synthetic separation and excludes late and target history', () => {
  assert.throws(() => preserve(join(scratch, 'wrong-kind'), { datasetKind: 'historical' }), /dataset kinds/);
  assert.throws(() => preserve(join(scratch, 'retro'), { evidenceMode: 'retrospective_chronological' }), /strict/);
  const rows = history();
  rows[0].observation.observedAt = cutoff;
  const targetRecord = structuredClone(rows[1]);
  targetRecord.event.id = targetRecord.result.eventId = target.eventId;
  rows.push(targetRecord, ...history('retrospective_download'));
  const { forecast } = preserve(join(scratch, 'filter'), { history: rows });
  assert.equal(forecast.record.history.admittedEventIds.length, 19);
  assert.ok(!forecast.record.history.admittedEventIds.includes(target.eventId));
  assert.ok(!forecast.record.history.admittedEventIds.includes('900'));
  const abstained = preserve(join(scratch, 'retro-history'), { history: history('retrospective_download') });
  assert.equal(abstained.forecast.record.pointProjection.eligible, false);
  assert.deepEqual(abstained.forecast.record.history.admittedEventIds, []);
});

test('rejects missing evidence and capture at or after cutoff, wrong target and asserted actual tip', () => {
  for (const badCutoff of [capture, capture - 1]) {
    assert.throws(() => preserve(join(scratch, 'capture-cutoff'), { cutoff: badCutoff }), /Original capture/);
  }
  assert.throws(() => preserve(join(scratch, 'future-cutoff'), { cutoff: generation + 1 }), /local generation clock/);
  assert.throws(() => preserve(join(scratch, 'wrong-team'), { target: { ...target, teamId: '602' } }), /contradicts/);
  assert.throws(() => preserve(join(scratch, 'asserted-tip'), { target: { ...target, actualStartAt } }), /later reconciliation/);
  assert.throws(() => preserve(join(scratch, 'missing-pregame'), undefined, undefined,
    fixture('synthetic-collector-exclusions.json')), /completed observation/);
});

test('rejects stale pregame evidence, late generation and late preservation', () => {
  assert.throws(() => preserve(join(scratch, 'stale'), {}, () => capture + 5 * MINUTE), /stale/);
  assert.throws(() => preserve(join(scratch, 'late-schedule'), {}, () => scheduledStartAt - 5 * MINUTE), /deadline/);
  const lateGeneration = [generation, capture + 5 * MINUTE];
  assert.throws(() => preserve(join(scratch, 'generation'), {}, () => lateGeneration.shift()), /stale/);
  const latePreservation = [generation, generation, capture + 5 * MINUTE];
  const directory = join(scratch, 'late-preservation');
  assert.throws(() => preserve(directory, {}, () => latePreservation.shift()), /stale/);
  assert.equal(existsSync(join(directory, 'forecast.json')), true);
  assert.equal(existsSync(join(directory, 'publication.json')), false);
  assert.throws(() => reconcile(directory, join(scratch, 'no-publication.json'), evidence()), { code: 'ENOENT' });
});

test('records independent confirmations without rewriting the original forecast', () => {
  const directory = join(scratch, 'confirm');
  const before = preserve(directory);
  const bytes = readFileSync(join(directory, 'forecast.json'));
  const out = join(scratch, 'confirmation.json');
  const confirmation = reconcile(directory, out, evidence());
  assert.equal(confirmation.record.status, 'actual_start_confirmed');
  assert.equal(confirmation.record.forecastSha256, before.forecast.sha256);
  assert.equal(confirmation.record.publicationSha256, before.publication.sha256);
  assert.equal(confirmation.record.datasetKind, 'synthetic');
  assert.deepEqual(readFileSync(join(directory, 'forecast.json')), bytes);
  assert.throws(() => reconcile(directory, out, evidence()), { code: 'EEXIST' });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'forecast.json'))).record.marketProbabilities,
    before.forecast.record.marketProbabilities);
});

test('reports unexpectedly early, postponed, rescheduled, missing and contradictory start evidence', () => {
  const directory = join(scratch, 'reconcile-variants');
  const times = [generation, generation, generation + 30];
  preserve(directory, {}, () => times.shift());
  const cases = [
    [evidence({ actualStartAt: generation - 1 }), 'invalidated_early_actual_start'],
    [evidence({ actualStartAt: generation + 30 }), 'invalidated_early_actual_start'],
    [evidence({ status: 'postponed', actualStartAt: null }), 'postponed'],
    [evidence({ status: 'rescheduled' }), 'rescheduled'],
    [evidence({ scheduledStartAt: scheduledStartAt + MINUTE }), 'rescheduled'],
    [null, 'actual_start_unavailable'],
    [evidence({ athleteId: '700' }), 'contradictory_actual_start_identity'],
    [evidence({ eventId: '999' }), 'contradictory_actual_start_identity'],
    [evidence({ sourceRef: null }), 'actual_start_provenance_unavailable'],
    [evidence({ observedAt: actualStartAt - 1 }), 'actual_start_provenance_unavailable']
  ];
  for (const [index, [details, status]] of cases.entries()) {
    const confirmation = reconcile(directory, join(scratch, 'case-' + index + '.json'), details);
    assert.equal(confirmation.record.status, status);
    assert.equal(confirmation.record.prospectiveTimingConfirmed, false);
  }
});

test('rejects altered frozen values and a rehashed but impossible publication timeline', () => {
  const directory = join(scratch, 'tamper');
  preserve(directory);
  const path = join(directory, 'forecast.json');
  const raw = readFileSync(path);
  const edited = JSON.parse(raw);
  edited.record.pointProjection.projection++;
  writeFileSync(path, JSON.stringify(edited));
  assert.throws(() => reconcile(directory, join(scratch, 'tampered.json'), evidence()), /fingerprint/);
  writeFileSync(path, raw);
  const publicationPath = join(directory, 'publication.json');
  const publication = JSON.parse(readFileSync(publicationPath));
  publication.record.preservedAt = capture + 6 * MINUTE;
  publication.sha256 = createHash('sha256').update(JSON.stringify(publication.record)).digest('hex');
  writeFileSync(publicationPath, JSON.stringify(publication));
  assert.throws(() => reconcile(directory, join(scratch, 'tampered-time.json'), evidence()), /timeline/);
});

test('historical bridge keeps its actual-start rule and synthetic example requires no network', () => {
  const fetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('Unexpected network request'); };
  try {
    const context = { schemaVersion: 1, datasetKind: 'synthetic', evidenceMode: 'strict_point_in_time', reportCutoff: cutoff,
      historyByAthlete: { '701': history() }, targets: [{ ...target, cutoff }] };
    assert.equal(generateEvidenceBridgeReport({ exportFiles: [exportFile], context }).diagnostics[0].code,
      'actual_start_evidence_unavailable');
    const exact = { ...context, targets: [{ ...target, cutoff, actualStartAt, sourceRef: 'synthetic-game-start-evidence' }] };
    assert.equal(generateEvidenceBridgeReport({ exportFiles: [exportFile], context: exact }).report.summary.researchReady, 1);
    const directory = process.env.PROSPECTIVE_EXAMPLE_DIR ?? join(scratch, 'example');
    preserve(directory);
    assert.equal(reconcile(directory, join(directory, 'confirmation.json'), evidence()).record.status, 'actual_start_confirmed');
  } finally { globalThis.fetch = fetch; }
});
