import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { superviseWorker } from '../tools/synthetic-historical-benchmark-ipc.mjs';

const script = fileURLToPath(new URL('./fixtures/synthetic-benchmark-ipc-worker.mjs', import.meta.url));

async function run(mode, options = {}) {
  const child = fork(script, [mode], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let exited = false;
  let receivedTerminal = false;
  child.on('exit', () => { exited = true; });
  child.on('message', message => { if (message.status) receivedTerminal = true; });
  const result = await superviseWorker(child, {
    target: 1, remainingMs: 4000, rssCeiling: 1024 ** 3,
    sampleResources: () => ({ bytes: 0 }), onPhase() {}, ...options
  });
  assert.equal(exited, true, 'cleanup cannot proceed before worker exits');
  assert.equal(child.connected, false);
  return { result, receivedTerminal };
}

test('terminal result immediately before normal exit completes', async () => {
  assert.equal((await run('immediate')).result.status, 'completed');
});
test('large backpressured terminal payload arrives intact', async () => {
  const { result } = await run('large');
  assert.equal(result.status, 'completed');
  assert.equal(result.payload, 'x'.repeat(2 * 1024 * 1024));
});
test('a final checkpoint can precede a delayed terminal result', async () => {
  const phases = [];
  const { result } = await run('delayed', { onPhase: msg => phases.push(msg.phase) });
  assert.deepEqual(phases, ['stage-finished']);
  assert.equal(result.status, 'completed');
});
test('a final checkpoint without a terminal result is failed', async () => {
  const { result } = await run('missing');
  assert.deepEqual([result.status, result.reason, result.phase], ['failed', 'missing-terminal-result', 'stage-finished']);
});
test('worker error before terminal is failed', async () => {
  assert.deepEqual(await run('error'), {
    receivedTerminal: false, result: { status: 'failed', reason: 'worker-exited-before-terminal',
      target: 1, phase: 'startup', sampledPeakBytes: 0 }
  });
});
test('an explicit worker failure remains failed after orderly exit', async () => {
  const { result } = await run('failed');
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'Synthetic worker reported failure');
});
test('deadline wins over a terminal result pending worker exit', async () => {
  const { result, receivedTerminal } = await run('pending', { remainingMs: 1500 });
  assert.ok(receivedTerminal);
  assert.deepEqual([result.status, result.reason], ['stopped', 'wall-time']);
});
test('phase logging failure is failed after stopping the worker', async () => {
  const { result } = await run('logging', { onPhase() { throw new Error('journal unavailable'); } });
  assert.deepEqual([result.status, result.reason], ['failed', 'phase-log-failure']);
});
for (const mode of ['duplicate', 'conflicting']) {
  test(mode + ' terminal result fails closed', async () => {
    const { result } = await run(mode);
    assert.deepEqual([result.status, result.reason], ['failed', 'duplicate-terminal-result']);
  });
}
test('orderly resource stop stays stopped', async () => {
  const { result } = await run('resource');
  assert.deepEqual([result.status, result.reason, result.phase], ['stopped', 'storage', 'backup']);
});
