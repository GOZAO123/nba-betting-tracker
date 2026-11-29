'use strict';

const guard = require('./offline-guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomBytes, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {initialize, initializeGenuine, openState, openGenuineState, syntheticSnapshot} = require('../state.cjs');
const {runOperationalRehearsal, runGenuineTrial} = require('../operational.cjs');
const {readOperationalPacket, verifyOperationalIntake} = require('../operational-intake.cjs');
const {runCredential} = require('../run-credential.cjs');
const {nodeRequestOptions, requestProduction} = require('../node-https-boundary.cjs');
const {exportBundle, verifyFile} = require('../evidence.cjs');
const {target} = require('../transport.cjs');
const {canonical, sha} = require('../format.cjs');
const {packetFor, refreshHashes, injectedRequest} = require('./operational-fixture.cjs');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nba73-operational-'));
const now = Date.parse('2026-11-29T12:00:00Z');
const approve = 'RUN OPERATIONAL REHEARSAL';
const dir = () => path.join(temp, randomUUID());
const settings = {wall:() => now, elapsed:() => 0};
const fake = () => Buffer.from(randomBytes(24).toString('hex'));
test.after(() => {
  assert.equal(guard.count(),0);
  assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
  assert.match(path.basename(temp),/^nba73-operational-[a-zA-Z0-9]+$/);
  fs.rmSync(temp,{recursive:true});
});

function installation(t, extra = {}) {
  const location = dir();
  const init = initialize(location,now);
  const state = openState(location,{...settings,...extra});
  t.after(() => state.close());
  state.activate('ACTIVATE SYNTHETIC',syntheticSnapshot);
  return {state, location, id:init.id};
}

for (const [mode, provider, espn] of [['fresh',3,1],['bound',2,0]]) {
  test('operational ' + mode + ' commits exact evidence after durable send markers and one prompt', async t => {
    const c = installation(t);
    const {packet,fixture} = packetFor(mode,now,c.id);
    const input = fake();
    const expected = Buffer.from(input);
    let reads = 0;
    let sent = 0;
    let espnCalls = 0;
    const outcome = await runOperationalRehearsal(c.state,packet,approve,{
      now:() => now,
      readHidden() {
        reads++;
        const rows = c.state.read().rows;
        assert.equal(rows.daily[0].reserved,provider);
        assert.equal(rows.permit[0].status,'BURNED');
        return input;
      },
      request:injectedRequest(fixture,{onRequest(profile,options) {
        const key = new URL('https://' + options.hostname + options.path).searchParams.get('apiKey');
        if (profile === 'scoreboard') {
          assert.equal(key,null);
          espnCalls++;
        } else {
          assert.equal(Buffer.from(key).equals(expected),true);
          sent++;
        }
        const db = new DatabaseSync(path.join(c.location,'collector.sqlite'));
        try {
          db.exec('BEGIN IMMEDIATE');
          assert.equal(db.prepare('SELECT kind FROM journal ORDER BY revision DESC LIMIT 1').get().kind,
            'DETACHED_SEND_STARTED');
          db.exec('ROLLBACK');
        } finally { db.close(); }
      }})
    });
    assert.equal(outcome.status,'COMPLETE');
    assert.deepEqual([reads,sent,espnCalls],[1,provider,espn]);
    assert.equal(input.every(byte => !byte),true);
    const file = path.join(c.location,'proof.json');
    assert.deepEqual(exportBundle(c.state,file),verifyFile(file));
    const raw = fs.readFileSync(file);
    assert.equal(raw.includes(expected),false);
    expected.fill(0);
    const obs = JSON.parse(raw).content.attempts[0].observation.body;
    assert.deepEqual(obs.lexical,{line:'12.500',price:'1.8750'});
    assert.equal(obs.synthetic,true);
  });
}

test('request-owned keys can be wiped independently and seal wipes every outstanding copy', async () => {
  const controller = new AbortController();
  const input = fake();
  const expected = Buffer.from(input);
  let reads = 0;
  const lease = runCredential(() => { reads++; return input; },controller.signal);
  const first = await lease.copy(controller.signal);
  first.fill(0);
  const second = await lease.copy(controller.signal);
  const third = await lease.copy(controller.signal);
  assert.equal(second.equals(expected) && third.equals(expected),true);
  assert.notEqual(second,third);
  assert.equal(reads,1);
  assert.equal(input.every(byte => byte === 0),true);
  controller.abort();
  assert.equal([first,second,third].every(a => a.every(byte => !byte)),true);
  await assert.rejects(lease.copy(controller.signal),/CREDENTIAL_LEASE_CLOSED/);
  expected.fill(0);
});

test('cancelled pending read will wipe a late buffer', async () => {
  const controller = new AbortController();
  let resolve;
  const lease = runCredential(() => new Promise(done => { resolve = done; }),controller.signal);
  const waiting = lease.copy(controller.signal);
  controller.abort();
  const late = fake();
  resolve(late);
  await assert.rejects(waiting,/CREDENTIAL_INPUT_STOPPED/);
  assert.equal(late.every(byte => !byte),true);
});

test('genuine state starts disabled, cannot be opened as synthetic, and can never reserve or dispatch', t => {
  const root = dir();
  fs.mkdirSync(root);
  const location = path.join(root,'NBA-52D73-genuine-disabled');
  const cp = initializeGenuine(location,now);
  assert.equal(cp.mode,'DISABLED');
  const genuine = openGenuineState(location,settings);
  t.after(() => genuine.close());
  assert.equal(genuine.classification,'GENUINE');
  assert.throws(() => openState(location,settings),/SQLITE_INTEGRITY/);
  assert.throws(() => genuine.activate('ACTIVATE SYNTHETIC',syntheticSnapshot),/OWNER_CONFIRMATION_REQUIRED/);
  const getter = new Proxy({}, {get() { assert.fail('release inspected inputs'); }});
  assert.throws(() => genuine.armGenuine(getter,getter),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  assert.throws(() => genuine.reserve(getter,getter,getter),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  assert.throws(() => runGenuineTrial(getter,getter,getter),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  assert.throws(() => requestProduction(getter,getter,getter,getter),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  assert.throws(() => exportBundle(genuine,path.join(location,'fake.json')),/GENUINE_OBSERVATION_UNAVAILABLE/);
  const synthetic = installation(t);
  const copiedParent = dir();
  fs.mkdirSync(copiedParent);
  const copied = path.join(copiedParent,'NBA-52D73-genuine-disabled');
  fs.mkdirSync(copied);
  for (const file of ['collector.sqlite','checkpoint.json']) fs.copyFileSync(path.join(synthetic.location,file),path.join(copied,file));
  assert.throws(() => openGenuineState(copied,settings),/SQLITE_INTEGRITY/);
});

test('both submitted executable paths deny hostile live activation inputs under tripwires', () => {
  const operational = guard.releaseProbe(true);
  assert.equal(operational.status,1);
  assert.equal(operational.stderr,'');
  assert.deepEqual(JSON.parse(operational.stdout),{status:'DENIED',code:'GENUINE_DISPATCH_RELEASE_BLOCKED'});
  const mock = guard.releaseProbe(false);
  assert.equal(mock.status,1);
  assert.match(mock.stdout,/^Usage:/);
  assert.equal(mock.stderr,'');
});

for (const [name,bad,pattern] of [
  ['wrong class',p => p.class = 'OWNER_REVIEWED_GENUINE',/INTAKE_CLASSIFICATION/],
  ['stale approval',p => p.scope.expiry = now - 1,/INVALID_SCOPE|OPERATIONAL_SCOPE_EXPIRED/],
  ['identity mismatch',p => p.scope.espnAthleteId = '999',/PLAYER_IDENTITY_MISMATCH/],
  ['wrong ordered mapping',p => p.mapping.pairs.reverse(),/MAPPING_MISMATCH/],
  ['missing source',p => p.playerSources.odds = null,/PLAYER_RECEIPT_STALE/],
  ['source hash mismatch',p => p.playerSources.odds.raw += ' ',/INTAKE_PROVENANCE_MISMATCH/],
  ['low plan headroom',p => p.subscription.remaining = 1,/ENTITLEMENT_OR_HEADROOM_UNKNOWN/],
  ['missing AccountPreflight',p => p.cutover.callers.pop(),/CUTOVER_NOT_RECONCILED/],
  ['stale bound ESPN',p => p.bound.scoreboard.capturedAt = now-300001,/INVALID_INTAKE_SOURCE/],
  ['model required',p => p.approval.estimateRequired = true,/OWNER_APPROVAL_MISMATCH/],
  ['missing owner scope binding',p => p.approval.providerMax = 3,/OWNER_APPROVAL_MISMATCH/]
]) {
  test('intake rejects ' + name + ' before quota or credentials', async t => {
    const c = installation(t);
    const {packet} = packetFor('bound',now,c.id);
    bad(packet);
    refreshHashes(packet);
    await assert.rejects(runOperationalRehearsal(c.state,packet,approve,{
      now:() => now,readHidden:()=>assert.fail(),request:()=>assert.fail()
    }),pattern);
    assert.equal(c.state.read().status.reserved,0);
  });
}

test('rejects reclassified synthetic packet and synthetic evidence relabelled after rehash', async t => {
  const c = installation(t);
  const {packet,fixture} = packetFor('bound',now,c.id);
  assert.throws(() => verifyOperationalIntake(packet,false,now),/INTAKE_CLASSIFICATION/);
  const reclassified = structuredClone(packet);
  reclassified.class = 'OWNER_REVIEWED_GENUINE';
  reclassified.scope.synthetic = false;
  refreshHashes(reclassified);
  assert.throws(() => verifyOperationalIntake(reclassified,false,now),/INVALID_SCOPE/);
  await runOperationalRehearsal(c.state,packet,approve,{now:() => now,
    readHidden:fake,request:injectedRequest(fixture)});
  const file = path.join(c.location,'source.json');
  exportBundle(c.state,file);
  const forged = JSON.parse(fs.readFileSync(file));
  forged.synthetic = false;
  forged.label = 'OddsPapi-reported Betano PT observation';
  forged.content.attempts[0].scope.synthetic = false;
  forged.digest = sha(canonical(forged.content));
  const altered = path.join(c.location,'forged.json');
  fs.writeFileSync(altered,JSON.stringify(forged));
  assert.throws(() => verifyFile(altered),/INVALID_SCOPE/);
});

test('same-day carry-in is counted once and missing or duplicate installation approval cannot dispatch', async t => {
  const c = installation(t);
  const first = packetFor('bound',now,c.id,2);
  const deps = {now:() => now,readHidden:fake,request:injectedRequest(first.fixture)};
  assert.equal((await runOperationalRehearsal(c.state,first.packet,approve,deps)).status,'COMPLETE');
  await assert.rejects(runOperationalRehearsal(c.state,first.packet,approve,deps),/DUPLICATE_APPROVAL/);
  const second = packetFor('bound',now,c.id,2);
  assert.equal((await runOperationalRehearsal(c.state,second.packet,approve,deps)).status,'COMPLETE');
  assert.equal(c.state.read().status.reserved,6);
  await assert.rejects(runOperationalRehearsal(c.state,packetFor('bound',now,c.id,2).packet,approve,deps),/DAILY_CAP/);
  await assert.rejects(runOperationalRehearsal(c.state,packetFor('bound',now,randomUUID()).packet,approve,deps),
    /OPERATIONAL_INSTALLATION_MISMATCH/);
});

test('seal after async start aborts an in-flight fixture, keeps quota and sends nothing further', async t => {
  const c = installation(t);
  const {packet,fixture} = packetFor('fresh',now,c.id);
  const alternate = openState(c.location,settings);
  t.after(() => alternate.close());
  let count = 0;
  const input = fake();
  const outcome = await runOperationalRehearsal(c.state,packet,approve,{now:() => now,readHidden:()=>input,
    request:injectedRequest(fixture,{onRequest() { count++; setImmediate(() => alternate.seal('SEAL SYNTHETIC')); },
      hold:() => true})});
  assert.equal(outcome.status,'AMBIGUOUS');
  assert.equal(count,1);
  const observed = c.state.read();
  assert.equal(observed.status.installation,'SEALED');
  assert.equal(observed.status.reserved,3);
  assert.equal(observed.rows.observation.length,0);
  assert.equal(observed.rows.operation[0].status,'AMBIGUOUS');
  assert.equal(input.every(byte => !byte),true);
});

test('HTTP response without valid final selection never becomes durable evidence', async t => {
  const c = installation(t);
  const {packet,fixture} = packetFor('bound',now,c.id);
  const outcome = await runOperationalRehearsal(c.state,packet,approve,{now:() => now,readHidden:fake,
    request:injectedRequest(fixture,{body:(profile,bytes) => profile === 'odds'
      ? Buffer.from(bytes.toString().replaceAll('"501"','"502"')) : bytes})});
  assert.equal(outcome.status,'RESPONSE_REJECTED');
  assert.equal(c.state.read().rows.operation[0].status,'FAILED');
  assert.equal(c.state.read().rows.observation.length,0);
});

test('lost durable start acknowledgment cannot trigger a socket or replay', async t => {
  const c = installation(t,{fault(phase) {
    if (phase === 'DETACHED_SEND_STARTED:before-ack') throw Error('synthetic-loss');
  }});
  const {packet} = packetFor('bound',now,c.id);
  const input = fake();
  const outcome = await runOperationalRehearsal(c.state,packet,approve,{now:() => now,
    readHidden:()=>input,request:()=>assert.fail()});
  assert.equal(outcome.status,'AMBIGUOUS');
  assert.equal(outcome.recoveryRequired,true);
  assert.equal(input.every(byte => !byte),true);
  const reopened = openState(c.location,settings);
  t.after(() => reopened.close());
  assert.equal(reopened.read().status.reserved,2);
  assert.throws(() => reopened.recover('RECOVER AND SEAL'),/EXECUTOR_STILL_PRESENT/);
});

test('fixed Node 22 boundary rejects proxy, debug, preload and custom TLS knobs', () => {
  const tls = require('node:tls');
  const runtime = {node:'22.23.4',platform:'win32',execArgv:[],envNames:[],inspectorActive:false};
  const url = new URL(target('catalogue',now));
  const options = {protocol:'https:',method:'GET', hostname:url.hostname,servername:url.hostname,port:443,
    path:url.pathname+url.search+'&apiKey='+fake().toString(),agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',
    checkServerIdentity:tls.checkServerIdentity,headers:{accept:'application/json','accept-encoding':'identity'}};
  assert.equal(nodeRequestOptions('catalogue',now,options,runtime).ca,tls.rootCertificates);
  for (const name of ['NODE_OPTIONS','NODE_DEBUG','https_proxy','NODE_USE_ENV_PROXY','SSL_CERT_FILE','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED']) {
    assert.throws(() => nodeRequestOptions('catalogue',now,options,{...runtime,envNames:[name]}),
      /REVIEWED_NODE_RUNTIME_REQUIRED/);
  }
  for (const changed of [{node:'22.16.0'}, {execArgv:['--require','preloaded']},{inspectorActive:true}]) {
    assert.throws(() => nodeRequestOptions('catalogue',now,options,{...runtime,...changed}),/REVIEWED_NODE_RUNTIME_REQUIRED/);
  }
  for (const changed of [{agent:{}},{port:80},{hostname:'invalid.invalid'},{path:options.path+'&redirect=1'},
    {servername:'invalid.invalid'},{rejectUnauthorized:false},{method:'POST'}]) {
    assert.throws(() => nodeRequestOptions('catalogue',now,{...options,...changed},runtime),/NODE_HTTPS_/);
  }
});

function crashWorker(data) {
  const child = guard.startWorker();
  let output = '';
  const timer = setTimeout(() => child.kill('SIGKILL'), 9000);
  const exited = new Promise(resolve => child.once('close', (code, signal) => {
    clearTimeout(timer);
    resolve({code,signal});
  }));
  const line = new Promise((resolve,reject) => {
    child.once('error',reject);
    child.stdout.on('data',chunk => {
      output += chunk.toString();
      if (output.length>4096) child.kill('SIGKILL');
      else if (output.includes('\n')) {
        try { resolve(JSON.parse(output.split('\n')[0])); }
        catch (error) { reject(error); }
      }
    });
    child.once('close',()=>reject(Error('MISSING_CRASH_CHECKPOINT')));
  });
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify(data));
  return {line,exited,kill:()=>child.kill('SIGKILL')};
}

for (const [phase,calls] of [['DETACHED_SEND_STARTED:after-commit',0],['ASYNC_SOCKET_START',1]]) {
  test('separate process killed at '+phase+' cannot replay operational work', async t => {
    const c = installation(t);
    const worker = crashWorker({action:'operational-crash',folder:c.location,now,phase});
    try {
      assert.deepEqual(await worker.line,{phase,adapterCalls:calls});
    } finally {
      worker.kill();
      assert.equal((await worker.exited).signal,'SIGKILL');
    }
    const recovery = c.state.recover('RECOVER AND SEAL');
    assert.equal(recovery.recovered.status,'AMBIGUOUS');
    assert.equal(c.state.read().status.reserved,calls===0?6:3);
    assert.equal(c.state.read().rows.observation.length,0);
    assert.equal(c.state.read().status.installation,'SEALED');
    t.diagnostic(JSON.stringify({phase,calls,terminal:recovery.recovered.status,occupancy:c.state.read().status.reserved}));
  });
}

test('bounded local packet reader preserves bytes and denies duplicate fields and credential-shaped intake', t => {
  const c = installation(t);
  const {packet} = packetFor('bound',now,c.id);
  const intake = path.join(c.location,'packet.json');
  fs.writeFileSync(intake,JSON.stringify(packet),{flag:'wx'});
  assert.equal(verifyOperationalIntake(readOperationalPacket(intake),true,now).approval.id,packet.approval.id);
  const duplicate=path.join(c.location,'duplicate.json');
  fs.writeFileSync(duplicate,'{"schema":1,"schema":1}',{flag:'wx'});
  assert.throws(()=>readOperationalPacket(duplicate),/DUPLICATE_JSON_PROPERTY/);
  packet.playerSources.catalogue.raw='{"secret":"synthetic"}';
  packet.playerSources.catalogue.digest=sha(Buffer.from(packet.playerSources.catalogue.raw));
  refreshHashes(packet);
  assert.throws(()=>verifyOperationalIntake(packet,true,now),/INTAKE_SECRET_FIELDS_DENIED/);
});

test('supporting cutover evidence must precede approval even with refreshed hashes', () => {
  const {packet} = packetFor('bound',now,randomUUID());
  packet.scope.approvedAt -= 1000;
  packet.approval.issuedAt = packet.scope.approvedAt;
  packet.scope.expiry -= 1000;
  packet.approval.expiresAt = packet.scope.expiry;
  refreshHashes(packet);
  assert.throws(()=>verifyOperationalIntake(packet,true,now),/CUTOVER_AFTER_APPROVAL/);
});

for (const [name, change, expected] of [
  ['one undrained legacy caller after key rotation', p => { delete p.cutover.callers[9].drainedAt; }, /CALLER_EXCLUSION_UNVERIFIED/],
  ['replacement custody unconfirmed', p => { p.cutover.exclusiveLocal = false; }, /CUTOVER_NOT_RECONCILED/],
  ['provider invalidation unconfirmed', p => { p.cutover.oldKeyInvalidated = false; }, /CUTOVER_NOT_RECONCILED/],
  ['carry-in without reconciliation digest', p => { p.cutover.reconciliationDigest = ''; }, /CUTOVER_NOT_RECONCILED/],
  ['missing current headroom', p => { delete p.subscription.remaining; }, /ENTITLEMENT_OR_HEADROOM_UNKNOWN/],
  ['expired entitlement check', p => { p.subscription.checkedAt -= 900001; }, /ENTITLEMENT_OR_HEADROOM_UNKNOWN/],
  ['previous subscription period only', p => { p.subscription.renewalAt = now; }, /ENTITLEMENT_OR_HEADROOM_UNKNOWN/],
  ['different approved provider maximum', p => { p.approval.providerMax++; }, /OWNER_APPROVAL_MISMATCH/]
]) {
  test('release gate rejects ' + name + ' with refreshed packet hashes', () => {
    const {packet} = packetFor('bound', now, randomUUID());
    verifyOperationalIntake(packet, true, now);
    change(packet);
    refreshHashes(packet);
    assert.throws(() => verifyOperationalIntake(packet, true, now), expected);
  });
}

test('December collection date alone cannot authorize a genuine trial', t => {
  const planned = Date.parse('2026-12-01T12:00:00Z');
  t.mock.method(Date, 'now', () => planned);
  const {packet} = packetFor('bound', planned, randomUUID());
  verifyOperationalIntake(packet, true, planned);
  assert.throws(() => runGenuineTrial(null, packet, 'RUN APPROVED GENUINE TRIAL'), /GENUINE_DISPATCH_RELEASE_BLOCKED/);
});
