'use strict';
const guard = require('./offline-guard.cjs');
const {after, test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {Readable} = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomBytes, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {createHttpsCandidate} = require('../offline-https.cjs');
const {initialize, openState, syntheticSnapshot} = require('../state.cjs');
const {syntheticFixture} = require('../fixture.cjs');

const now = Date.parse('2026-11-29T12:00:00Z');
const start = now + 3600000;
let roots = 0;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nba72-detached-'));
after(() => {
  assert.equal(guard.count(), 0);
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.match(path.basename(temp), /^nba72-detached-[A-Za-z0-9]+$/);
  fs.rmSync(temp, {recursive: true});
});

function response(chunks, changes = {}) {
  const res = Readable.from(chunks);
  Object.assign(res, {statusCode: 200, complete: true,
    headers: {'content-type': 'application/json'}, ...changes});
  return res;
}

function fakeRequest(result, call = () => {}) {
  return (options, ready) => {
    call(options);
    const request = new EventEmitter();
    request.destroy = () => request.emit('close');
    request.end = () => queueMicrotask(() => ready(result));
    return request;
  };
}

function authority(limit = 120000) {
  let used = false;
  return {check: () => limit, start() {
    assert.equal(used, false);
    used = true;
    return {status: 'STARTED', budgetMs: limit};
  }};
}

function fakeKey() { return Buffer.from(randomBytes(24).toString('hex')); }

test('HTTPS candidate has no default network boundary', () => {
  assert.throws(() => createHttpsCandidate(), /OFFLINE_HTTPS_BOUNDARY_REQUIRED/);
});

test('fixed options and one request, with original numeric tokens', async () => {
  const key = fakeKey();
  const expected = Buffer.from(key);
  const boot = authority();
  let order = [];
  boot.check = () => { order.push('admitted'); return 10000; };
  boot.start = () => { order.push('started'); return {status: 'STARTED', budgetMs: 10000}; };
  const execute = createHttpsCandidate({
    request: fakeRequest(response([Buffer.from('{"handicap":12.500,"price":1.8750}')]), options => {
      order.push('request');
      const url = new URL('https://' + options.hostname + options.path);
      assert.equal(options.hostname, 'api.oddspapi.io');
      assert.equal(options.servername, options.hostname);
      assert.equal(options.method, 'GET');
      assert.equal(options.protocol, 'https:');
      assert.equal(options.port, 443);
      assert.equal(options.agent, false);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.minVersion, 'TLSv1.2');
      assert.equal(typeof options.checkServerIdentity, 'function');
      assert.equal(options.checkServerIdentity('wrong.synthetic', {subjectaltname: 'DNS:correct.synthetic'}).code,
        'ERR_TLS_CERT_ALTNAME_INVALID');
      assert.equal(url.pathname, '/v4/odds-by-tournaments');
      assert.deepEqual([...url.searchParams.keys()], ['tournamentIds','bookmaker','language','verbosity','apiKey']);
      assert.equal(Buffer.from(url.searchParams.get('apiKey')).equals(expected), true);
    })
  });
  const result = await execute({profile: 'odds', fixtureStart: start, admission: boot,
    getCredential: async () => { order.push('credential'); return key; }});
  assert.deepEqual(order, ['admitted','credential','started','request']);
  assert.equal(result.status, 'CONFIRMED_RESPONSE');
  assert.equal(result.parsed.lexical(result.parsed.data, 'price'), '1.8750');
  assert.equal(result.parsed.lexical(result.parsed.data, 'handicap'), '12.500');
  assert.equal(key.every(byte => !byte), true);
  expected.fill(0);
});

test('ESPN date is fixed and ESPN never reads a key', async () => {
  const execute = createHttpsCandidate({
    request: fakeRequest(response([Buffer.from('{"events":[] }')]), options => {
      assert.equal(options.hostname, 'site.api.espn.com');
      assert.equal(options.path, '/apis/site/v2/sports/basketball/nba/scoreboard?dates=20261129');
    })
  });
  assert.equal((await execute({profile: 'scoreboard', fixtureStart: Date.parse('2026-11-30T01:00:00Z'),
    admission: authority(), getCredential: () => assert.fail()})).status, 'CONFIRMED_RESPONSE');
});

test('rejects arbitrary profiles and stale admission before credential or send', async () => {
  const execute = createHttpsCandidate({request: () => assert.fail()});
  for (const [profile, admission] of [['https://invalid.invalid/', authority()],
    ['fixtures', {check() { throw Error('sealed'); }}]]) {
    assert.deepEqual(await execute({profile, fixtureStart: start, admission, getCredential: () => assert.fail()}),
      {status: 'NOT_STARTED', code: 'HTTPS_NOT_STARTED'});
  }
});

for (const [testName, make] of [
  ['redirect', () => response([], {statusCode: 302})],
  ['rate limit', () => response([], {statusCode: 429})],
  ['non-JSON', () => response([], {headers: {'content-type': 'text/html'}})],
  ['duplicate content type', () => response([], {headersDistinct: {'content-type': ['application/json','text/html']}})],
  ['compression', () => response([], {headers: {'content-type': 'application/json','content-encoding':'gzip'}})],
  ['oversized declared body', () => response([], {headers: {'content-type': 'application/json','content-length':'4294967295'}})],
  ['streamed oversize', () => response([Buffer.alloc((4 << 20) + 1)])],
  ['truncated', () => response([Buffer.from('{}')], {complete: false})],
  ['invalid UTF-8', () => response([Buffer.from([0xff])])],
  ['duplicate property', () => response([Buffer.from('{"price":1,"\\u0070rice":2}')])],
  ['credential echo', key => response([Buffer.from(JSON.stringify({unknown: key.toString()}))])],
  ['escaped credential echo', key => response([Buffer.from('{"unknown":"' +
    [...key].map(byte => '\\u00' + byte.toString(16)).join('') + '"}')])]
]) {
  test(testName + ' stops after one attempt without exposing a key or raw error', async () => {
    const key = fakeKey();
    let calls = 0;
    const execute = createHttpsCandidate({request: fakeRequest(make(key), () => calls++)});
    assert.deepEqual(await execute({profile: 'fixtures', fixtureStart: start,
      admission: authority(), getCredential: () => key}),
    {status: 'AMBIGUOUS', code: 'HTTPS_OUTCOME_AMBIGUOUS'});
    assert.equal(calls, 1);
    assert.equal(key.every(byte => byte === 0), true);
  });
}

test('timeout and cancellation are bounded before credential and after start', async () => {
  const late = fakeKey();
  let done;
  const prior = createHttpsCandidate({request: () => assert.fail()});
  const result = await prior({profile: 'fixtures', fixtureStart: start, admission: authority(20),
    getCredential: () => new Promise(resolve => { done = resolve; })});
  assert.equal(result.status, 'NOT_STARTED');
  done(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.every(byte => byte === 0), true);

  const key = fakeKey();
  let destroyed = 0;
  const ac = new AbortController();
  const execute = createHttpsCandidate({request() {
    const request = new EventEmitter();
    request.destroy = () => destroyed++;
    request.end = () => ac.abort();
    return request;
  }});
  assert.equal((await execute({profile: 'fixtures', fixtureStart: start, admission: authority(),
    getCredential: () => key, signal: ac.signal})).status, 'AMBIGUOUS');
  assert.equal(destroyed, 1);
  assert.equal(key.every(byte => byte === 0), true);
});

function stateCase(t, options = {}) {
  const folder = path.join(temp, 'case-' + ++roots);
  initialize(folder, now);
  let current = now;
  const config = {wall: () => current, elapsed: () => current - now, ...options};
  const state = openState(folder, config);
  t.after(() => state.close());
  state.activate('ACTIVATE SYNTHETIC', syntheticSnapshot);
  const scenario = syntheticFixture('bound', now);
  const operation = state.reserve(randomUUID(), scenario.scope, 'RUN SYNTHETIC');
  const grant = state.burn(operation, 0, 'catalogue');
  return {folder, state, admission: state.prepareDetached(grant), grant, operation,
    start: scenario.scope.start, expire() { current += 120001; }};
}

test('SQLite start marker is durable before socket setup and no lock spans transport', async t => {
  const c = stateCase(t);
  let calls = 0;
  const execute = createHttpsCandidate({request: fakeRequest(response([Buffer.from('[]')]), () => {
    calls++;
    const reader = new DatabaseSync(path.join(c.folder, 'collector.sqlite'));
    try {
      reader.exec('BEGIN IMMEDIATE');
      assert.equal(reader.prepare('SELECT kind FROM journal ORDER BY revision DESC LIMIT 1').get().kind,
        'DETACHED_SEND_STARTED');
      const cp = JSON.parse(fs.readFileSync(path.join(c.folder, 'checkpoint.json')));
      assert.equal(reader.prepare('SELECT revision FROM installation').get().revision, cp.revision);
      reader.exec('ROLLBACK');
    } finally { reader.close(); }
  })});
  const options = {profile: 'catalogue', fixtureStart: c.start, admission: c.admission, getCredential: fakeKey};
  const valid = await execute(options);
  assert.equal(valid.status, 'CONFIRMED_RESPONSE');
  assert.equal((await execute(options)).status, 'NOT_STARTED');
  assert.throws(() => c.state.prepareDetached(c.grant), /NO_FRESH_BURN/);
  c.state.confirm(c.operation, 0, valid.parsed.digest);
  assert.equal(calls, 1);
});

test('seal or expiry before durable start stops the socket; lost start ack stays ambiguous', async t => {
  for (const seal of [true,false]) {
    const c = stateCase(t);
    const other = openState(c.folder, {wall: () => now, elapsed: () => 0});
    t.after(() => other.close());
    const execute = createHttpsCandidate({request: () => assert.fail()});
    const result = await execute({profile: 'catalogue', fixtureStart: c.start, admission: c.admission,
      getCredential: () => {
        if (seal) other.seal('SEAL SYNTHETIC');
        else c.expire();
        return fakeKey();
      }});
    assert.equal(result.status, 'NOT_STARTED');
    assert.equal(c.state.read().status.reserved, 2);
    assert.equal(c.state.read().rows.operation[0].status, 'CANCELLED');
  }
  const c = stateCase(t, {fault: phase => {
    if (phase === 'DETACHED_SEND_STARTED:before-ack') throw Error('lost');
  }});
  let called = false;
  const execute = createHttpsCandidate({request: () => { called = true; }});
  const options = {profile: 'catalogue', fixtureStart: c.start, admission: c.admission, getCredential: fakeKey};
  assert.deepEqual(await execute(options), {status: 'AMBIGUOUS', code: 'HTTPS_OUTCOME_AMBIGUOUS', recoveryRequired: true});
  assert.equal((await execute(options)).status, 'NOT_STARTED');
  assert.equal(called, false);
});

test('seal after socket start prevents more work and does not recall the started request', async t => {
  const c = stateCase(t);
  const other = openState(c.folder, {wall: () => now, elapsed: () => 0});
  t.after(() => other.close());
  let count = 0;
  const execute = createHttpsCandidate({request: fakeRequest(response([Buffer.from('[]')]), () => {
    count++;
    other.seal('SEAL SYNTHETIC');
  })});
  const options = {profile: 'catalogue', fixtureStart: c.start, admission: c.admission, getCredential: fakeKey};
  const outcome = await execute(options);
  assert.equal(outcome.status, 'CONFIRMED_RESPONSE');
  assert.throws(() => c.state.confirm(c.operation, 0, outcome.parsed.digest), /EXECUTION_FENCED/);
  assert.equal((await execute(options)).status, 'NOT_STARTED');
  assert.equal(other.read().status.reserved, 2);
  assert.equal(count, 1);
});

test('after durable start an unanswered request times out and is durably ambiguous', async t => {
  const c = stateCase(t);
  let sockets = 0;
  let destroyed = 0;
  const candidate = createHttpsCandidate({request() {
    sockets++;
    const request = new EventEmitter();
    request.end = () => {};
    request.destroy = () => destroyed++;
    return request;
  }});
  const limited = {check(profile, start) { return Math.min(c.admission.check(profile, start), 250); },
    start: c.admission.start, stop: c.admission.stop};
  const outcome = await candidate({profile: 'catalogue', fixtureStart: c.start, admission: limited,
    getCredential: fakeKey});
  const saved = c.state.read();
  assert.equal(outcome.status, 'AMBIGUOUS');
  assert.equal(saved.rows.operation[0].status, 'AMBIGUOUS');
  assert.equal(saved.rows.permit[0].outcome, 'DETACHED_OUTCOME_AMBIGUOUS');
  assert.equal(saved.status.reserved, 2);
  assert.deepEqual([sockets, destroyed], [1,1]);
});
