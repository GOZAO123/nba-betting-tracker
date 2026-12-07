import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';

const file = fileURLToPath(import.meta.url);
const baselineHash = '448715eee3f159fcc89510096c16dcf0123d64b8aa66ab412cae7f2e79562566';
const budgetMs = 1200000;
const reserveMs = 30000;

async function compare(baselineFile, output) {
  const started = performance.now();
  const root = dirname(dirname(file));
  const baseline = readFileSync(baselineFile);
  assert.equal(createHash('sha256').update(baseline).digest('hex'), baselineHash);
  assert.equal(createHash('sha1').update('blob ' + baseline.length + '\0').update(baseline).digest('hex'),
    'db4eb063f936915a9238b97f22fc8adfa588caf6');
  const mirror = join(output, 'baseline-mirror');
  mkdirSync(mirror);
  for (const name of ['benchmark', 'benchmark-data', 'benchmark-stage', 'benchmark-probe', 'benchmark-ipc']) {
    const path = 'tools/synthetic-historical-' + name + '.mjs';
    const target = join(mirror, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(root, path)), { flag: 'wx' });
  }
  const fixture = 'tests/fixtures/synthetic-historical-fixture.mjs';
  const fixtureTarget = join(mirror, fixture);
  mkdirSync(dirname(fixtureTarget), { recursive: true });
  writeFileSync(fixtureTarget, readFileSync(join(root, fixture)), { flag: 'wx' });
  writeFileSync(join(mirror, 'tools', 'synthetic-historical-store.mjs'), baseline, { flag: 'wx' });
  const former = await import(pathToFileURL(join(resolve(mirror), 'tools', 'synthetic-historical-benchmark.mjs')).href);
  const journal = openSync(join(output, 'mapping-progress.ndjson'), 'wx');
  const runs = [];
  const comparisons = [];
  let stop = null;
  let denseAdmission;
  function remaining() { return Math.floor(budgetMs - reserveMs - (performance.now() - started)); }
  function record(data, durable = false) {
    writeSync(journal, JSON.stringify(data) + '\n');
    if (durable) fsyncSync(journal);
  }

  try {
    for (const [workload, target, lifecycle] of [
      ['A-standard', 1000, 4], ['B-standard', 10000, 4],
      ['C-dense', 1440, 5], ['D-dense', 10000, 5]
    ]) {
      if (workload === 'D-dense') {
        const elapsed = runs.filter(r => r.workload === 'C-dense').reduce((n, r) => n + r.elapsedMs, 0);
        const estimateMs = elapsed * target / 1440 * 1.25;
        denseAdmission = { estimateMs, availableMs: remaining(), admitted: estimateMs < remaining() };
        record({ kind: 'admission', ...denseAdmission }, true);
        if (!denseAdmission.admitted) { stop = { workload, reason: 'insufficient-calibrated-time' }; break; }
      }
      const stages = [];
      for (const [variant, run] of [['baseline', former.runBenchmarks], ['candidate', runBenchmarks]]) {
        const available = remaining();
        if (available <= 0) { stop = { workload, variant, reason: 'overall-wall-time' }; break; }
        const result = await run({ targets: [target], lifecycle, diagnostics: true, limits: { maxMs: available },
          onPhase: phase => record({ kind: 'phase', workload, variant, ...phase }, Boolean(phase.details)),
          onStage: stage => {
            record({ kind: 'stage', workload, variant, stage }, true);
            console.error(workload + ' / ' + variant + ': ' + stage.status);
          }
        });
        runs.push({ workload, variant, ...result });
        const [stage] = result.stages;
        if (stage.status !== 'completed') {
          const { status, phase, reason } = stage;
          stop = { workload, variant, status, phase, reason };
          break;
        }
        stages.push(stage);
      }
      if (stop) break;
      const [old, candidate] = stages;
      assert.equal(old.readback.latest.research, false);
      assert.equal(candidate.readback.latest.research, true);
      assert.deepEqual(old.counts, candidate.counts);
      assert.deepEqual(old.snapshotRows, candidate.snapshotRows);
      for (const key of ['appearanceDigest', 'mappingDigest']) {
        assert.equal(old.readback.latest[key], candidate.readback.latest[key]);
        assert.equal(old.restore[key], candidate.restore[key]);
        assert.equal(candidate.readback.latest[key], candidate.restore[key]);
      }
      comparisons.push({ workload, appearances: target, mappings: candidate.counts.mappings,
        appearanceDigest: candidate.readback.latest.appearanceDigest, mappingDigest: candidate.readback.latest.mappingDigest });
      record({ kind: 'comparison', ...comparisons.at(-1) }, true);
    }
    writeFileSync(join(output, 'mapping-results.json'), JSON.stringify({
      format: 'synthetic-snapshot-mapping-comparison-v1', baselineHash,
      budgetMs, reserveMs, elapsedMs: performance.now() - started, denseAdmission, runs, comparisons, stop
    }, null, 2) + '\n', { flag: 'wx' });
    if (stop?.status === 'failed') process.exitCode = 1;
  } finally { closeSync(journal); }
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv.length !== 4) throw new Error('Provide verified baseline store source and empty output directory');
  await compare(process.argv[2], process.argv[3]);
}
