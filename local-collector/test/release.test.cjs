'use strict';
const guard=require('./offline-guard.cjs');
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {initializeReleaseRehearsal,openReleaseRehearsal,initializeGenuine,openGenuineState,openState} = require('../state.cjs');
const {releaseCommand}=require('../release-cli-commands.cjs');
const {main}=require('../operational-cli.cjs');
const {privateFolder,genuineStateName}=require('../windows-acl.cjs');
const {runAcquisitionRehearsal,runOperationalRehearsal}=require('../operational.cjs');
const {verifyAcquisition}=require('../source-acquisition.cjs');
const {exportBundle,verifyFile}=require('../evidence.cjs');
const {canonical,sha}=require('../format.cjs');
const {packetFor,injectedRequest}=require('./operational-fixture.cjs');
const {instant,confirmation,acquisitionPacket,independentlyReviewedDemo,rebind,deps,fake}=require('./release-fixture.cjs');

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'nba74-release-'));
const clock={wall:()=>instant,elapsed:()=>0};
const location=()=>path.join(temp,randomUUID());
test.after(()=>{
  assert.equal(guard.count(),0);
  assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
  assert.match(path.basename(temp),/^nba74-release-[a-zA-Z0-9]+$/);
  fs.rmSync(temp,{recursive:true});
});
function stateCase(t,options={}) {
  const folder=location();
  const cp=initializeReleaseRehearsal(folder,instant);
  const state=openReleaseRehearsal(folder,{...clock,...options});
  t.after(()=>state.close());
  return {folder,state,id:cp.id};
}
function arm(state,packet,purpose) {return state.armReleaseRehearsal(confirmation(packet,purpose),packet,purpose);}
const sourceRun=(c,source,options=deps(source.fixture))=>runAcquisitionRehearsal(c.state,source.packet,'RUN SOURCE REHEARSAL',options);
const observe=(c,example,options=deps(example.fixture))=>runOperationalRehearsal(c.state,example.packet,'RUN OPERATIONAL REHEARSAL',options);

for(const include of [false,true]) {
  test('minimum source envelope '+(include?'catalogue and odds':'odds only')+' then a separately reviewed bound observation shares quota',async t=>{
    const c=stateCase(t);
    const src=acquisitionPacket(instant,c.id,include,1);
    assert.equal(src.packet.receipt,undefined);
    arm(c.state,src.packet,'SOURCE_ACQUISITION');
    const first=await sourceRun(c,src,deps(src.fixture,{body:(profile,bytes)=>Buffer.concat([bytes,Buffer.from('\n')])}));
    assert.equal(first.status,'UNREVIEWED_SOURCES_SAVED');
    assert.deepEqual(first.requested,include?['catalogue','odds']:['odds']);
    const after=c.state.read();
    assert.equal(after.status.installation,'DISABLED');
    assert.equal(after.status.headroom,250-first.requested.length);
    assert.equal(after.rows.observation.length,0);
    assert.equal(after.rows.sourceArtifacts.length,first.requested.length);
    for(const row of after.rows.sourceArtifacts) {
      const record=JSON.parse(row.body);
      assert.equal(record.kind,'UNREVIEWED_SOURCE_EVIDENCE');
      assert.equal(record.raw,src.fixture.response(record.profile).body.toString()+'\n');
      assert.equal(sha(Buffer.from(record.raw)),record.digest);
    }
    assert.throws(()=>arm(c.state,acquisitionPacket(instant,c.id,include).packet,'SOURCE_ACQUISITION'),/RELEASE_ARM_DENIED/);
    const observed=independentlyReviewedDemo(instant,c.id,c.state,src.packet.catalogue,1);
    assert.notEqual(observed.packet.approval.id,src.packet.approval.id);
    arm(c.state,observed.packet,'OBSERVATION');
    const result=await observe(c,observed);
    assert.equal(result.status,'COMPLETE');
    assert.deepEqual(result.requested,['catalogue','odds']);
    const done=c.state.read();
    assert.equal(done.status.installation,'SEALED');
    assert.equal(done.status.reserved,1+first.requested.length+2);
    assert.equal(done.status.headroom,250-first.requested.length-2);
    assert.equal(done.status.observationUsed,true);
    assert.equal(done.rows.observation.length,1);
    assert.throws(()=>arm(c.state,packetFor('bound',instant,c.id).packet,'OBSERVATION'),/RELEASE_ARM_DENIED/);
    await assert.rejects(observe(c,observed), /OPERATIONAL_INSTALLATION_MISMATCH/);
    const file=path.join(c.folder,'review.json');
    const receipt=exportBundle(c.state,file);
    assert.deepEqual(verifyFile(file),receipt);
    assert.deepEqual([receipt.attempts,receipt.observations,receipt.unreviewedSources],[2,1,first.requested.length]);
    const altered=JSON.parse(fs.readFileSync(file));
    altered.content.attempts.find(a=>a.sources).sources[0].record.raw+=' ';
    altered.digest=sha(canonical(altered.content));
    const forged=path.join(c.folder,'forged.json');
    fs.writeFileSync(forged,JSON.stringify(altered),{flag:'wx'});
    assert.throws(()=>verifyFile(forged),/INVALID_SOURCE_RECORD/);
  });
}

test('persistent arm binds the exact approval, supporting evidence and scope across reopening', async t=>{
  const c=stateCase(t);
  const original=packetFor('bound',instant,c.id);
  const wrong=packetFor('bound',instant,c.id);
  const noIO={now:()=>instant,readHidden:()=>assert.fail(),request:()=>assert.fail()};
  assert.throws(()=>c.state.armReleaseRehearsal('ARM OBSERVATION incorrect',original.packet,'OBSERVATION'),/OWNER_CONFIRMATION_REQUIRED/);
  arm(c.state,original.packet,'OBSERVATION');
  const other=openReleaseRehearsal(c.folder,clock);
  t.after(()=>other.close());
  await assert.rejects(observe({...c,state:other},wrong,noIO),/ARM_AUTHORIZATION_MISMATCH/);
  const supporting=structuredClone(original.packet);
  supporting.subscription.evidenceDigest='b'.repeat(64);
  rebind(supporting);
  await assert.rejects(observe({...c,state:other},{...original,packet:supporting},noIO),/ARM_AUTHORIZATION_MISMATCH/);
  const changed=structuredClone(original.packet);
  changed.scope.side='Under';
  rebind(changed);
  await assert.rejects(observe({...c,state:other},{...original,packet:changed},noIO),/ARM_AUTHORIZATION_MISMATCH/);
  assert.equal(other.read().status.reserved,0);
  assert.equal((await observe({...c,state:other},original)).status,'COMPLETE');
  assert.equal(c.state.read().status.installation,'SEALED');
});

test('owner approval ID cannot be reused between a completed source run and observation',async t=>{
  const c=stateCase(t);
  const source=acquisitionPacket(instant,c.id);
  arm(c.state,source.packet,'SOURCE_ACQUISITION');
  assert.equal((await sourceRun(c,source)).status,'UNREVIEWED_SOURCES_SAVED');
  const obs=independentlyReviewedDemo(instant,c.id,c.state,source.packet.catalogue);
  obs.packet.approval.id=source.packet.approval.id;
  assert.throws(()=>arm(c.state,obs.packet,'OBSERVATION'),/RELEASE_ARM_DENIED/);
});

test('shared occupancy rejects an observation above six even when its isolated envelope fits',async t=>{
  const c=stateCase(t);
  const source=acquisitionPacket(instant,c.id,true,3);
  arm(c.state,source.packet,'SOURCE_ACQUISITION');
  assert.equal((await sourceRun(c,source)).status,'UNREVIEWED_SOURCES_SAVED');
  const obs=independentlyReviewedDemo(instant,c.id,c.state,source.packet.catalogue,3);
  arm(c.state,obs.packet,'OBSERVATION');
  await assert.rejects(observe(c,obs,{now:()=>instant,readHidden:()=>assert.fail(),request:()=>assert.fail()}),/DAILY_CAP/);
  assert.equal(c.state.read().status.reserved,5);
});

for(const failure of ['mismatched','ambiguous']) {
  test('observation '+failure+' is terminal and seals without producing a quote',async t=>{
    const c=stateCase(t);
    const example=packetFor('bound',instant,c.id);
    arm(c.state,example.packet,'OBSERVATION');
    const outcome=await observe(c,example,{now:()=>instant,readHidden:fake,
      request:failure==='ambiguous'?()=>{throw Error('unknown');}:injectedRequest(example.fixture,
        {body:(profile,bytes)=>profile==='odds'?Buffer.from(bytes.toString().replaceAll('"501"','"502"')):bytes})});
    assert.equal(outcome.status,failure==='mismatched'?'RESPONSE_REJECTED':'AMBIGUOUS');
    const read=c.state.read();
    assert.equal(read.status.installation,'SEALED');
    assert.equal(read.rows.observation.length,0);
    assert.equal(read.status.reserved,2);
    assert.throws(()=>arm(c.state,packetFor('bound',instant,c.id).packet,'OBSERVATION'),/RELEASE_ARM_DENIED/);
  });
}

test('ambiguously named odds source stops without promoting a candidate',async t=>{
  const c=stateCase(t);
  const source=acquisitionPacket(instant,c.id);
  arm(c.state,source.packet,'SOURCE_ACQUISITION');
  const outcome=await sourceRun(c,source,deps(source.fixture,{body:(profile,bytes)=>{
    const rows=JSON.parse(bytes);
    const over=rows[0].bookmakerOdds['betano.pt'].markets['301'].outcomes['401'].players;
    over['502']=over['501'];
    return Buffer.from(JSON.stringify(rows));
  }}));
  assert.equal(outcome.status,'RESPONSE_REJECTED');
  assert.equal(c.state.read().rows.sourceArtifacts.length,0);
  assert.equal(c.state.read().status.installation,'SEALED');
  assert.equal(c.state.read().status.reserved,1);
});

test('approval and catalogue requirements cannot be bypassed with rehashed input',t=>{
  const c=stateCase(t);
  const first=acquisitionPacket(instant,c.id);
  first.packet.approval.providerMax=2;
  assert.throws(()=>verifyAcquisition(first.packet,true,instant),/OWNER_APPROVAL_MISMATCH/);
  const second=acquisitionPacket(instant,c.id);
  second.packet.catalogue=null;
  rebind(second.packet);
  assert.throws(()=>verifyAcquisition(second.packet,true,instant),/INVALID_INTAKE_SOURCE/);
  const third=acquisitionPacket(instant,c.id);
  third.packet.scope.espnApproval=true;
  rebind(third.packet);
  assert.throws(()=>verifyAcquisition(third.packet,true,instant),/INVALID_ACQUISITION_SCOPE/);
  assert.equal(c.state.read().status.reserved,0);
});

test('future CLI command composition exercises init, validate, exact prompts, run, export, seal and recovery',async()=>{
  const folder=location();
  const packetFile=path.join(temp,randomUUID()+'.json');
  const output=path.join(temp,randomUUID()+'.json');
  let answer;
  const host={
    synthetic:true,now:()=>instant,show:()=>{},prompt:async()=>answer,
    initialize:()=>initializeReleaseRehearsal(folder,instant),open:()=>openReleaseRehearsal(folder,clock),
    arm:(state,word,packet,purpose)=>state.armReleaseRehearsal(word,packet,purpose),
    run:async(state,packet)=>runOperationalRehearsal(state,packet,'RUN OPERATIONAL REHEARSAL',
      deps(packetFor('bound',instant,packet.approval.installationId).fixture))
  };
  const send=(...argv)=>releaseCommand(argv,host);
  answer='INIT GENUINE';
  const init=await send('init');
  assert.equal((await send('status')).installation,'DISABLED');
  const example=packetFor('bound',instant,init.id);
  fs.writeFileSync(packetFile,JSON.stringify(example.packet),{flag:'wx'});
  assert.equal((await send('validate','observation',packetFile)).approval,example.packet.approval.id);
  answer='ARM OBSERVATION wrong';
  await assert.rejects(send('arm','observation',packetFile),/OWNER_CONFIRMATION_REQUIRED/);
  answer=confirmation(example.packet,'OBSERVATION');
  assert.equal((await send('arm','observation',packetFile)).purpose,'OBSERVATION');
  answer='RUN OBSERVATION '+example.packet.approval.scopeDigest;
  assert.equal((await send('run','observation',packetFile)).status,'COMPLETE');
  assert.equal((await send('export',output)).observations,1);
  assert.equal((await send('status')).installation,'SEALED');
  answer='SEAL SYNTHETIC';
  await send('seal');
  answer='RECOVER AND SEAL';
  await send('recover');
  assert.equal((await send('status')).installation,'SEALED');
});

test('genuine NTFS ACL initializes distinct disabled workflow before any release',t=>{
  const parent=location();
  fs.mkdirSync(parent);
  const folder=path.join(parent,genuineStateName);
  for(const verb of ['Create'])privateFolder(verb,folder,()=>guard.checkSyntheticAcl(verb,folder));
  initializeGenuine(folder,instant,true);
  privateFolder('Verify',folder,()=>guard.checkSyntheticAcl('Verify',folder));
  const genuine=openGenuineState(folder,clock);
  t.after(()=>genuine.close());
  assert.equal(genuine.read().status.installation,'DISABLED');
  assert.equal(genuine.releaseWorkflow,true);
  assert.throws(()=>openState(folder,clock),/SQLITE_INTEGRITY/);
  assert.throws(()=>openReleaseRehearsal(folder,clock),/SQLITE_INTEGRITY/);
  assert.throws(()=>genuine.armGenuine('anything',null),/GENUINE_DISPATCH_RELEASE_BLOCKED/);
});

test('blocked executable rejects all future verbs and ignores malformed or hostile arguments',async()=>{
  const probe=guard.releaseProbe(true);
  assert.equal(probe.status,1);
  assert.deepEqual(JSON.parse(probe.stdout),{status:'DENIED',code:'GENUINE_DISPATCH_RELEASE_BLOCKED'});
  for(const verb of ['init','status','validate','arm','run','seal','recover','export']){
    const result=guard.releaseWorkflowProbe(verb);
    assert.equal(result.status,1);
    assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),{status:'DENIED',code:'GENUINE_DISPATCH_RELEASE_BLOCKED'});
  }
});


for(const [phase,calls,saved] of [['DETACHED_SEND_STARTED:after-commit',0,0],['CONFIRMED:before-ack',2,1]]) {
  test('release process loss at '+phase+' cannot permit a second observation',async t=>{
    const c=stateCase(t);
    const child=guard.startWorker();
    let output='';
    const timeout=setTimeout(()=>child.kill('SIGKILL'),9000);
    const exited=new Promise(resolve=>child.once('close',(code,signal)=>{
      clearTimeout(timeout);
      resolve({code,signal});
    }));
    const receipt=new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.stdout.on('data',chunk=>{
        output+=chunk.toString();
        if(output.length>4096)child.kill('SIGKILL');
        else if(output.includes('\n')) {
          try{resolve(JSON.parse(output.split('\n')[0]));}catch(error){reject(error);}
        }
      });
      child.once('close',()=>reject(Error('RELEASE_CRASH_CHECKPOINT_MISSING')));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({action:'release-crash',folder:c.folder,now:instant,phase}));
    try{assert.deepEqual(await receipt,{phase,adapterCalls:calls});}
    finally{child.kill('SIGKILL');assert.equal((await exited).signal,'SIGKILL');}
    if(saved===0)assert.equal(c.state.recover('RECOVER AND SEAL').recovered.status,'AMBIGUOUS');
    const status=c.state.read();
    assert.equal(status.status.installation,'SEALED');
    assert.equal(status.status.observationUsed,true);
    assert.equal(status.rows.observation.length,saved);
    assert.equal(status.status.reserved,saved?2:6);
    assert.throws(()=>arm(c.state,packetFor('bound',instant,c.id).packet,'OBSERVATION'),/RELEASE_ARM_DENIED/);
    t.diagnostic(JSON.stringify({phase,calls,saved,status:status.status.installation,reserved:status.status.reserved}));
  });
}

test('release command checks owner-private evidence location before reading a packet or opening state',async()=>{
  let checked=0;
  const host={checkEvidencePath(){checked++;throw Error('GENUINE_EVIDENCE_DIRECTORY_REQUIRED');},
    open:()=>assert.fail()};
  const unexpected=path.join(temp,'outside.json');
  await assert.rejects(releaseCommand(['validate','source',unexpected],host),/GENUINE_EVIDENCE_DIRECTORY_REQUIRED/);
  await assert.rejects(releaseCommand(['export',unexpected],host),/GENUINE_EVIDENCE_DIRECTORY_REQUIRED/);
  assert.equal(checked,2);
});
