import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBenchmarks } from '../tools/synthetic-historical-benchmark.mjs';
import { assessAdmission } from '../tools/synthetic-historical-multi-season.mjs';
import { cutoffs, multiBulk, multiCorrectionBatch, multiSeed, multiWorkload } from '../tools/synthetic-historical-multi-data.mjs';
import { availableAt, multiExpectations } from '../tools/synthetic-historical-multi-expectations.mjs';

const profile = { lifecycle: 7, seed: multiSeed, targets: [5760], diagnostics: true };

test('multi-season profile rejects implicit or oversized campaigns without weakening dense admission', async () => {
  for (const input of [{ targets: [100001] }, { targets: [50000] }, { targets: [5760, 14400] },
    { allowLarge: true }, { seed: 1 }, { batchRows: 119 }, { stressMappings: 1 }]) {
    await assert.rejects(runBenchmarks({ ...profile, ...input }), /Invalid benchmark/);
  }
  await assert.rejects(runBenchmarks({ lifecycle: 6, targets: [100000], allowLarge: true }), /Invalid benchmark/);
  await assert.rejects(runBenchmarks({ targets: [100000] }), /Invalid benchmark/);
  for (const [target, lifecycle] of [[1440, 6], [5760, 7], [100000, 7]]) {
    const run = await runBenchmarks({ ...profile, targets: [target], lifecycle, limits: { maxBytes: 1 } });
    assert.equal(run.stages[0].status, 'stopped');
    assert.equal(run.stages[0].reason, 'storage');
    assert.equal(run.stages[0].restore, undefined);
  }
});

test('benchmark rejects a phase-journal fault and removes its owned directory', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'nba-multi-cleanup-test-'));
  const sentinel = join(scratch, 'nba-history-bench-unowned');
  mkdirSync(sentinel);
  const old = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  for (const key of Object.keys(old)) process.env[key] = scratch;
  try {
    const run = await runBenchmarks({ ...profile, onPhase() { throw new Error('test checkpoint failure'); } });
    assert.equal(run.stages[0].status, 'failed');
    assert.equal(run.stages[0].reason, 'phase-log-failure');
    assert.deepEqual(readdirSync(scratch), ['nba-history-bench-unowned']);
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmdirSync(sentinel);
    rmdirSync(scratch);
  }
});

test('full expectations count real batch remainders, membership, mapping evidence and all correction subjects', () => {
  const full = multiExpectations(100000, multiSeed);
  assert.deepEqual(full.counts, { appearances: 100000, revisions: 100064, corrections: 64, batches: 848,
    deliveries: 848, artifacts: 848, mappings: 1860 });
  assert.equal(full.mappingEvidenceArtifacts.length, 18);
  assert.equal(full.boundaries.receiptInLaterSeason, 7680);
  assert.equal(full.boundaries.unknownTiming, 3224);
  assert.deepEqual(Object.values(full.coverage).map(c => [c.rows,c.athletes,c.teams,c.finalBatchRows]),
    Array.from({ length: 8 }, () => [12500,600,30,20]));
  assert.deepEqual(Object.values(full.views).map(v => [v.rows,v.mappingCount,v.corrections]),
    [[100000,1860,0],[100000,1860,64],[22102,1020,0],[70490,1660,32]]);
  assert.equal(new Set(full.correctionLineage.map(row => JSON.stringify(row.subject))).size, 64);
  assert.ok(full.correctionLineage.every(row => row.parent !== row.revision));
  assert.ok(!full.views['as-of'].mappingMembership.some(([,kind,id]) => kind === 'athlete' && Number(id) >= 600));
  assert.ok(!full.views['late-as-of'].mappingMembership.some(([,kind,id]) => kind === 'athlete' && Number(id) >= 800));
});

test('small deterministic workload preserves identity continuity, team changes and exclusive time bounds', () => {
  const groups = multiWorkload(5760, multiSeed);
  const generate = group => [...multiBulk(group, new Set())];
  const first = generate(groups[0]);
  assert.deepEqual(first, generate(groups[0]));
  const second = generate(groups[1]);
  const roster = items => new Set(items.flatMap(item => item.rows.map(row => row.athlete)));
  const a = roster(first), b = roster(second);
  assert.equal([...a].filter(id => b.has(id)).length,500);
  assert.equal([...b].filter(id => !a.has(id)).length,100);
  const teams = (items,id) => [...new Set(items.flatMap(item => item.rows.filter(row => row.athlete === id).map(row => row.team)))];
  assert.notDeepEqual(teams(first,'0100'),teams(second,'0100'));
  assert.notEqual(groups[0].provider, groups[4].provider);
  assert.notEqual(first[0].rows[0].game, second[0].rows[0].game);
  const time = cutoffs['as-of'];
  const row = first[0].rows[0], eligible = { ...row, retrievedAt: first[0].manifest.receivedAt };
  assert.ok(availableAt(eligible,time));
  for (const field of ['retrievedAt','publishedAt','finalAt']) {
    assert.equal(availableAt({ ...eligible, [field]: time },time),false);
    assert.equal(availableAt({ ...eligible, [field]: null },time),false);
  }
  assert.equal(first[1].manifest.receivedAt,time);
  assert.throws(() => multiCorrectionBatch(groups[0],new Map()), /Missing season-specific correction parent/);
  const expected = multiExpectations(5760,multiSeed);
  assert.deepEqual(Object.values(expected.views).map(v => [v.rows,v.mappingCount]), [[5760,1860],[5760,1860],[1162,1020],[3950,1660]]);
  assert.equal(expected.boundaries.mappingEqual['as-of'],240);
});

test('conservative admission fails closed when there is insufficient headroom', () => {
  const MiB = 1024 ** 2;
  const trials = [5760,14400].map(target => ({ target, status:'completed', elapsedMs:9000,
    peakRssBytes:180*MiB, peakTempBytes:60*MiB }));
  const host = { freeMemoryBytes: 3500*MiB, tempFreeBytes: 5000*MiB, outputFreeBytes: 1000*MiB };
  assert.equal(assessAdmission(trials,host,100*MiB,800000).status,'PASS');
  assert.equal(assessAdmission(trials,{...host,tempFreeBytes:1500*MiB},100*MiB,800000).status,'BLOCKED');
  assert.equal(assessAdmission(trials,host,300*MiB,800000).status,'BLOCKED');
});
