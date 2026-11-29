'use strict';
const guard = require('./offline-guard.cjs');
const assert = require('node:assert/strict');
const {stdin, stdout} = require('node:process');
const {withHiddenCredential} = require('../credential-input.cjs');

async function main() {
  let borrowed;
  try {
    await withHiddenCredential(stdin, stdout, AbortSignal.timeout(30000), bytes => {
      borrowed = bytes;
      assert.equal(bytes.length, 48);
      assert.equal(bytes.every(byte => byte >= 48 && byte <= 57 || byte >= 97 && byte <= 102), true);
    });
    assert.equal(borrowed.every(byte => byte === 0), true);
    stdout.write(JSON.stringify({tty: stdin.isTTY && stdout.isTTY,
      rawRestored: stdin.isRaw === false, wiped: true, tripwireAttempts: guard.count()}) + '\n');
  } catch (error) {
    if (error.code !== 'CREDENTIAL_INPUT_STOPPED') throw error;
    stdout.write(JSON.stringify({cancelled: true, rawRestored: stdin.isRaw === false,
      tripwireAttempts: guard.count()}) + '\n');
  }
}
main().catch(() => { stdout.write('SYNTHETIC_CONSOLE_TEST_FAILED\n'); process.exitCode = 1; });
