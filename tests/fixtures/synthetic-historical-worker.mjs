import { openSyntheticHistoricalStore } from '../../tools/synthetic-historical-store.mjs';
import { appearance, batch } from './synthetic-historical-fixture.mjs';

const [root, action] = process.argv.slice(2);
const store = openSyntheticHistoricalStore(root, {
  boundary(point) {
    if (point === action) {
      // Terminate from the parent while this process is paused at the exact boundary.
      process.send({ point });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    if (action === 'hold' && point === 'during-transaction') {
      process.send({ point });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4500);
    }
  }
});
try {
  const reverse = action?.startsWith('reverse-');
  const native = action === 'reverse-alpha' ? '0002' : '0003';
  const { manifest, rows } = batch(reverse ? {
    batchId: action, stream: action, rows: [appearance({ athlete: native })],
    mappings: [{ kind: 'athlete', native, target: 'canonical', locator: 'map1' }]
  } : undefined);
  const result = store.importBatch(manifest, rows);
  process.send({ result });
} catch (error) {
  process.send({ failure: error.message });
  process.exitCode = 1;
} finally { store.close(); }
