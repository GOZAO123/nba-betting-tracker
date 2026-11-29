'use strict';
const guard = require('./offline-guard.cjs');
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {canonical, sha} = require('../format.cjs');
const {initialize, openState, syntheticSnapshot} = require('../state.cjs');
const {syntheticFixture} = require('../fixture.cjs');
const {runSynthetic} = require('../collector.cjs');
const {exportBundle, verifyFile} = require('../evidence.cjs');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nba72-evidence-'));
const now = Date.parse('2026-11-29T12:00:00Z');
const folder = path.join(temp, 'db');
initialize(folder, now);
const state = openState(folder, {wall: () => now, elapsed: () => 0});
const file = path.join(temp, 'export.json');
try {
  state.activate('ACTIVATE SYNTHETIC', syntheticSnapshot);
  for (const mode of ['fresh','bound']) {
    assert.equal(runSynthetic(state, syntheticFixture(mode, now), 'RUN SYNTHETIC',
      {now: () => now}).status, 'COMPLETE');
  }
  exportBundle(state, file);
} finally { state.close(); }
const pristine = JSON.parse(fs.readFileSync(file));
after(() => {
  assert.equal(guard.count(), 0);
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.match(path.basename(temp), /^nba72-evidence-[A-Za-z0-9]+$/);
  fs.rmSync(temp, {recursive: true});
});

test('current evidence has exact selected excerpts; legacy version 1 remains readable', () => {
  assert.equal(verifyFile(file).observations, 2);
  const legacy = structuredClone(pristine);
  for (const a of legacy.content.attempts) {
    assert.equal(a.observation.body.schemaVersion, 2);
    assert.match(a.observation.body.witness.catalogue, /12\.500/);
    assert.match(a.observation.body.witness.selected, /1\.8750/);
    a.observation.body.schemaVersion = 1;
    delete a.observation.body.witness;
    a.observation.digest = sha(canonical(a.observation.body));
  }
  legacy.digest = sha(canonical(legacy.content));
  const old = path.join(temp, 'previous-version.json');
  fs.writeFileSync(old, JSON.stringify(legacy), {flag: 'wx'});
  assert.equal(verifyFile(old).observations, 2);
});

let sequence = 0;
const tests = [
  ['operation expiry', a => { a.operation.expiry++; }, 'INVALID_EXPORT_ATTEMPT'],
  ['subscription period', a => { a.operation.period = '2026-10'; }, 'INVALID_EXPORT_ATTEMPT'],
  ['permit phase order', a => { a.operation.status = 'ACTIVE'; a.observation = null;
    a.slots[0].status = 'ISSUED'; a.slots[0].outcome = null; }, 'INVALID_PERMIT_LIFECYCLE'],
  ['impossible cancellation', a => { a.operation.status = 'CANCELLED'; a.observation = null; },
    'INVALID_PERMIT_LIFECYCLE'],
  ['wrong timestamp', (a, b) => { b.capturedAt = new Date(a.operation.expiry).toISOString(); }, 'INVALID_CAPTURE_TIME'],
  ['reversed fixture identities', (a,b) => { b.bound.fixture.participant1Id = b.scope.participants[1]; },
    'INVALID_FIXTURE_PROVENANCE'],
  ['fixture start time', (a,b) => { b.bound.fixture.startTime = new Date(now).toISOString(); },
    'INVALID_FIXTURE_PROVENANCE'],
  ['ESPN team and role', (a,b) => { b.bound.event.competitions[0].competitors[0].homeAway = 'away'; },
    'INVALID_EVENT_PROVENANCE'],
  ['ESPN date', (a,b) => { b.bound.event.date = new Date(now).toISOString(); }, 'INVALID_EVENT_PROVENANCE'],
  ['ESPN pregame', (a,b) => { b.bound.event.status.type.state = 'post'; }, 'INVALID_EVENT_PROVENANCE'],
  ['quote ordered identities', (a,b) => { b.quote.providerParticipantIds.reverse(); }, 'INVALID_QUOTE_IDENTITY'],
  ['selected outcome ID', (a,b) => { b.outcomeId = '999'; }, 'INVALID_SELECTED_OUTCOME'],
  ['equivalent changed price token', (a,b) => { b.lexical.price = '1.87500'; }, 'SOURCE_EXCERPT_MISMATCH'],
  ['equivalent changed line token', (a,b) => { b.lexical.line = '12.5000'; }, 'SOURCE_EXCERPT_MISMATCH'],
  ['multiplied source witness catalogue period', (a,b) => {
    b.witness.catalogue = b.witness.catalogue.replace('"result"', '"fulltime"');
  }, 'SOURCE_EXCERPT_MISMATCH'],
  ['source digest pointer', (a,b) => { b.sources.odds = '1'.repeat(64); }, 'INVALID_OBSERVATION_SOURCES'],
  ['synthetic relabelled as genuine', (a,b) => { b.synthetic = false; }, 'INVALID_OBSERVATION']
];

for (const [name, mutate, code] of tests) {
  test('rejects ' + name + ' after rehashing evidence', () => {
    const copy = structuredClone(pristine);
    const attempt = copy.content.attempts.find(item => item.scope.mode === 'fresh');
    mutate(attempt, attempt.observation.body);
    if (attempt.observation) attempt.observation.digest = sha(canonical(attempt.observation.body));
    copy.digest = sha(canonical(copy.content));
    const altered = path.join(temp, 'altered-' + ++sequence + '.json');
    fs.writeFileSync(altered, JSON.stringify(copy), {flag: 'wx'});
    assert.throws(() => verifyFile(altered), {code});
  });
}

test('rejects stale bound evidence even after changing scope and all dependent checksums', () => {
  const copy = structuredClone(pristine);
  const attempt = copy.content.attempts.find(item => item.scope.mode === 'bound');
  const body = attempt.observation.body;
  body.bound.capturedAt = now - 300001;
  const digest = sha(canonical([body.bound.capturedAt, body.sources.fixtures, body.sources.scoreboard]));
  attempt.scope.boundDigest = digest;
  body.scope.boundDigest = digest;
  attempt.operation.id = sha(canonical([1,copy.content.installation,attempt.operation.generation,
    attempt.operation.approval,sha(canonical(attempt.scope))]));
  attempt.observation.digest = sha(canonical(body));
  copy.digest = sha(canonical(copy.content));
  const target = path.join(temp, 'stale-bound.json');
  fs.writeFileSync(target, JSON.stringify(copy), {flag: 'wx'});
  assert.throws(() => verifyFile(target), /INVALID_BOUND_TIME/);
});
