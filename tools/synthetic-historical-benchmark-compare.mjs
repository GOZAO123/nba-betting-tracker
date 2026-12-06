import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';

const file = fileURLToPath(import.meta.url);
const MiB = 1024 ** 2;
const budgetMs = 20 * 60 * 1000;
const reserveMs = 30 * 1000;
const gitBaselineBlob = '17260e636fba512b9b5c97824bf04e0769e771b0';
const harnessFiles = [
  'tools/synthetic-historical-benchmark.mjs',
  'tools/synthetic-historical-benchmark-data.mjs',
  'tools/synthetic-historical-benchmark-stage.mjs',
  'tools/synthetic-historical-benchmark-probe.mjs',
  'tests/fixtures/synthetic-historical-fixture.mjs'
];

function blob(bytes) {
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}
function comparable(stage) {
  return {
    counts: stage.counts, snapshotRows: stage.snapshotRows,
    initial: stage.readback.initial.fullDigest, latest: stage.readback.latest.fullDigest,
    asOf: stage.readback.asOf.fullDigest, restored: stage.restore.digest,
    restoredRows: stage.restore.rows, restoredAsOfRows: stage.restore.asOfRows
  };
}
async function compare(baseline, output) {
  const started = performance.now();
  const candidate = dirname(dirname(file));
  for (const name of harnessFiles) {
    assert.ok(readFileSync(join(baseline, name)).equals(readFileSync(join(candidate, name))),
      'Baseline and candidate harness bytes differ: ' + basename(name));
  }
  assert.equal(blob(readFileSync(join(baseline, 'tools', 'synthetic-historical-store.mjs'))), gitBaselineBlob);
  const former = await import(pathToFileURL(join(resolve(baseline), 'tools', 'synthetic-historical-benchmark.mjs')).href);
  for (const path of ['comparison-results.json', 'comparison-progress.ndjson']) {
    assert.ok(!existsSync(join(output, path)), 'Comparison output already exists');
  }
  const journal = openSync(join(output, 'comparison-progress.ndjson'), 'wx');
  function event(message, durable = false) {
    writeSync(journal, JSON.stringify(message) + '\n');
    if (durable) fsyncSync(journal);
  }

  const runs = [];
  let stop = null;
  try {
    for (const [variant, workload, targets, stressMappings] of [
      ['baseline', 'standard', [1000, 10000], 0],
      ['candidate', 'standard', [1000, 10000], 0],
      ['candidate', 'stress', [1000], 20],
      ['baseline', 'stress', [1000], 20]
    ]) {
      const remaining = Math.floor(budgetMs - reserveMs - (performance.now() - started));
      if (remaining <= 0) { stop = { variant, workload, reason: 'overall-wall-time' }; break; }
      const run = variant === 'baseline' ? former.runBenchmarks : runBenchmarks;
      const result = await run({ targets, diagnostics: true, stressMappings,
        limits: { maxMs: remaining, maxBytes: 2 * 1024 * MiB, maxRssBytes: 1024 * MiB },
        onPhase: phase => event({ kind: 'phase', variant, workload, ...phase }),
        onStage: stage => {
          event({ kind: 'stage', variant, workload, stage }, true);
          console.error(variant + ' ' + workload + ' ' + stage.target + ': ' + stage.status);
        }
      });
      runs.push({ variant, workload, ...result });
      event({ kind: 'run', variant, workload, elapsedMs: result.elapsedMs }, true);
      const incomplete = result.stages.find(stage => stage.status !== 'completed');
      if (incomplete) {
        const { target, status, reason, phase } = incomplete;
        stop = { variant, workload, target, status, reason, phase };
        break;
      }
    }
    const comparisons = [];
    for (const workload of ['standard', 'stress']) {
      const base = runs.find(run => run.variant === 'baseline' && run.workload === workload);
      const optimized = runs.find(run => run.variant === 'candidate' && run.workload === workload);
      for (const a of base?.stages ?? []) {
        const b = optimized?.stages.find(stage => stage.target === a.target);
        if (a.status !== 'completed' || b?.status !== 'completed') continue;
        assert.deepEqual(comparable(a), comparable(b), 'Baseline and candidate readback differ');
        comparisons.push({ workload, target: a.target, exactResultsAndDigestsMatch: true });
      }
    }
    writeFileSync(join(output, 'comparison-results.json'), JSON.stringify({
      format: 'synthetic-historical-artifact-comparison-v1', gitBaselineBlob,
      budgetMs, reserveMs, elapsedMs: performance.now() - started, runs, comparisons, stop
    }, null, 2) + '\n', { flag: 'wx' });
    if (stop?.status === 'failed') process.exitCode = 1;
  } finally { closeSync(journal); }
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv.length !== 4) throw new Error('Provide verified baseline harness and new output directory');
  await compare(process.argv[2], process.argv[3]);
}
