'use strict';

const guard = require('./offline-guard.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

function pipe(action, input) {
  const worker = guard.startFakeDpapi(action);
  let exceeded = false;
  let outSize = 0;
  let errSize = 0;
  const out = [], err = [];
  const timer = setTimeout(() => worker.kill('SIGKILL'), 10000);
  function read(target, size, chunk) {
    if (size + chunk.length > 4096) {
      exceeded = true;
      worker.kill('SIGKILL');
      return size;
    }
    target.push(chunk);
    return size + chunk.length;
  }
  worker.stdout.on('data', chunk => { outSize = read(out, outSize, chunk); });
  worker.stderr.on('data', chunk => { errSize = read(err, errSize, chunk); });
  worker.stdin.on('error', () => {});
  worker.stdin.end(input);
  return new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({code, signal, exceeded, output: Buffer.concat(out), error: Buffer.concat(err)});
      for (const chunk of [...out, ...err]) chunk.fill(0);
    });
  });
}

test('Windows CurrentUser DPAPI fake bytes through bounded private pipes', {timeout: 30000}, async t => {
  const fake = Buffer.from('fake-52d71-secret-' + randomBytes(16).toString('hex'));
  const tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'nba71-dpapi-'));
  const file = path.join(tempFolder, 'fake-ciphertext');
  try {
    const protectedResult = await pipe('Protect', fake);
    assert.equal(protectedResult.code, 0, 'synthetic DPAPI protection unavailable under current policy/host');
    assert.equal(protectedResult.exceeded, false);
    assert.equal(protectedResult.error.length, 0);
    assert.equal(protectedResult.output.includes(fake), false);
    fs.writeFileSync(file, protectedResult.output, {flag: 'wx'});
    assert.equal(fs.readFileSync(file).includes(fake), false);
    const opened = await pipe('Unprotect', fs.readFileSync(file));
    assert.equal(opened.code, 0);
    assert.equal(opened.error.length, 0);
    assert.equal(opened.output.equals(fake), true);
    opened.output.fill(0);

    const altered = Buffer.from(protectedResult.output);
    altered[altered.length - 1] ^= 1;
    for (const invalid of [await pipe('Unprotect', altered),
      await pipe('Protect', Buffer.from('plain-invalid')),
      await pipe('Protect', Buffer.alloc(4097))]) {
      assert.equal(invalid.code, 1);
      assert.equal(invalid.output.length, 0);
      assert.equal(invalid.error.toString().trim(), 'SYNTHETIC_DPAPI_UNAVAILABLE');
    }
    t.diagnostic('CurrentUser fake round trip and three denial paths; binary pipe only, with no interactive provisioning route.');
  } finally {
    fake.fill(0);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(tempFolder);
  }
});
