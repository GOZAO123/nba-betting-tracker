'use strict';

// Reuse the actual emulator fixture, assertions and cleanup with the HTTP
// composition enabled. There is no provider network implementation in this run.
const {main}=require('./end-to-end-emulator-rehearsal-v2.cjs');

main({fixedTransport:true}).catch(() => {
  console.error('FIXED_TRANSPORT_EMULATOR_FAILED');
  process.exitCode=1;
});
