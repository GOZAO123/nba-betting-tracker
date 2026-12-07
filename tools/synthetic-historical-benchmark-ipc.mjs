// Internal synthetic benchmark IPC protocol. Store APIs never use this module.
const statuses = new Set(['completed', 'stopped', 'failed']);
const terminalAck = 'benchmark-terminal-received';

export function superviseWorker(child, { target, remainingMs, rssCeiling, sampleResources, onPhase }) {
  return new Promise(resolve => {
    let outcome;
    let stop;
    let phase = 'startup';
    let peak = 0;
    let closed = false;

    function terminate(status, reason) {
      if (stop || closed) return;
      stop = { status, reason };
      child.kill('SIGKILL');
    }
    const timer = setTimeout(() => terminate('stopped', 'wall-time'), remainingMs);
    const poll = setInterval(() => {
      try {
        const sample = sampleResources();
        if (sample.bytes !== null) peak = Math.max(peak, sample.bytes);
        if (sample.reason) terminate('stopped', sample.reason);
      } catch {
        terminate('failed', 'resource-monitor');
      }
    }, 500);

    child.on('message', message => {
      if (stop || closed) return;
      if (!message || typeof message !== 'object') {
        terminate('failed', 'invalid-worker-message');
        return;
      }
      if (Object.hasOwn(message, 'status')) {
        if (outcome || !statuses.has(message.status) || message.target !== target) {
          terminate('failed', outcome ? 'duplicate-terminal-result' : 'invalid-terminal-result');
          return;
        }
        outcome = message;
        child.send({ type: terminalAck }, error => {
          if (error) terminate('failed', 'terminal-acknowledgement-failed');
        });
        return;
      }
      if (outcome || typeof message.phase !== 'string') {
        terminate('failed', 'invalid-worker-phase');
        return;
      }
      phase = message.phase;
      try { onPhase({ ...message, target }); }
      catch { terminate('failed', 'phase-log-failure'); }
      if (message.rss >= rssCeiling) terminate('stopped', 'rss');
    });
    child.on('error', () => terminate('failed', 'worker-process-error'));
    child.once('close', (code, signal) => {
      closed = true;
      clearTimeout(timer);
      clearInterval(poll);
      const common = { target, phase, sampledPeakBytes: peak };
      if (stop) return resolve({ ...common, ...stop });
      if (!outcome) return resolve({ ...common, status: 'failed',
        reason: code === 0 && !signal ? 'missing-terminal-result' : 'worker-exited-before-terminal' });
      if (signal || code !== (outcome.status === 'failed' ? 1 : 0)) {
        return resolve({ ...common, status: 'failed', reason: 'worker-exit-mismatch' });
      }
      return resolve({ ...outcome, sampledPeakBytes: peak });
    });
  });
}

export async function sendTerminal(result) {
  try {
    await new Promise((resolve, reject) => {
      let sent = false;
      let acknowledged = false;
      function settle(error) {
        if (!error && !(sent && acknowledged)) return;
        process.off('message', received);
        process.off('disconnect', disconnected);
        if (error) reject(error);
        else resolve();
      }
      function received(message) {
        if (message?.type !== terminalAck) return;
        acknowledged = true;
        settle();
      }
      function disconnected() {
        settle(new Error('IPC closed before terminal acknowledgement'));
      }
      process.on('message', received);
      process.once('disconnect', disconnected);
      process.send(result, error => {
        sent = !error;
        settle(error);
      });
    });
  } finally {
    if (process.connected) process.disconnect();
  }
}
