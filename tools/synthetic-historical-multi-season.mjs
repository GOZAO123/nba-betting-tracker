import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { freemem, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { runBenchmarks } from './synthetic-historical-benchmark.mjs';
import { diskBytes } from './synthetic-historical-benchmark-stage.mjs';
import { fullTarget, multiLifecycle, multiSeed, multiSpecification, rehearsalTargets } from './synthetic-historical-multi-data.mjs';
import { multiExpectations } from './synthetic-historical-multi-expectations.mjs';

const MiB = 1024 ** 2;
const budgetMs = 1200000;
const reserveMs = 30000;
const maxBytes = 2048 * MiB;
const maxRssBytes = 1024 * MiB;
const parentPauseAtBytes = 256 * MiB;
const baseline = { target: 50000, campaignMs: 126231, peakRssBytes: 357.21 * MiB, peakTempBytes: 222.20 * MiB };
const protectedFiles = {
  'synthetic-historical-store.mjs': '6fdc55ab32719681931941e089f7cc91e5a67a81',
  'synthetic-historical-benchmark-ipc.mjs': '96643c4a96fc76c8960dfd74721e1d18876be5a6'
};
const storeSha = '110b336ef1e205f49a15922887d11b660fc9c40a4e8709e46e3fc14582020ce5';

function verifyProtected() {
  for (const [name, expected] of Object.entries(protectedFiles)) {
    const path = fileURLToPath(new URL(name, import.meta.url));
    assert.equal(execFileSync('git', ['hash-object', '--no-filters', path], { encoding: 'utf8' }).trim(), expected);
    if (name === 'synthetic-historical-store.mjs') {
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), storeSha);
    }
  }
}

function trialMetrics(run) {
  const stage = run.stages[0];
  return { target: stage.target, status: stage.status, elapsedMs: run.elapsedMs,
    peakRssBytes: stage.peakRssBytes, peakTempBytes: stage.sampledPeakBytes, workerTerminated: Boolean(stage.status),
    ownedDirectoryCleanupReturned: true };
}

export function assessAdmission(trials, host, parentPeakBytes, remainingMs) {
  const projections = { rssBytes: baseline.peakRssBytes * 2.2, tempBytes: baseline.peakTempBytes * 2.5,
    timeMs: baseline.campaignMs * 2.5 };
  // Charge larger rehearsal increments across the untested range with safety multipliers.
  const [small, large] = trials;
  const slopeProjection = (key, factor) => large[key] + Math.max(0, large[key] - small[key]) *
    (fullTarget - large.target) / (large.target - small.target) * factor;
  projections.rssBytes = Math.max(projections.rssBytes, slopeProjection('peakRssBytes', 1.2));
  projections.tempBytes = Math.max(projections.tempBytes, slopeProjection('peakTempBytes', 1.25));
  projections.timeMs = Math.max(projections.timeMs, slopeProjection('elapsedMs', 1.25));
  const thresholds = { rssBytes: 960 * MiB, tempBytes: 1984 * MiB, timeMs: remainingMs,
    parentPauseAtBytes, minimumFreeRamBytes: 1152 * MiB, minimumFreeDiskBytes: 2112 * MiB };
  const margins = { rssBytes: thresholds.rssBytes - projections.rssBytes,
    tempBytes: thresholds.tempBytes - projections.tempBytes, timeMs: remainingMs - projections.timeMs,
    freeRamBytes: host.freeMemoryBytes - projections.rssBytes - parentPeakBytes,
    freeDiskBytes: host.tempFreeBytes - projections.tempBytes };
  const pass = trials.every(t => t.status === 'completed') &&
    Object.values(projections).every(Number.isFinite) &&
    parentPeakBytes < parentPauseAtBytes &&
    host.freeMemoryBytes >= thresholds.minimumFreeRamBytes &&
    host.tempFreeBytes >= thresholds.minimumFreeDiskBytes &&
    host.outputFreeBytes >= 128 * MiB &&
    margins.rssBytes >= 96 * MiB && margins.tempBytes >= 128 * MiB && margins.timeMs >= 60000 &&
    margins.freeRamBytes >= 128 * MiB && margins.freeDiskBytes >= 64 * MiB;
  return { status: pass ? 'PASS' : 'BLOCKED', projections, thresholds, margins, host, parentPeakBytes, trials };
}

async function campaign(output) {
  const started = performance.now();
  assert.ok(/^v22\./.test(process.version), 'Node 22 is required');
  assert.ok(!existsSync(join(output, 'Multi-season-results.json')), 'Campaign output already exists');
  const log = openSync(join(output, 'Multi-season-progress.ndjson'), 'wx');
  const trials = [];
  let admission;
  let result;
  let expectationMeasurement;
  let parentPeakBytes = 0;
  let failedGate;
  const save = (name, value) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  const remaining = () => Math.floor(budgetMs - reserveMs - (performance.now() - started));
  const sampleParent = () => {
    parentPeakBytes = Math.max(parentPeakBytes, process.memoryUsage.rss(), process.resourceUsage().maxRSS * 1024);
    return parentPeakBytes;
  };
  const event = (record, durable = true) => {
    writeSync(log, JSON.stringify({ campaignElapsedMs: performance.now() - started, ...record }) + '\n');
    if (durable) fsyncSync(log);
  };
  const hostStatus = () => ({ freeMemoryBytes: freemem(), tempFreeBytes: diskBytes(realpathSync(tmpdir())).available,
    outputFreeBytes: diskBytes(realpathSync(output)).available, platform: process.platform, arch: process.arch, node: process.version });
  async function run(target, label) {
    const maxMs = remaining();
    assert.ok(maxMs > 0, 'Shared campaign budget exhausted');
    let peakReportedRssBytes = 0;
    event({ kind: 'start-stage', label, target, maxMs });
    const output = await runBenchmarks({ targets: [target], lifecycle: multiLifecycle, seed: multiSeed, diagnostics: true,
      limits: { maxMs, maxBytes, maxRssBytes },
      onPhase(phase) {
        sampleParent();
        peakReportedRssBytes = Math.max(peakReportedRssBytes, phase.rss);
        event({ kind: 'phase', label, ...phase }, Boolean(phase.details));
      },
      onStage(stage) {
        event({ kind: 'terminal', label, target, status: stage.status, reason: stage.reason, error: stage.error,
          outcomeAfterWorkerClose: true });
      }
    });
    const stage = output.stages[0];
    stage.peakRssBytes = Math.max(stage.peakRssBytes ?? 0, peakReportedRssBytes);
    event({ kind: 'cleanup-returned', label, target, status: stage.status });
    return output;
  }

  try {
    failedGate = 'protected-baseline';
    verifyProtected();
    save('Workload-specification.json', multiSpecification);
    failedGate = 'initial-host-resources';
    const initialHost = hostStatus();
    event({ kind: 'initial-host', ...initialHost });
    assert.ok(initialHost.freeMemoryBytes >= 1152 * MiB && initialHost.tempFreeBytes >= 2112 * MiB &&
      initialHost.outputFreeBytes >= 128 * MiB, 'Insufficient initial host resources');
    failedGate = 'parent-independent-expectations';
    const before = sampleParent();
    const expectationStarted = performance.now();
    const expected = multiExpectations(fullTarget, multiSeed, () => {
      assert.ok(sampleParent() < parentPauseAtBytes, 'Parent expectation resource headroom exhausted');
    });
    expectationMeasurement = { ms: performance.now() - expectationStarted, beforeBytes: before, peakBytes: sampleParent() };
    assert.deepEqual(expected.counts, { appearances: 100000, revisions: 100064, corrections: 64,
      batches: 848, deliveries: 848, artifacts: 848, mappings: 1860 });
    save('Independent-expectations.json', expected);
    event({ kind: 'expectations-complete', ...expectationMeasurement });
    failedGate = 'bounded-rehearsals';
    for (const target of rehearsalTargets) {
      const rehearsal = await run(target, 'rehearsal-' + target);
      trials.push(rehearsal);
      assert.equal(rehearsal.stages[0].status, 'completed', 'Bounded rehearsal did not complete');
    }
    failedGate = 'conservative-admission';
    admission = assessAdmission(trials.map(trialMetrics), hostStatus(), sampleParent(), remaining());
    event({ kind: 'admission', ...admission });
    assert.equal(admission.status, 'PASS', 'Conservative admission headroom was insufficient');
    failedGate = 'full-campaign';
    result = await run(fullTarget, 'full');
    const stage = result.stages[0];
    assert.equal(stage.status, 'completed', 'Full campaign did not complete');
    assert.deepEqual(stage.counts, expected.counts);
    const comparisons = [];
    function compare(label, id, actual) {
      const value = expected.views[id];
      assert.deepEqual(actual.receipt, value.receipt);
      assert.equal(actual.digest, value.digest);
      comparisons.push({ label, id, receipt: actual.receipt, logicalDigest: actual.digest, expectedMatch: true });
    }
    compare('initial-before-corrections', 'initial', stage.initialBeforeCorrections);
    for (const [id, field] of Object.entries({ initial: 'initial', latest: 'latest', 'as-of': 'asOf', 'late-as-of': 'lateAsOf' })) {
      compare('original', id, stage.readback[field]);
      compare('restored', id, stage.restore.views[id]);
    }
    save('Receipt-comparisons.json', comparisons);
    failedGate = 'final-protected-identities';
    verifyProtected();
    assert.ok(performance.now() - started <= budgetMs, 'Campaign overran total budget');
    failedGate = null;
  } catch (error) {
    event({ kind: 'gate-failed', gate: failedGate, name: error.name, message: error.message.split('\n')[0] });
    process.exitCode = 1;
  } finally {
    const status = failedGate ? (failedGate === 'full-campaign' ? 'FAIL' : 'BLOCKED') : 'PASS';
    event({ kind: 'campaign-final', status, failedGate, parentPeakBytes: sampleParent() });
    closeSync(log);
    save('Resource-calibration.json', { trials, admission });
    save('Multi-season-results.json', { status, failedGate, budgetMs, reserveMs, totalMs: performance.now() - started,
      expectationMeasurement, parentPeakBytes, admission, result });
    console.log(status + (failedGate ? ' at ' + failedGate : ''));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3, 'Provide one existing output directory');
  await campaign(process.argv[2]);
}
