import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTOR_SOURCE_COMMIT, generateEvidenceBridgeReport, runEvidenceBridge } from '../tools/offline-evidence-bridge.mjs';
import { validateResearchReport } from '../research-center-report.mjs';

const fixture = file => fileURLToPath(new URL('./fixtures/evidence-bridge/' + file, import.meta.url));
const valid = fixture('synthetic-collector-export.json');
const conflict = fixture('synthetic-collector-conflict.json');
const exclusions = fixture('synthetic-collector-exclusions.json');
const original = readFileSync(valid);
const capture = Date.parse('2026-11-29T12:00:00Z');
const cutoff = capture + 600000;
const day = 86400000;
const tempRoot = resolve(tmpdir());
const scratch = mkdtempSync(join(tempRoot, 'nba-evidence-bridge-test-'));
after(() => {
  if (/^nba-evidence-bridge-test-[A-Za-z0-9]+$/.test(relative(tempRoot, scratch))) {
    rmSync(scratch, { recursive: true, force: true });
  }
});
const target = { eventId: '201', athleteId: '701', teamId: '601', opponentId: '602',
  season: 2027, phase: 'regular', actualStartAt: capture + 95 * 60000, cutoff, sourceRef: 'synthetic-actual-tip' };
function historical(index, kind = 'archived_snapshot') {
  const startAt = capture - (21 - index) * day;
  const eventId = String(900 + index);
  return {
    event: { id: eventId, startAt, finalAt: startAt + 2 * 3600000, status: 'final', season: 2027,
      phase: 'regular', teamIds: ['601', '602'] },
    result: { eventId, athleteId: '701', teamId: '601', status: 'final', participation: 'played',
      stats: { PTS: 14 + index % 4, REB: 6, AST: 4, '3PT': 1, MIN: 28 + index % 4 } },
    observation: { kind, observedAt: kind === 'archived_snapshot' ? startAt + 3 * 3600000 : cutoff + day }
  };
}
const history = (kind = 'archived_snapshot') => Array.from({ length: 20 }, (_, i) => historical(i + 1, kind));
function context(changes = {}) {
  return { schemaVersion: 1, datasetKind: 'synthetic', evidenceMode: 'strict_point_in_time', reportCutoff: cutoff,
    targets: [{ ...target }], historyByAthlete: { '701': history() }, ...changes };
}
const bridge = (changes = {}, exportFiles = [valid]) => generateEvidenceBridgeReport({ context: context(changes), exportFiles });
const rows = report => report.groups.flatMap(group => group.observations);
function writeFixture(name, content) {
  const path = join(scratch, name);
  writeFileSync(path, content, { flag: 'wx' });
  return path;
}

test('generates a complete validated Research Center report and preserves original quote evidence', () => {
  const input = context();
  const before = JSON.stringify(input);
  const result = generateEvidenceBridgeReport({ context: input, exportFiles: [valid] });
  assert.equal(validateResearchReport(result.report), result.report);
  assert.equal(result.audit.verifierSourceCommit, COLLECTOR_SOURCE_COMMIT);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(readFileSync(valid), original);
  assert.equal(result.report.datasetKind, 'synthetic');
  assert.equal(result.report.summary.researchReady, 1);
  assert.equal(result.report.summary.validatedBettingRecommendations, 0);
  assert.equal(result.diagnostics.length, 0);
  const [row] = rows(result.report);
  assert.equal(row.market, 'PTS');
  assert.equal(row.target.eventId, '201');
  assert.equal(row.target.athleteId, '701');
  assert.equal(row.target.teamId, '601');
  assert.equal(row.target.opponentId, '602');
  assert.equal(row.target.startAt, target.actualStartAt);
  assert.equal(row.target.cutoff, cutoff);
  assert.equal(row.line.value, 12.5);
  assert.equal(row.line.originalLine, '12.500');
  assert.equal(row.line.observedAt, capture);
  assert.equal(row.line.kind, 'synthetic_research');
  assert.ok(row.training.admittedEventIds.length === 20);
  assert.ok(row.probabilities.P0.eligible && row.probabilities.P1.eligible && row.probabilities.P2.eligible);
  const [audit] = result.audit.observations;
  const saved = JSON.parse(original).content.attempts[0].observation;
  assert.equal(audit.scheduledStartAt, capture + 90 * 60000);
  assert.notEqual(audit.actualStartAt, audit.scheduledStartAt);
  assert.equal(audit.originalCaptureTimestamp, saved.body.capturedAt);
  assert.equal(audit.side, 'Over');
  assert.equal(audit.selectedPrice, 1.875);
  assert.equal(audit.outcomes.Under.price, 2.125);
  assert.deepEqual(audit.outcomes, saved.body.quote.outcomes);
  assert.deepEqual(audit.lexical, { line: '12.500', price: '1.8750' });
  assert.equal(audit.observationDigest, saved.digest);
  assert.equal(audit.bookmakerVerification, 'UNVERIFIED');
  assert.equal(audit.attribution, null);
  const browser = JSON.stringify(result.report);
  assert.ok(!browser.includes('1.8750') && !browser.includes('selectedPrice') && !browser.includes('playerReceipt'));
});

test('missing historical data and insufficient samples remain visible with eligible evidence unaltered', () => {
  for (const historyByAthlete of [{}, { '701': history().slice(0, 3) }]) {
    const { report, diagnostics } = bridge({ historyByAthlete });
    const [row] = rows(report);
    assert.equal(row.classification, 'insufficient_evidence');
    assert.equal(row.line.value, 12.5);
    assert.equal(diagnostics[0].code, 'insufficient_evidence');
  }
});

test('abstains when actual timing, explicit season or corroborating identities are unavailable', () => {
  const variants = [
    [{ targets: [] }, 'actual_start_evidence_unavailable'],
    [{ targets: [{ ...target, actualStartAt: null }] }, 'actual_start_evidence_unavailable'],
    [{ targets: [{ ...target, season: null }] }, 'explicit_season_unavailable'],
    [{ targets: [{ ...target, teamId: '602' }] }, 'contradictory_target_identity'],
    [{ targets: [{ ...target, opponentId: '603' }] }, 'contradictory_target_identity'],
    [{ targets: [{ ...target, phase: 'postseason' }] }, 'contradictory_target_identity'],
    [{ targets: [{ ...target, cutoff: capture }] }, 'capture_not_before_cutoff'],
    [{ targets: [{ ...target, cutoff: cutoff + 1 }] }, 'invalid_prediction_cutoff']
  ];
  for (const [changes, code] of variants) {
    const { report, audit, diagnostics } = bridge(changes);
    assert.deepEqual(rows(report), []);
    assert.equal(diagnostics[0].code, code);
    assert.equal(audit.observations[0].lexical.price, '1.8750');
  }
});

test('verifier rejects tampering and integer-line edits even after the outer digest is recomputed', () => {
  const patched = JSON.parse(original);
  patched.content.attempts[0].observation.body.lexical.price = '99';
  const altered = writeFixture('tampered.json', JSON.stringify(patched));
  const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) :
    value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort()
      .map(key => [key, canonicalize(value[key])])) : value;
  const integer = JSON.parse(original);
  integer.content.attempts[0].scope.line = 12;
  integer.digest = createHash('sha256').update(JSON.stringify(canonicalize(integer.content))).digest('hex');
  const integerPath = writeFixture('integer.json', JSON.stringify(integer));
  const unsupported = JSON.parse(original);
  unsupported.content.attempts[0].scope.family = 'BLK';
  unsupported.digest = createHash('sha256').update(JSON.stringify(canonicalize(unsupported.content))).digest('hex');
  const unsupportedPath = writeFixture('unsupported.json', JSON.stringify(unsupported));
  const result = bridge({}, [altered, integerPath, unsupportedPath]);
  assert.deepEqual(result.diagnostics.map(item => item.code), ['INVALID_EXPORT_DIGEST', 'INVALID_SCOPE', 'INVALID_SCOPE']);
  assert.deepEqual(rows(result.report), []);
});

test('excludes cancelled operations, completed source-only evidence and duplicate or conflicting observations', () => {
  const source = bridge({}, [exclusions]);
  assert.deepEqual(rows(source.report), []);
  assert.deepEqual(source.diagnostics.map(row => row.code), ['completed_observation_unavailable', 'source_only_evidence']);
  assert.deepEqual(source.audit.operations.map(row => row.status), ['CANCELLED', 'COMPLETE']);
  for (const [files, code] of [[[valid, valid], 'duplicate_observation'], [[valid, conflict], 'conflicting_duplicate_observation']]) {
    const result = bridge({}, files);
    assert.deepEqual(rows(result.report), []);
    assert.deepEqual(result.diagnostics.map(row => row.code), [code, code]);
    assert.equal(result.audit.observations.length, 2);
  }
});

test('synthetic exports cannot enter historical output, and retrospective history remains retrospective', () => {
  assert.throws(() => bridge({ datasetKind: 'historical' }), { code: 'DATASET_KIND_MISMATCH', exportIndex: 0 });
  const retroRows = history('retrospective_download');
  retroRows[0].observation.availableAt = cutoff;
  delete retroRows[1].event.finalAt;
  const strict = bridge({ historyByAthlete: { '701': retroRows } });
  assert.equal(rows(strict.report)[0].training.admittedEventIds.length, 0);
  const retro = bridge({ evidenceMode: 'retrospective_chronological', historyByAthlete: { '701': retroRows } });
  const [row] = rows(retro.report);
  assert.equal(row.evidence.mode, 'retrospective_chronological');
  assert.equal(row.evidence.pointInTimeIndependentlyVerified, false);
  assert.equal(row.training.admittedEventIds.length, 18);
  assert.equal(row.training.chronologyExclusions.knownLateRetrospectiveValues, 1);
  assert.equal(row.training.chronologyExclusions.missingRetrospectiveCompletion, 1);
});

test('runs the local entry point with network fetch disabled and separates all output files', () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('Unexpected fetch'); };
  try {
    const contextFile = writeFixture('context.json', JSON.stringify(context()));
    const outDirectory = process.env.BRIDGE_EXAMPLE_DIR ?? join(scratch, 'output');
    const summary = runEvidenceBridge({ contextFile, outDirectory, exportFiles: [valid] });
    assert.equal(summary.researchReady, 1);
    const output = name => JSON.parse(readFileSync(join(outDirectory, name + '.json')));
    validateResearchReport(output('report'));
    assert.equal(output('audit').observations[0].selectedPrice, 1.875);
    assert.deepEqual(output('diagnostics'), []);
    assert.throws(() => runEvidenceBridge({ contextFile, outDirectory, exportFiles: [valid] }), { code: 'EEXIST' });
  } finally { globalThis.fetch = realFetch; }
});
