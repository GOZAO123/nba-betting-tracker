import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { bulkBatches, expectedCounts, expectedView, workload } from '../tools/synthetic-historical-benchmark-data.mjs';
import { runBenchmarks } from '../tools/synthetic-historical-benchmark.mjs';

test('seeded generation is deterministic and streams exact bounded synthetic v2 batches', () => {
  const groups = workload(1001, 770067);
  assert.deepEqual(groups.map(group => group.count), [501, 500]);
  assert.deepEqual(expectedCounts(groups), {
    appearances: 1001, revisions: 1017, corrections: 16, batches: 12, deliveries: 12, artifacts: 12, mappings: 24
  });
  assert.equal(expectedView(groups, 'initial').rows, 1001);
  assert.deepEqual(expectedView(groups, 'initial'), expectedView(workload(1001, 770067), 'initial'));
  assert.notEqual(expectedView(groups, 'initial').digest, expectedView(workload(1001, 770068), 'initial').digest);
  for (const group of groups) {
    let count = 0;
    for (const item of bulkBatches(group)) {
      count += item.rows.length;
      assert.ok(item.rows.length <= 120 && item.manifest.bytes.length <= 2 * 1024 ** 2);
      assert.equal(item.manifest.synthetic, true);
      assert.equal(item.manifest.contract, 'nba-historical-synthetic-v2');
      const original = JSON.parse(item.manifest.bytes);
      for (const row of item.rows) {
        const source = original.records[row.locator];
        for (const key of ['game', 'team', 'athlete', 'participation', 'stats', 'finalAt', 'publishedAt']) {
          assert.deepEqual(source[key], row[key]);
        }
        assert.deepEqual(source.minutes, row.minutes === null ? null :
          { raw: row.minutes.raw, precision: row.minutes.precision });
      }
    }
    assert.equal(count, group.count);
  }
  const first = bulkBatches(workload(1_500_000, 770067)[0]).next().value;
  assert.equal(first.rows.length, 120);
});

test('benchmark verifies as-of filtering, frozen snapshots and restore digests', { timeout: 20000 }, async () => {
  const result = await runBenchmarks({ targets: [241], limits: { maxMs: 18000 } });
  const [stage] = result.stages;
  assert.equal(stage.status, 'completed', JSON.stringify(stage));
  assert.equal(stage.counts.appearances, 241);
  assert.equal(stage.counts.revisions, 257);
  assert.ok(stage.excludedAsOfAppearances > 0);
  assert.ok(stage.snapshotRows['late-as-of'] < stage.snapshotRows.latest);
  assert.equal(stage.snapshotRows['late-as-of'], stage.expected['late-as-of'].rows);
  assert.notEqual(stage.readback.initial.digest, stage.readback.latest.digest);
  assert.equal(stage.readback.initialFirstPageStable, true);
  assert.equal(stage.restore.digest, stage.readback.latest.fullDigest);
  assert.equal(stage.restore.asOfRows, stage.snapshotRows['as-of']);
  assert.equal(stage.recovery.removed, 1);
  assert.ok(stage.plans.pagination.length > 0);
});

function isolatedTemp(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'nba-benchmark-cleanup-test-')));
  const keys = ['TMPDIR', 'TMP', 'TEMP'];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = temp;
  t.after(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const unrelated = fs.mkdtempSync(join(temp, 'nba-history-bench-unrelated-'));
  const sentinel = join(unrelated, 'keep');
  fs.writeFileSync(sentinel, 'unrelated benchmark directory');
  return { temp, sentinel };
}

function trackInvocation(temp, options) {
  const real = fs.mkdtempSync;
  const roots = [];
  let result;
  try {
    fs.mkdtempSync = function (...args) {
      const root = real(...args);
      roots.push(root);
      return root;
    };
    syncBuiltinESMExports();
    // Creation runs synchronously before runBenchmarks first awaits its worker.
    result = runBenchmarks(options);
  } finally {
    fs.mkdtempSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(roots.length, 1);
  assert.equal(dirname(roots[0]), temp);
  return { root: roots[0], result };
}

test('deadline and storage stops stay incomplete and clean only benchmark-owned directories',
  { timeout: 10000 }, async t => {
    const { temp, sentinel } = isolatedTemp(t);
    for (const [limits, reason] of [[{ maxMs: 1 }, 'wall-time'], [{ maxBytes: 1 }, 'storage']]) {
      const invocation = trackInvocation(temp, { targets: [1, 2], limits });
      const result = await invocation.result;
      assert.equal(result.stages.length, 1);
      assert.deepEqual([result.stages[0].status, result.stages[0].reason], ['stopped', reason]);
      assert.equal(fs.existsSync(invocation.root), false);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unrelated benchmark directory');
    }
  });

test('overlapping invocations clean their own roots when the other root disappears', { timeout: 10000 }, async t => {
  const { temp, sentinel } = isolatedTemp(t);
  const other = trackInvocation(temp, { targets: [1], limits: { maxBytes: 1 } });
  assert.equal(fs.existsSync(other.root), true);
  const invocation = trackInvocation(temp, { targets: [10], limits: { maxMs: 8000 } });
  assert.notEqual(other.root, invocation.root);
  assert.ok(fs.existsSync(other.root) && fs.existsSync(invocation.root));
  const [ours, theirs] = await Promise.all([invocation.result, other.result]);
  assert.equal(ours.stages[0].status, 'completed');
  assert.equal(theirs.stages[0].reason, 'storage');
  assert.equal(fs.existsSync(invocation.root), false);
  assert.equal(fs.existsSync(other.root), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unrelated benchmark directory');
});

test('large tiers need explicit opt-in and limits cannot be raised', async () => {
  await assert.rejects(runBenchmarks({ targets: [250000] }), /Invalid benchmark/);
  await assert.rejects(runBenchmarks({ targets: [1500000], limits: { maxMs: 2_000_000 }, allowLarge: true }),
    /Invalid benchmark/);
});

test('harness imports local synthetic code and offline Node built-ins only', () => {
  for (const name of ['synthetic-historical-benchmark', 'synthetic-historical-benchmark-stage',
    'synthetic-historical-benchmark-data']) {
    const code = fs.readFileSync(new URL('../tools/' + name + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(code, /\b(fetch|XMLHttpRequest|WebSocket|firebase|https?|node:net|node:tls)\b/i);
    assert.ok([...code.matchAll(/from '([^']+)'/g)].every(match => /^(node:|\.\.?\/)/.test(match[1])));
  }
});
