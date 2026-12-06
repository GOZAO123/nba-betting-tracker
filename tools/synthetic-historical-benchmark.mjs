import { fork } from 'node:child_process';
import { lstatSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, freemem, release, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { byteSize, diskBytes, rssBytes, runStage } from './synthetic-historical-benchmark-stage.mjs';

const file = fileURLToPath(import.meta.url);
const MiB = 1024 ** 2;
const prefix = 'nba-history-bench-';
const defaults = { maxMs: 20 * 60 * 1000, maxBytes: 2 * 1024 * MiB, maxRssBytes: 1024 * MiB };
const mandatory = [1000, 10000, 50000];
const optional = [250000, 1500000];

function isOwned(root) {
  return dirname(root) === realpathSync(tmpdir()) && basename(root).startsWith(prefix) &&
    lstatSync(root).isDirectory() && realpathSync(root) === root &&
    lstatSync(join(root, 'owned-marker')).isFile();
}

function threshold(value) {
  return value - Math.min(64 * MiB, Math.floor(value / 10));
}

function measureStorage(root) {
  // A journal or staging name can disappear while the child is committing.
  try { return byteSize(root); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function supervise(root, stage, target, seed, options, remainingMs, diagnostics, stressMappings, batchRows, onPhase) {
  return new Promise((resolveStage, rejectStage) => {
    const child = fork(file, ['--worker', stage, String(target), String(seed),
      String(options.maxBytes), String(options.maxRssBytes), String(Number(diagnostics)), String(stressMappings), String(batchRows)],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let outcome;
    let reason;
    let lastPhase = 'startup';
    let peak = 0;
    let settled = false;
    function stop(why) {
      if (reason) return;
      reason = why;
      child.kill('SIGKILL');
    }
    const timer = setTimeout(() => stop('wall-time'), remainingMs);
    const poll = setInterval(() => {
      try {
        const used = measureStorage(root);
        if (used !== null) peak = Math.max(peak, used);
        if (peak >= threshold(options.maxBytes)) stop('storage');
        else if (diskBytes(root).available < 64 * MiB) stop('free-disk');
      } catch {
        stop('resource-monitor');
      }
    }, 500);
    function finish(error, code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (error) return rejectStage(error);
      if (reason) return resolveStage({ status: 'stopped', target, reason, phase: lastPhase, sampledPeakBytes: peak });
      if (outcome && (code === 0 || outcome.status === 'failed')) return resolveStage({ ...outcome, sampledPeakBytes: peak });
      return rejectStage(new Error('Benchmark worker exited without a result'));
    }
    child.on('message', message => {
      if (message.phase) lastPhase = message.phase;
      if (message.phase && diagnostics) {
        try { onPhase({ target, ...message }); } catch { stop('phase-log-failure'); }
      }
      if (message.rss >= threshold(options.maxRssBytes)) stop('rss');
      if (message.status) outcome = message;
    });
    child.once('error', error => finish(error));
    child.once('exit', code => finish(null, code));
  });
}

export async function runBenchmarks({ targets = mandatory, seed = 770067, allowLarge = false,
  limits = {}, onStage = () => {}, onPhase = () => {}, diagnostics = false, stressMappings = 0, batchRows = 120 } = {}) {
  const options = { ...defaults, ...limits };
  const largest = allowLarge ? optional.at(-1) : mandatory.at(-1);
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 5 ||
      targets.some((target, i) => !Number.isSafeInteger(target) || target < 1 ||
        target > largest || (i > 0 && target <= targets[i - 1])) ||
      typeof diagnostics !== 'boolean' || !Number.isInteger(stressMappings) ||
      stressMappings < 0 || stressMappings > 120 || !Number.isInteger(batchRows) ||
      batchRows < 8 || batchRows > 120 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key) ||
        !Number.isSafeInteger(options[key]) || options[key] <= 0 || options[key] > defaults[key])) {
    throw new Error('Invalid benchmark sizes, seed or resource limits');
  }
  const temp = realpathSync(tmpdir());
  const environment = { os: process.platform, osRelease: release(), arch: process.arch, node: process.version,
    cpuModel: cpus()[0]?.model.trim(), availableLogicalCpus: availableParallelism(), totalMemoryBytes: totalmem(),
    initialFreeMemoryBytes: freemem(), tempFilesystem: diskBytes(temp) };
  const results = [];
  const start = performance.now();
  const report = () => ({ format: 'synthetic-historical-benchmark-v1', seed, environment, limits: options,
    elapsedMs: performance.now() - start, stages: results });
  if (environment.initialFreeMemoryBytes < options.maxRssBytes + 128 * MiB ||
      environment.tempFilesystem.available < options.maxBytes + 64 * MiB) {
    results.push({ target: targets[0], status: 'stopped', reason: 'insufficient-initial-resources' });
    return report();
  }
  const root = mkdtempSync(join(temp, prefix));
  writeFileSync(join(root, 'owned-marker'), 'synthetic historical benchmark', { flag: 'wx' });
  try {
    for (const target of targets) {
      const remaining = Math.floor(options.maxMs - (performance.now() - start));
      if (remaining <= 0) {
        results.push({ target, status: 'stopped', reason: 'wall-time', phase: 'preflight' });
        break;
      }
      const stage = join(root, 'stage-' + target);
      mkdirSync(stage);
      const result = await supervise(root, stage, target, seed, options, remaining, diagnostics, stressMappings, batchRows, onPhase);
      results.push(result);
      onStage(result);
      if (result.status !== 'completed') break;
      if (!isOwned(root) || dirname(stage) !== root || realpathSync(stage) !== stage) {
        throw new Error('Unsafe benchmark stage cleanup');
      }
      rmSync(stage, { recursive: true, force: true });
    }
  } finally {
    if (!isOwned(root)) throw new Error('Unsafe benchmark root cleanup');
    rmSync(root, { recursive: true, force: true });
  }
  return report();
}

function worker(stage, target, seed, maxBytes, maxRssBytes, diagnostics, stressMappings, batchRows) {
  if (!isOwned(dirname(stage)) || stage !== join(dirname(stage), 'stage-' + target) ||
      realpathSync(stage) !== stage || !process.send) throw new Error('Invalid worker sandbox');
  const started = performance.now();
  let last = -Infinity;
  let previousPhase;
  function checkpoint(phase, reserve = 0) {
    const now = performance.now();
    const rss = rssBytes();
    if (rss >= threshold(maxRssBytes)) throw new ResourceStop('rss', phase);
    if (now - last >= 200 || previousPhase !== phase || reserve > 0) {
      const bytes = byteSize(stage);
      if (bytes + reserve >= threshold(maxBytes)) throw new ResourceStop('storage', phase);
      if (diskBytes(stage).available < reserve + 64 * MiB) throw new ResourceStop('free-disk', phase);
      process.send({ phase, rss, bytes, elapsedMs: now - started });
      last = now;
      previousPhase = phase;
    }
  }
  try {
    checkpoint('preflight');
    const result = runStage(stage, target, seed, checkpoint, { diagnostics: Boolean(diagnostics), stressMappings, batchRows });
    process.send({ status: 'completed', ...result });
  } catch (error) {
    if (error instanceof ResourceStop) {
      process.send({ target, status: 'stopped', reason: error.message, phase: error.phase,
        peakRssBytes: rssBytes(), ownedBytes: byteSize(stage) });
    } else {
      process.send({ target, status: 'failed', error: error.message.replaceAll(stage, '<benchmark-stage>') });
      process.exitCode = 1;
    }
  }
}
class ResourceStop extends Error {
  constructor(reason, phase) {
    super(reason);
    this.phase = phase;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  const args = process.argv.slice(2);
  if (args[0] === '--worker') worker(args[1], ...args.slice(2).map(Number));
  else {
    const allowLarge = args[0] === '--allow-large';
    const targets = (allowLarge ? args.slice(1) : args).map(Number);
    if (allowLarge && !targets.length) throw new Error('Specify explicit targets for a larger benchmark');
    const result = await runBenchmarks({ ...(targets.length ? { targets } : {}), allowLarge,
      onStage: stage => console.error(`Benchmark ${stage.target}: ${stage.status}`) });
    console.log(JSON.stringify(result, null, 2));
    if (result.stages.some(stage => stage.status === 'failed')) process.exitCode = 1;
  }
}
