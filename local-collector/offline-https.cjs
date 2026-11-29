'use strict';

// Unwired candidate. There is no CLI import or operational credential source.
const {checkServerIdentity} = require('node:tls');
const {performance} = require('node:perf_hooks');
const {debuglog} = require('node:util');
const {parse, requireThat} = require('./format.cjs');
const {MAX_CREDENTIAL_BYTES} = require('./credential-input.cjs');
const {profileLimits, target} = require('./transport.cjs');

const JSON_TYPE = /^application\/(?:[a-z0-9._-]+\+)?json(?:\s*;\s*charset=utf-8)?$/i;
const AMBIGUOUS = 'HTTPS_OUTCOME_AMBIGUOUS';
const STOPPED = 'HTTPS_NOT_STARTED';
const MAX_CHUNKS = 8192;

function safePayload(body, cap, secret) {
  requireThat(!secret || !body.includes(secret), 'REDACTION');
  const parsed = parse(body, cap);
  requireThat(parsed.data && typeof parsed.data === 'object', 'INVALID_RESPONSE_SHAPE');
  const visit = [parsed.data];
  while (visit.length) {
    const value = visit.pop();
    if (typeof value === 'string') {
      const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      requireThat(!/(?:apiKey=|Bearer )/i.test(decoded) &&
        (!secret || (!Buffer.from(value).includes(secret) && !Buffer.from(decoded).includes(secret))), 'REDACTION');
    } else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        requireThat(!/^(?:apikey|authorization|password|credential|secret|token)$/i.test(key), 'REDACTION');
        visit.push(key, value[key]);
      }
    }
  }
  return parsed;
}

function deadlineSignal(ms, outer) {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), ms);
  const signal = outer ? AbortSignal.any([outer, timer.signal]) : timer.signal;
  return {signal, close: () => clearTimeout(timeout)};
}

function obtain(getCredential, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Error(STOPPED));
    signal.addEventListener('abort', stop, {once: true});
    if (signal.aborted) {
      signal.removeEventListener('abort', stop);
      return stop();
    }
    Promise.resolve().then(() => signal.aborted ? null : getCredential(signal)).then(key => {
      if (signal.aborted) {
        if (Buffer.isBuffer(key)) key.fill(0);
        stop();
      } else {
        resolve(key);
      }
    }, () => reject(Error(STOPPED))).finally(() => signal.removeEventListener('abort', stop));
  });
}

function readResponse(incoming, cap, secret, signal, remaining, captureOriginal) {
  const type = incoming.headers?.['content-type'];
  const length = incoming.headers?.['content-length'];
  const encoding = incoming.headers?.['content-encoding'];
  const fields = incoming.headersDistinct;
  const singleton = name => fields?.[name] === undefined || fields[name].length === 1;
  requireThat(Number.isInteger(incoming.statusCode) && incoming.statusCode >= 200 &&
    incoming.statusCode < 300 && typeof type === 'string' && JSON_TYPE.test(type) &&
    ['content-type', 'content-length', 'content-encoding'].every(singleton) &&
    (encoding === undefined || encoding === 'identity') &&
    (length === undefined || (typeof length === 'string' && /^\d{1,10}$/.test(length) &&
      Number(length) <= cap)), 'INVALID_RESPONSE');
  return (async () => {
    const chunks = [];
    let size = 0;
    let body;
    try {
      for await (const chunk of incoming) {
        requireThat(!signal.aborted && remaining() > 0 &&
          Buffer.isBuffer(chunk) && chunks.length < MAX_CHUNKS, 'RESPONSE_STOPPED');
        size += chunk.length;
        requireThat(size <= cap, 'RESPONSE_LIMIT');
        chunks.push(Buffer.from(chunk));
      }
      requireThat(!signal.aborted && remaining() > 0 && incoming.complete === true &&
        (length === undefined || size === Number(length)), 'TRUNCATED_RESPONSE');
      body = Buffer.concat(chunks, size);
      const parsed = safePayload(body, cap, secret);
      if (captureOriginal) parsed.raw = body.toString('utf8');
      requireThat(!signal.aborted && remaining() > 0, 'RESPONSE_STOPPED');
      return parsed;
    } finally {
      chunks.forEach(chunk => chunk.fill(0));
      body?.fill(0);
    }
  })();
}

function singleRequest(request, options, cap, secret, signal, remaining, captureOriginal) {
  return new Promise((resolve, reject) => {
    let req;
    let res;
    let settled = false;
    function fail() {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', fail);
      try { res?.destroy(); } catch {}
      try { req?.destroy(); } catch {}
      reject(Error(AMBIGUOUS));
    }
    function release(value) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', fail);
      resolve(value);
    }
    signal.addEventListener('abort', fail, {once: true});
    try {
      if (signal.aborted || remaining() <= 0) return fail();
      req = request(options, incoming => {
        res = incoming;
        if (settled) return res.destroy();
        try { Promise.resolve(readResponse(res, cap, secret, signal, remaining, captureOriginal)).then(release, fail); }
        catch { fail(); }
      });
      req.once('error', fail);
      req.once('close', () => { if (!res) fail(); });
      if (settled) return req.destroy();
      req.end();
    } catch { fail(); }
  });
}

function createHttpsCandidate({request, monotonic = () => performance.now()} = {}) {
  requireThat(typeof request === 'function', 'OFFLINE_HTTPS_BOUNDARY_REQUIRED');
  return async function execute({profile, fixtureStart, admission, getCredential, signal: outer, captureOriginal = false}) {
    let key;
    let timer;
    let started = false;
    let ownsAdmission = false;
    try {
      requireThat(!['http','https','net','tls'].some(section => debuglog(section).enabled), STOPPED);
      const url = new URL(target(profile, fixtureStart));
      const [cap, duration] = profileLimits(profile);
      const initial = monotonic();
      let last = initial;
      const before = admission.check(profile, fixtureStart);
      ownsAdmission = true;
      const window = Math.min(duration, before);
      requireThat(Number.isFinite(initial) && Number.isFinite(window) && window >= 1, STOPPED);
      timer = deadlineSignal(window, outer);
      const {signal} = timer;
      let deadline = initial + window;
      function remaining() {
        const now = monotonic();
        if (!Number.isFinite(now) || now < last) return 0;
        last = now;
        return deadline - now;
      }
      requireThat(!signal.aborted, STOPPED);
      if (profile !== 'scoreboard') {
        requireThat(typeof getCredential === 'function', STOPPED);
        key = await obtain(getCredential, signal);
        requireThat(Buffer.isBuffer(key) && key.length >= 1 && key.length <= MAX_CREDENTIAL_BYTES &&
          key.every(byte => byte >= 33 && byte <= 126), STOPPED);
        url.searchParams.append('apiKey', key.toString('ascii'));
      }
      const options = Object.freeze({
        protocol: 'https:', method: 'GET', hostname: url.hostname, servername: url.hostname, port: 443,
        path: url.pathname + url.search, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        checkServerIdentity, headers: Object.freeze({accept: 'application/json', 'accept-encoding': 'identity'})
      });
      requireThat(!signal.aborted && remaining() > 0, STOPPED);
      started = true; // An unexpected start error may follow a committed marker.
      const boundary = admission.start(profile, fixtureStart);
      if (boundary?.status === 'NOT_STARTED') {
        started = false;
        throw Error(STOPPED);
      }
      const left = boundary?.budgetMs; // Durable start boundary, even if a socket cannot open afterward.
      requireThat(Number.isFinite(left) && left > 0, AMBIGUOUS);
      deadline = Math.min(deadline, last + left);
      timer.close();
      requireThat(remaining() > 0, AMBIGUOUS);
      const send = deadlineSignal(remaining(), signal);
      const parsed = await singleRequest(request, options, cap, key, send.signal, remaining, captureOriginal === true)
        .finally(send.close);
      return {status: 'CONFIRMED_RESPONSE', parsed};
    } catch {
      const status = started ? 'AMBIGUOUS' : 'NOT_STARTED';
      if (ownsAdmission) {
        try { admission.stop?.(status); } catch {
          return {status, code: started ? AMBIGUOUS : STOPPED, recoveryRequired: true};
        }
      }
      return {status, code: started ? AMBIGUOUS : STOPPED};
    } finally {
      timer?.close();
      if (Buffer.isBuffer(key)) key.fill(0);
    }
  };
}

module.exports = {createHttpsCandidate};
