'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {sha} = require('../format.cjs');
const {qualifySynthetic} = require('../trusted-launcher.cjs');
const {initializeReleaseRehearsal,openReleaseRehearsal,initializeGenuine,openGenuineState} = require('../state.cjs');
const {genuineHost} = require('../release-genuine-host.cjs');
const {bootstrapPacket,provision} = require('./authority-fixture.cjs');
const {signedFixture} = require('./launcher-fixture.cjs');
const {instant,confirmation,fake,deps} = require('./release-fixture.cjs');
const {runAcquisitionRehearsal,runGenuineTrial} = require('../operational.cjs');
const {requestProduction} = require('../node-https-boundary.cjs');
const guard = require('./offline-guard.cjs');
const {privateFolder}=require('../windows-acl.cjs');

const executable = sha(fs.readFileSync(process.execPath));
const launcher = path.resolve(__dirname,'../trusted-launcher.cjs');

function setup(t,initialization=false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'nba75g1-'));
  const cleanup=[];
  t.after(()=>{
    for (const close of cleanup) close();
    assert.equal(path.dirname(base),path.resolve(os.tmpdir()));
    assert.match(path.basename(base),/^nba75g1-[a-zA-Z0-9]+$/);
    fs.rmSync(base,{recursive:true});
    assert.equal(guard.count(),0);
  });
  const root = path.join(base,'runtime');
  fs.mkdirSync(root);
  const files = Object.fromEntries(['format.cjs','release-measurement.cjs','release-fence.cjs'].map(name=>
    [name,fs.readFileSync(path.join(__dirname,'..',name))]));
  files['operational-cli.cjs'] = Buffer.from("module.exports = 'measured entry';");
  files['source-reuse.json'] = Buffer.from('{"staticDependencies":{}}');
  for (const [name,bytes] of Object.entries(files)) fs.writeFileSync(path.join(root,name),bytes);
  const manifest = {version:1,release:'a'.repeat(40),entrypoint:'operational-cli.cjs',
    runtime:{node:'22.23.4',arch:'x64',platform:'win32'},executable,policy:'PERSISTENT_CREDENTIAL_ISOLATION_V1',
    files:Object.fromEntries(Object.entries(files).map(([name,bytes])=>[name,sha(bytes)]))};
  const folder = path.join(base,'state');
  const id = initialization ? initializeReleaseRehearsal(folder,instant).id : randomUUID();
  const {packet,fixture} = bootstrapPacket(id);
  const authority=provision(packet,undefined,{},2);
  let wall=instant;
  const signing = signedFixture({root,manifestBytes:Buffer.from(JSON.stringify(manifest)),launcher,installation:id,now:()=>wall,
    architecture:packet.cutover.acceptance.architectureReview,owner:packet.cutover.acceptance.ownerAcceptance});
  return {root,files,manifest,folder,id,packet,fixture,authority,signing,cleanup,advance:()=>{wall=signing.payload.expiresAt}};
}
test('native launcher trust directory accepts an inherited private runtime tree',t=>{
  const c=setup(t),folder=path.join(path.dirname(c.root),'NBA-52D75G1-release-trust');
  privateFolder('Create',folder,()=>guard.checkSyntheticAcl('Create',folder));
  fs.mkdirSync(path.join(folder,'runtime'));
  fs.writeFileSync(path.join(folder,'runtime','dummy.cjs'),'synthetic');
  privateFolder('VerifyTree',folder,()=>guard.checkSyntheticAcl('VerifyTree',folder));
});

test('measured loader executes the verified bytes and synthetic admission cannot reach genuine fence',t=>{
  const c=setup(t);
  const session=c.signing.qualify();
  fs.writeFileSync(path.join(c.root,'operational-cli.cjs'),"throw Error('replacement')");
  assert.equal(session.load('operational-cli.cjs'),'measured entry');
  assert.throws(()=>c.signing.qualify(),/RELEASE_SOURCE_MISMATCH/);
  assert.throws(()=>session.load('release-fence.cjs').requireOperationalRelease({}),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  assert.throws(()=>session.load('../untested.cjs'),/RELEASE_MODULE_UNAPPROVED/);
});

test('launcher denies absent root, invalid signature and wrong launcher or measurement',t=>{
  const {signing:s}=setup(t);
  assert.throws(()=>qualifySynthetic({...s.config,rootBytes:undefined}));
  assert.throws(()=>qualifySynthetic({...s.config,readActive:()=>({...s.config.readActive(),signature:Buffer.alloc(64)})}),
    /RELEASE_GRANT_SIGNATURE_INVALID/);
  s.replace({...s.payload,launcher:'0'.repeat(64)});
  assert.throws(()=>s.qualify(),/RELEASE_LAUNCHER_MISMATCH/);
  s.replace({...s.payload,measurement:'0'.repeat(64)});
  assert.throws(()=>s.qualify(),/RELEASE_MEASUREMENT_UNAPPROVED/);
});

test('scoped grant rejects wrong install, purpose, namespace, policy and stale or superseded grants',t=>{
  const c=setup(t),s=c.signing;
  const session=s.qualify();
  assert.throws(()=>session.check(randomUUID(),'BOOTSTRAP'),/RELEASE_GRANT_SCOPE_MISMATCH/);
  assert.throws(()=>session.check(c.id,'INIT'),/RELEASE_GRANT_SCOPE_MISMATCH/);
  for(const change of [{namespace:'GENUINE'},{policy:'other'},{architecture:undefined},{owner:undefined}]){
    s.replace({...s.payload,...change});
    assert.throws(()=>s.qualify(),/RELEASE_GRANT_INVALID/);
  }
  s.replace({...s.payload,id:randomUUID()});
  assert.throws(()=>session.check(c.id,'BOOTSTRAP'),/RELEASE_GRANT_SUPERSEDED/);
  c.advance();
  assert.throws(()=>s.qualify(),/RELEASE_GRANT_INVALID/);
  s.revoke();
  assert.throws(()=>s.qualify(),/RELEASE_GRANT_REVOKED/);
});

test('direct imports cannot access genuine state, credentials or transport with caller-supplied capability',()=>{
  const claimed=Object.freeze({});
  const blocked=/GENUINE_DISPATCH_RELEASE_BLOCKED/;
  assert.equal(guard.count(),0);
  assert.throws(()=>genuineHost(claimed),blocked);
  assert.throws(()=>initializeGenuine(null,instant,false,claimed),blocked);
  assert.throws(()=>openGenuineState(null,{capability:claimed}),blocked);
  assert.throws(()=>runGenuineTrial(null,null,null,null,true,claimed),blocked);
  assert.throws(()=>requestProduction(null,null,null,null,null,claimed),blocked);
});

test('a new signed session cannot spend an arm bound to the superseded grant',async t=>{
  const c=setup(t,true);
  const options={wall:()=>instant,elapsed:()=>0,authority:c.authority};
  const first=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  try { first.armReleaseRehearsal(confirmation(c.packet,'BOOTSTRAP'),c.packet,'BOOTSTRAP'); }
  finally { first.close(); }
  c.signing.replace({...c.signing.payload,id:randomUUID()});
  const reopened=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  c.cleanup.push(()=>reopened.close());
  const runtime={now:()=>instant,request:assert.fail,readHidden:assert.fail};
  await assert.rejects(runAcquisitionRehearsal(reopened,c.packet,'RUN SOURCE REHEARSAL',runtime),/RELEASE_GRANT_SUPERSEDED/);
  assert.equal(reopened.read().status.reserved,0);
});

test('observed revocation survives restoring the exact signed grant across sessions',async t=>{
  const c=setup(t,true);
  const options={wall:()=>instant,elapsed:()=>0,authority:c.authority};
  const first=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  const runtime={now:()=>instant,request:assert.fail,readHidden:assert.fail};
  try {
    first.armReleaseRehearsal(confirmation(c.packet,'BOOTSTRAP'),c.packet,'BOOTSTRAP');
    c.signing.revoke();
    await assert.rejects(runAcquisitionRehearsal(first,c.packet,'RUN SOURCE REHEARSAL',runtime),/RELEASE_GRANT_REVOKED/);
    assert.equal(first.read().status.reserved,0);
  } finally { first.close(); }
  c.signing.restore();
  const restored=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  c.cleanup.push(()=>restored.close());
  await assert.rejects(runAcquisitionRehearsal(restored,c.packet,'RUN SOURCE REHEARSAL',runtime),/RELEASE_GRANT_RETIRED/);
  assert.equal(restored.read().status.reserved,0);
  assert.equal(restored.read().status.armedPurpose,'BOOTSTRAP');
});

test('a legitimate replacement can arm unused state and the superseded grant stays retired',async t=>{
  const c=setup(t,true);
  const options={wall:()=>instant,elapsed:()=>0,authority:c.authority};
  const first=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  try { first.checkAuthority(c.packet,instant,true); }
  finally { first.close(); }
  c.signing.replace({...c.signing.payload,id:randomUUID()});
  const next=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  try {
    next.armReleaseRehearsal(confirmation(c.packet,'BOOTSTRAP'),c.packet,'BOOTSTRAP');
    const result=await runAcquisitionRehearsal(next,c.packet,'RUN SOURCE REHEARSAL',deps(c.fixture));
    assert.equal(result.status,'UNREVIEWED_SOURCES_SAVED');
    assert.equal(next.read().status.reserved,3);
  } finally { next.close(); }
  c.signing.restore();
  const restored=openReleaseRehearsal(c.folder,{...options,releaseCheck:c.signing.qualify().check});
  c.cleanup.push(()=>restored.close());
  assert.throws(()=>restored.checkAuthority(c.packet,instant),/RELEASE_GRANT_RETIRED/);
  assert.equal(restored.read().status.reserved,3);
});

test('CLI denies external seal, recover and revoke to INIT and operation-only grants',async t=>{
  const c=setup(t,true);
  const {releaseCommand}=require('../release-cli-commands.cjs');
  for(const purposes of [['INIT'],['BOOTSTRAP']]){
    c.signing.replace({...c.signing.payload,id:randomUUID(),purposes});
    const options={wall:()=>instant,elapsed:()=>0,releaseCheck:c.signing.qualify().check};
    const host={synthetic:true,open:()=>openReleaseRehearsal(c.folder,options),prompt:async s=>s.slice(5)};
    for(const command of ['seal','recover','revoke']){
      await assert.rejects(releaseCommand([command],host),/RELEASE_GRANT_SCOPE_MISMATCH/);
    }
    assert.equal((await releaseCommand(['status'],host)).installation,'DISABLED');
  }
});

test('maintenance can seal, recover and explicitly retire its live grant without file removal',async t=>{
  const c=setup(t,true);
  const {releaseCommand}=require('../release-cli-commands.cjs');
  c.signing.replace({...c.signing.payload,id:randomUUID(),purposes:['MAINTENANCE']});
  const open=()=>openReleaseRehearsal(c.folder,{wall:()=>instant,elapsed:()=>0,releaseCheck:c.signing.qualify().check});
  const host={synthetic:true,open,prompt:async s=>s.slice(5)};
  await releaseCommand(['seal'],host);
  await releaseCommand(['recover'],host);
  assert.equal((await releaseCommand(['status'],host)).installation,'SEALED');
  assert.ok((await releaseCommand(['revoke'],host)).revoked);
  await assert.rejects(releaseCommand(['seal'],host),/RELEASE_GRANT_RETIRED/);
});

for (const phase of ['after arm','after burn','after first request','during active request']) test('grant invalidation '+phase+' preserves quota and stops future I/O',async t=>{
  const c=setup(t,true);
  const session=c.signing.qualify();
  const state=openReleaseRehearsal(c.folder,{wall:()=>instant,elapsed:()=>0,authority:c.authority,releaseCheck:session.check,
    fault(point){if(phase==='after burn' && point==='BURNED:after-commit')c.advance();}});
  c.cleanup.push(()=>state.close());
  state.armReleaseRehearsal(confirmation(c.packet,'BOOTSTRAP'),c.packet,'BOOTSTRAP');
  if(phase==='after arm')c.signing.revoke();
  let calls=0,reads=0;
  const runtime=deps(c.fixture,{hold:()=>phase==='during active request',onRequest(){
    calls++;
    if(phase==='after first request' || phase==='during active request') c.signing.revoke();
  }});
  runtime.readHidden=()=>{reads++;return fake();};
  const run=()=>runAcquisitionRehearsal(state,c.packet,'RUN SOURCE REHEARSAL',runtime);
  if(phase==='after arm') {
    await assert.rejects(run(),/RELEASE_GRANT_REVOKED/);
    assert.equal(state.read().status.reserved,0);
    assert.deepEqual([reads,calls],[0,0]);
  } else {
    const result=await run();
    assert.notEqual(result.status,'UNREVIEWED_SOURCES_SAVED');
    assert.equal(state.read().status.reserved,3);
    assert.equal(state.read().status.installation,'SEALED');
    assert.deepEqual([reads,calls],phase==='after burn' ? [0,0] : [1,1]);
  }
});
