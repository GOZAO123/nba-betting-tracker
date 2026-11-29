'use strict';
const guard = require('./offline-guard.cjs');
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {randomBytes} = require('node:crypto');
const {readHiddenCredential, withHiddenCredential} = require('../credential-input.cjs');

function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = raw => { input.isRaw = raw; };
  const output = new PassThrough();
  output.isTTY = true;
  let printed = '';
  output.on('data', chunk => { printed += chunk; });
  return {input, output, printed: () => printed};
}

after(() => assert.equal(guard.count(), 0));

test('hidden binary input restores console and clears memory after use', async () => {
  const t = terminal();
  const fake = randomBytes(24).toString('hex');
  let lease;
  const complete = withHiddenCredential(t.input, t.output, null, async bytes => {
    lease = bytes;
    assert.equal(bytes.equals(Buffer.from(fake)), true);
    assert.equal(t.input.isRaw, false);
    assert.equal(t.printed().includes(fake), false);
  });
  assert.equal(t.input.isRaw, true);
  t.input.write(Buffer.from(fake + 'x\b\r'));
  await complete;
  assert.equal(lease.every(byte => byte === 0), true);
  assert.equal(t.input.listenerCount('data'), 0);
});

test('bounded input, empty input, control characters and cancellation fail closed', async () => {
  for (const chunk of [
    Buffer.alloc(257, 65), Buffer.from('\r'), Buffer.from([3]), Buffer.from([27]),
    Buffer.from('abc\rtrailing'), Buffer.from([0xc3, 0xa9])
  ]) {
    const t = terminal();
    const pending = readHiddenCredential(t.input, t.output);
    t.input.write(chunk);
    await assert.rejects(pending, {code: 'CREDENTIAL_INPUT_STOPPED'});
    assert.equal(t.input.isRaw, false);
    assert.deepEqual(chunk, Buffer.alloc(chunk.length));
  }
  const t = terminal();
  const controller = new AbortController();
  const cancelled = readHiddenCredential(t.input, t.output, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, {code: 'CREDENTIAL_INPUT_STOPPED'});
  assert.equal(t.input.isRaw, false);
});

test('rejects redirected input and wipes the lease after a consumer failure', async () => {
  const t = terminal();
  t.input.isTTY = false;
  assert.throws(() => readHiddenCredential(t.input, t.output), /PRIVATE_INTERACTIVE/);
  t.input.isTTY = true;
  let lease;
  const completed = withHiddenCredential(t.input, t.output, null, bytes => {
    lease = bytes;
    throw Error('synthetic failure');
  });
  t.input.write(Buffer.from('synthetic\r'));
  await assert.rejects(completed, /CREDENTIAL_USE_STOPPED/);
  assert.equal(lease.every(byte => byte === 0), true);
});
