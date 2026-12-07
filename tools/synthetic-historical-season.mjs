import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';

const file = fileURLToPath(import.meta.url);
const storeHash = '448715eee3f159fcc89510096c16dcf0123d64b8aa66ab412cae7f2e79562566';
const budgetMs = 1200000;
const reserveMs = 30000;
const target = 50000;
const calibrationRows = 1440;

async function season(output) {
  const started = performance.now();
  const sha = () => createHash('sha256').update(readFileSync(join(dirname(file), 'synthetic-historical-store.mjs'))).digest('hex');
  assert.equal(sha(), storeHash);
  const outputPath = join(output, 'season-results.json');
  assert.ok(!existsSync(outputPath), 'Comparison results already exist');
  const log = openSync(join(output, 'season-progress.ndjson'), 'wx');
  const remaining = () => Math.floor(budgetMs - reserveMs - (performance.now() - started));
  const results = [];
  let decision;
  const event = (record, durable) => {
    writeSync(log, JSON.stringify(record) + '\n');
    if (durable) fsyncSync(log);
  };
  async function run(workload, size, lifecycle, maxMs) {
    const result = await runBenchmarks({ targets: [size], diagnostics: true, lifecycle,
      limits: { maxMs: Math.min(remaining(), maxMs) },
      onPhase: phase => event({ kind: 'phase', workload, ...phase }, Boolean(phase.details)),
      onStage: stage => {
        event({ kind: 'stage', workload, stage }, true);
        console.error(workload + ': ' + stage.status);
      }
    });
    results.push({ workload, ...result });
    event({ kind: 'run', workload, elapsedMs: result.elapsedMs, environment: result.environment }, true);
    return result.stages[0];
  }
  try {
    const standard = await run('A-standard', target, 1, remaining());
    if (standard.status !== 'completed') decision = { status: 'not-attempted', reason: 'Standard workload incomplete' };
    else if (remaining() < 180000) decision = { status: 'not-attempted', reason: 'Insufficient time for density calibration and lifecycle' };
    else {
      const calibration = await run('B-density-calibration', calibrationRows, 3, Math.min(90000, remaining() - 90000));
      if (calibration.status !== 'completed') decision = { status: 'not-attempted', reason: 'Density calibration incomplete' };
      else {
        // Scale the dominant validated latest traversals under measured mapping density.
        // Leave separate margin for 50k import, indexed integrity and snapshot work.
        const estimatedMs = 1.2 * (2 * calibration.readback.latest.ms * target / calibrationRows) +
          Math.max(60000, standard.import.ms + 4 * standard.integrityMs + standard.backup.ms);
        const estimate = { estimatedMs, availableMs: remaining(), calibrationRows,
          calibrationMappings: calibration.counts.mappings };
        event({ kind: 'budget-decision', ...estimate }, true);
        if (estimatedMs >= remaining()) decision = { status: 'not-attempted', reason: 'Calibrated lifecycle exceeds remaining budget', ...estimate };
        else {
          const dense = await run('B-identity-density', target, 2, remaining());
          decision = { status: dense.status, ...estimate };
        }
      }
    }
    assert.equal(sha(), storeHash);
    writeFileSync(outputPath, JSON.stringify({ format: 'synthetic-season-capacity-v1', storeHash, budgetMs, reserveMs,
      elapsedMs: performance.now() - started, workloads: results, identityDensityDecision: decision }, null, 2) + '\n', { flag: 'wx' });
    if (results.some(run => run.stages[0].status === 'failed')) process.exitCode = 1;
  } finally { closeSync(log); }
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv.length !== 3) throw new Error('Provide an existing output directory');
  await season(process.argv[2]);
}
