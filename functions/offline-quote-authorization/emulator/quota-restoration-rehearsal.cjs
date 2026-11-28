'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {runInThisContext}=require('node:vm');
const {resolve}=require('node:path');
const {makeFeasibilityRunner}=require('../../odds-feasibility');
const {makeProtectedLegacyFeasibility}=require('../../offline-protected-legacy-feasibility');
const {makeOfflineFixedOriginOddsPapiTransport}=require('../../manual-odds-fixed-transport');
const {createServer}=require('node:http');
const {once}=require('node:events');
const {makeOfflineQuotaAuthority,makeProtectedQuotaAttempt}=require('../../offline-protected-quota');
const {makeSimulatedQuotaAuthority}=require('../../offline-quota-rehearsal-fixture');
const {PERMIT_ROOT}=require('../scope-bound-approval.cjs');
const {INTENT_ROOT}=require('../durable-custody.cjs');

function legacyReservation(getFirestore,now){
 // Evaluate only the exact unchanged reservation helper. Importing index.js
 // would initialize the production entrypoint and is outside the rehearsal.
 const source=readFileSync(resolve(__dirname,'../../index.js'),'utf8');
 const from=source.indexOf('const ODDSPAPI_REQUESTS_PER_UTC_DAY = ');
 const to=source.indexOf('exports.oddsBackendStatus',from);
 assert.ok(from>=0&&to>from);
 const bind=runInThisContext('(getFirestore,Date,HttpsError)=>{'+source.slice(from,to)+'\nreturn reserveDiagnosticRequests;}');
 class LegacyError extends Error{constructor(code,message){super(message);this.code=code;}}
 const adapter=()=>{
  const backend=getFirestore();
  return {doc:path=>backend.doc(path),async runTransaction(work,options){
   try{return await backend.runTransaction(work,options);}
   catch(error){
    if(error instanceof LegacyError)throw error;
    throw new LegacyError('unavailable','Synthetic legacy adapter: '+error.message);
   }
  }};
 };
 return bind(adapter,class extends Date{constructor(...args){super(...(args.length?args:[now()]));}},LegacyError);
}

async function rehearseProtectedQuota({good,db,row,owner,budget,counter,say,now,sharedQuota,setQuotaClock,paths,unifiedMode}){
 const {BINDING,SOURCE,ESPN,JOURNAL,PROVIDER_REG,ESPN_REG,TEAM_RECEIPT,QUOTE_RECEIPT}=paths;
 const day=new Date(now).toISOString().slice(0,10);
 const midnight=Date.parse(day+'T00:00:00.000Z')+86400000;
 const trace=['fixture','espn','catalogue','odds'];
 const denied={status:'DENIED'},failed={status:'ATTEMPT_FAILED'};
 const attempt=(attemptId,{authority=sharedQuota.authority,clock=()=>now+1000,backend=db,timeoutMs=2000}={})=>
  makeProtectedQuotaAttempt({quotaAuthority:makeOfflineQuotaAuthority({authority,timeoutMs}),
   attemptId,getFirestore:()=>backend,now:clock});

 const packet=await good.acquire();
 assert.equal(packet.schemaVersion,3);
 assert.equal(good.espnPayload.events[0].date,good.espnPayload.events[1].date);
 assert.equal(sharedQuota.snapshot().reserved,1,'ESPN uses no OddsPapi slots');
 const review=await good.approve(packet);
 const intents={};
 for(const name of ['first','mixed','seventh','restored','stale']){
  const intent=good.quoteApproval(review,packet);
  assert.deepEqual(await good.provision(intent),{status:'ISSUED'});
  const permit=await row(PERMIT_ROOT+intent.intentId);
  const history=await row(INTENT_ROOT+intent.intentId);
  assert.equal(history.body.approval.body.generation.requireProtectedQuota,true);
  intents[name]={intent,permit,history};
 }
 const {first,mixed,seventh,restored,stale}=intents;
 const restorePaths=[SOURCE+packet.provider.reference,ESPN+packet.espn.reference,BINDING+good.fixtureId,
  JOURNAL+good.fixtureId,JOURNAL+good.fixtureId+'/events/000001',good.mapping.headPath,good.mapping.revisionPath,
  ...review.pairs.flatMap(pair=>[PROVIDER_REG+pair.providerParticipantId,ESPN_REG+pair.espnTeamId]),
  PERMIT_ROOT+first.intent.intentId,INTENT_ROOT+first.intent.intentId,
  PERMIT_ROOT+restored.intent.intentId,INTENT_ROOT+restored.intent.intentId,budget.path];
 const snapshot=await Promise.all(restorePaths.map(async path=>[path,await row(path)]));
 assert.ok(snapshot.every(([,value])=>value));
 good.restart();
 assert.equal(good.service,null);
 assert.deepEqual(await good.collect(first.intent,{quotaAuthority:undefined}),denied);
 assert.deepEqual(await good.collect(first.intent,{quotaAuthority:{}}),denied);
 assert.deepEqual(await good.collect(first.intent,{}, {...owner,data:{quotaAuthority:"fake"}}),denied);
 assert.equal((await row(PERMIT_ROOT+first.intent.intentId)).claimedAtMs,null);
 await good.assertEffects(['fixture','espn'],1,1);
 const winners=await Promise.all([good.collect(first.intent),good.collect(first.intent)]);
 assert.deepEqual(winners.map(result=>result.status).sort(),['DENIED','LINKED_UNREVIEWED']);
 await good.assertEffects(trace,3,3);
 assert.equal(sharedQuota.snapshot().reserved,3);
 assert.deepEqual(await good.collect(first.intent),denied);
 const receipts=[...good.created].filter(path=>path.startsWith(TEAM_RECEIPT)||path.startsWith(QUOTE_RECEIPT));
 assert.equal(receipts.length,2);
 const quote=(await row(receipts.find(path=>path.startsWith(QUOTE_RECEIPT)))).quote;
 for(const [side,outcomeId] of [['Over','92001'],['Under','92002']]){
  const original=good.quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes[outcomeId].players['93001'];
  assert.equal(quote.outcomes[side].price,original.price);
  assert.equal(quote.outcomes[side].changedAt,original.changedAt);
 }
 for(const flag of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(quote[flag],false);
 say('Protected restart returned LINKED_UNREVIEWED with exactly 3/6 slots, four injected requests and immutable evidence');

 // Actual legacy feasibility runner with the same protected reserve contract.
 let legacyHttp=0,legacyCredentials=0,mixedHttp=0,mixedCredentials=0;
 await assert.rejects(attempt('legacy:skewed-worker',{clock:()=>now}).reserve(1));
 assert.equal(sharedQuota.snapshot().reserved,3);
 const legacyAttempt=attempt('legacy:feasibility:cool');
 const legacy=unifiedMode?makeProtectedLegacyFeasibility({enabled:true,ownerUid:owner.auth.uid,
  quotaAuthority:makeOfflineQuotaAuthority({authority:sharedQuota.authority}),getFirestore:()=>db,
  readAttemptId:()=> 'cool',now:()=>now+1000,
  getApiKey(){legacyCredentials++;return 'SYNTHETIC_LEGACY_ONLY';},
  async fetchImpl(target,options){
   const url=new URL(target);
   assert.equal(url.origin,'https://api.oddspapi.io');
   assert.equal(url.pathname,'/v4/odds-by-tournaments');
   assert.equal(options.redirect,'error');
   legacyHttp++;
   return Response.json([good.quoteFixture]);
  }
 }):makeFeasibilityRunner({ownerUid:owner.auth.uid,reserve:legacyAttempt.reserve,now:()=>now+1000,
  async fetchOdds(){
   await legacyAttempt.checkDispatch();
   legacyCredentials++;
   await legacyAttempt.checkDispatch();
   legacyHttp++;
   return [good.quoteFixture];
  }
 });
 const [legacyAttemptResult,collectionAttemptResult]=await Promise.allSettled([legacy(owner),good.collect(mixed.intent,{
  async getApiKey(){mixedCredentials++;return 'SYNTHETIC_MIXED_QUOTA_ONLY';},
  async fetchImpl(){mixedHttp++;return new Response(null,{status:503});}
 })]);
 assert.equal(legacyAttemptResult.status,'fulfilled',legacyAttemptResult.reason?.stack);
 assert.equal(collectionAttemptResult.status,'fulfilled',collectionAttemptResult.reason?.stack);
 const legacyResult=legacyAttemptResult.value,collection=collectionAttemptResult.value;
 assert.equal(legacyResult.requestsUsedOnThisClick,1);
 assert.equal(collection.status,'ATTEMPT_FAILED');
 assert.deepEqual([legacyCredentials,legacyHttp,mixedCredentials,mixedHttp],[1,1,1,1]);
 const cached=await legacy(owner);
 assert.equal(cached.cached,true);assert.equal(cached.requestsUsedOnThisClick,0);
 assert.deepEqual([legacyCredentials,legacyHttp],[1,1]);
 await good.assertEffects(trace,3,6);
 assert.equal(sharedQuota.snapshot().reserved,6);
 assert.deepEqual(await good.collect(seventh.intent),failed);
 await assert.rejects(attempt('legacy:seventh-slot').reserve(1));
 await good.assertEffects(trace,3,6);
 say('Migrated legacy feasibility and a fenced collector shared six slots; cache hit was free and seventh slot denied');

 // Restore old Firestore authorization and quota state with the independent
 // authorities still current. An additional never-consumed permit tests quota.
 const batch=db.batch();
 for(const [path,value] of snapshot)batch.set(db.doc(path),value);
 await batch.commit();
 assert.deepEqual(await good.collect(first.intent),denied);
 assert.deepEqual(await good.collect(restored.intent),failed);
 await good.assertEffects(trace,3,1);
 await budget.delete();
 await assert.rejects(attempt('legacy:after-delete').reserve(1));
 assert.equal((await budget.get()).exists,false);
 const generation=good.independent.current();
 good.independent.advance({...generation,epoch:generation.epoch+1});
 assert.deepEqual(await good.collect(stale.intent),denied);
 assert.equal((await row(PERMIT_ROOT+stale.intent.intentId)).claimedAtMs,null);
 await assert.rejects(attempt('legacy:after-epoch').reserve(1));
 assert.equal(sharedQuota.snapshot().reserved,6);
 say('Full relevant Firestore rollback, counter deletion and a same-day generation advance could not replenish quota');

 await budget.set(counter(1));
 const bypass=await legacyReservation(()=>db,()=>now+1000)(1);
 assert.equal(bypass.utcDay,day);
 assert.equal(bypass.remaining,4);
 assert.equal(sharedQuota.snapshot().reserved,6);
 console.log('LIMITATION: Unprotected legacy reservation succeeded after Firestore rollback despite six independent slots');
 await budget.set(counter(1));
 const resetAuthority=makeSimulatedQuotaAuthority({now:()=>now});
 await attempt('legacy:reset',{authority:resetAuthority.authority}).reserve(1);
 assert.equal(resetAuthority.snapshot().reserved,2);
 console.log('LIMITATION: Resetting both quota stores admitted another reservation');

 let tick=midnight-10;
 const legacyCrossing=legacyReservation(()=>({doc:path=>db.doc(path),
  runTransaction:work=>db.runTransaction(tx=>work({
   async get(ref){const data=await tx.get(ref);tick=midnight+5;return data;},
   set:(ref,value)=>tx.set(ref,value)
  }))
 }),()=>tick);
 const crossing=await legacyCrossing(1);
 assert.equal(crossing.utcDay,day);
 assert.equal((await row(budget.path)).lastReservedAt.slice(0,10),new Date(midnight).toISOString().slice(0,10));
 console.log('LIMITATION: Legacy helper committed an old UTC-day token with a next-day timestamp');

 // Repair the deliberately malformed mirror from the characterization.
 await budget.set(counter(6));
 setQuotaClock(midnight+20);
 const tomorrow={clock:()=>midnight+20};
 const firstTomorrow=attempt('quote:scope-a:new-day',tomorrow);
 await firstTomorrow.reserve(2);
 await firstTomorrow.checkDispatch();
 assert.equal((await row(budget.path)).reserved,2);
 await assert.rejects(attempt('legacy:feasibility:cool',tomorrow).reserve(1));
 let authorityCalls=0,transactionCalls=0;
 const retried=attempt('quote:scope-b:new-day',{...tomorrow,authority:{
  ...sharedQuota.authority,reserve(request){authorityCalls++;return sharedQuota.authority.reserve(request);}
 },backend:{doc:path=>db.doc(path),runTransaction:callback=>db.runTransaction(async tx=>{
  transactionCalls++;
  const result=await callback(tx);
  if(transactionCalls===1)throw Object.assign(Error('Synthetic retryable mirror conflict'),{code:10});
  return result;
 })}});
 await retried.reserve(2);
 assert.deepEqual([authorityCalls,transactionCalls],[1,2]);
 assert.equal((await row(budget.path)).reserved,4);
 assert.equal(sharedQuota.snapshot().reserved,4);

 const late=attempt('legacy:uncertain-next-day',{...tomorrow,timeoutMs:10,authority:{
  ...sharedQuota.authority,reserve(request){
   assert.ok(sharedQuota.authority.reserve(request));
   return new Promise(()=>{});
  }
 }});
 await assert.rejects(late.reserve(1));
 await assert.rejects(late.checkDispatch());
 assert.equal((await row(budget.path)).reserved,4);
 const broken=attempt('quote:scope-b:mirror-unavailable',{...tomorrow,backend:{
  doc:path=>db.doc(path),runTransaction(){throw Error('Synthetic mirror outage');}
 }});
 await assert.rejects(broken.reserve(1));
 await assert.rejects(broken.checkDispatch());
 assert.equal(sharedQuota.snapshot().reserved,6);
 assert.equal((await row(budget.path)).reserved,4);
 await assert.rejects(attempt('legacy:next-day-seventh',tomorrow).reserve(1));
 setQuotaClock(midnight+86400000);
 await assert.rejects(firstTomorrow.checkDispatch());
 say('New UTC day retained identity replay protection, SDK retry did not repeat independent reservation, and outages burned confirmed slots');
 if(unifiedMode){
  await rehearseLoopbackCancellation();
  console.log('UNIFIED_TRANSPORT_EMULATOR_PASSED');
 }else console.log('QUOTA_RESTORATION_EMULATOR_PASSED');
}

module.exports={rehearseProtectedQuota};

async function rehearseLoopbackCancellation(){
 // The synthetic adapter rewrites the exact approved test request to
 // loopback. No provider hostname or credential reaches this listener.
 const arrived=Promise.withResolvers(),closed=Promise.withResolvers();
 const server=createServer((request,response)=>{
  arrived.resolve(request.url);
  response.once('close',()=>closed.resolve());
 });
 const controller=new AbortController();
 const watchdog=AbortSignal.timeout(5000);
 function waiting(promise){
  return Promise.race([promise,once(watchdog,'abort').then(()=>{throw Error('Loopback cancellation deadline');})]);
 }
 try{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const transport=makeOfflineFixedOriginOddsPapiTransport({
   getApiKey:()=> 'SYNTHETIC_LOOPBACK_ONLY',checkCurrent:async()=>{},
   makeSignal:()=>AbortSignal.any([controller.signal,watchdog]),
   fetchImpl(target,options){
    assert.equal(new URL(target).hostname,'api.oddspapi.io');
    return fetch('http://127.0.0.1:'+server.address().port+'/cancel',options);
   }
  });
  const rejected=assert.rejects(transport.fetchOdds());
  assert.equal(await waiting(arrived.promise),'/cancel');
  controller.abort();
  await rejected;
  await waiting(closed.promise);
  console.log('PASS: Native AbortSignal closed the loopback request before response headers');
 }finally{
  controller.abort();
  server.closeAllConnections();
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
 }
}
