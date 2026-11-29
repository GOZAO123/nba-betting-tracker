'use strict';

const guard = require('./offline-guard.cjs');
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {initialize, openState, syntheticSnapshot} = require('../state.cjs');
const {syntheticFixture} = require('../fixture.cjs');
const {runSynthetic} = require('../collector.cjs');
const {exportBundle, verifyFile} = require('../evidence.cjs');
const {decodeMock, target} = require('../transport.cjs');
const {parse} = require('../format.cjs');
const {signature} = require('../selection.cjs');

const t0 = Date.parse('2026-11-29T12:00:00Z');
const yes = 'RUN SYNTHETIC';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nba71-test-'));
let roots = 0;
const location = () => path.join(temp, 'case-' + ++roots);
after(() => {
  assert.equal(guard.count(), 0);
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.match(path.basename(temp), /^nba71-test-[A-Za-z0-9]+$/);
  fs.rmSync(temp, {recursive: true, force: true});
});

function using(t, opts = {}) {
  const folder = location();
  const now = opts.now ?? t0;
  initialize(folder, now);
  const clock = {now, elapsed: 0};
  const handle = overrides => openState(folder, {
    wall: () => clock.now, elapsed: () => clock.elapsed, ...overrides
  });
  const state = handle({fault: opts.fault});
  t.after(() => state.close());
  if (!opts.disabled) state.activate('ACTIVATE SYNTHETIC', ms => syntheticSnapshot(ms, opts.remaining));
  const run = (mode = 'fresh', settings = {}) => {
    const scenario = syntheticFixture(mode, clock.now);
    settings.edit?.(scenario);
    return runSynthetic(state, scenario, yes, {now: () => clock.now, ...settings});
  };
  return {folder, state, clock, handle, run};
}

function worker(payload) {
  const child = guard.startWorker();
  let out = '';
  let err = '';
  const timer = setTimeout(() => child.kill('SIGKILL'), 9000);
  const line = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', chunk => {
      out += chunk.toString();
      if (out.length > 4096) return child.kill('SIGKILL');
      if (out.includes('\n')) {
        try { resolve(JSON.parse(out.split('\n')[0])); }
        catch (error) { reject(error); }
      }
    });
    child.stderr.on('data', chunk => {
      err += chunk.toString();
      if (err.length > 4096) child.kill('SIGKILL');
    });
    child.once('close', () => reject(new Error('WORKER_CLOSED_WITHOUT_RECEIPT')));
  });
  const exited = new Promise(resolve => child.once('close', (code, signal) => {
    clearTimeout(timer);
    resolve({code, signal, stderrEmpty: err.length === 0});
  }));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(payload));
  return {line, exited, kill: () => child.kill('SIGKILL')};
}

test('Windows NTFS state ACL restricts ACL inheritance before initializing files', t => {
  const {aclInvocation, privateFolder, stateName} = require('../windows-acl.cjs');
  const parent = location();
  fs.mkdirSync(parent);
  const folder = path.join(parent, stateName);
  const perform = verb => privateFolder(verb, folder, () => guard.checkSyntheticAcl(verb, folder));
  perform('Create');
  initialize(folder, t0, true);
  perform('Verify');
  assert.throws(() => perform('Create'), {code: 'EEXIST'});
  assert.throws(() => aclInvocation('Verify', parent), /INVALID_PRIVATE_STATE_PATH/);
  t.diagnostic('Fixed local NTFS, current owner, protected root ACL and inherited child ACL checked.');
});

test('disabled default, interactive confirmation and separate ESPN approval', t => {
  const c = using(t, {disabled: true});
  assert.equal(c.state.read().status.installation, 'DISABLED');
  assert.throws(() => c.run(), /DISABLED_OR_SEALED/);
  assert.throws(() => c.state.activate('wrong', syntheticSnapshot), /OWNER_CONFIRMATION_REQUIRED/);
  c.state.activate('ACTIVATE SYNTHETIC', syntheticSnapshot);
  assert.throws(() => c.run('fresh', {edit: s => { s.scope.espnApproval = false; }}), /INVALID_SCOPE/);
  assert.throws(() => c.run('bound', {edit: s => { s.scope.extra = 'browser'; }}), /INVALID_SCOPE_FIELDS/);
  assert.throws(() => runSynthetic(c.state, syntheticFixture('bound', t0), 'wrong'), /OWNER_CONFIRMATION_REQUIRED/);
  assert.equal(c.state.read().status.reserved, 0);
});

test('both exact envelopes, durable evidence, lexical spellings and export tamper detection', t => {
  const c = using(t);
  const a = c.run('fresh');
  const b = c.run('bound');
  assert.deepEqual(a.calls, ['fixtures', 'scoreboard', 'catalogue', 'odds']);
  assert.deepEqual(b.calls, ['catalogue', 'odds']);
  assert.equal(a.status, 'COMPLETE');
  assert.equal(b.status, 'COMPLETE');
  const output = path.join(c.folder, 'export.json');
  const exported = exportBundle(c.state, output);
  assert.deepEqual(verifyFile(output), exported);
  assert.equal(exported.observations, 2);
  const raw = fs.readFileSync(output, 'utf8');
  assert.match(raw, /SYNTHETIC OFFLINE TEST DATA/);
  const data = JSON.parse(raw);
  for (const saved of data.content.attempts) {
    assert.deepEqual(saved.observation.body.lexical, {line: '12.500', price: '1.8750'});
    assert.equal(saved.observation.body.playerReceipt.record.espn.athleteId, '701');
  }
  assert.throws(() => exportBundle(c.state, output), {code: 'EEXIST'});
  const tampered = path.join(c.folder, 'altered.json');
  fs.writeFileSync(tampered, raw.replace('1.8750', '1.9999'));
  assert.throws(() => verifyFile(tampered), /INVALID_EXPORT_DIGEST/);
});

test('two 3-slot reservations fill six; cannot allocate a seventh slot', t => {
  const c = using(t);
  assert.equal(c.run().status, 'COMPLETE');
  assert.equal(c.run().status, 'COMPLETE');
  assert.equal(c.state.read().status.reserved, 6);
  assert.throws(() => c.run('bound'), /DAILY_CAP/);
  assert.equal(c.state.read().status.reserved, 6);
});

test('genuine Windows processes contend for one operation and quota', async t => {
  assert.equal(process.platform, 'win32');
  const c = using(t);
  const children = [1, 2, 3].map(() => worker({
    action: 'claim', folder: c.folder, now: t0, approval: randomUUID()
  }));
  let receipts;
  try {
    receipts = await Promise.all(children.map(child => child.line));
    assert.equal(new Set(receipts.map(r => r.pid)).size, 3);
    assert.equal(receipts.filter(r => r.status === 'HELD').length, 1);
    assert.equal(receipts.filter(r => r.status === 'DENIED').length, 2);
    assert.equal(c.state.read().status.reserved, 3);
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map(child => child.exited));
  }
  const report = c.state.recover('RECOVER AND SEAL');
  assert.equal(report.recovered.status, 'CANCELLED');
  assert.equal(c.state.read().status.reserved, 3);
  t.diagnostic(JSON.stringify({platform: process.platform, receipts}));
});

test('duplicate approvals and permit ordinal/profile/nonce are denied', t => {
  const c = using(t);
  const scenario = syntheticFixture('bound', t0);
  const approval = randomUUID();
  const operation = c.state.reserve(approval, scenario.scope, yes);
  assert.throws(() => c.state.reserve(approval, scenario.scope, yes), /DUPLICATE_APPROVAL/);
  assert.throws(() => c.state.burn(operation, 1, 'odds'), /INVALID_PERMIT/);
  assert.throws(() => c.state.burn(operation, 0, 'odds'), /INVALID_PERMIT/);
  const other = c.handle();
  t.after(() => other.close());
  assert.throws(() => other.burn(operation, 0, 'catalogue'), /EXECUTION_FENCED/);
  const grant = c.state.burn(operation, 0, 'catalogue');
  assert.throws(() => c.state.confirm(operation, 0, 'a'.repeat(64)), /NO_DISPATCH_TO_CONFIRM/);
  c.state.dispatchMock(grant, () => {});
  assert.throws(() => c.state.dispatchMock(grant, () => assert.fail()), /NO_FRESH_BURN/);
  c.state.confirm(operation, 0, 'a'.repeat(64));
  assert.throws(() => c.state.burn(operation, 0, 'catalogue'), /INVALID_PERMIT/);
});

test('mock adapter independently reads committed burn and checkpoint', t => {
  const c = using(t);
  const op = c.state.reserve(randomUUID(), syntheticFixture('bound', t0).scope, yes);
  const grant = c.state.burn(op, 0, 'catalogue');
  c.state.dispatchMock(grant, () => {
    const db = new DatabaseSync(path.join(c.folder, 'collector.sqlite'), {readOnly: true});
    try {
      const row = db.prepare('SELECT * FROM permit WHERE id=?').get(grant.permit);
      const cp = JSON.parse(fs.readFileSync(path.join(c.folder, 'checkpoint.json'), 'utf8'));
      const checked = db.prepare('SELECT body FROM checkpoint_history WHERE revision=?').get(cp.revision);
      assert.equal(row.status, 'BURNED');
      assert.equal(row.operation, op);
      assert.deepEqual(JSON.parse(checked.body), cp);
    } finally { db.close(); }
  });
});

for (const [phase, total, interrupted, ambiguous] of [
  ['before-burn', 0, false, false],
  ['BURNED:before-commit', 0, false, false],
  ['BURNED:after-commit', 0, true, true],
  ['BURNED:before-checkpoint-rename', 0, true, true],
  ['BURNED:after-checkpoint-rename', 0, false, true],
  ['BURNED:before-ack', 0, false, true],
  ['after-mock-before-confirm', 1, false, true],
  ['CONFIRMED:after-commit', 1, true, false]
]) {
  test('Windows process loss at ' + phase, async t => {
    const c = using(t);
    const child = worker({action: 'crash', phase, folder: c.folder, now: t0});
    let receipt;
    let exit;
    try { receipt = await child.line; }
    finally {
      child.kill();
      exit = await child.exited;
    }
    assert.equal(receipt.phase, phase);
    assert.equal(receipt.adapterCalls, total);
    assert.equal(exit.signal, 'SIGKILL');
    const recovered = c.state.recover('RECOVER AND SEAL');
    assert.equal(recovered.interrupted, interrupted);
    assert.equal(recovered.recovered.status, ambiguous ? 'AMBIGUOUS' : 'CANCELLED');
    assert.equal(c.state.read().status.reserved, interrupted ? 6 : 3);
    assert.throws(() => c.run(), /DISABLED_OR_SEALED/);
    t.diagnostic(JSON.stringify({phase, ...exit, adapterCalls: total, recovered}));
  });
}

for (const phase of ['RESERVED:before-ack', 'BURNED:before-ack', 'CONFIRMED:before-ack']) {
  test('lost acknowledgement at ' + phase + ' cannot replay', t => {
    let calls = 0;
    const c = using(t, {fault: observed => { if (observed === phase) throw Error('lost'); }});
    assert.throws(() => c.run('bound', {edit(s) {
      const response = s.response;
      s.response = key => {
        calls++;
        return response(key);
      };
    }}), /UNCERTAIN_COMMIT_OR_CHECKPOINT/);
    const expected = phase.startsWith('CONFIRMED') ? 1 : 0;
    assert.equal(calls, expected);
    assert.throws(() => c.run('bound'), /STATE_HANDLE_FENCED/);
    const reopened = c.handle();
    t.after(() => reopened.close());
    assert.throws(() => reopened.reserve(randomUUID(), syntheticFixture('bound', t0).scope, yes), /OPERATION_ACTIVE/);
  });
}

test('lost final result acknowledgement still leaves inspectable committed evidence', t => {
  let confirms = 0;
  const c = using(t, {fault: phase => {
    if (phase === 'CONFIRMED:before-ack' && ++confirms === 2) throw Error('lost');
  }});
  assert.throws(() => c.run('bound'), /UNCERTAIN_COMMIT_OR_CHECKPOINT/);
  const reopened = c.handle();
  t.after(() => reopened.close());
  assert.equal(reopened.read().rows.observation.length, 1);
});

test('missing, stale, corrupted and checkpoint-mismatched files fail closed', t => {
  assert.throws(() => openState(location()), {code: 'ENOENT'});
  const c = using(t);
  const checkpoint = path.join(c.folder, 'checkpoint.json');
  const db = path.join(c.folder, 'collector.sqlite');
  const old = fs.readFileSync(db);
  const previous = fs.readFileSync(checkpoint);
  assert.equal(c.run('bound').status, 'COMPLETE');
  const newer = fs.readFileSync(checkpoint);

  fs.unlinkSync(checkpoint);
  assert.throws(() => c.state.read(), {code: 'ENOENT'});
  fs.writeFileSync(checkpoint, '{');
  assert.throws(() => c.state.recover('RECOVER AND SEAL'), /INVALID_JSON/);
  fs.writeFileSync(checkpoint, previous);
  assert.throws(() => c.state.read(), /CHECKPOINT_MISMATCH/);
  fs.writeFileSync(checkpoint, newer);

  const clone = location();
  fs.mkdirSync(clone);
  fs.writeFileSync(path.join(clone, 'collector.sqlite'), old);
  fs.writeFileSync(path.join(clone, 'checkpoint.json'), newer);
  const stale = openState(clone, {wall: () => t0, elapsed: () => 0});
  t.after(() => stale.close());
  assert.throws(() => stale.recover('RECOVER AND SEAL'), /CHECKPOINT_MISMATCH/);

  const corrupt = location();
  fs.mkdirSync(corrupt);
  fs.writeFileSync(path.join(corrupt, 'collector.sqlite'), Buffer.alloc(4096, 0x41));
  assert.throws(() => openState(corrupt));
  const invalid = location();
  fs.mkdirSync(invalid);
  fs.copyFileSync(db, path.join(invalid, 'collector.sqlite'));
  const bad = new DatabaseSync(path.join(invalid, 'collector.sqlite'), {enableForeignKeyConstraints: false});
  bad.prepare("INSERT INTO permit VALUES ('orphan','missing',0,'odds','ISSUED',NULL)").run();
  bad.close();
  assert.throws(() => openState(invalid), /SQLITE_INTEGRITY/);
});

test('UTC transition, expired windows and backward or forward anomaly', t => {
  const end = Date.parse('2026-11-29T23:58:10Z');
  const c = using(t, {now: end});
  assert.throws(() => c.run('bound'), /APPROVAL_OR_UTC_WINDOW/);
  c.clock.now += 180000;
  c.clock.elapsed += 180000;
  assert.equal(c.run('bound').status, 'COMPLETE');
  assert.equal(c.state.read().status.utcDay, '2026-11-30');
  c.clock.now -= 1;
  assert.throws(() => c.run('bound'), /CLOCK_ANOMALY/);
  c.clock.now += 1;
  assert.equal(c.state.read().status.installation, 'SEALED');
  const d = using(t);
  d.clock.now += 20000;
  assert.throws(() => d.run('bound'), /CLOCK_ANOMALY/);
  const e = using(t);
  const id = e.state.reserve(randomUUID(), syntheticFixture('bound', t0).scope, yes);
  e.clock.now += 120000;
  e.clock.elapsed += 120000;
  assert.throws(() => e.state.burn(id, 0, 'catalogue'), /EXECUTION_FENCED/);
});

test('a seal races no further mock sends and survives restart', t => {
  const c = using(t);
  const operation = c.state.reserve(randomUUID(), syntheticFixture('bound', t0).scope, yes);
  const grant = c.state.burn(operation, 0, 'catalogue');
  const other = c.handle();
  t.after(() => other.close());
  other.seal('SEAL SYNTHETIC');
  assert.throws(() => c.state.dispatchMock(grant, () => assert.fail()), /EXECUTION_FENCED/);
  assert.throws(() => other.recover('RECOVER AND SEAL'), /EXECUTOR_STILL_PRESENT/);
  assert.equal(other.read().status.installation, 'SEALED');
  assert.equal(other.read().status.reserved, 2);
});

test('subscription refresh cannot regain uncertain spend; stale snapshots block until explicit refresh', t => {
  const c = using(t, {remaining: 3});
  let call = 0;
  const result = c.run('bound', {edit(s) { s.response = () => { call++; throw Error('timeout'); }; }});
  assert.equal(result.status, 'AMBIGUOUS');
  assert.equal(call, 1);
  assert.equal(c.state.read().status.headroom, 1);
  c.state.updateAllowance('REFRESH SYNTHETIC', syntheticSnapshot);
  assert.equal(c.state.read().status.headroom, 1);
  assert.throws(() => c.run('bound'), /SUBSCRIPTION_HEADROOM/);
  assert.throws(() => c.state.updateAllowance('REFRESH SYNTHETIC', now =>
    ({...syntheticSnapshot(now), account: 'different-account'})), /INVALID_ALLOWANCE/);
  assert.throws(() => c.state.updateAllowance('REFRESH SYNTHETIC', now =>
    ({...syntheticSnapshot(now), asOf: now - 1})), /INVALID_ALLOWANCE/);

  c.clock.now += 16 * 60000;
  c.clock.elapsed += 16 * 60000;
  assert.equal(c.state.read().status.snapshotFresh, false);
  assert.throws(() => c.run('bound'), /SUBSCRIPTION_HEADROOM/);
  const end = Date.parse('2026-11-30T23:50:00Z');
  const d = using(t, {now: end});
  d.clock.now += 660000;
  d.clock.elapsed += 660000;
  assert.equal(d.state.read().status.headroom, null);
  assert.throws(() => d.run('bound'), /SUBSCRIPTION_HEADROOM/);
  d.state.updateAllowance('REFRESH SYNTHETIC', syntheticSnapshot);
  assert.equal(d.run('bound').status, 'COMPLETE');
});

test('fixed targets and strict response bounds, deadlines, duplicate JSON and credential echoes', () => {
  const s = syntheticFixture('fresh', t0);
  const good = s.response('fixtures');
  for (const [bad, code] of [
    [{redirected: true}, 'UNSAFE_MOCK_RESPONSE'],
    [{url: good.url + '&other=1'}, 'UNSAFE_MOCK_RESPONSE'],
    [{proxy: true}, 'UNSAFE_MOCK_RESPONSE'], [{retries: 1}, 'UNSAFE_MOCK_RESPONSE'],
    [{tlsVerified: false}, 'UNSAFE_MOCK_RESPONSE'],
    [{method: 'POST'}, 'UNSAFE_MOCK_RESPONSE'], [{status: 429}, 'UNSAFE_MOCK_RESPONSE'],
    [{type: 'text/html'}, 'UNSAFE_MOCK_RESPONSE'],
    [{body: Buffer.alloc((4 << 20) + 1)}, 'MOCK_RESPONSE_LIMIT'],
    [{body: Buffer.from([0xff])}, 'INVALID_UTF8'],
    [{body: Buffer.from('{"x":1,"\\u0078":2}')}, 'DUPLICATE_JSON_PROPERTY'],
    [{body: Buffer.from('{"x":"fake-52d71-secret-synthetic"}')}, 'UNSAFE_MOCK_PAYLOAD'],
    [{body: Buffer.from('{"x":"api%4Bey=example"}')}, 'UNSAFE_MOCK_PAYLOAD']
  ]) {
    assert.throws(() => decodeMock('fixtures', s.scope.start, {...good, ...bad}, 120000, 1), {code});
  }
  assert.match(target('scoreboard', Date.parse('2026-11-30T01:00:00Z')), /dates=20261129$/);
  assert.throws(() => decodeMock('unknown', s.scope.start, good, 120000, 1), /UNKNOWN_PROFILE/);
  assert.throws(() => decodeMock('fixtures', s.scope.start, good, 500, 500), /MOCK_DEADLINE/);
  assert.throws(() => parse(Buffer.from('[0,]'), 64), /INVALID_JSON/);
});

test('receipt, fixture, market, timing and identity mismatches stop the sequence', t => {
  const cases = [
    ['eventId', '202', 'PLAYER_IDENTITY_MISMATCH'],
    ['espnAthleteId', '702', 'PLAYER_IDENTITY_MISMATCH'],
    ['providerPlayerId', '502', 'PLAYER_IDENTITY_MISMATCH'],
    ['playerTeam', '602', 'PLAYER_IDENTITY_MISMATCH'],
    ['mappingRevision', 'a'.repeat(64), 'MAPPING_MISMATCH'],
    ['playerReceiptDigest', 'b'.repeat(64), 'PLAYER_RECEIPT_INTEGRITY'],
    ['boundDigest', 'b'.repeat(64), 'BOUND_EVIDENCE_DIGEST'],
    ['period', 'fulltime', 'INVALID_SCOPE']
  ];
  for (const [key, invalid, code] of cases) {
    const c = using(t);
    assert.throws(() => c.run('bound', {edit(s) { s.scope[key] = invalid; }}), {code});
    assert.equal(c.state.read().status.reserved, 0);
  }
  for (const [stage, replace, calls] of [
    ['scoreboard', body => body.replace('"state":"pre"', '"state":"post"'), ['fixtures', 'scoreboard']],
    ['catalogue', body => body.replace('"marketId":"301"', '"marketId":"302"'), ['fixtures', 'scoreboard', 'catalogue']],
    ['odds', body => body.replaceAll('"501"', '"502"'), ['fixtures', 'scoreboard', 'catalogue', 'odds']],
    ['odds', body => body.replace('"price":1.8750', '"price":1.8750,"price":1.9'), ['fixtures', 'scoreboard', 'catalogue', 'odds']]
  ]) {
    const c = using(t);
    const actual = c.run('fresh', {edit(s) {
      const response = s.response;
      s.response = key => {
        const value = response(key);
        if (key === stage) value.body = Buffer.from(replace(value.body.toString('utf8')));
        return value;
      };
    }});
    assert.deepEqual(actual.calls, calls);
    assert.notEqual(actual.status, 'COMPLETE');
    assert.equal(c.state.read().rows.observation.length, 0);
  }
});

test('unparsed credential echoes never reach receipts or evidence export', t => {
  const c = using(t);
  const marker = 'fake-52d71-secret-not-for-output';
  const result = c.run('bound', {edit(s) {
    const source = s.response;
    s.response = profile => ({...source(profile), body: Buffer.from(JSON.stringify({echo: marker}))});
  }});
  assert.equal(result.status, 'AMBIGUOUS');
  assert.equal(result.calls.length, 1);
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(JSON.stringify(c.state.read()).includes(marker), false);
  const exportPath = path.join(c.folder, 'redaction.json');
  exportBundle(c.state, exportPath);
  assert.equal(fs.readFileSync(exportPath).includes(marker), false);
});

test('SQLite lock or failure before commit cannot authorize dispatch', t => {
  const c = using(t);
  const lock = new DatabaseSync(path.join(c.folder, 'collector.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try { assert.throws(() => c.run('bound'), /database is locked/i); }
  finally { lock.exec('ROLLBACK'); lock.close(); }
  assert.equal(c.state.read().status.reserved, 0);
  const bad = using(t, {fault: phase => {
    if (phase === 'BURNED:before-commit') throw Object.assign(Error('synthetic I/O failure'), {code: 'MOCK_IO'});
  }});
  assert.throws(() => bad.run('bound', {edit(s) { s.response = () => assert.fail(); }}), {code: 'MOCK_IO'});
  const rows = bad.state.read().rows;
  assert.ok(rows.permit.every(slot => slot.status === 'ISSUED'));
  assert.equal(rows.daily[0].reserved, 2);
});

test('offline tripwire blocks before network even when worker catches the error', async () => {
  const child = worker({action: 'tripwire'});
  assert.deepEqual(await child.line, {attempts: 1});
  assert.equal((await child.exited).code, 77);
});
