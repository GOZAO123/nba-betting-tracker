'use strict';

const guard = require('./offline-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {initialize, openState, syntheticSnapshot} = require('../state.cjs');
const {runSynthetic} = require('../collector.cjs');
const {syntheticFixture} = require('../fixture.cjs');
const {exportBundle, verifyFile} = require('../evidence.cjs');

const now = Date.parse('2026-11-29T12:00:00Z');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nba71-receipts-'));
const db = path.join(folder, 'db');
try {
  initialize(db, now);
  const state = openState(db, {wall: () => now, elapsed: () => 0});
  try {
    state.activate('ACTIVATE SYNTHETIC', syntheticSnapshot);
    const receipts = ['fresh', 'bound'].map((mode, index) => {
      const result = runSynthetic(state, syntheticFixture(mode, now), 'RUN SYNTHETIC', {
        now: () => now, approval: '10000000-0000-4000-8000-00000000000' + (index + 1)
      });
      assert.equal(result.status, 'COMPLETE');
      return {mode, ...result, counts: {
        oddsPapiMock: result.calls.filter(x => x !== 'scoreboard').length,
        espnMock: result.calls.filter(x => x === 'scoreboard').length,
        liveRequests: 0
      }};
    });
    const file = path.join(folder, 'export.json');
    const exportReceipt = exportBundle(state, file);
    assert.deepEqual(exportReceipt, verifyFile(file));
    assert.equal(guard.count(), 0);
    process.stdout.write(JSON.stringify({receipts, exportReceipt,
      evidence: fs.readFileSync(file, 'utf8'), tripwireAttempts: guard.count()}) + '\n');
  } finally { state.close(); }
} finally {
  assert.equal(path.dirname(folder), path.resolve(os.tmpdir()));
  assert.match(path.basename(folder), /^nba71-receipts-[A-Za-z0-9]+$/);
  fs.rmSync(folder, {recursive: true, force: true});
}
