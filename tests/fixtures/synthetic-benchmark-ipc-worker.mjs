import { setTimeout as delay } from 'node:timers/promises';
import { sendTerminal } from '../../tools/synthetic-historical-benchmark-ipc.mjs';

const mode = process.argv[2];
const result = { status: 'completed', target: 1 };
switch (mode) {
  case 'immediate':
    await sendTerminal(result);
    break;
  case 'large': {
    const original = process.send;
    let backpressure = false;
    process.send = function (...args) {
      const writable = original.apply(this, args);
      if (!writable) backpressure = true;
      return writable;
    };
    await sendTerminal({ ...result, payload: 'x'.repeat(2 * 1024 * 1024) });
    if (!backpressure) process.exitCode = 2;
    break;
  }
  case 'delayed':
    process.send({ phase: 'stage-finished' });
    await delay(80);
    await sendTerminal(result);
    break;
  case 'missing':
    process.send({ phase: 'stage-finished' }, () => process.disconnect());
    break;
  case 'error':
    throw new Error('Synthetic worker failure before its result');
  case 'failed':
    process.exitCode = 1;
    await sendTerminal({ status: 'failed', target: 1, error: 'Synthetic worker reported failure' });
    break;
  case 'pending':
    await sendTerminal(result);
    await delay(10000);
    break;
  case 'logging':
    process.send({ phase: 'stage-finished' });
    await delay(10000);
    break;
  case 'duplicate':
  case 'conflicting':
    process.send(result);
    process.send(mode === 'duplicate' ? result : { status: 'failed', target: 1 });
    await delay(10000);
    break;
  case 'resource':
    await sendTerminal({ status: 'stopped', target: 1, reason: 'storage', phase: 'backup' });
    break;
  default:
    throw new Error('Unknown synthetic worker mode');
}
