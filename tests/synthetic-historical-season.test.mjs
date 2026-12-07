import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bulkBatches, expectedCounts, expectedView, workload } from '../tools/synthetic-historical-benchmark-data.mjs';
import { runBenchmarks } from '../tools/synthetic-historical-benchmark.mjs';

test('identity-density generation maps only observed athletes and teams across both providers', () => {
  const groups = workload(1440, 770067, 0, 120, true);
  assert.throws(() => workload(1000, 770067, 0, 120, true), /Identity density/);
  const canonicalByProvider = [];
  for (const group of groups) {
    const seen = { athlete: new Set(), team: new Set() };
    const mapped = { athlete: new Set(), team: new Set() };
    const teamsByAthlete = new Map();
    const canonical = new Set();
    for (const { manifest, rows } of bulkBatches(group)) {
      assert.ok(rows.length <= 120 && manifest.mappings.length <= 120);
      const source = JSON.parse(manifest.bytes.toString());
      for (const row of rows) {
        seen.athlete.add(row.athlete);
        seen.team.add(row.team);
        if (!teamsByAthlete.has(row.athlete)) teamsByAthlete.set(row.athlete, new Set());
        teamsByAthlete.get(row.athlete).add(row.team);
      }
      for (const mapping of manifest.mappings) {
        assert.ok(seen[mapping.kind].has(mapping.native));
        assert.ok(!mapped[mapping.kind].has(mapping.native));
        assert.deepEqual(source.records[mapping.locator], mapping);
        mapped[mapping.kind].add(mapping.native);
        canonical.add(mapping.target);
      }
    }
    assert.equal(seen.athlete.size, 600);
    assert.equal(seen.team.size, 30);
    assert.deepEqual(mapped, seen);
    assert.ok([...teamsByAthlete.values()].some(set => set.size > 1));
    canonicalByProvider.push(canonical);
  }
  assert.deepEqual(canonicalByProvider[0], canonicalByProvider[1]);
  assert.equal(expectedCounts(groups).mappings, 1260);
  assert.deepEqual(expectedView(groups, 'latest'), expectedView(workload(1440, 770067, 0, 120, true), 'latest'));
  assert.equal(expectedCounts(workload(1440, 770067)).mappings, 24);
});

test('extended lifecycle checks replay and every full frozen and restored digest', { timeout: 20000 }, async () => {
  const phases = [];
  const result = await runBenchmarks({ targets: [241], lifecycle: 1, diagnostics: true,
    limits: { maxMs: 18000 }, onPhase: phase => phases.push(phase) });
  assert.equal(phases.at(-1).phase, 'stage-finished');
  assert.ok(phases.at(-1).details.restoreMs > 0);
  const [stage] = result.stages;
  assert.equal(stage.status, 'completed', JSON.stringify(stage));
  assert.equal(stage.replay.cursorUnchanged, true);
  assert.equal(stage.readback.initialFullStable, true);
  const views = { initial: 'initial', latest: 'latest', 'as-of': 'asOf', 'late-as-of': 'lateAsOf' };
  for (const [view, field] of Object.entries(views)) {
    assert.equal(stage.readback[field].sampled, false);
    assert.equal(stage.readback[field].rows, stage.snapshotRows[view]);
    assert.equal(stage.restore.frozenDigests[view], stage.readback[field].fullDigest);
  }
});
