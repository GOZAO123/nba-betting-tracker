'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {PERMIT_ROOT,makeScopeBoundApprovalSchema}=require('./scope-bound-approval.cjs');
const {INTENT_ROOT,makeScopeBoundPermitProvisioner}=require('./permit-provisioning.cjs');
const {
 makeAuthorizationEvidenceFixture,NOW,iso,approvalId,fixtureId,rootJ,ev,bp,pp,ep,rp,event,head
}=require('./authorization-test-fixture.cjs');

const DENIED={status:'DENIED'};
const ISSUED={status:'ISSUED'};
const permitPath=PERMIT_ROOT+approvalId;
const historyPath=INTENT_ROOT+approvalId;

function fixture(options={}){
 const s=makeAuthorizationEvidenceFixture(options);
 const now=options.nowMs??NOW;
 const request={auth:{uid:'synthetic-operator',token:{email_verified:true}},data:{}};
 const state={
  now,request,operatorReads:0,attempts:0,writes:[],reads:[],
  intent:{
   schemaVersion:1,intentId:approvalId,fixtureId,scope:{...s.scope},
   reviewRevision:s.review.reviewRevision,reviewEventDigest:s.review.reviewEventDigest,
   sourcePacketDigest:s.review.sourcePacketDigest,approvedAtMs:now-5000,
   intentExpiresAtMs:now+60*60000,maxPermitLifetimeMs:60000
  }
 };
 let serial=Promise.resolve();
 const db={
  doc(path){return {path};},
  runTransaction(work){
   const result=serial.then(async()=>{
    for(let attempt=0;attempt<(state.retry?2:1);attempt++){
     state.attempts++;
     const pending=new Map();
     const output=await work({
      async get(ref){
       assert.equal(pending.size,0,'reads must precede writes');
       state.reads.push(ref.path);
       await state.onRead?.(ref.path);
       return {exists:s.docs.has(ref.path),data:()=>structuredClone(s.docs.get(ref.path))};
      },
      create(ref,row){
       assert.equal(s.docs.has(ref.path)||pending.has(ref.path),false);
       pending.set(ref.path,structuredClone(row));
      }
     });
     if(state.retry&&attempt===0){state.beforeRetry?.();continue;}
     if(state.abort)throw Error('synthetic abort');
     for(const [path,row] of pending){s.docs.set(path,row);state.writes.push(path);}
     state.afterCommit?.();
     return state.forgeAcknowledgement&&output?{...output}:output;
    }
   });
   serial=result.catch(()=>{});
   return result;
  }
 };
 const config={...s.config,enabled:true,ownerUid:request.auth.uid,db,now:()=>state.now,
  async readApprovedIntent(...args){
   assert.deepEqual(args,[],'client input is not forwarded');
   state.operatorReads++;
   return state.intent;
  }
 };
 return {...s,state,config,run:()=>makeScopeBoundPermitProvisioner(config)(request)};
}

test('disabled construction and invocation leave operator, clock and database untouched',async()=>{
 const denied=makeScopeBoundPermitProvisioner({
  get db(){throw Error('disabled database read');},
  readApprovedIntent(){throw Error('disabled operator read');},
  now(){throw Error('disabled clock read');}
 });
 assert.deepEqual(await denied({get auth(){throw Error('disabled auth read');}}),DENIED);
});

for(const [name,mutate] of [
 ['missing authentication',x=>delete x.state.request.auth],
 ['wrong owner',x=>x.state.request.auth.uid='synthetic-other'],
 ['unverified owner',x=>x.state.request.auth.token.email_verified=false],
 ['browser approval boolean',x=>x.state.request.data={approved:true}],
 ['browser fixture or scope',x=>x.state.request.data={fixtureId,scope:x.scope}],
 ['browser expiry',x=>x.state.request.data={expiresAtMs:NOW+60000}],
 ['browser review digest',x=>x.state.request.data={reviewEventDigest:'0'.repeat(64)}],
 ['browser permit identifier',x=>x.state.request.data={permitId:approvalId}],
 ['unexpected hidden property',x=>Object.defineProperty(x.state.request.data,'hidden',{value:true})]
]){
 test(name+' is denied before the operator and database',async()=>{
  const x=fixture();mutate(x);
  assert.deepEqual(await x.run(),DENIED);
  assert.equal(x.state.operatorReads,0);
  assert.equal(x.state.attempts,0);
  assert.deepEqual(x.state.writes,[]);
 });
}

for(const [name,mutate] of [
 ['missing approval',x=>x.state.intent=null],
 ['untrusted approval shape',x=>x.state.intent={approved:true}],
 ['unexpected intent field',x=>x.state.intent.automatic=true],
 ['invalid identifier',x=>x.state.intent.intentId='A'.repeat(32)],
 ['path substitution',x=>x.state.intent.fixtureId='some/fixture'],
 ['invalid lifetime',x=>x.state.intent.maxPermitLifetimeMs=1.25],
 ['invalid timestamp',x=>x.state.intent.intentExpiresAtMs=Number.MAX_SAFE_INTEGER],
 ['future intent',x=>x.state.intent.approvedAtMs=NOW+10],
 ['expired intent',x=>x.state.intent.intentExpiresAtMs=NOW],
 ['scope accessor',x=>Object.defineProperty(x.state.intent.scope,'line',{get(){throw Error('must not read');}})]
]){
 test(name+' is rejected with no transaction',async()=>{
  const x=fixture();mutate(x);
  assert.deepEqual(await x.run(),DENIED);
  assert.equal(x.state.operatorReads,1);
  assert.equal(x.state.attempts,0);
  assert.equal(x.docs.has(permitPath),false);
  assert.equal(x.docs.has(historyPath),false);
 });
}

test('normalized scope is bound in the unchanged permit schema and exactly two create-only rows',async()=>{
 const x=fixture();
 x.state.intent.scope.participant1Id=5001;
 const date=new Date(x.scope.startTime);
 x.state.intent.scope.startTime=date.toISOString().replace('Z','+00:00');
 const prior=new Map(x.docs);
 assert.deepEqual(await x.run(),ISSUED);
 const permit=x.docs.get(permitPath);
 const schema=makeScopeBoundApprovalSchema(x.config.normalizeOfflineQuoteScope);
 assert.deepEqual(permit,schema.create(x.scope,x.review,NOW,NOW+60000));
 assert.deepEqual(x.docs.get(historyPath),{
  schemaVersion:1,scopeDigest:permit.scopeDigest,issuedAtMs:NOW,expiresAtMs:NOW+60000
 });
 assert.deepEqual(x.state.writes,[permitPath,historyPath]);
 assert.deepEqual(x.state.reads,[historyPath,permitPath,rootJ,ev,bp,pp,ep,...rp]);
 for(const [p,row] of prior)assert.deepEqual(x.docs.get(p),row);
 assert.equal((await x.run()).status,'DENIED');
 assert.deepEqual(x.state.writes,[permitPath,historyPath]);
});

for(const [name,options,ttl,intentLimit,expires] of [
 ['15-minute schema ceiling',{},2000000,3600000,NOW+900000],
 ['approved maximum lifetime',{},25000,3600000,NOW+25000],
 ['intent expiration',{},60000,30000,NOW+30000],
 ['provider freshness', {providerOffset:-1790000},60000,3600000,NOW+10000],
 ['ESPN freshness',{espnOffset:-1790000},60000,3600000,NOW+10000],
 ['pre-tipoff cutoff',{startOffset:310000},60000,3600000,NOW+10000],
 ['UTC midnight',{nowMs:Date.parse('2026-11-23T23:59:50Z')},60000,3600000,Date.parse('2026-11-24T00:00:00Z')]
]){
 test('expiry honors '+name,async()=>{
  const x=fixture(options);
  x.state.intent.maxPermitLifetimeMs=ttl;
  x.state.intent.intentExpiresAtMs=x.state.now+intentLimit;
  assert.deepEqual(await x.run(),ISSUED);
  assert.equal(x.docs.get(permitPath).expiresAtMs,expires);
  assert.equal(x.docs.get(historyPath).expiresAtMs,expires);
 });
}

for(const [name,mutate] of [
 ['missing review journal',x=>x.docs.delete(rootJ)],
 ['rejected review',x=>{
  const {eventDigest,...base}=x.event;
  const next=event({...base,action:'REJECT',pairs:null});
  x.docs.set(ev,next);x.docs.set(rootJ,head(next));
 }],
 ['revoked review',x=>{
  const {eventDigest,...base}=x.event;
  const next=event({...base,revision:2,action:'REVOKE',reviewedAt:iso(-1000),pairs:null});
  x.docs.set(rootJ+'/events/000002',next);x.docs.set(rootJ,head(next));
 }],
 ['different intent review revision',x=>x.state.intent.reviewRevision=2],
 ['different event digest with a valid journal',x=>{
  const {eventDigest,...base}=x.event;
  const next=event({...base,reviewedAt:iso(-9000)});
  x.docs.set(ev,next);x.docs.set(rootJ,head(next));
 }],
 ['missing source binding',x=>x.docs.delete(bp)],
 ['substituted source packet',x=>x.docs.get(bp).packetDigest='0'.repeat(64)],
 ['different approved packet digest',x=>x.state.intent.sourcePacketDigest='0'.repeat(64)],
 ['missing original provider receipt',x=>x.docs.delete(pp)],
 ['tampered ESPN source',x=>x.docs.get(ep).scoreboard.events[0].status.type.state='post'],
 ['future provider receipt',x=>x.docs.get(pp).receivedAt=iso(1)],
 ['future ESPN observation',x=>x.docs.get(ep).capturedAt=iso(1)],
 ['invalid participant mappings',x=>x.docs.get(rp[1]).espnTeamId='99'],
 ['approved participant mismatch',x=>x.state.intent.scope.participant1Id='5003']
]){
 test(name+' cannot write a permit or history',async()=>{
  const x=fixture();mutate(x);
  assert.deepEqual(await x.run(),DENIED);
  assert.deepEqual(x.state.writes,[]);
 });
}

for(const [name,options,advance] of [
 ['provider stale',{providerOffset:-1790000},10001],
 ['ESPN stale',{espnOffset:-1790000},10001],
 ['inside five minutes before tipoff',{startOffset:310000},10000]
]){
 test(name+' fails against live transaction time',async()=>{
  const x=fixture(options);x.state.now+=advance;
  assert.deepEqual(await x.run(),DENIED);
  assert.deepEqual(x.state.writes,[]);
 });
}

test('invalid or regressing clocks deny issuance before writing, including across calls to one instance',async()=>{
 for(const unsafe of [NaN,1.25,-1,Number.MAX_SAFE_INTEGER]){
  const x=fixture();x.state.now=unsafe;
  assert.deepEqual(await x.run(),DENIED);
  assert.equal(x.state.attempts,0);
 }
 const x=fixture();
 const run=makeScopeBoundPermitProvisioner(x.config);
 x.state.onRead=path=>{if(path===bp)x.state.now=NOW-1;};
 assert.deepEqual(await run(x.state.request),DENIED);
 assert.deepEqual(x.state.writes,[]);
 x.state.onRead=null;x.state.now=NOW-1;
 const prior=x.state.attempts;
 assert.deepEqual(await run(x.state.request),DENIED);
 assert.equal(x.state.attempts,prior);
});

test('expiry during a retried transaction prevents both writes',async()=>{
 const x=fixture();
 x.state.intent.intentExpiresAtMs=NOW+50;
 x.state.retry=true;x.state.beforeRetry=()=>{x.state.now+=50;};
 assert.deepEqual(await x.run(),DENIED);
 assert.equal(x.state.attempts,2);
 assert.deepEqual(x.state.writes,[]);
});

test('an acknowledged but expired issuance is denied and cannot replace its records',async()=>{
 const x=fixture();
 x.state.afterCommit=()=>{x.state.now+=60000;};
 assert.deepEqual(await x.run(),DENIED);
 assert.deepEqual(x.state.writes,[permitPath,historyPath]);
 x.state.afterCommit=null;
 assert.deepEqual(await x.run(),DENIED);
 assert.deepEqual(x.state.writes,[permitPath,historyPath]);
});

test('concurrent same-intent attempts have one winner and cannot swap scope',async()=>{
 const x=fixture();
 const run=makeScopeBoundPermitProvisioner(x.config);
 const results=await Promise.all([run(x.state.request),run(x.state.request),run(x.state.request)]);
 assert.equal(results.filter(result=>result.status==='ISSUED').length,1);
 assert.equal(results.filter(result=>result.status==='DENIED').length,2);
 const permit=x.docs.get(permitPath);
 x.state.intent.scope.line=21.5;
 assert.deepEqual(await run(x.state.request),DENIED);
 assert.deepEqual(x.state.writes,[permitPath,historyPath]);
 assert.deepEqual(x.docs.get(permitPath),permit);
});

for(const [name,existing] of [
 ['unrelated identifier collision',{schemaVersion:1,fixtureId:'synthetic-other'}],
 ['already expired permit',{expiresAtMs:NOW-1,claimedAtMs:null}],
 ['already consumed permit',{claimedAtMs:NOW-5000}]
]){
 test(name+' leaves the pre-existing record unchanged',async()=>{
  const x=fixture();x.docs.set(permitPath,existing);
  assert.deepEqual(await x.run(),DENIED);
  assert.deepEqual(x.docs.get(permitPath),existing);
  assert.equal(x.docs.has(historyPath),false);
  assert.deepEqual(x.state.writes,[]);
 });
}

test('deleting a permit cannot reset its intent; a distinct deliberate approval can issue',async()=>{
 const x=fixture();
 assert.deepEqual(await x.run(),ISSUED);
 x.docs.delete(permitPath);
 assert.deepEqual(await x.run(),DENIED);
 assert.equal(x.docs.has(permitPath),false);
 const second='b'.repeat(32);
 x.state.intent={...x.state.intent,intentId:second,scope:{...x.scope,line:21.5}};
 assert.deepEqual(await x.run(),ISSUED);
 assert.ok(x.docs.has(PERMIT_ROOT+second)&&x.docs.has(INTENT_ROOT+second));
 assert.notEqual(x.docs.get(INTENT_ROOT+second).scopeDigest,x.docs.get(historyPath).scopeDigest);
});

test('a failed transaction leaves no partial permit or history',async()=>{
 const x=fixture();x.state.abort=true;
 assert.deepEqual(await x.run(),DENIED);
 assert.equal(x.state.attempts,1);
 assert.equal(x.docs.has(permitPath),false);
 assert.equal(x.docs.has(historyPath),false);
});

for(const mode of ['lost','fabricated']){
 test(mode+' acknowledgement is denied and replay does not issue',async()=>{
  const x=fixture();
  if(mode==='lost')x.state.afterCommit=()=>{throw Error('synthetic acknowledgement loss');};
  else x.state.forgeAcknowledgement=true;
  assert.deepEqual(await x.run(),DENIED);
  assert.ok(x.docs.has(permitPath)&&x.docs.has(historyPath));
  x.state.afterCommit=null;x.state.forgeAcknowledgement=false;
  assert.deepEqual(await x.run(),DENIED);
  assert.deepEqual(x.state.writes,[permitPath,historyPath]);
 });
}
