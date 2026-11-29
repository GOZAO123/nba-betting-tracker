'use strict';
const guard=require('./offline-guard.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {initializeReleaseRehearsal,openReleaseRehearsal}=require('../state.cjs');
const {runAcquisitionRehearsal,runOperationalRehearsal}=require('../operational.cjs');
const {exportBundle,verifyFile}=require('../evidence.cjs');
const {instant,confirmation,acquisitionPacket,independentlyReviewedDemo,deps}=require('./release-fixture.cjs');

const {applyPolicy} = require('./isolation-fixture.cjs');
const persistent = process.argv[2] === '--persistent-rehearsal';

const {bootstrapPacket,provision}=require('./authority-fixture.cjs');
const initial=process.argv[2]==='--bootstrap-rehearsal';
async function main() {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'nba74-handoff-'));
  const folder=path.join(temp,'state');
  const init=initializeReleaseRehearsal(folder,instant);
  let currentTrust;
  const authorities=[];
  function provisionDemo(packet) {
    currentTrust=provision(packet);
    const {pin,manifest,files}=currentTrust.current();
    authorities.push({packet,pin,manifest,files:Object.fromEntries(Object.entries(files).map(([k,v])=>[k,v.toString('base64')]))});
  }
  const authority={release:'a'.repeat(40),current:()=>currentTrust.current()};
  const state=openReleaseRehearsal(folder,{wall:()=>instant,elapsed:()=>0,...(initial?{authority}:{})});
  try {
    const src=initial ? bootstrapPacket(init.id) : acquisitionPacket(instant,init.id);
    if(initial)provisionDemo(src.packet);
    const purpose=initial?'BOOTSTRAP':'SOURCE_ACQUISITION';
    if (persistent) applyPolicy(src.packet,instant);
    state.armReleaseRehearsal(confirmation(src.packet,purpose),src.packet,purpose);
    const acquired=await runAcquisitionRehearsal(state,src.packet,'RUN SOURCE REHEARSAL',deps(src.fixture));
    assert.equal(acquired.status,'UNREVIEWED_SOURCES_SAVED');
    const sourceOnly=path.join(temp,'source-only.json');
    const sourceExport=exportBundle(state,sourceOnly);
    assert.deepEqual(verifyFile(sourceOnly),sourceExport);
    assert.equal(sourceExport.observations,0);
    const obs=independentlyReviewedDemo(instant,init.id,state,src.packet.catalogue,0,initial?'fresh':'bound');
    if(initial)provisionDemo(obs.packet);
    if (persistent) applyPolicy(obs.packet,instant);
    state.armReleaseRehearsal(confirmation(obs.packet,'OBSERVATION'),obs.packet,'OBSERVATION');
    const observed=await runOperationalRehearsal(state,obs.packet,'RUN OPERATIONAL REHEARSAL',deps(obs.fixture));
    assert.equal(observed.status,'COMPLETE');
    const daily=state.read().status;
    assert.equal(daily.reserved,initial?6:3);
    assert.equal(daily.installation,'SEALED');
    const file=path.join(temp,'combined.json');
    const combined=exportBundle(state,file);
    assert.deepEqual(verifyFile(file),combined);
    assert.equal(combined.observations,1);
    assert.equal(combined.unreviewedSources,initial?3:1);
    assert.equal(guard.count(),0);
    const cutoffs=state.read().rows.journal.filter(row=>row.kind==='RELEASE_ARMED')
      .map(row=>JSON.parse(row.detail).continuity);
    assert.equal(cutoffs.length,2);
    assert.deepEqual(cutoffs[0],cutoffs[1]);
    process.stdout.write(JSON.stringify({synthetic:true,persistent,initial,authorities,cutoffs,authorizedDistinct:src.packet.approval.id!==obs.packet.approval.id,
      acquired,observed,daily,sourceExport,combined,externalRequests:0,
      sourceEvidence:fs.readFileSync(sourceOnly,'utf8'),combinedEvidence:fs.readFileSync(file,'utf8')})+'\n');
  } finally {
    state.close();
    assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
    assert.match(path.basename(temp),/^nba74-handoff-[a-zA-Z0-9]+$/);
    fs.rmSync(temp,{recursive:true});
  }
}
main().catch(()=>{process.stderr.write('RELEASE_REVIEW_STOPPED\n');process.exitCode=1;});
