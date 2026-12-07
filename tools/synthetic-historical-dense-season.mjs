import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';
import { workload } from './synthetic-historical-benchmark-data.mjs';
import { denseExpectations } from './synthetic-historical-dense-expectations.mjs';

const started = performance.now();
const output = process.argv[2];
assert.equal(process.argv.length, 3, 'Provide one existing output directory');
const budgetMs = 1200000;
const reserveMs = 30000;
const target = 50000;
const seed = 770067;
const storeSha = '110b336ef1e205f49a15922887d11b660fc9c40a4e8709e46e3fc14582020ce5';
const files = {
  'synthetic-historical-store.mjs': '6fdc55ab32719681931941e089f7cc91e5a67a81',
  'synthetic-historical-benchmark-ipc.mjs': '96643c4a96fc76c8960dfd74721e1d18876be5a6'
};
function verifyInputs() {
  for (const [name, blob] of Object.entries(files)) {
    const path = fileURLToPath(new URL(name, import.meta.url));
    assert.equal(execFileSync('git', ['hash-object', '--no-filters', path], { encoding: 'utf8' }).trim(), blob);
    if (name === 'synthetic-historical-store.mjs') {
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), storeSha);
    }
  }
}

const resultPath = join(output, 'dense-results.json');
const journal = openSync(join(output, 'dense-progress.ndjson'), 'wx');
function event(record, durable = true) {
  writeSync(journal, JSON.stringify({ elapsedMs: performance.now() - started, ...record }) + '\n');
  if (durable) fsyncSync(journal);
}
try {
  verifyInputs();
  const expected = denseExpectations(workload(target, seed, 0, 120, true));
  assert.equal(expected.views.initial.rows, target);
  event({ kind: 'expected-workload', expected });
  const maxMs = Math.floor(budgetMs - reserveMs - (performance.now() - started));
  assert.ok(maxMs > 0, 'Preflight consumed campaign run budget');
  const run = await runBenchmarks({ targets: [target], seed, diagnostics: true, lifecycle: 6, limits: { maxMs },
    onPhase: phase => event({ kind: 'phase', ...phase }, Boolean(phase.details)),
    onStage: stage => event({ kind: 'stage', status: stage.status, reason: stage.reason, phase: stage.phase })
  });
  verifyInputs();
  const stage = run.stages[0];
  if (stage.status === 'completed') assert.deepEqual(stage.dense, expected);
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs <= budgetMs, 'Campaign exceeded wall limit');
  event({ kind: 'result', status: stage.status, cleanupReturned: true });
  writeFileSync(resultPath, JSON.stringify({ ...run, format: 'synthetic-dense-season-capacity-v1', budgetMs,
    reserveMs, storeSha, files, expected, campaignElapsedMs: elapsedMs }, null, 2) + '\n', { flag: 'wx' });
  if (stage.status !== 'completed') process.exitCode = 1;
} catch (error) {
  event({ kind: 'error', name: error.name, code: error.code ?? null });
  throw error;
} finally {
  closeSync(journal);
}
