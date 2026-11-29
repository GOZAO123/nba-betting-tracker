'use strict';
const guard=require('./offline-guard.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {instant,confirmation,acquisitionPacket,independentlyReviewedDemo,deps}=require('./release-fixture.cjs');

const {applyPolicy} = require('./isolation-fixture.cjs');
const persistent = process.argv[2] === '--persistent-rehearsal';

const {bootstrapPacket,provision}=require('./authority-fixture.cjs');
const composed=process.argv[2]==='--measured-rehearsal';
const initial=composed || process.argv[2]==='--bootstrap-rehearsal';
const {verifyMeasuredRelease}=require('../release-measurement.cjs');
const {signedFixture}=require('./launcher-fixture.cjs');
const {sha}=require('../format.cjs');
async function main() {
  const measurement=composed ? verifyMeasuredRelease(process.argv[3],process.execPath,fs.readFileSync(process.argv[4]),process.argv[5]) : null;
  const runtimeRoot=measurement ? path.dirname(measurement.entrypoint) : path.resolve(__dirname,'..');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'nba74-handoff-'));
  const folder=path.join(temp,'state');
  const initialState=require(path.join(runtimeRoot,'state.cjs'));
  const init=initialState.initializeReleaseRehearsal(folder,instant);
  const signed=composed ? signedFixture({root:runtimeRoot,manifestBytes:fs.readFileSync(process.argv[4]),
    launcher:path.join(runtimeRoot,'trusted-launcher.cjs'),installation:init.id,now:()=>instant,
    architecture:sha(Buffer.from('synthetic reviewed architecture')),
    owner:sha(Buffer.from('synthetic reviewed owner'))}) : null;
  const session=signed?.qualify();
  const load=session?.load ?? (name=>require(path.join(runtimeRoot,name)));
  const {openReleaseRehearsal}=load('state.cjs');
  const {runAcquisitionRehearsal,runOperationalRehearsal}=load('operational.cjs');
  const {exportBundle,verifyFile}=load('evidence.cjs');
  const {releaseCommand}=load('release-cli-commands.cjs');
  let currentTrust;
  const authorities=[];
  function provisionDemo(packet) {
    currentTrust=provision(packet,authority.release,{},composed ? 2 : 1);
    const {pin,manifest,files}=currentTrust.current();
    authorities.push({packet,pin,manifest,files:Object.fromEntries(Object.entries(files).map(([k,v])=>[k,v.toString('base64')]))});
  }
  const authority={release:measurement?.release ?? 'a'.repeat(40),requireCaptureTimes:composed,current:()=>currentTrust.current()};
  const options={wall:()=>instant,elapsed:()=>0,...(initial?{authority}:{}),...(session?{releaseCheck:session.check}:{})};
  async function throughCommands(operation,type,purpose,source) {
    const file=path.join(temp,type+'.json');
    fs.writeFileSync(file,JSON.stringify(operation.packet),{flag:'wx'});
    const runtime=deps(operation.fixture);
    let credentialReads=0;
    runtime.readHidden=()=>{
      const data=state.read();
      assert.equal(data.status.reserved,source?3:6);
      assert.equal(data.rows.permit.some(p=>p.status==='BURNED'),true);
      credentialReads++;
      return require('./release-fixture.cjs').fake();
    };
    const host={synthetic:true,now:()=>instant,show:()=>{},prompt:async question=>question.slice(5),
      open:()=>openReleaseRehearsal(folder,options),arm:(s,a,p,k)=>s.armReleaseRehearsal(a,p,k),
      run:(s,p)=>source ? runAcquisitionRehearsal(s,p,'RUN SOURCE REHEARSAL',runtime) :
        runOperationalRehearsal(s,p,'RUN OPERATIONAL REHEARSAL',runtime)};
    const validated=await releaseCommand(['validate',type,file],host);
    assert.equal(validated.purpose,purpose);
    assert.equal(validated.providerMax,3);
    await releaseCommand(['arm',type,file],host);
    const result=await releaseCommand(['run',type,file],host);
    assert.equal(credentialReads,1);
    return result;
  }
  const state=openReleaseRehearsal(folder,options);
  try {
    const src=initial ? bootstrapPacket(init.id) : acquisitionPacket(instant,init.id);
    if(initial)provisionDemo(src.packet);
    const purpose=initial?'BOOTSTRAP':'SOURCE_ACQUISITION';
    if (persistent) applyPolicy(src.packet,instant);
    let acquired;
    if (composed) acquired=await throughCommands(src,'bootstrap',purpose,true);
    else {
      state.armReleaseRehearsal(confirmation(src.packet,purpose),src.packet,purpose);
      acquired=await runAcquisitionRehearsal(state,src.packet,'RUN SOURCE REHEARSAL',deps(src.fixture));
    }
    assert.equal(acquired.status,'UNREVIEWED_SOURCES_SAVED');
    const sourceOnly=path.join(temp,'source-only.json');
    const sourceExport=exportBundle(state,sourceOnly);
    assert.deepEqual(verifyFile(sourceOnly),sourceExport);
    assert.equal(sourceExport.observations,0);
    const obs=independentlyReviewedDemo(instant,init.id,state,src.packet.catalogue,0,initial?'fresh':'bound');
    if(initial)provisionDemo(obs.packet);
    if (persistent) applyPolicy(obs.packet,instant);
    let observed;
    if (composed) observed=await throughCommands(obs,'observation','OBSERVATION',false);
    else {
      state.armReleaseRehearsal(confirmation(obs.packet,'OBSERVATION'),obs.packet,'OBSERVATION');
      observed=await runOperationalRehearsal(state,obs.packet,'RUN OPERATIONAL REHEARSAL',deps(obs.fixture));
    }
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
    process.stdout.write(JSON.stringify({synthetic:true,persistent,initial,measurement,releaseGrant:signed?.receipt(),authorities,cutoffs,authorizedDistinct:src.packet.approval.id!==obs.packet.approval.id,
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
