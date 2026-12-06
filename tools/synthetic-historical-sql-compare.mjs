import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';

const file = fileURLToPath(import.meta.url);
const MiB = 1024 ** 2;
const budgetMs = 20 * 60 * 1000;
const reserveMs = 30 * 1000;
const parentBlob = '5989dcecf45a3da52782e6bf429b572e6c4c256c';
const parentSha = '3ff339d026bba695baf17bc21435e36c3737c80057bcc78c199d57535ff9f6c9';
const storePath = 'tools/synthetic-historical-store.mjs';
const harnessFiles = [
  'tools/synthetic-historical-benchmark.mjs',
  'tools/synthetic-historical-benchmark-data.mjs',
  'tools/synthetic-historical-benchmark-stage.mjs',
  'tools/synthetic-historical-benchmark-probe.mjs',
  'tests/fixtures/synthetic-historical-fixture.mjs'
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function pageBlock(source) {
  const startOfReader = source.indexOf('  function readSnapshot(');
  const filters = source.indexOf('    const filters =', startOfReader);
  const firstQuery = source.indexOf('    const page =', startOfReader);
  const end = source.indexOf('    const cache =', startOfReader);
  const start = filters === -1 ? firstQuery : filters;
  assert.ok(startOfReader >= 0 && start > startOfReader && end > start);
  return source.slice(start, end);
}
function comparable(stage) {
  return {
    counts: stage.counts, snapshots: stage.snapshotRows,
    initial: stage.readback.initial.fullDigest, latest: stage.readback.latest.fullDigest,
    asOf: stage.readback.asOf.fullDigest, restored: stage.restore.digest,
    restoredRows: stage.restore.rows, restoredAsOfRows: stage.restore.asOfRows
  };
}

async function compare(publishedFile, output) {
  const started = performance.now();
  const candidateRoot = dirname(dirname(file));
  const baseline = readFileSync(publishedFile);
  const optimizedBytes = readFileSync(join(candidateRoot, storePath));
  assert.equal(sha256(baseline), parentSha);
  assert.equal(createHash('sha1').update('blob ' + baseline.length + '\0').update(baseline).digest('hex'), parentBlob);
  const prior = baseline.toString('utf8');
  const candidate = optimizedBytes.toString('utf8').replaceAll('\r\n', '\n');
  const originalPage = pageBlock(prior);
  const optimizedPage = pageBlock(candidate);
  assert.notEqual(originalPage, optimizedPage);
  const variants = {
    baseline,
    indexes: Buffer.from(candidate.replace(optimizedPage, originalPage)),
    seek: Buffer.from(prior.replace(originalPage, optimizedPage)),
    combined: optimizedBytes
  };
  const mirrors = join(output, 'sql-variant-harnesses');
  assert.ok(!existsSync(mirrors), 'Comparison output already exists');
  const runners = { combined: runBenchmarks };
  for (const [variant, source] of Object.entries(variants)) {
    if (variant === 'combined') continue;
    const root = join(mirrors, variant);
    for (const path of harnessFiles) {
      const destination = join(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, readFileSync(join(candidateRoot, path)), { flag: 'wx' });
    }
    writeFileSync(join(root, storePath), source, { flag: 'wx' });
    const harness = await import(pathToFileURL(join(resolve(root), 'tools/synthetic-historical-benchmark.mjs')).href);
    runners[variant] = harness.runBenchmarks;
  }
  const journal = openSync(join(output, 'sql-progress.ndjson'), 'wx');
  function event(message, durable = false) {
    writeSync(journal, JSON.stringify(message) + '\n');
    if (durable) fsyncSync(journal);
  }

  const runs = [];
  let stop = null;
  try {
    for (const [workload, targets, stressMappings, batchRows] of [
      ['standard', [1000, 10000], 0, 120],
      ['mapping-stress', [1000], 20, 120],
      ['small-batches', [4000], 0, 8]
    ]) {
      for (const variant of Object.keys(variants)) {
        const remaining = Math.floor(budgetMs - reserveMs - (performance.now() - started));
        if (remaining <= 0) { stop = { variant, workload, reason: 'overall-wall-time' }; break; }
        const result = await runners[variant]({ targets, diagnostics: true, stressMappings, batchRows,
          limits: { maxMs: remaining, maxBytes: 2 * 1024 * MiB, maxRssBytes: 1024 * MiB },
          onPhase: phase => event({ kind: 'phase', variant, workload, ...phase }),
          onStage: stage => {
            event({ kind: 'stage', variant, workload, stage }, true);
            console.error(variant + ' ' + workload + ' ' + stage.target + ': ' + stage.status);
          }
        });
        runs.push({ variant, workload, ...result });
        const incomplete = result.stages.find(stage => stage.status !== 'completed');
        if (incomplete) {
          const { target, status, reason, phase } = incomplete;
          stop = { variant, workload, target, status, reason, phase };
          break;
        }
      }
      if (stop) break;
    }
    const comparisons = [];
    for (const run of runs.filter(run => run.variant !== 'baseline')) {
      const original = runs.find(r => r.variant === 'baseline' && r.workload === run.workload);
      for (const stage of run.stages.filter(s => s.status === 'completed')) {
        const previous = original?.stages.find(s => s.target === stage.target && s.status === 'completed');
        if (!previous) continue;
        assert.deepEqual(comparable(previous), comparable(stage), 'Baseline and variant readback differ');
        comparisons.push({ workload: run.workload, variant: run.variant, target: stage.target, equal: true });
      }
    }
    writeFileSync(join(output, 'sql-comparison-results.json'), JSON.stringify({
      format: 'synthetic-historical-sql-comparison-v1', parentBlob,
      storeFingerprints: Object.fromEntries(Object.entries(variants).map(([name, bytes]) => [name, sha256(bytes)])),
      budgetMs, reserveMs, elapsedMs: performance.now() - started, runs, comparisons, stop
    }, null, 2) + '\n', { flag: 'wx' });
    if (stop?.status === 'failed') process.exitCode = 1;
  } finally { closeSync(journal); }
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv.length !== 4) throw new Error('Provide verified published store source and empty output directory');
  await compare(process.argv[2], process.argv[3]);
}
