import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { runBenchmarks } from '../tools/synthetic-historical-benchmark.mjs';
import { readComparison, runStage } from '../tools/synthetic-historical-benchmark-stage.mjs';
import { verifyDenseView } from '../tools/synthetic-historical-dense-expectations.mjs';

const target = 1440;
const seed = 770067;
const original = { initial: 'initial', latest: 'latest', 'as-of': 'asOf', 'late-as-of': 'lateAsOf' };

test('dense lifecycle requires complete receipts for every original, frozen reread and restored view', async () => {
  const phaseReceipts = new Map();
  const result = await runBenchmarks({ targets: [target], lifecycle: 6, diagnostics: true,
    limits: { maxMs: 90000 }, onPhase({ phase, details }) {
      if (details?.receipt) phaseReceipts.set(phase, details.receipt);
    } });
  const [stage] = result.stages;
  assert.equal(stage.status, 'completed', JSON.stringify(stage));
  assert.equal(stage.lifecycle, 'dense-full');
  for (const [id, field] of Object.entries(original)) {
    const view = stage.readback[field];
    assert.equal(view.rows, stage.snapshotRows[id]);
    assert.equal(view.mappingCount, 1260);
    assert.deepEqual(view.receipt, phaseReceipts.get('original-' + id + '-complete'));
    assert.deepEqual(view.receipt, phaseReceipts.get('restored-' + id + '-complete'));
    assert.deepEqual(view.receipt, stage.restore.views[id].receipt);
  }
  assert.deepEqual(stage.initialBeforeCorrections.receipt, phaseReceipts.get('initial-before-complete'));
  assert.deepEqual(stage.initialBeforeCorrections.receipt, stage.readback.initial.receipt);
});

test('sampled and legacy readback cannot satisfy dense view acceptance', () => {
  const legacy = { readSnapshot: () => ({ rows: [], mappings: [], next: null }) };
  const sample = readComparison(legacy, 'initial', () => {});
  assert.throws(() => verifyDenseView('initial', sample, {}, {}), /true/);
});

test('missing, partial or incorrectly scoped completion receipt is rejected', () => {
  const empty = { count: 0, digest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };
  const valid = { kind: 'complete-verified-snapshot-traversal', snapshotId: 'initial', provider: null,
    appearances: empty, mappings: empty };
  for (const receipt of [undefined, { kind: 'partial-validated-appearances' },
    { ...valid, provider: 'synthetic-bench-a' }, { ...valid, snapshotId: 'latest' },
    { ...valid, mappings: { ...empty, count: 1 } }]) {
    const store = { *traverseVerifiedSnapshot() { return receipt; } };
    assert.throws(() => readComparison(store, 'initial', () => {}), { name: 'AssertionError' });
  }
});

for (const damage of ['appearance', 'mapping']) {
  test(damage + ' evidence corruption prevents dense lifecycle success', t => {
    const root = mkdtempSync(join(tmpdir(), 'nba-dense-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    assert.throws(() => runStage(root, target, seed, (phase, _, details) => {
      if (phase !== 'freeze-initial' || !details) return;
      const db = new DatabaseSync(join(root, 'data', 'history.sqlite'));
      try {
        if (damage === 'appearance') {
          const { digest } = db.prepare('SELECT digest FROM batch WHERE id=?').get('synthetic-bench-a-bulk-0');
          writeFileSync(join(root, 'data', 'artifacts', digest), 'corrupt synthetic artifact');
        } else {
          db.exec("DROP TRIGGER mapping_no_UPDATE; UPDATE mapping SET target='wrong' WHERE provider='synthetic-bench-a' AND kind='team' AND native_id='000'");
        }
      } finally { db.close(); }
    }, { lifecycle: 6 }), /artifact|unbound mapping/);
  });
}

test('self-consistent restored receipt with a changed digest fails independent acceptance', () => {
  const expected = { rows: 1, mappingCount: 1, appearanceDigest: 'a', mappingDigest: 'm' };
  const view = { ...expected, research: true, validatedMappings: 1, digest: 'logical', mappingDigest: 'changed',
    receipt: { kind: 'complete-verified-snapshot-traversal', snapshotId: 'latest', provider: null,
      appearances: { count: 1, digest: 'a' }, mappings: { count: 1, digest: 'changed' } } };
  assert.throws(() => verifyDenseView('latest', view, { rows: 1, digest: 'logical' }, expected),
    { name: 'AssertionError' });
});

test('resource interruption cannot produce completed dense capacity', async () => {
  const run = await runBenchmarks({ targets: [target], lifecycle: 6, diagnostics: true, limits: { maxBytes: 1 } });
  assert.equal(run.stages[0].status, 'stopped');
  assert.equal(run.stages[0].reason, 'storage');
  assert.equal(run.stages[0].restore, undefined);
});
