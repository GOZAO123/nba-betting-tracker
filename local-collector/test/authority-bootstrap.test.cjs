'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {sha}=require('../format.cjs');
const {signature}=require('../selection.cjs');
const {verifyAuthority}=require('../evidence-authority.cjs');
const {verifyAcquisition}=require('../source-acquisition.cjs');
const {initializeReleaseRehearsal,openReleaseRehearsal}=require('../state.cjs');
const {runAcquisitionRehearsal}=require('../operational.cjs');
const {bootstrapPacket,provision}=require('./authority-fixture.cjs');
const {instant,deps,fake,confirmation}=require('./release-fixture.cjs');
const guard=require('./offline-guard.cjs');

function setup(t, carryIn=0, localDebits=0) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nba75f-'));
  const folder=path.join(dir,'state');
  const {id}=initializeReleaseRehearsal(folder,instant);
  const {packet,fixture}=bootstrapPacket(id);
  const authority=provision(packet,undefined,{},1,carryIn,localDebits);
  const state=openReleaseRehearsal(folder,{wall:()=>instant,elapsed:()=>0,authority});
  t.after(()=>{state.close();assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));
    assert.match(path.basename(dir),/^nba75f-[a-zA-Z0-9]+$/);fs.rmSync(dir,{recursive:true});});
  const arm=()=>state.armReleaseRehearsal(confirmation(packet,'BOOTSTRAP'),packet,'BOOTSTRAP');
  return {packet,fixture,authority,state,arm,id};
}

for(const [name,change] of [
  ['unprovisioned',(_p,t)=>{t.current=undefined;}],
  ['revoked',(_p,t)=>{t.current=()=>({});}],
  ['wrong release',(_p,t)=>{t.release='b'.repeat(40);}],
  ['changed operation',p=>{p.approval.id=randomUUID();}],
  ['wrong installation',p=>{p.approval.installationId=randomUUID();}],
  ['replaced evidence',(_p,t)=>{t.current().files.owner.fill(0);}],
  ['missing source provenance',(_p,t)=>{delete t.current().manifest.sources.custody.origin;}],
  ['packet supplied anchor',p=>{p.trust={pin:signature(p)};}],
  ['stale isolation',p=>{p.cutover.verifiedAt-=900001;}],
  ['unbounded exposure',p=>{p.cutover.quota.externalExposure='UNKNOWN';}],
  ['unsupported metering',p=>{p.cutover.quota.invalidKeyMetering='UNKNOWN';}],
  ['owner replaces reviewer',p=>{p.cutover.acceptance.architectureReview=p.cutover.acceptance.ownerAcceptance;}]
]) test('authority denies '+name,t=>{
  const {packet,authority,arm,state}=setup(t);
  change(packet,authority);
  assert.throws(arm);
  assert.equal(state.read().status.reserved,0);
});

for (const [subject,field] of [['carryIn','baselineUsed'],['allowance','dayStartAt'],['allowance','dayStartUsed'],['allowance','used'],['externalExposure','reviewedExternalDebits']]) {
  test('authority denies contradictory '+subject+' even after repinning',t=>{
    const {packet,authority,arm,state}=setup(t);
    const active=authority.current();
    const source=JSON.parse(active.files[subject]);
    source[field]++;
    active.files[subject]=Buffer.from(JSON.stringify(source));
    const digest=active.manifest.sources[subject].digest=sha(active.files[subject]);
    if (subject==='carryIn') packet.cutover.quota.reconciliation=digest;
    if (subject==='allowance') {
      packet.subscription.evidenceDigest=digest;
      packet.cutover.quota.allowanceDigest=signature(packet.subscription);
    }
    if (subject==='externalExposure') packet.cutover.quota.usage.exposureEvidence=digest;
    require('./isolation-fixture.cjs').bind(packet);
    active.manifest.packet=signature(packet);
    authority.current=()=>({...active,pin:signature(active.manifest)});
    assert.throws(arm,/AUTHORITY_ACCOUNTING_MISMATCH/);
    assert.equal(state.read().status.reserved,0);
  });
}

test('configured namespace and genuine release denial are independent',t=>{
  const {packet,authority}=setup(t);
  assert.throws(()=>verifyAuthority(authority,packet,false,packet.approval.installationId,instant));
  assert.throws(()=>verifyAcquisition(packet,true,instant,signature(packet.cutover.history)));
  assert.throws(require('../release-fence.cjs').requireOperationalRelease,/GENUINE_DISPATCH_RELEASE_BLOCKED/);
});

for(const [name,profile,change] of [
  ['duplicate fixture','fixtures',a=>a.push(a[0])],
  ['wrong tournament','fixtures',a=>a[0].tournamentId=133],
  ['stale fixture','fixtures',a=>a[0].updatedAt=new Date(instant-900001).toISOString()],
  ['wrong team','fixtures',a=>a[0].participant1Name='Other'],
  ['missing market','catalogue',a=>a.pop()],
  ['wrong line','catalogue',a=>a[0].handicap=13.5],
  ['ambiguous market','catalogue',a=>a.push({...a[0],marketId:'999'})],
  ['wrong bookmaker','odds',a=>delete a[0].bookmakerOdds['betano.pt']],
  ['wrong player team','odds',a=>a[0].bookmakerOdds['betano.pt'].markets['301'].outcomes['401'].players['501'].participantId='102'],
  ['wrong player','odds',a=>a[0].bookmakerOdds['betano.pt'].markets['301'].outcomes['401'].players['501'].playerName='Other'],
  ['ambiguous player','odds',a=>{const players=a[0].bookmakerOdds['betano.pt'].markets['301'].outcomes['401'].players;players['999']=players['501'];}],
  ['invalid shape','fixtures',a=>a.splice(0,1,null)]
]) test('bootstrap stops and seals on '+name,async t=>{
  const {packet,state,fixture,arm}=setup(t);
  arm();
  const result=await runAcquisitionRehearsal(state,packet,'RUN SOURCE REHEARSAL',deps(fixture,{body:(key,bytes)=>{
    if(key!==profile)return bytes;
    const rows=JSON.parse(bytes);change(rows);return Buffer.from(JSON.stringify(rows));
  }}));
  assert.equal(result.status,'RESPONSE_REJECTED');
  assert.deepEqual(result.requested,['fixtures','catalogue','odds'].slice(0,['fixtures','catalogue','odds'].indexOf(profile)+1));
  assert.equal(state.read().status.installation,'SEALED');
  assert.equal(state.read().status.reserved,3);
  assert.equal(state.read().rows.observation.length,0);
});
test('bootstrap reserves all three before credential access and consumes one approval',async t=>{
  const {packet,state,fixture,arm}=setup(t);
  arm();assert.throws(arm);
  const runtime=deps(fixture);
  runtime.readHidden=()=>{assert.equal(state.read().status.reserved,3);return fake();};
  const result=await runAcquisitionRehearsal(state,packet,'RUN SOURCE REHEARSAL',runtime);
  assert.deepEqual(result.requested,['fixtures','catalogue','odds']);
  assert.equal(result.status,'UNREVIEWED_SOURCES_SAVED');
  assert.equal(state.read().status.installation,'DISABLED');
  assert.equal(state.read().rows.observation.length,0);
  assert.throws(arm);
  assert.equal(guard.count(),0);
});
test('four pre-baseline requests cannot disappear between two monthly readings of 30',t=>{
  const {packet,authority,state,arm}=setup(t);
  packet.subscription.remaining=220;
  const active=provision(packet).current();
  const usage=packet.cutover.quota.usage;
  usage.dayStartUsed=26;
  const allowance=JSON.parse(active.files.allowance);
  allowance.dayStartUsed=26;
  active.files.allowance=Buffer.from(JSON.stringify(allowance));
  active.files.carryIn=Buffer.from(JSON.stringify(usage));
  packet.subscription.evidenceDigest=active.manifest.sources.allowance.digest=sha(active.files.allowance);
  packet.cutover.quota.allowanceDigest=signature(packet.subscription);
  packet.cutover.quota.reconciliation=active.manifest.sources.carryIn.digest=sha(active.files.carryIn);
  require('./isolation-fixture.cjs').bind(packet);
  active.manifest.packet=signature(packet);
  authority.current=()=>({...active,pin:signature(active.manifest)});
  assert.throws(arm,/EXTERNAL_QUOTA_UNVERIFIED/);
  assert.equal(state.read().status.reserved,0);

  authority.current=provision(packet,undefined,{},1,4).current;
  assert.throws(arm,/ENTITLEMENT_OR_HEADROOM_UNKNOWN/);
  assert.equal(state.read().status.reserved,0);
});
test('reviewed local debits require existing durable local reservations',t=>{
  const {arm,state}=setup(t,0,4);
  assert.throws(arm,/LOCAL_QUOTA_RECONCILIATION_MISMATCH/);
  assert.equal(state.read().status.reserved,0);
});
for (const carryIn of [0,1]) {
  test(carryIn ? 'bootstrap carry-in denies a three-plus-three day' :
    'reviewed local debits do not consume a second set of daily slots',async t=>{
    const {packet,fixture,authority,state,id,arm}=setup(t,carryIn);
    arm();
    const start=await runAcquisitionRehearsal(state,packet,'RUN SOURCE REHEARSAL',deps(fixture));
    assert.equal(start.status,'UNREVIEWED_SOURCES_SAVED');
    const {independentlyReviewedDemo}=require('./release-fixture.cjs');
    const obs=independentlyReviewedDemo(instant,id,state,null,carryIn,'fresh');
    authority.current=provision(obs.packet,undefined,{},1,carryIn,3).current;
    state.armReleaseRehearsal(confirmation(obs.packet,'OBSERVATION'),obs.packet,'OBSERVATION');
    const {runOperationalRehearsal}=require('../operational.cjs');
    const run=()=>runOperationalRehearsal(state,obs.packet,'RUN OPERATIONAL REHEARSAL',deps(obs.fixture));
    if (carryIn) {
      await assert.rejects(run,/DAILY_CAP/);
      assert.equal(state.read().status.reserved,4);
    } else {
      assert.equal((await run()).status,'COMPLETE');
      assert.equal(state.read().status.reserved,6);
    }
  });
}
test('superseding approval after arming denies the old packet',async t=>{
  const {packet,state,authority,arm,fixture}=setup(t);
  arm();
  authority.current=provision(bootstrapPacket(packet.approval.installationId).packet).current;
  await assert.rejects(runAcquisitionRehearsal(state,packet,'RUN SOURCE REHEARSAL',deps(fixture)),/AUTHORITY_REJECTED/);
  assert.equal(state.read().status.reserved,0);
});
