'use strict';

const {requireThat} = require('./format.cjs');

const MAX_CREDENTIAL_BYTES = 256;
const stopped = () => Object.assign(Error('CREDENTIAL_INPUT_STOPPED'), {code: 'CREDENTIAL_INPUT_STOPPED'});

function readHiddenCredential(input, output, signal) {
  requireThat(input?.isTTY && output?.isTTY && typeof input.setRawMode === 'function' &&
    typeof input.isRaw === 'boolean' && input.readableEncoding == null &&
    !input.destroyed && input.listenerCount('data') === 0 && input.readableLength === 0,
  'PRIVATE_INTERACTIVE_CONSOLE_REQUIRED');
  if (signal?.aborted) return Promise.reject(stopped());
  const work = Buffer.alloc(MAX_CREDENTIAL_BYTES);
  const previousRaw = input.isRaw;
  const wasPaused = input.readableFlowing !== true;
  let length = 0;

  return new Promise((resolve, reject) => {
    let done = false;
    function finish(accepted) {
      if (done) return;
      done = true;
      input.removeListener('data', read);
      input.removeListener('end', stop);
      input.removeListener('error', stop);
      input.removeListener('close', stop);
      output.removeListener('error', stop);
      signal?.removeEventListener('abort', stop);
      try {
        if (wasPaused) input.pause();
        input.setRawMode(previousRaw);
        if (wasPaused) input.unref?.();
        output.write('\n');
      } catch { accepted = false; }
      const value = accepted ? Buffer.from(work.subarray(0, length)) : null;
      work.fill(0);
      if (value) resolve(value);
      else reject(stopped());
    }
    function stop() { finish(false); }
    function read(chunk) {
      if (!Buffer.isBuffer(chunk)) return stop();
      try {
        for (let i = 0; i < chunk.length; i++) {
          const byte = chunk[i];
          if (byte === 13 || byte === 10) {
            const rest = chunk.subarray(i + 1);
            return finish(length > 0 && (rest.length === 0 ||
              (byte === 13 && rest.length === 1 && rest[0] === 10)));
          }
          if (byte === 8 || byte === 127) {
            if (length) work[--length] = 0;
            continue;
          }
          if (byte < 33 || byte > 126 || length === MAX_CREDENTIAL_BYTES) return stop();
          work[length++] = byte;
        }
      } finally { chunk.fill(0); }
    }
    try {
      input.setRawMode(true);
      if (wasPaused) input.ref?.();
      input.once('end', stop);
      input.once('error', stop);
      input.once('close', stop);
      output.once('error', stop);
      signal?.addEventListener('abort', stop, {once: true});
      if (signal?.aborted) return stop();
      output.write('Enter the temporary credential (input hidden, Ctrl+C cancels): ');
      input.on('data', read);
      input.resume();
    } catch { stop(); }
  });
}

async function withHiddenCredential(input, output, signal, use) {
  const bytes = await readHiddenCredential(input, output, signal);
  try { return await use(bytes); }
  catch { requireThat(false, 'CREDENTIAL_USE_STOPPED'); }
  finally { bytes.fill(0); }
}

module.exports = {MAX_CREDENTIAL_BYTES, readHiddenCredential, withHiddenCredential};
