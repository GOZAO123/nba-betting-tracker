'use strict';

const {spawnSync} = require('node:child_process');
const {join} = require('node:path');
const {assertDemoEnvironment} = require('./environment.cjs');

assertDemoEnvironment();

const rehearsals = [
  'firestore-transaction-rehearsal.cjs',
  'advanced-transaction-rehearsal.cjs',
  'end-to-end-emulator-rehearsal-v2.cjs',
  'collector-failure-matrix.cjs',
  'firestore-rules-rehearsal.cjs',
  'shared-budget-rehearsal.cjs',
  'fixed-transport-rehearsal.cjs',
  'permit-provisioning-rehearsal.cjs',
  'source-lifecycle-rehearsal.cjs',
  ['source-lifecycle-rehearsal.cjs','--same-tipoff'],
  ['source-lifecycle-rehearsal.cjs','--durable-custody'],
  ['source-lifecycle-rehearsal.cjs','--recovery-fencing'],
  ['source-lifecycle-rehearsal.cjs','--quota-restoration'],
  ['source-lifecycle-rehearsal.cjs','--unified-transport']
];

for (const rehearsal of rehearsals) {
  const [file,...args]=[rehearsal].flat();
  console.log('\nRunning ' + [file,...args].join(' '));
  const result = spawnSync(process.execPath, [join(__dirname, file),...args], {
    stdio: 'inherit',
    timeout: 180000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
