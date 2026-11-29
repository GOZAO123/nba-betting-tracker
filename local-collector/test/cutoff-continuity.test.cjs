'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const guard = require('./offline-guard.cjs');
const {initializeReleaseRehearsal,openReleaseRehearsal} = require('../state.cjs');
const {runAcquisitionRehearsal,runOperationalRehearsal} = require('../operational.cjs');
const {verifyAuthority} = require('../evidence-authority.cjs');
const {verifyOperationalIntake} = require('../operational-intake.cjs');
const {verifyAcquisition} = require('../source-acquisition.cjs');
const {signature} = require('../selection.cjs');
const {bootstrapPacket,provision} = require('./authority-fixture.cjs');
const {instant,confirmation,deps,independentlyReviewedDemo} = require('./release-fixture.cjs');

function installation(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'nba-cutoff-'));
  const folder = path.join(temp,'state');
  const {id} = initializeReleaseRehearsal(folder,instant);
  let trust;
  const authority = {release:'a'.repeat(40),current:()=>trust.current()};
  const state = openReleaseRehearsal(folder,{wall:()=>instant,elapsed:()=>0,authority});
  t.after(()=>{
    state.close();
    assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
    assert.match(path.basename(temp),/^nba-cutoff-[a-zA-Z0-9]+$/);
    fs.rmSync(temp,{recursive:true});
    assert.equal(guard.count(),0);
  });
  return {state,folder,id,authority,review(p,history) { trust=provision(p,authority.release,history); }};
}
function arm(c,p,purpose) {
  return c.state.armReleaseRehearsal(confirmation(p,purpose),p,purpose);
}
function established(c) {
  const entry = c.state.read().rows.journal.find(row=>row.kind==='RELEASE_ARMED');
  const {continuity} = JSON.parse(entry.detail);
  assert.equal(continuity.version,1);
  assert.equal(continuity.installation,c.id);
  return continuity;
}
async function bootstrap(c) {
  const {packet,fixture}=bootstrapPacket(c.id);
  c.review(packet);
  arm(c,packet,'BOOTSTRAP');
  assert.equal(established(c).digest,signature(packet.cutover.history));
  const result=await runAcquisitionRehearsal(c.state,packet,'RUN SOURCE REHEARSAL',deps(fixture));
  assert.equal(result.status,'UNREVIEWED_SOURCES_SAVED');
}
function freshObservation(c,history) {
  const {packet,fixture}=independentlyReviewedDemo(instant,c.id,c.state,null,0,'fresh');
  c.review(packet,history);
  // Qualify the new manifest independently before testing installation continuity.
  const token=verifyAuthority(c.authority,packet,true,c.id,instant);
  verifyOperationalIntake(packet,true,instant,token);
  return {packet,fixture};
}
async function child(c,action,event) {
  const worker=guard.startWorker();
  let output='';
  worker.stdout.on('data',chunk=>{output+=chunk.toString();});
  const done=new Promise((resolve,reject)=>{
    worker.once('error',reject);
    worker.once('close',code=>code===0?resolve():reject(Error('WORKER_FAILED')));
  });
  worker.stdin.end(JSON.stringify({action,event,folder:c.folder,installation:c.id}));
  await done;
  return JSON.parse(output);
}

for(const [label,fields] of [['different event',{event:'171a1d75-4592-4219-974d-1037eaa5ec44'}],
  ['different record for same event',{ownerRef:'different-reviewed-receipt'}]]) {
  test('denies independently valid observation with '+label,async t=>{
    const c=installation(t);
    await bootstrap(c);
    const before=c.state.read();
    const {packet}=freshObservation(c,fields);
    assert.throws(()=>arm(c,packet,'OBSERVATION'),/CUTOFF_CONTINUITY_MISMATCH/);
    assert.deepEqual(c.state.read(),before);
    let reads=0,calls=0;
    await assert.rejects(runOperationalRehearsal(c.state,packet,'RUN OPERATIONAL REHEARSAL',{
      now:()=>instant,readHidden(){reads++;},request(){calls++;}
    }),/CUTOFF_CONTINUITY_MISMATCH/);
    assert.deepEqual([reads,calls,c.state.read().status.reserved],[0,0,3]);
    t.diagnostic(JSON.stringify({validReplacementManifest:true,result:'CUTOFF_CONTINUITY_MISMATCH',reserved:3,
      credentialReads:reads,transportCalls:calls,observations:0}));
  });
}
test('child bootstrap exit preserves cutoff, refreshed approvals and remaining quota',async t=>{
  const c=installation(t), event=randomUUID();
  assert.equal((await child(c,'continuity-bootstrap',event)).result,'UNREVIEWED_SOURCES_SAVED');
  assert.equal(established(c).event,event);
  const bad=freshObservation(c,{event:randomUUID()});
  assert.throws(()=>arm(c,bad.packet,'OBSERVATION'),/CUTOFF_CONTINUITY_MISMATCH/);
  const good=freshObservation(c,{event});
  arm(c,good.packet,'OBSERVATION');
  const observed=await runOperationalRehearsal(c.state,good.packet,'RUN OPERATIONAL REHEARSAL',deps(good.fixture));
  assert.equal(observed.status,'COMPLETE');
  assert.equal(c.state.read().status.reserved,6);
  assert.equal(c.state.read().status.headroom,244);
  assert.equal(c.state.read().status.installation,'SEALED');
});
test('two processes cannot commit competing first cutoff bindings',async t=>{
  const c=installation(t);
  const results=await Promise.all([child(c,'continuity-arm',randomUUID()),child(c,'continuity-arm',randomUUID())]);
  const winners=results.filter(row=>row.result==='ARMED');
  assert.equal(winners.length,1);
  assert.equal(established(c).event,winners[0].event);
  assert.equal(c.state.read().status.reserved,0);
});
test('reservation itself revalidates the historical record after arm',t=>{
  const c=installation(t),{packet}=bootstrapPacket(c.id);
  c.review(packet);arm(c,packet,'BOOTSTRAP');
  assert.equal(established(c).event,packet.cutover.history.event);
  c.review(packet,{event:randomUUID()});
  const token=verifyAuthority(c.authority,packet,true,c.id,instant);
  const {limits}=verifyAcquisition(packet,true,instant,token);
  assert.throws(()=>c.state.reserve(packet.approval.id,packet.scope,'RUN SYNTHETIC',limits,packet),/CUTOFF_CONTINUITY_MISMATCH/);
  assert.equal(c.state.read().status.reserved,0);
});
test('release identity and policy cannot change after bootstrap',async t=>{
  const c=installation(t);
  await bootstrap(c);
  const strict=independentlyReviewedDemo(instant,c.id,c.state,null,0,'fresh').packet;
  assert.throws(()=>arm(c,strict,'OBSERVATION'),/CUTOFF_CONTINUITY_MISMATCH/);
  c.authority.release='b'.repeat(40);
  const changed=freshObservation(c);
  assert.throws(()=>arm(c,changed.packet,'OBSERVATION'),/CUTOFF_CONTINUITY_MISMATCH/);
});
test('checkpoint corruption fences the established installation',t=>{
  const c=installation(t),{packet}=bootstrapPacket(c.id);
  c.review(packet);arm(c,packet,'BOOTSTRAP');established(c);
  const file=path.join(c.folder,'checkpoint.json');
  const checkpoint=JSON.parse(fs.readFileSync(file));
  checkpoint.digest='f'.repeat(64);
  fs.writeFileSync(file,JSON.stringify(checkpoint));
  assert.throws(()=>c.state.read(),/CHECKPOINT/);
});
