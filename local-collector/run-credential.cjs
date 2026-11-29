'use strict';

const {requireThat} = require('./format.cjs');
const {MAX_CREDENTIAL_BYTES} = require('./credential-input.cjs');

function runCredential(readHidden, signal) {
  let original;
  let requested = false;
  let closed = false;
  const copies = new Set();
  function close() {
    closed = true;
    original?.fill(0);
    original = null;
    for (const key of copies) key.fill(0);
    copies.clear();
    signal.removeEventListener('abort', close);
  }
  signal.addEventListener('abort', close, {once: true});

  async function copy(requestSignal) {
    requireThat(!closed && !signal.aborted && !requestSignal.aborted, 'CREDENTIAL_LEASE_CLOSED');
    if (!original) {
      requireThat(!requested, 'CREDENTIAL_ALREADY_REQUESTED');
      requested = true;
      let raw;
      try {
        raw = await readHidden(AbortSignal.any([signal, requestSignal]));
        requireThat(!closed && !signal.aborted && !requestSignal.aborted &&
          Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= MAX_CREDENTIAL_BYTES &&
          raw.every(byte => byte >= 33 && byte <= 126), 'CREDENTIAL_INPUT_STOPPED');
        original = Buffer.from(raw);
      } catch {
        close();
        requireThat(false, 'CREDENTIAL_INPUT_STOPPED');
      } finally {
        if (Buffer.isBuffer(raw)) raw.fill(0);
      }
    }
    const key = Buffer.from(original);
    copies.add(key);
    return key;
  }
  return Object.freeze({copy, close});
}

module.exports = {runCredential};
